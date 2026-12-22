//! Instruction handlers for all 39 OpenBet Solana v1.2 instructions (tags `0..=38`).

use borsh::BorshDeserialize;
use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint::ProgramResult,
    program_error::ProgramError,
    pubkey::Pubkey,
    system_program,
    sysvar::{instructions::ID as INSTRUCTIONS_SYSVAR_ID, Sysvar},
};

use crate::{
    ed25519::{
        extract_verified_ed25519_signers, format_arbitrate_vote_message,
        format_mutual_resolve_message, format_order_invite_message, format_pool_invite_message,
        format_witness_vote_message,
    },
    error::OpenBetSolanaError,
    instruction::OpenBetInstruction,
    pda::{
        close_pda_account, create_pda_account_safe, derive_bet_auth_pda, derive_bet_pda,
        derive_bet_vault_pda, derive_optimistic_auth_pda, derive_optimistic_state_pda,
        derive_optimistic_tally_pda, derive_optimistic_vault_pda, derive_order_auth_pda,
        derive_order_fill_pda, derive_order_pda, derive_order_vault_pda, derive_pool_auth_pda,
        derive_pool_pda, derive_pool_vault_pda, derive_position_pda, derive_tally_pda,
        derive_witness_set_pda, is_tombstoned_market, tombstone_market_pda, BET_AUTH_SEED,
        BET_SEED, BET_VAULT_SEED, OPTIMISTIC_AUTH_SEED, OPTIMISTIC_SEED, OPTIMISTIC_TALLY_SEED,
        OPTIMISTIC_VAULT_SEED, ORDER_AUTH_SEED, ORDER_FILL_SEED, ORDER_SEED, ORDER_VAULT_SEED,
        POOL_AUTH_SEED, POOL_SEED, POOL_VAULT_SEED, POSITION_SEED, TALLY_SEED, WITNESS_SET_SEED,
    },
    pyth::{
        validate_pyth_config_and_preflight, validate_touch_window_fits_deadline,
        verify_pyth_resolution,
    },
    state::{
        BetAccount, MultisigInlineConfig, MultisigSetConfig, OptimisticArbiterSpec,
        OptimisticConfig, OptimisticStateAccount, OptimisticTallyAccount, OrderAccount,
        OrderFillAccount, PoolAccount, PoolPositionAccount, ResolverSpec, VoteTallyAccount,
        WitnessSetAccount, BET_DISCRIMINATOR, BET_STATUS_CANCELLED, BET_STATUS_LOCKED,
        BET_STATUS_OPEN, BET_STATUS_RESOLVED, MARKET_KIND_CORE, MARKET_KIND_ORDER,
        MARKET_KIND_POOL, MAX_INLINE_ARBITERS, MAX_INLINE_WITNESSES, MAX_POOL_OUTCOMES,
        MAX_WITNESSES, MIN_OPTIMISTIC_CHALLENGE_WINDOW, MIN_OPTIMISTIC_SETTLEMENT_BUFFER,
        MUTUAL_NONE, OPTIMISTIC_STATE_DISCRIMINATOR, OPTIMISTIC_STATUS_ARBITRATED,
        OPTIMISTIC_STATUS_CHALLENGED, OPTIMISTIC_STATUS_PROPOSED, OPTIMISTIC_TALLY_DISCRIMINATOR,
        ORDER_DISCRIMINATOR, ORDER_FILL_DISCRIMINATOR, OUTCOME_VOID, POOL_DISCRIMINATOR,
        POOL_POSITION_DISCRIMINATOR, POOL_STATUS_OPEN, POOL_STATUS_RESOLVED,
        VOTE_TALLY_DISCRIMINATOR, WITNESS_SET_DISCRIMINATOR,
    },
    token_utils::{
        close_vault_token_account, deposit_exact_checked, initialize_vault_token_account,
        parse_classic_token_account, parse_classic_vault, payout_checked,
        require_classic_token_program, require_supported_mint,
    },
};

/// Dispatch a decoded instruction.
pub fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let instruction = OpenBetInstruction::try_from_slice(data)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    match instruction {
        OpenBetInstruction::InitWitnessSet {
            set_seed,
            initial_witnesses,
        } => init_witness_set(program_id, accounts, set_seed, initial_witnesses),
        OpenBetInstruction::AppendWitnesses { witnesses } => {
            append_witnesses(program_id, accounts, witnesses)
        }
        OpenBetInstruction::FreezeWitnessSet => freeze_witness_set(program_id, accounts),
        OpenBetInstruction::CreateBet {
            bet_seed,
            designated_taker,
            maker_stake,
            taker_stake,
            accept_deadline,
            expiry,
            resolve_deadline,
            terms_hash,
            resolver,
        } => create_bet(
            program_id,
            accounts,
            CreateBetArgs {
                bet_seed,
                designated_taker,
                maker_stake,
                taker_stake,
                accept_deadline,
                expiry,
                resolve_deadline,
                terms_hash,
                resolver,
            },
        ),
        OpenBetInstruction::CancelBet => cancel_bet(program_id, accounts),
        OpenBetInstruction::AcceptBet => accept_bet(program_id, accounts),
        OpenBetInstruction::RecordWitnessVotes {
            market_kind,
            outcome,
            ed25519_ix_index,
        } => record_witness_votes(program_id, accounts, market_kind, outcome, ed25519_ix_index),
        OpenBetInstruction::ResolveBet { outcome_or_flag } => {
            resolve_bet(program_id, accounts, outcome_or_flag)
        }
        OpenBetInstruction::ApproveMutualResolveBet { outcome, deadline } => {
            approve_mutual_resolve_bet(program_id, accounts, outcome, deadline)
        }
        OpenBetInstruction::MutualResolveBet {
            outcome,
            deadline,
            ed25519_ix_index,
        } => mutual_resolve_bet(program_id, accounts, outcome, deadline, ed25519_ix_index),
        OpenBetInstruction::TriggerTimeoutVoidBet => trigger_timeout_void_bet(program_id, accounts),
        OpenBetInstruction::ClaimBet => claim_bet(program_id, accounts),
        OpenBetInstruction::CreatePool {
            pool_seed,
            gate_signer,
            betting_close_time,
            expiry,
            resolve_deadline,
            num_outcomes,
            max_stake_per_user,
            terms_hash,
            resolver,
        } => create_pool(
            program_id,
            accounts,
            CreatePoolArgs {
                pool_seed,
                gate_signer,
                betting_close_time,
                expiry,
                resolve_deadline,
                num_outcomes,
                max_stake_per_user,
                terms_hash,
                resolver,
            },
        ),
        OpenBetInstruction::PlaceBet {
            outcome_id,
            amount,
            expected_user_total_before,
            gate_deadline,
            ed25519_ix_index,
        } => place_bet(
            program_id,
            accounts,
            outcome_id,
            amount,
            expected_user_total_before,
            gate_deadline,
            ed25519_ix_index,
        ),
        OpenBetInstruction::VoidUnmatchedPool => void_unmatched_pool(program_id, accounts),
        OpenBetInstruction::ResolvePool { outcome_or_flag } => {
            resolve_pool(program_id, accounts, outcome_or_flag)
        }
        OpenBetInstruction::TriggerTimeoutVoidPool => {
            trigger_timeout_void_pool(program_id, accounts)
        }
        OpenBetInstruction::ClaimPool => claim_pool(program_id, accounts),
        OpenBetInstruction::CloseClaimedPosition => close_claimed_position(program_id, accounts),
        OpenBetInstruction::CloseVoteTally => close_vote_tally(program_id, accounts),
        OpenBetInstruction::ProposeOptimisticOutcome {
            market_kind,
            outcome,
        } => propose_optimistic_outcome(program_id, accounts, market_kind, outcome),
        OpenBetInstruction::ChallengeOptimisticOutcome { market_kind } => {
            challenge_optimistic_outcome(program_id, accounts, market_kind)
        }
        OpenBetInstruction::RecordArbitrateVotes {
            market_kind,
            ruling_outcome,
            refund_both_bonds,
            ed25519_ix_index,
        } => record_arbitrate_votes(
            program_id,
            accounts,
            market_kind,
            ruling_outcome,
            refund_both_bonds,
            ed25519_ix_index,
        ),
        OpenBetInstruction::ArbitrateOptimisticOutcome {
            market_kind,
            ruling_outcome,
            refund_both_bonds,
        } => arbitrate_optimistic_outcome(
            program_id,
            accounts,
            market_kind,
            ruling_outcome,
            refund_both_bonds,
        ),
        OpenBetInstruction::ClaimOptimisticBond { market_kind } => {
            claim_optimistic_bond(program_id, accounts, market_kind)
        }
        OpenBetInstruction::CloseOptimisticState { market_kind } => {
            close_optimistic_state(program_id, accounts, market_kind)
        }
        OpenBetInstruction::CloseOptimisticTally {
            market_kind,
            ruling_outcome,
            refund_both_bonds,
        } => close_optimistic_tally(
            program_id,
            accounts,
            market_kind,
            ruling_outcome,
            refund_both_bonds,
        ),
        OpenBetInstruction::CloseBet => close_bet(program_id, accounts),
        OpenBetInstruction::ClosePool => close_pool(program_id, accounts),
        OpenBetInstruction::CreateOrder {
            order_seed,
            gate_signer,
            total_maker_stake,
            total_taker_stake,
            min_fill_amount,
            max_fill_per_user,
            fill_close_time,
            expiry,
            resolve_deadline,
            terms_hash,
            resolver,
        } => create_order(
            program_id,
            accounts,
            CreateOrderArgs {
                order_seed,
                gate_signer,
                total_maker_stake,
                total_taker_stake,
                min_fill_amount,
                max_fill_per_user,
                fill_close_time,
                expiry,
                resolve_deadline,
                terms_hash,
                resolver,
            },
        ),
        OpenBetInstruction::FillOrder {
            amount,
            expected_user_fill_before,
            gate_deadline,
            ed25519_ix_index,
        } => fill_order(
            program_id,
            accounts,
            amount,
            expected_user_fill_before,
            gate_deadline,
            ed25519_ix_index,
        ),
        OpenBetInstruction::CancelOrder => cancel_order(program_id, accounts),
        OpenBetInstruction::VoidUnmatchedOrder => void_unmatched_order(program_id, accounts),
        OpenBetInstruction::WithdrawUnmatchedOrder => {
            withdraw_unmatched_order(program_id, accounts)
        }
        OpenBetInstruction::ResolveOrder { outcome_or_flag } => {
            resolve_order(program_id, accounts, outcome_or_flag)
        }
        OpenBetInstruction::TriggerTimeoutVoidOrder => {
            trigger_timeout_void_order(program_id, accounts)
        }
        OpenBetInstruction::ClaimOrder => claim_order(program_id, accounts),
        OpenBetInstruction::CloseOrder => close_order(program_id, accounts),
        OpenBetInstruction::CloseOrderFill => close_order_fill(program_id, accounts),
    }
}

/// Arguments of `CreateBet` (grouped to keep stack frames small).
struct CreateBetArgs {
    bet_seed: u64,
    designated_taker: Pubkey,
    maker_stake: u64,
    taker_stake: u64,
    accept_deadline: i64,
    expiry: i64,
    resolve_deadline: i64,
    terms_hash: [u8; 32],
    resolver: ResolverSpec,
}

/// Arguments of `CreatePool` (grouped to keep stack frames small).
struct CreatePoolArgs {
    pool_seed: u64,
    gate_signer: Pubkey,
    betting_close_time: i64,
    expiry: i64,
    resolve_deadline: i64,
    num_outcomes: u8,
    max_stake_per_user: u64,
    terms_hash: [u8; 32],
    resolver: ResolverSpec,
}

/// Arguments of `CreateOrder` (grouped to keep stack frames small).
struct CreateOrderArgs {
    order_seed: u64,
    gate_signer: Pubkey,
    total_maker_stake: u64,
    total_taker_stake: u64,
    min_fill_amount: u64,
    max_fill_per_user: u64,
    fill_close_time: i64,
    expiry: i64,
    resolve_deadline: i64,
    terms_hash: [u8; 32],
    resolver: ResolverSpec,
}

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------

#[inline(never)]
fn account_at<'a, 'b>(
    accounts: &'a [AccountInfo<'b>],
    index: usize,
) -> Result<&'a AccountInfo<'b>, ProgramError> {
    accounts
        .get(index)
        .ok_or(ProgramError::NotEnoughAccountKeys)
}

fn require_signer(info: &AccountInfo) -> ProgramResult {
    if !info.is_signer {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    Ok(())
}

fn require_system_program(info: &AccountInfo) -> ProgramResult {
    if info.key != &system_program::ID {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    Ok(())
}

/// Validate a witness list: bounded length, non-default and unique pubkeys.
fn validate_witness_list(
    witnesses: &[Pubkey],
    max_len: usize,
    require_non_empty: bool,
) -> ProgramResult {
    if witnesses.is_empty() && require_non_empty {
        return Err(OpenBetSolanaError::InvalidWitnessList.into());
    }
    if witnesses.len() > max_len {
        return Err(OpenBetSolanaError::InvalidWitnessList.into());
    }
    for (i, witness) in witnesses.iter().enumerate() {
        if *witness == Pubkey::default() {
            return Err(OpenBetSolanaError::InvalidWitnessList.into());
        }
        for previous in &witnesses[..i] {
            if previous == witness {
                return Err(OpenBetSolanaError::InvalidWitnessList.into());
            }
        }
    }
    Ok(())
}

/// Validate multiset threshold `1..=witness_count`.
fn validate_threshold(threshold: u8, witness_count: usize) -> ProgramResult {
    if threshold == 0 || threshold as usize > witness_count {
        return Err(OpenBetSolanaError::InvalidThreshold.into());
    }
    Ok(())
}

/// Load and validate a frozen witness set for the given expected key/count/threshold.
fn load_checked_witness_set_fields(
    program_id: &Pubkey,
    set_info: &AccountInfo,
    expected_witness_set: &Pubkey,
    expected_witness_count: u8,
    threshold: u8,
) -> Result<Box<WitnessSetAccount>, ProgramError> {
    if set_info.key != expected_witness_set {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let set = WitnessSetAccount::try_from_account_box(set_info, program_id)?;
    if !set.frozen {
        return Err(OpenBetSolanaError::InvalidWitnessList.into());
    }
    let (expected, _) = derive_witness_set_pda(program_id, &set.creator, set.set_seed);
    if &expected != set_info.key {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    validate_witness_list(&set.witnesses, MAX_WITNESSES, true)?;
    if set.witnesses.len() != expected_witness_count as usize {
        return Err(OpenBetSolanaError::InvalidWitnessList.into());
    }
    validate_threshold(threshold, set.witnesses.len())?;
    Ok(set)
}

/// Load the frozen witness set referenced by a `MultisigSetConfig`.
fn load_checked_witness_set(
    program_id: &Pubkey,
    set_info: &AccountInfo,
    config: &MultisigSetConfig,
) -> Result<Box<WitnessSetAccount>, ProgramError> {
    load_checked_witness_set_fields(
        program_id,
        set_info,
        &config.witness_set,
        config.witness_count,
        config.threshold,
    )
}

/// Validate an `OptimisticConfig` at market creation, including the optional
/// frozen `WitnessSetAccount` preflight when using `OptimisticArbiterSpec::Set`.
fn validate_optimistic_config(
    program_id: &Pubkey,
    config: &OptimisticConfig,
    accounts: &[AccountInfo],
    optional_index: usize,
    expiry: i64,
    resolve_deadline: i64,
) -> ProgramResult {
    if config.bond_amount == 0 || config.bond_amount > u64::MAX / 2 {
        return Err(OpenBetSolanaError::InvalidOptimisticConfig.into());
    }
    if config.challenge_window < MIN_OPTIMISTIC_CHALLENGE_WINDOW
        || config.settlement_buffer < MIN_OPTIMISTIC_SETTLEMENT_BUFFER
    {
        return Err(OpenBetSolanaError::InvalidOptimisticConfig.into());
    }
    let challenge_window = i64::try_from(config.challenge_window)
        .map_err(|_| OpenBetSolanaError::InvalidOptimisticConfig)?;
    let settlement_buffer = i64::try_from(config.settlement_buffer)
        .map_err(|_| OpenBetSolanaError::InvalidOptimisticConfig)?;
    let min_resolve_deadline = expiry
        .checked_add(challenge_window)
        .and_then(|value| value.checked_add(settlement_buffer))
        .ok_or(OpenBetSolanaError::InvalidOptimisticConfig)?;
    if min_resolve_deadline > resolve_deadline {
        return Err(OpenBetSolanaError::InvalidOptimisticConfig.into());
    }
    match &config.arbiters {
        OptimisticArbiterSpec::Inline(arbiters) => {
            validate_witness_list(arbiters, MAX_INLINE_ARBITERS, true)?;
            validate_threshold(config.arbiter_threshold, arbiters.len())?;
        }
        OptimisticArbiterSpec::Set {
            witness_set,
            witness_count,
        } => {
            if *witness_count == 0 || *witness_count as usize > MAX_WITNESSES {
                return Err(OpenBetSolanaError::InvalidWitnessList.into());
            }
            let set_info = account_at(accounts, optional_index)?;
            load_checked_witness_set_fields(
                program_id,
                set_info,
                witness_set,
                *witness_count,
                config.arbiter_threshold,
            )?;
        }
    }
    Ok(())
}

/// Validate a `ResolverSpec` at market creation, including live Pyth preflight.
#[allow(clippy::too_many_arguments)]
fn preflight_resolver(
    program_id: &Pubkey,
    resolver: &ResolverSpec,
    accounts: &[AccountInfo],
    optional_index: usize,
    num_outcomes: u8,
    expiry: i64,
    resolve_deadline: i64,
    clock_unix_timestamp: i64,
) -> ProgramResult {
    match resolver {
        ResolverSpec::SocialMultisigInline(config) => {
            validate_witness_list(&config.witnesses, MAX_INLINE_WITNESSES, true)?;
            validate_threshold(config.threshold, config.witnesses.len())?;
        }
        ResolverSpec::SocialMultisigSet(config) => {
            let set_info = account_at(accounts, optional_index)?;
            load_checked_witness_set(program_id, set_info, config)?;
        }
        ResolverSpec::PythPrice(config) => {
            if num_outcomes != 2 {
                return Err(OpenBetSolanaError::UnsupportedOutcomeCount.into());
            }
            validate_touch_window_fits_deadline(config, expiry, resolve_deadline)?;
            let oracle_info = account_at(accounts, optional_index)?;
            validate_pyth_config_and_preflight(config, oracle_info, clock_unix_timestamp)?;
        }
        ResolverSpec::OptimisticBond(config) => {
            validate_optimistic_config(
                program_id,
                config,
                accounts,
                optional_index,
                expiry,
                resolve_deadline,
            )?;
        }
    }
    Ok(())
}

/// Read the Pyth `is_touch_claim` flag from `outcome_or_flag`.
fn is_touch_claim_flag(outcome_or_flag: u8) -> bool {
    outcome_or_flag != 0
}

/// Require `outcome_or_flag` to be a valid Core outcome (`0..=2`).
fn validate_core_outcome(outcome: u8) -> ProgramResult {
    if outcome > 2 {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }
    Ok(())
}

/// Locate the optional resolver proof account for `CreateOrder`, tolerating
/// builders that omit the unused rent sysvar slot.
fn optional_resolver_index(accounts: &[AccountInfo], rent_index: usize) -> usize {
    match accounts.get(rent_index) {
        Some(info) if info.key == &solana_program::sysvar::rent::ID => rent_index + 1,
        _ => rent_index,
    }
}

// ---------------------------------------------------------------------------
// Tag 0 — InitWitnessSet
// ---------------------------------------------------------------------------

#[inline(never)]
fn init_witness_set(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    set_seed: u64,
    initial_witnesses: Vec<Pubkey>,
) -> ProgramResult {
    let creator = account_at(accounts, 0)?;
    let witness_set_info = account_at(accounts, 1)?;
    let system_program_info = account_at(accounts, 2)?;
    require_signer(creator)?;
    require_system_program(system_program_info)?;
    validate_witness_list(&initial_witnesses, MAX_INLINE_WITNESSES, false)?;

    let (expected_pda, bump) = derive_witness_set_pda(program_id, creator.key, set_seed);
    if witness_set_info.key != &expected_pda {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let bump_bytes = [bump];
    let seeds: &[&[u8]] = &[
        WITNESS_SET_SEED,
        creator.key.as_ref(),
        &set_seed.to_le_bytes(),
        &bump_bytes,
    ];
    create_pda_account_safe(
        program_id,
        creator,
        witness_set_info,
        system_program_info,
        &expected_pda,
        WitnessSetAccount::LEN,
        program_id,
        seeds,
    )?;

    let witness_set = WitnessSetAccount {
        discriminator: WITNESS_SET_DISCRIMINATOR,
        bump,
        frozen: false,
        set_seed,
        creator: *creator.key,
        witnesses: initial_witnesses,
    };
    witness_set.save(witness_set_info)
}

// ---------------------------------------------------------------------------
// Tag 1 — AppendWitnesses
// ---------------------------------------------------------------------------

#[inline(never)]
fn append_witnesses(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    new_witnesses: Vec<Pubkey>,
) -> ProgramResult {
    let creator = account_at(accounts, 0)?;
    let witness_set_info = account_at(accounts, 1)?;
    require_signer(creator)?;
    let mut witness_set = WitnessSetAccount::try_from_account_box(witness_set_info, program_id)?;
    if witness_set.creator != *creator.key {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    if witness_set.frozen {
        return Err(OpenBetSolanaError::WitnessSetAlreadyFrozen.into());
    }
    let (expected_pda, _) =
        derive_witness_set_pda(program_id, &witness_set.creator, witness_set.set_seed);
    if &expected_pda != witness_set_info.key {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let total = witness_set
        .witnesses
        .len()
        .checked_add(new_witnesses.len())
        .ok_or(OpenBetSolanaError::InvalidWitnessList)?;
    if total > MAX_WITNESSES {
        return Err(OpenBetSolanaError::InvalidWitnessList.into());
    }
    for (i, witness) in new_witnesses.iter().enumerate() {
        if *witness == Pubkey::default() {
            return Err(OpenBetSolanaError::InvalidWitnessList.into());
        }
        if witness_set.witnesses.contains(witness) || new_witnesses[..i].contains(witness) {
            return Err(OpenBetSolanaError::InvalidWitnessList.into());
        }
    }
    witness_set.witnesses.extend(new_witnesses);
    witness_set.save(witness_set_info)
}

// ---------------------------------------------------------------------------
// Tag 2 — FreezeWitnessSet
// ---------------------------------------------------------------------------

#[inline(never)]
fn freeze_witness_set(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let creator = account_at(accounts, 0)?;
    let witness_set_info = account_at(accounts, 1)?;
    require_signer(creator)?;
    let mut witness_set = WitnessSetAccount::try_from_account_box(witness_set_info, program_id)?;
    if witness_set.creator != *creator.key {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    if witness_set.frozen {
        return Err(OpenBetSolanaError::WitnessSetAlreadyFrozen.into());
    }
    let (expected_pda, _) =
        derive_witness_set_pda(program_id, &witness_set.creator, witness_set.set_seed);
    if &expected_pda != witness_set_info.key {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    validate_witness_list(&witness_set.witnesses, MAX_WITNESSES, true)?;
    witness_set.frozen = true;
    witness_set.save(witness_set_info)
}

// ---------------------------------------------------------------------------
// Tag 3 — CreateBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn create_bet(program_id: &Pubkey, accounts: &[AccountInfo], args: CreateBetArgs) -> ProgramResult {
    let maker = account_at(accounts, 0)?;
    let bet_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let maker_token_account = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;
    let system_program_info = account_at(accounts, 7)?;
    let _rent_sysvar = account_at(accounts, 8)?;

    require_signer(maker)?;
    require_system_program(system_program_info)?;
    require_classic_token_program(token_program_info)?;

    if args.maker_stake == 0 || args.taker_stake == 0 {
        return Err(OpenBetSolanaError::ZeroAmount.into());
    }
    if args.maker_stake.checked_add(args.taker_stake).is_none() {
        return Err(OpenBetSolanaError::AmountOverflow.into());
    }
    if args.designated_taker == *maker.key {
        return Err(OpenBetSolanaError::SelfBetForbidden.into());
    }

    let clock = Clock::get()?;
    if !(clock.unix_timestamp < args.accept_deadline
        && args.accept_deadline < args.expiry
        && args.expiry < args.resolve_deadline)
    {
        return Err(OpenBetSolanaError::InvalidDeadlines.into());
    }

    let (expected_bet, bet_bump) = derive_bet_pda(program_id, maker.key, args.bet_seed);
    if bet_info.key != &expected_bet {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_bet_auth_pda(program_id, &expected_bet);
    if vault_auth_info.key != &expected_auth {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_bet_vault_pda(program_id, &expected_bet);
    if vault_info.key != &expected_vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    preflight_resolver(
        program_id,
        &args.resolver,
        accounts,
        9,
        2,
        args.expiry,
        args.resolve_deadline,
        clock.unix_timestamp,
    )?;

    // Create the BetAccount PDA.
    let bet_seed_bytes = args.bet_seed.to_le_bytes();
    let bet_bump_bytes = [bet_bump];
    let bet_seeds: &[&[u8]] = &[
        BET_SEED,
        maker.key.as_ref(),
        &bet_seed_bytes,
        &bet_bump_bytes,
    ];
    create_pda_account_safe(
        program_id,
        maker,
        bet_info,
        system_program_info,
        &expected_bet,
        BetAccount::LEN,
        program_id,
        bet_seeds,
    )?;

    // Create and initialize the SPL token vault PDA.
    let vault_bump_bytes = [vault_bump];
    let vault_seeds: &[&[u8]] = &[BET_VAULT_SEED, expected_bet.as_ref(), &vault_bump_bytes];
    initialize_vault_token_account(
        program_id,
        maker,
        vault_info,
        mint_info,
        token_program_info,
        system_program_info,
        &expected_vault,
        &expected_auth,
        vault_seeds,
    )?;

    // Exact deposit of the maker stake.
    deposit_exact_checked(
        token_program_info,
        mint_info,
        maker_token_account,
        vault_info,
        maker,
        &expected_auth,
        args.maker_stake,
    )?;

    let bet = BetAccount {
        discriminator: BET_DISCRIMINATOR,
        bump: bet_bump,
        auth_bump,
        vault_bump,
        status: BET_STATUS_OPEN,
        final_outcome: OUTCOME_VOID,
        maker_claimed: false,
        taker_claimed: false,
        bet_seed: args.bet_seed,
        created_slot: clock.slot,
        created_at: clock.unix_timestamp,
        maker: *maker.key,
        taker: args.designated_taker,
        mint: *mint_info.key,
        vault: expected_vault,
        maker_stake: args.maker_stake,
        taker_stake: args.taker_stake,
        accept_deadline: args.accept_deadline,
        locked_at: 0,
        expiry: args.expiry,
        resolve_deadline: args.resolve_deadline,
        terms_hash: args.terms_hash,
        maker_mutual_outcome: MUTUAL_NONE,
        maker_mutual_deadline: 0,
        taker_mutual_outcome: MUTUAL_NONE,
        taker_mutual_deadline: 0,
        resolver: args.resolver,
    };
    bet.save(bet_info)
}

/// Verify a bet PDA's derivation against its stored seeds.
fn verify_bet_pda(program_id: &Pubkey, bet_info: &AccountInfo, bet: &BetAccount) -> ProgramResult {
    let (expected, bump) = derive_bet_pda(program_id, &bet.maker, bet.bet_seed);
    if &expected != bet_info.key || bump != bet.bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 4 — CancelBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn cancel_bet(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let maker = account_at(accounts, 0)?;
    let bet_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let recipient_info = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;

    require_signer(maker)?;
    require_classic_token_program(token_program_info)?;
    let mut bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    if *maker.key != bet.maker {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    if bet.status != BET_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;
    let (expected_auth, auth_bump) = derive_bet_auth_pda(program_id, bet_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != bet.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_bet_vault_pda(program_id, bet_info.key);
    if vault_info.key != &expected_vault || vault_bump != bet.vault_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != bet.mint || *vault_info.key != bet.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    // Checks-effects-interactions: mark cancelled/claimed before the SPL CPI.
    let payout = bet.maker_stake;
    bet.status = BET_STATUS_CANCELLED;
    bet.maker_claimed = true;
    bet.save(bet_info)?;

    let auth_bump_bytes = [bet.auth_bump];
    let seeds: &[&[u8]] = &[BET_AUTH_SEED, bet_info.key.as_ref(), &auth_bump_bytes];
    payout_checked(
        token_program_info,
        mint_info,
        vault_info,
        vault_auth_info,
        recipient_info,
        &expected_auth,
        seeds,
        payout,
    )
}

// ---------------------------------------------------------------------------
// Tag 5 — AcceptBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn accept_bet(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let taker = account_at(accounts, 0)?;
    let bet_info = account_at(accounts, 1)?;
    let vault_info = account_at(accounts, 2)?;
    let mint_info = account_at(accounts, 3)?;
    let taker_token_account = account_at(accounts, 4)?;
    let token_program_info = account_at(accounts, 5)?;

    require_signer(taker)?;
    require_classic_token_program(token_program_info)?;
    let mut bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    if bet.status != BET_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp > bet.accept_deadline {
        return Err(OpenBetSolanaError::AcceptDeadlinePassed.into());
    }
    if *taker.key == bet.maker {
        return Err(OpenBetSolanaError::SelfBetForbidden.into());
    }
    if bet.taker != Pubkey::default() && bet.taker != *taker.key {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;
    let (expected_vault, vault_bump) = derive_bet_vault_pda(program_id, bet_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != bet.vault_bump
        || bet.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != bet.mint {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, _) = derive_bet_auth_pda(program_id, bet_info.key);

    deposit_exact_checked(
        token_program_info,
        mint_info,
        taker_token_account,
        vault_info,
        taker,
        &expected_auth,
        bet.taker_stake,
    )?;

    bet.taker = *taker.key;
    bet.locked_at = clock.unix_timestamp;
    bet.status = BET_STATUS_LOCKED;
    bet.save(bet_info)
}

// ---------------------------------------------------------------------------
// Tag 6 — RecordWitnessVotes
// ---------------------------------------------------------------------------

/// Witness configuration snapshot extracted from a market account.
struct WitnessConfigSnapshot {
    witnesses: Vec<Pubkey>,
    allow_early_resolve: bool,
    forbid_staked_witness: bool,
}

/// Market-specific staking context used for `forbid_staked_witness` checks.
enum WitnessStakeContext {
    Core { maker: Pubkey, taker: Pubkey },
    Pool,
    Order { maker: Pubkey },
}

fn extract_inline_witnesses(
    config: &MultisigInlineConfig,
) -> Result<WitnessConfigSnapshot, ProgramError> {
    validate_witness_list(&config.witnesses, MAX_INLINE_WITNESSES, true)?;
    validate_threshold(config.threshold, config.witnesses.len())?;
    Ok(WitnessConfigSnapshot {
        witnesses: config.witnesses.clone(),
        allow_early_resolve: config.allow_early_resolve,
        forbid_staked_witness: config.forbid_staked_witness,
    })
}

#[inline(never)]
fn record_witness_votes(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
    outcome: u8,
    ed25519_ix_index: Option<u8>,
) -> ProgramResult {
    let payer = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    let tally_info = account_at(accounts, 2)?;
    let system_program_info = account_at(accounts, 3)?;
    require_signer(payer)?;
    require_system_program(system_program_info)?;

    let clock = Clock::get()?;
    let mut cursor = 4usize;

    // 1. Load the market and derive its witness configuration + time gates.
    let (
        created_slot,
        num_outcomes,
        allow_early_resolve,
        expiry,
        resolve_deadline,
        snapshot,
        stake_ctx,
    ) = match market_kind {
        MARKET_KIND_CORE => {
            let bet = BetAccount::try_from_account_box(market_info, program_id)?;
            if bet.status != BET_STATUS_LOCKED {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
            if clock.unix_timestamp > bet.resolve_deadline {
                return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
            }
            verify_bet_pda(program_id, market_info, &bet)?;
            let snapshot = match &bet.resolver {
                ResolverSpec::SocialMultisigInline(config) => extract_inline_witnesses(config)?,
                ResolverSpec::SocialMultisigSet(config) => {
                    let set_info = account_at(accounts, cursor)?;
                    cursor += 1;
                    let set = load_checked_witness_set(program_id, set_info, config)?;
                    WitnessConfigSnapshot {
                        witnesses: set.witnesses.clone(),
                        allow_early_resolve: config.allow_early_resolve,
                        forbid_staked_witness: config.forbid_staked_witness,
                    }
                }
                ResolverSpec::PythPrice(_) | ResolverSpec::OptimisticBond(_) => {
                    return Err(ProgramError::InvalidInstructionData)
                }
            };
            (
                bet.created_slot,
                2u8,
                snapshot.allow_early_resolve,
                bet.expiry,
                bet.resolve_deadline,
                snapshot,
                WitnessStakeContext::Core {
                    maker: bet.maker,
                    taker: bet.taker,
                },
            )
        }
        MARKET_KIND_POOL => {
            let pool = PoolAccount::try_from_account_box(market_info, program_id)?;
            if pool.status != POOL_STATUS_OPEN {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
            if clock.unix_timestamp < pool.betting_close_time {
                return Err(OpenBetSolanaError::BettingNotClosed.into());
            }
            if clock.unix_timestamp > pool.resolve_deadline {
                return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
            }
            let (expected, bump) = derive_pool_pda(program_id, &pool.creator, pool.pool_seed);
            if &expected != market_info.key || bump != pool.bump {
                return Err(OpenBetSolanaError::InvalidPda.into());
            }
            let snapshot = match &pool.resolver {
                ResolverSpec::SocialMultisigInline(config) => extract_inline_witnesses(config)?,
                ResolverSpec::SocialMultisigSet(config) => {
                    let set_info = account_at(accounts, cursor)?;
                    cursor += 1;
                    let set = load_checked_witness_set(program_id, set_info, config)?;
                    WitnessConfigSnapshot {
                        witnesses: set.witnesses.clone(),
                        allow_early_resolve: config.allow_early_resolve,
                        forbid_staked_witness: config.forbid_staked_witness,
                    }
                }
                ResolverSpec::PythPrice(_) | ResolverSpec::OptimisticBond(_) => {
                    return Err(ProgramError::InvalidInstructionData)
                }
            };
            (
                pool.created_slot,
                pool.num_outcomes,
                snapshot.allow_early_resolve,
                pool.expiry,
                pool.resolve_deadline,
                snapshot,
                WitnessStakeContext::Pool,
            )
        }
        MARKET_KIND_ORDER => {
            let order = OrderAccount::try_from_account_box(market_info, program_id)?;
            if order.status != BET_STATUS_OPEN {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
            if clock.unix_timestamp < order.fill_close_time {
                return Err(OpenBetSolanaError::BettingNotClosed.into());
            }
            if clock.unix_timestamp > order.resolve_deadline {
                return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
            }
            verify_order_pda(program_id, market_info, &order)?;
            let snapshot = match &order.resolver {
                ResolverSpec::SocialMultisigInline(config) => extract_inline_witnesses(config)?,
                ResolverSpec::SocialMultisigSet(config) => {
                    let set_info = account_at(accounts, cursor)?;
                    cursor += 1;
                    let set = load_checked_witness_set(program_id, set_info, config)?;
                    WitnessConfigSnapshot {
                        witnesses: set.witnesses.clone(),
                        allow_early_resolve: config.allow_early_resolve,
                        forbid_staked_witness: config.forbid_staked_witness,
                    }
                }
                ResolverSpec::PythPrice(_) | ResolverSpec::OptimisticBond(_) => {
                    return Err(ProgramError::InvalidInstructionData)
                }
            };
            (
                order.created_slot,
                2u8,
                snapshot.allow_early_resolve,
                order.expiry,
                order.resolve_deadline,
                snapshot,
                WitnessStakeContext::Order { maker: order.maker },
            )
        }
        _ => return Err(ProgramError::InvalidInstructionData),
    };

    if outcome > num_outcomes {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }
    if !allow_early_resolve && clock.unix_timestamp < expiry {
        return Err(OpenBetSolanaError::EarlyResolveNotAllowed.into());
    }
    if clock.unix_timestamp > resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
    }

    // 2. Collect candidate witnesses: Ed25519 precompile signers first, then direct signers.
    let mut candidates: Vec<Pubkey> = Vec::new();
    if let Some(ix_index) = ed25519_ix_index {
        let instructions_sysvar = account_at(accounts, cursor)?;
        cursor += 1;
        let kind_str = match market_kind {
            MARKET_KIND_CORE => "core",
            MARKET_KIND_POOL => "pool",
            MARKET_KIND_ORDER => "order",
            _ => return Err(ProgramError::InvalidInstructionData),
        };
        let message = format_witness_vote_message(
            program_id,
            kind_str,
            market_info.key,
            created_slot,
            outcome,
        );
        let signers =
            extract_verified_ed25519_signers(instructions_sysvar, ix_index, message.as_bytes())?;
        candidates.extend(signers);
    }
    for info in accounts.iter().skip(cursor) {
        if info.is_signer {
            candidates.push(*info.key);
        }
    }

    // 3. Load (or peek) the tally and validate candidates against the witness list.
    let (expected_tally, tally_bump) = derive_tally_pda(program_id, market_info.key, outcome);
    if tally_info.key != &expected_tally {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let tally_exists = !(tally_info.data_is_empty() && tally_info.owner == &system_program::ID);
    let mut seen_mask: u32 = 0;
    if tally_exists {
        let tally = VoteTallyAccount::try_from_account_box(tally_info, program_id)?;
        if tally.market != *market_info.key
            || tally.market_kind != market_kind
            || tally.outcome != outcome
            || tally.bump != tally_bump
        {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        seen_mask = tally.seen_mask;
    }

    let inline = snapshot.witnesses;
    let mut new_mask_bits: u32 = 0;
    let mut new_witnesses: Vec<Pubkey> = Vec::new();
    let mut seen_in_call: u32 = 0;
    for candidate in &candidates {
        let index = inline
            .iter()
            .position(|w| w == candidate)
            .ok_or(OpenBetSolanaError::NotAWitness)?;
        let bit = 1u32 << index;
        if seen_in_call & bit != 0 {
            return Err(OpenBetSolanaError::DuplicateSigner.into());
        }
        seen_in_call |= bit;
        if seen_mask & bit != 0 {
            return Err(OpenBetSolanaError::DuplicateSigner.into());
        }
        new_mask_bits |= bit;
        new_witnesses.push(*candidate);
    }
    if new_mask_bits == 0 {
        return Err(OpenBetSolanaError::DuplicateSigner.into());
    }

    // 4. Anti-DoS `forbid_staked_witness`: only checked for witnesses newly counted in this call.
    if snapshot.forbid_staked_witness {
        match &stake_ctx {
            WitnessStakeContext::Core { maker, taker } => {
                for witness in &new_witnesses {
                    if *witness == *maker || *witness == *taker {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                }
            }
            WitnessStakeContext::Pool => {
                for witness in &new_witnesses {
                    let (position_pda, _) =
                        derive_position_pda(program_id, market_info.key, witness);
                    let proof = accounts
                        .iter()
                        .skip(cursor)
                        .find(|info| *info.key == position_pda && !info.is_signer)
                        .ok_or(OpenBetSolanaError::StakedWitnessForbidden)?;
                    if proof.owner == &system_program::ID && proof.data_is_empty() {
                        continue;
                    }
                    let position = PoolPositionAccount::try_from_account_box(proof, program_id)
                        .map_err(|_| {
                            ProgramError::from(OpenBetSolanaError::StakedWitnessForbidden)
                        })?;
                    if position.total_stake != 0
                        || position.pool != *market_info.key
                        || position.bettor != *witness
                    {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                }
            }
            WitnessStakeContext::Order { maker } => {
                for witness in &new_witnesses {
                    if *witness == *maker {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                    let (fill_pda, _) = derive_order_fill_pda(program_id, market_info.key, witness);
                    let proof = accounts
                        .iter()
                        .skip(cursor)
                        .find(|info| *info.key == fill_pda && !info.is_signer)
                        .ok_or(OpenBetSolanaError::StakedWitnessForbidden)?;
                    if proof.owner == &system_program::ID && proof.data_is_empty() {
                        continue;
                    }
                    let fill = OrderFillAccount::try_from_account_box(proof, program_id).map_err(
                        |_| ProgramError::from(OpenBetSolanaError::StakedWitnessForbidden),
                    )?;
                    if fill.taker_stake != 0
                        || fill.matched_maker_stake != 0
                        || fill.order != *market_info.key
                        || fill.filler != *witness
                    {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                }
            }
        }
    }

    // 5. Create the tally if needed and persist the updated mask.
    let new_seen_mask = seen_mask | new_mask_bits;
    if tally_exists {
        let mut tally = VoteTallyAccount::try_from_account_box(tally_info, program_id)?;
        tally.seen_mask = new_seen_mask;
        tally.save(tally_info)
    } else {
        let outcome_bytes = [outcome];
        let bump_bytes = [tally_bump];
        let seeds: &[&[u8]] = &[
            TALLY_SEED,
            market_info.key.as_ref(),
            &outcome_bytes,
            &bump_bytes,
        ];
        create_pda_account_safe(
            program_id,
            payer,
            tally_info,
            system_program_info,
            &expected_tally,
            VoteTallyAccount::LEN,
            program_id,
            seeds,
        )?;
        let tally = VoteTallyAccount {
            discriminator: VOTE_TALLY_DISCRIMINATOR,
            bump: tally_bump,
            market_kind,
            outcome,
            payer: *payer.key,
            market: *market_info.key,
            seen_mask: new_seen_mask,
        };
        tally.save(tally_info)
    }
}

// ---------------------------------------------------------------------------
// Tag 7 — ResolveBet
// ---------------------------------------------------------------------------

/// Verify a `VoteTallyAccount` proof for a market outcome and return the
/// threshold check result.
#[allow(clippy::too_many_arguments)]
fn verify_tally_proof(
    program_id: &Pubkey,
    market_info: &AccountInfo,
    proof_info: &AccountInfo,
    market_kind: u8,
    outcome: u8,
    threshold: u8,
) -> ProgramResult {
    let (expected_tally, bump) = derive_tally_pda(program_id, market_info.key, outcome);
    if proof_info.key != &expected_tally {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let tally = VoteTallyAccount::try_from_account_box(proof_info, program_id)?;
    if tally.market != *market_info.key
        || tally.market_kind != market_kind
        || tally.outcome != outcome
        || tally.bump != bump
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if tally.seen_mask.count_ones() < threshold as u32 {
        return Err(OpenBetSolanaError::InsufficientSignatures.into());
    }
    Ok(())
}

#[inline(never)]
fn resolve_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome_or_flag: u8,
) -> ProgramResult {
    let bet_info = account_at(accounts, 0)?;
    let proof_info = account_at(accounts, 1)?;
    let mut bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    if bet.status != BET_STATUS_LOCKED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp > bet.resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;

    let final_outcome = match &bet.resolver {
        ResolverSpec::SocialMultisigInline(config) => {
            validate_core_outcome(outcome_or_flag)?;
            verify_tally_proof(
                program_id,
                bet_info,
                proof_info,
                MARKET_KIND_CORE,
                outcome_or_flag,
                config.threshold,
            )?;
            outcome_or_flag
        }
        ResolverSpec::SocialMultisigSet(config) => {
            validate_core_outcome(outcome_or_flag)?;
            verify_tally_proof(
                program_id,
                bet_info,
                proof_info,
                MARKET_KIND_CORE,
                outcome_or_flag,
                config.threshold,
            )?;
            outcome_or_flag
        }
        ResolverSpec::PythPrice(config) => verify_pyth_resolution(
            config,
            proof_info,
            clock.unix_timestamp,
            bet.expiry,
            bet.locked_at,
            is_touch_claim_flag(outcome_or_flag),
        )?,
        ResolverSpec::OptimisticBond(config) => {
            let resolved = resolve_optimistic_outcome(
                program_id,
                bet_info,
                proof_info,
                MARKET_KIND_CORE,
                config,
                outcome_or_flag,
                clock.unix_timestamp,
            )?;
            validate_core_outcome(resolved)?;
            resolved
        }
    };

    bet.final_outcome = final_outcome;
    bet.status = BET_STATUS_RESOLVED;
    bet.save(bet_info)
}

// ---------------------------------------------------------------------------
// Tag 8 — ApproveMutualResolveBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn approve_mutual_resolve_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome: u8,
    deadline: i64,
) -> ProgramResult {
    let participant = account_at(accounts, 0)?;
    let bet_info = account_at(accounts, 1)?;
    require_signer(participant)?;
    let mut bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    // Mutual resolution remains available while Locked, even after resolve_deadline.
    if bet.status != BET_STATUS_LOCKED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    validate_core_outcome(outcome)?;
    let clock = Clock::get()?;
    if clock.unix_timestamp > deadline {
        return Err(OpenBetSolanaError::SignatureExpired.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;
    let now = clock.unix_timestamp;
    if *participant.key == bet.maker {
        bet.maker_mutual_outcome = outcome;
        bet.maker_mutual_deadline = deadline;
    } else if *participant.key == bet.taker && bet.taker != Pubkey::default() {
        bet.taker_mutual_outcome = outcome;
        bet.taker_mutual_deadline = deadline;
    } else {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }

    if bet.maker_mutual_outcome != MUTUAL_NONE
        && bet.maker_mutual_outcome == bet.taker_mutual_outcome
        && now <= bet.maker_mutual_deadline
        && now <= bet.taker_mutual_deadline
    {
        bet.final_outcome = bet.maker_mutual_outcome;
        bet.status = BET_STATUS_RESOLVED;
    }
    bet.save(bet_info)
}

// ---------------------------------------------------------------------------
// Tag 9 — MutualResolveBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn mutual_resolve_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome: u8,
    deadline: i64,
    ed25519_ix_index: u8,
) -> ProgramResult {
    let bet_info = account_at(accounts, 0)?;
    let instructions_sysvar = account_at(accounts, 1)?;
    let mut bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    if bet.status != BET_STATUS_LOCKED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    validate_core_outcome(outcome)?;
    let clock = Clock::get()?;
    if clock.unix_timestamp > deadline {
        return Err(OpenBetSolanaError::SignatureExpired.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;
    if bet.taker == Pubkey::default() {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }

    let message = format_mutual_resolve_message(
        program_id,
        bet_info.key,
        bet.created_slot,
        outcome,
        deadline,
    );
    let signers = extract_verified_ed25519_signers(
        instructions_sysvar,
        ed25519_ix_index,
        message.as_bytes(),
    )?;
    if !signers.contains(&bet.maker) || !signers.contains(&bet.taker) {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }

    bet.final_outcome = outcome;
    bet.status = BET_STATUS_RESOLVED;
    bet.save(bet_info)
}

// ---------------------------------------------------------------------------
// Tag 10 — TriggerTimeoutVoidBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn trigger_timeout_void_bet(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let bet_info = account_at(accounts, 0)?;
    let mut bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    if bet.status != BET_STATUS_LOCKED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp <= bet.resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlineNotReached.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;
    bet.final_outcome = OUTCOME_VOID;
    bet.status = BET_STATUS_RESOLVED;
    bet.save(bet_info)
}

// ---------------------------------------------------------------------------
// Tag 11 — ClaimBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn claim_bet(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let claimant = account_at(accounts, 0)?;
    let bet_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let recipient_info = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;

    require_signer(claimant)?;
    require_classic_token_program(token_program_info)?;
    let mut bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    if bet.status != BET_STATUS_RESOLVED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;
    if *mint_info.key != bet.mint || *vault_info.key != bet.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_bet_auth_pda(program_id, bet_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != bet.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    let total = bet
        .maker_stake
        .checked_add(bet.taker_stake)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    let is_maker = *claimant.key == bet.maker;
    let is_taker = *claimant.key == bet.taker && bet.taker != Pubkey::default();
    if !is_maker && !is_taker {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    if is_maker && bet.maker_claimed {
        return Err(OpenBetSolanaError::AlreadyClaimed.into());
    }
    if is_taker && bet.taker_claimed {
        return Err(OpenBetSolanaError::AlreadyClaimed.into());
    }

    let payout = match (bet.final_outcome, is_maker) {
        (OUTCOME_VOID, true) => bet.maker_stake,
        (OUTCOME_VOID, false) => bet.taker_stake,
        (1, true) => total,
        (1, false) => 0,
        (2, true) => 0,
        (2, false) => total,
        _ => return Err(OpenBetSolanaError::InvalidOutcome.into()),
    };
    if payout == 0 {
        return Err(OpenBetSolanaError::NothingToClaim.into());
    }

    // Checks-effects-interactions: mark claimed before the SPL CPI.
    if is_maker {
        bet.maker_claimed = true;
    } else {
        bet.taker_claimed = true;
    }
    bet.save(bet_info)?;

    let auth_bump_bytes = [bet.auth_bump];
    let seeds: &[&[u8]] = &[BET_AUTH_SEED, bet_info.key.as_ref(), &auth_bump_bytes];
    payout_checked(
        token_program_info,
        mint_info,
        vault_info,
        vault_auth_info,
        recipient_info,
        &expected_auth,
        seeds,
        payout,
    )
}

// ---------------------------------------------------------------------------
// Tag 12 — CreatePool
// ---------------------------------------------------------------------------

fn validate_pool_outcome_count(num_outcomes: u8) -> ProgramResult {
    if !(2..=MAX_POOL_OUTCOMES as u8).contains(&num_outcomes) {
        return Err(OpenBetSolanaError::InvalidNumOutcomes.into());
    }
    Ok(())
}

#[inline(never)]
fn create_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: CreatePoolArgs,
) -> ProgramResult {
    let creator = account_at(accounts, 0)?;
    let pool_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let token_program_info = account_at(accounts, 5)?;
    let system_program_info = account_at(accounts, 6)?;
    let _rent_sysvar = account_at(accounts, 7)?;

    require_signer(creator)?;
    require_system_program(system_program_info)?;
    require_classic_token_program(token_program_info)?;
    validate_pool_outcome_count(args.num_outcomes)?;

    let clock = Clock::get()?;
    if !(clock.unix_timestamp < args.betting_close_time
        && args.betting_close_time < args.expiry
        && args.expiry < args.resolve_deadline)
    {
        return Err(OpenBetSolanaError::InvalidDeadlines.into());
    }

    let (expected_pool, pool_bump) = derive_pool_pda(program_id, creator.key, args.pool_seed);
    if pool_info.key != &expected_pool {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_pool_auth_pda(program_id, &expected_pool);
    if vault_auth_info.key != &expected_auth {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_pool_vault_pda(program_id, &expected_pool);
    if vault_info.key != &expected_vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    preflight_resolver(
        program_id,
        &args.resolver,
        accounts,
        8,
        args.num_outcomes,
        args.expiry,
        args.resolve_deadline,
        clock.unix_timestamp,
    )?;

    let pool_seed_bytes = args.pool_seed.to_le_bytes();
    let pool_bump_bytes = [pool_bump];
    let pool_seeds: &[&[u8]] = &[
        POOL_SEED,
        creator.key.as_ref(),
        &pool_seed_bytes,
        &pool_bump_bytes,
    ];
    create_pda_account_safe(
        program_id,
        creator,
        pool_info,
        system_program_info,
        &expected_pool,
        PoolAccount::LEN,
        program_id,
        pool_seeds,
    )?;

    let vault_bump_bytes = [vault_bump];
    let vault_seeds: &[&[u8]] = &[POOL_VAULT_SEED, expected_pool.as_ref(), &vault_bump_bytes];
    initialize_vault_token_account(
        program_id,
        creator,
        vault_info,
        mint_info,
        token_program_info,
        system_program_info,
        &expected_vault,
        &expected_auth,
        vault_seeds,
    )?;

    let pool = PoolAccount {
        discriminator: POOL_DISCRIMINATOR,
        bump: pool_bump,
        auth_bump,
        vault_bump,
        status: POOL_STATUS_OPEN,
        num_outcomes: args.num_outcomes,
        active_outcomes_count: 0,
        final_outcome: OUTCOME_VOID,
        pool_seed: args.pool_seed,
        created_slot: clock.slot,
        created_at: clock.unix_timestamp,
        creator: *creator.key,
        mint: *mint_info.key,
        vault: expected_vault,
        gate_signer: args.gate_signer,
        betting_close_time: args.betting_close_time,
        expiry: args.expiry,
        resolve_deadline: args.resolve_deadline,
        max_stake_per_user: args.max_stake_per_user,
        total_pool: 0,
        outcome_pools: [0u64; MAX_POOL_OUTCOMES],
        terms_hash: args.terms_hash,
        resolver: args.resolver,
    };
    pool.save(pool_info)
}

/// Verify a pool PDA's derivation against its stored seeds.
fn verify_pool_pda(
    program_id: &Pubkey,
    pool_info: &AccountInfo,
    pool: &PoolAccount,
) -> ProgramResult {
    let (expected, bump) = derive_pool_pda(program_id, &pool.creator, pool.pool_seed);
    if &expected != pool_info.key || bump != pool.bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 13 — PlaceBet
// ---------------------------------------------------------------------------

/// Verify the optional `PoolInvite` gate for an invite-gated pool.
#[allow(clippy::too_many_arguments)]
fn verify_pool_gate(
    program_id: &Pubkey,
    pool_info: &AccountInfo,
    pool: &PoolAccount,
    bettor: &AccountInfo,
    accounts: &[AccountInfo],
    remaining_start: usize,
    gate_deadline: i64,
    ed25519_ix_index: Option<u8>,
    clock_unix_timestamp: i64,
) -> ProgramResult {
    if pool.gate_signer == Pubkey::default() {
        return Ok(());
    }
    let mut direct_signer = false;
    let mut sysvar_info: Option<&AccountInfo> = None;
    for info in accounts.iter().skip(remaining_start) {
        if *info.key == pool.gate_signer && info.is_signer {
            direct_signer = true;
        }
        if *info.key == INSTRUCTIONS_SYSVAR_ID {
            sysvar_info = Some(info);
        }
    }
    if direct_signer {
        return Ok(());
    }
    let ix_index = ed25519_ix_index.ok_or(OpenBetSolanaError::UnauthorizedCaller)?;
    let instructions_sysvar = sysvar_info.ok_or(OpenBetSolanaError::InvalidSignature)?;
    let message = format_pool_invite_message(
        program_id,
        pool_info.key,
        pool.created_slot,
        bettor.key,
        gate_deadline,
    );
    let signers =
        extract_verified_ed25519_signers(instructions_sysvar, ix_index, message.as_bytes())?;
    if !signers.contains(&pool.gate_signer) {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }
    if clock_unix_timestamp > gate_deadline {
        return Err(OpenBetSolanaError::SignatureExpired.into());
    }
    Ok(())
}

#[inline(never)]
fn place_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome_id: u8,
    amount: u64,
    expected_user_total_before: Option<u64>,
    gate_deadline: i64,
    ed25519_ix_index: Option<u8>,
) -> ProgramResult {
    let bettor = account_at(accounts, 0)?;
    let pool_info = account_at(accounts, 1)?;
    let position_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let bettor_token_account = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;
    let system_program_info = account_at(accounts, 7)?;

    require_signer(bettor)?;
    require_system_program(system_program_info)?;
    require_classic_token_program(token_program_info)?;

    let mut pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if pool.status != POOL_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp >= pool.betting_close_time {
        return Err(OpenBetSolanaError::BettingClosed.into());
    }
    if outcome_id == 0 || outcome_id > pool.num_outcomes {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }
    if amount == 0 {
        return Err(OpenBetSolanaError::ZeroAmount.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;
    if *mint_info.key != pool.mint || *vault_info.key != pool.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_pool_auth_pda(program_id, pool_info.key);
    if auth_bump != pool.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_position, position_bump) =
        derive_position_pda(program_id, pool_info.key, bettor.key);
    if position_info.key != &expected_position {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    // CAS idempotency guard against blockhash-retry double bets.
    let position_exists =
        !(position_info.data_is_empty() && position_info.owner == &system_program::ID);
    let current_total = if position_exists {
        let position = PoolPositionAccount::try_from_account_box(position_info, program_id)?;
        if position.pool != *pool_info.key
            || position.bettor != *bettor.key
            || position.bump != position_bump
        {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        position.total_stake
    } else {
        0
    };
    if let Some(expected) = expected_user_total_before {
        if expected != current_total {
            return Err(OpenBetSolanaError::CasStakeMismatch.into());
        }
    }
    let new_total = current_total
        .checked_add(amount)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    if pool.max_stake_per_user != 0 && new_total > pool.max_stake_per_user {
        return Err(OpenBetSolanaError::MaxStakeExceeded.into());
    }

    verify_pool_gate(
        program_id,
        pool_info,
        &pool,
        bettor,
        accounts,
        8,
        gate_deadline,
        ed25519_ix_index,
        clock.unix_timestamp,
    )?;

    deposit_exact_checked(
        token_program_info,
        mint_info,
        bettor_token_account,
        vault_info,
        bettor,
        &expected_auth,
        amount,
    )?;

    let outcome_index = (outcome_id - 1) as usize;
    if position_exists {
        let mut position = PoolPositionAccount::try_from_account_box(position_info, program_id)?;
        position.total_stake = new_total;
        position.outcome_stakes[outcome_index] = position.outcome_stakes[outcome_index]
            .checked_add(amount)
            .ok_or(OpenBetSolanaError::AmountOverflow)?;
        position.save(position_info)?;
    } else {
        let position_bump_bytes = [position_bump];
        let seeds: &[&[u8]] = &[
            POSITION_SEED,
            pool_info.key.as_ref(),
            bettor.key.as_ref(),
            &position_bump_bytes,
        ];
        create_pda_account_safe(
            program_id,
            bettor,
            position_info,
            system_program_info,
            &expected_position,
            PoolPositionAccount::LEN,
            program_id,
            seeds,
        )?;
        let mut outcome_stakes = [0u64; MAX_POOL_OUTCOMES];
        outcome_stakes[outcome_index] = amount;
        let position = PoolPositionAccount {
            discriminator: POOL_POSITION_DISCRIMINATOR,
            bump: position_bump,
            claimed: false,
            pool: *pool_info.key,
            bettor: *bettor.key,
            total_stake: amount,
            outcome_stakes,
        };
        position.save(position_info)?;
    }

    let previous_outcome_pool = pool.outcome_pools[outcome_index];
    pool.outcome_pools[outcome_index] = previous_outcome_pool
        .checked_add(amount)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    pool.total_pool = pool
        .total_pool
        .checked_add(amount)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    if previous_outcome_pool == 0 {
        pool.active_outcomes_count = pool
            .active_outcomes_count
            .checked_add(1)
            .ok_or(OpenBetSolanaError::AmountOverflow)?;
    }
    pool.save(pool_info)
}

// ---------------------------------------------------------------------------
// Tag 14 — VoidUnmatchedPool
// ---------------------------------------------------------------------------

#[inline(never)]
fn void_unmatched_pool(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let pool_info = account_at(accounts, 0)?;
    let mut pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if pool.status != POOL_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < pool.betting_close_time {
        return Err(OpenBetSolanaError::BettingNotClosed.into());
    }
    if pool.active_outcomes_count >= 2 {
        return Err(OpenBetSolanaError::PoolNotUnmatched.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;
    pool.final_outcome = OUTCOME_VOID;
    pool.status = POOL_STATUS_RESOLVED;
    pool.save(pool_info)
}

// ---------------------------------------------------------------------------
// Tag 15 — ResolvePool
// ---------------------------------------------------------------------------

#[inline(never)]
fn resolve_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome_or_flag: u8,
) -> ProgramResult {
    let pool_info = account_at(accounts, 0)?;
    let proof_info = account_at(accounts, 1)?;
    let mut pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if pool.status != POOL_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < pool.betting_close_time {
        return Err(OpenBetSolanaError::BettingNotClosed.into());
    }
    if clock.unix_timestamp > pool.resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;

    let raw_outcome = match &pool.resolver {
        ResolverSpec::SocialMultisigInline(config) => {
            if outcome_or_flag > pool.num_outcomes {
                return Err(OpenBetSolanaError::InvalidOutcome.into());
            }
            verify_tally_proof(
                program_id,
                pool_info,
                proof_info,
                MARKET_KIND_POOL,
                outcome_or_flag,
                config.threshold,
            )?;
            outcome_or_flag
        }
        ResolverSpec::SocialMultisigSet(config) => {
            if outcome_or_flag > pool.num_outcomes {
                return Err(OpenBetSolanaError::InvalidOutcome.into());
            }
            verify_tally_proof(
                program_id,
                pool_info,
                proof_info,
                MARKET_KIND_POOL,
                outcome_or_flag,
                config.threshold,
            )?;
            outcome_or_flag
        }
        ResolverSpec::PythPrice(config) => {
            if pool.num_outcomes != 2 {
                return Err(OpenBetSolanaError::UnsupportedOutcomeCount.into());
            }
            verify_pyth_resolution(
                config,
                proof_info,
                clock.unix_timestamp,
                pool.expiry,
                pool.betting_close_time,
                is_touch_claim_flag(outcome_or_flag),
            )?
        }
        ResolverSpec::OptimisticBond(config) => {
            let resolved = resolve_optimistic_outcome(
                program_id,
                pool_info,
                proof_info,
                MARKET_KIND_POOL,
                config,
                outcome_or_flag,
                clock.unix_timestamp,
            )?;
            if resolved > pool.num_outcomes {
                return Err(OpenBetSolanaError::InvalidOutcome.into());
            }
            resolved
        }
    };

    // Empty-winner auto-downgrade to VOID.
    let final_outcome = if raw_outcome != 0 && pool.outcome_pools[(raw_outcome - 1) as usize] == 0 {
        OUTCOME_VOID
    } else {
        raw_outcome
    };
    pool.final_outcome = final_outcome;
    pool.status = POOL_STATUS_RESOLVED;
    pool.save(pool_info)
}

// ---------------------------------------------------------------------------
// Tag 16 — TriggerTimeoutVoidPool
// ---------------------------------------------------------------------------

#[inline(never)]
fn trigger_timeout_void_pool(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let pool_info = account_at(accounts, 0)?;
    let mut pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if pool.status != POOL_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp <= pool.resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlineNotReached.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;
    pool.final_outcome = OUTCOME_VOID;
    pool.status = POOL_STATUS_RESOLVED;
    pool.save(pool_info)
}

// ---------------------------------------------------------------------------
// Tag 17 — ClaimPool
// ---------------------------------------------------------------------------

/// Floor-division pari-mutuel payout for a resolved pool position.
///
/// `VOID` refunds `total_stake`; non-`VOID` pools pay
/// `floor(win_stake * total_pool / win_pool)`, or `0` for losing positions.
fn compute_pool_payout(
    pool: &PoolAccount,
    position: &PoolPositionAccount,
) -> Result<u64, ProgramError> {
    if pool.final_outcome == OUTCOME_VOID {
        return Ok(position.total_stake);
    }
    if pool.final_outcome > pool.num_outcomes {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }
    let win_index = (pool.final_outcome - 1) as usize;
    let win_stake = position.outcome_stakes[win_index];
    if win_stake == 0 {
        return Ok(0);
    }
    let win_pool = pool.outcome_pools[win_index];
    if win_pool == 0 {
        return Ok(0);
    }
    let numerator = (win_stake as u128)
        .checked_mul(pool.total_pool as u128)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    let payout = numerator / (win_pool as u128);
    u64::try_from(payout).map_err(|_| OpenBetSolanaError::AmountOverflow.into())
}

#[inline(never)]
fn claim_pool(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let bettor = account_at(accounts, 0)?;
    let pool_info = account_at(accounts, 1)?;
    let position_info = account_at(accounts, 2)?;
    let vault_auth_info = account_at(accounts, 3)?;
    let vault_info = account_at(accounts, 4)?;
    let mint_info = account_at(accounts, 5)?;
    let recipient_info = account_at(accounts, 6)?;
    let token_program_info = account_at(accounts, 7)?;

    require_signer(bettor)?;
    require_classic_token_program(token_program_info)?;
    let pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if pool.status != POOL_STATUS_RESOLVED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;
    if *mint_info.key != pool.mint || *vault_info.key != pool.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_pool_auth_pda(program_id, pool_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != pool.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    let (expected_position, position_bump) =
        derive_position_pda(program_id, pool_info.key, bettor.key);
    if position_info.key != &expected_position {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let mut position = PoolPositionAccount::try_from_account_box(position_info, program_id)?;
    if position.pool != *pool_info.key
        || position.bettor != *bettor.key
        || position.bump != position_bump
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if position.claimed {
        return Err(OpenBetSolanaError::AlreadyClaimed.into());
    }

    let payout = compute_pool_payout(&pool, &position)?;
    if payout == 0 {
        return Err(OpenBetSolanaError::NothingToClaim.into());
    }

    // Track v1.2 claimed eligible stake so `ClosePool` can prove all winning
    // (or VOID) positions have claimed. v1.2 1023-byte pools require a writable
    // `pool_info` so no claimant can skip tail accounting and brick `ClosePool`;
    // legacy v1.1 1015-byte pools have no tail and still allow read-only claims.
    if pool_info.data_len() >= PoolAccount::LEN {
        if !pool_info.is_writable {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        let eligible_piece = if pool.final_outcome == OUTCOME_VOID {
            position.total_stake
        } else {
            position.outcome_stakes[usize::from(pool.final_outcome - 1)]
        };
        let current = PoolAccount::read_claimed_eligible_stake(pool_info)
            .ok_or(OpenBetSolanaError::InvalidPda)?;
        let next = current
            .checked_add(eligible_piece)
            .ok_or(OpenBetSolanaError::AmountOverflow)?;
        PoolAccount::write_claimed_eligible_stake(pool_info, next)?;
    }

    // Checks-effects-interactions: mark claimed before the SPL CPI.
    position.claimed = true;
    position.save(position_info)?;

    let auth_bump_bytes = [pool.auth_bump];
    let seeds: &[&[u8]] = &[POOL_AUTH_SEED, pool_info.key.as_ref(), &auth_bump_bytes];
    payout_checked(
        token_program_info,
        mint_info,
        vault_info,
        vault_auth_info,
        recipient_info,
        &expected_auth,
        seeds,
        payout,
    )
}

// ---------------------------------------------------------------------------
// Tag 18 — CloseClaimedPosition
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_claimed_position(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let bettor = account_at(accounts, 0)?;
    let pool_info = account_at(accounts, 1)?;
    let position_info = account_at(accounts, 2)?;
    let destination_info = account_at(accounts, 3)?;

    require_signer(bettor)?;
    let position = PoolPositionAccount::try_from_account_box(position_info, program_id)?;
    let (expected_position, _) = derive_position_pda(program_id, pool_info.key, bettor.key);
    if position_info.key != &expected_position
        || position.pool != *pool_info.key
        || position.bettor != *bettor.key
    {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    // Once the parent pool is tombstoned, all eligible winners have claimed
    // and every remaining position is losing/claimed: allow closing in any order.
    if is_tombstoned_market(pool_info, program_id, MARKET_KIND_POOL) {
        return close_pda_account(position_info, destination_info);
    }
    let pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if pool.status != POOL_STATUS_RESOLVED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;
    let payout = compute_pool_payout(&pool, &position)?;
    if !position.claimed && payout > 0 {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    close_pda_account(position_info, destination_info)
}

// ---------------------------------------------------------------------------
// Tag 19 — CloseVoteTally
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_vote_tally(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let payer = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    let tally_info = account_at(accounts, 2)?;
    let destination_info = account_at(accounts, 3)?;

    require_signer(payer)?;
    let tally = VoteTallyAccount::try_from_account_box(tally_info, program_id)?;
    if tally.market != *market_info.key {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_tally, _) = derive_tally_pda(program_id, market_info.key, tally.outcome);
    if tally_info.key != &expected_tally {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if tally.payer != *payer.key {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }

    // A tombstoned parent market is terminal and fully settled; the recorded
    // rent payer can close their tally in any order afterwards.
    if is_tombstoned_market(market_info, program_id, tally.market_kind) {
        return close_pda_account(tally_info, destination_info);
    }

    match tally.market_kind {
        MARKET_KIND_CORE => {
            let bet = BetAccount::try_from_account_box(market_info, program_id)?;
            verify_bet_pda(program_id, market_info, &bet)?;
            if bet.status != BET_STATUS_RESOLVED && bet.status != BET_STATUS_CANCELLED {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
        }
        MARKET_KIND_POOL => {
            let pool = PoolAccount::try_from_account_box(market_info, program_id)?;
            verify_pool_pda(program_id, market_info, &pool)?;
            if pool.status != POOL_STATUS_RESOLVED {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
        }
        MARKET_KIND_ORDER => {
            let order = OrderAccount::try_from_account_box(market_info, program_id)?;
            verify_order_pda(program_id, market_info, &order)?;
            if order.status != BET_STATUS_RESOLVED && order.status != BET_STATUS_CANCELLED {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
        }
        _ => return Err(OpenBetSolanaError::InvalidPda.into()),
    }

    close_pda_account(tally_info, destination_info)
}

// ---------------------------------------------------------------------------
// OptimisticBond resolver helpers & handlers (tags 20..=26)
// ---------------------------------------------------------------------------

/// Market snapshot used by the `OptimisticBond` instruction handlers.
enum OptimisticMarket {
    Core(Box<BetAccount>),
    Pool(Box<PoolAccount>),
    Order(Box<OrderAccount>),
}

impl OptimisticMarket {
    fn load(
        program_id: &Pubkey,
        market_info: &AccountInfo,
        market_kind: u8,
    ) -> Result<Self, ProgramError> {
        match market_kind {
            MARKET_KIND_CORE => {
                let bet = BetAccount::try_from_account_box(market_info, program_id)?;
                verify_bet_pda(program_id, market_info, &bet)?;
                Ok(Self::Core(bet))
            }
            MARKET_KIND_POOL => {
                let pool = PoolAccount::try_from_account_box(market_info, program_id)?;
                verify_pool_pda(program_id, market_info, &pool)?;
                Ok(Self::Pool(pool))
            }
            MARKET_KIND_ORDER => {
                let order = OrderAccount::try_from_account_box(market_info, program_id)?;
                verify_order_pda(program_id, market_info, &order)?;
                Ok(Self::Order(order))
            }
            _ => Err(ProgramError::InvalidInstructionData),
        }
    }

    fn optimistic_config(&self) -> Result<&OptimisticConfig, ProgramError> {
        let resolver = match self {
            Self::Core(bet) => &bet.resolver,
            Self::Pool(pool) => &pool.resolver,
            Self::Order(order) => &order.resolver,
        };
        match resolver {
            ResolverSpec::OptimisticBond(config) => Ok(config),
            _ => Err(ProgramError::InvalidInstructionData),
        }
    }

    fn mint(&self) -> Pubkey {
        match self {
            Self::Core(bet) => bet.mint,
            Self::Pool(pool) => pool.mint,
            Self::Order(order) => order.mint,
        }
    }

    fn created_slot(&self) -> u64 {
        match self {
            Self::Core(bet) => bet.created_slot,
            Self::Pool(pool) => pool.created_slot,
            Self::Order(order) => order.created_slot,
        }
    }

    fn expiry(&self) -> i64 {
        match self {
            Self::Core(bet) => bet.expiry,
            Self::Pool(pool) => pool.expiry,
            Self::Order(order) => order.expiry,
        }
    }

    fn resolve_deadline(&self) -> i64 {
        match self {
            Self::Core(bet) => bet.resolve_deadline,
            Self::Pool(pool) => pool.resolve_deadline,
            Self::Order(order) => order.resolve_deadline,
        }
    }

    fn num_outcomes(&self) -> u8 {
        match self {
            Self::Core(_) => 2,
            Self::Pool(pool) => pool.num_outcomes,
            Self::Order(_) => 2,
        }
    }

    fn market_unresolved(&self) -> bool {
        match self {
            Self::Core(bet) => bet.status == BET_STATUS_LOCKED,
            Self::Pool(pool) => pool.status == POOL_STATUS_OPEN,
            Self::Order(order) => order.status == BET_STATUS_OPEN,
        }
    }

    fn is_terminal(&self, now: i64) -> bool {
        match self {
            Self::Core(bet) => {
                bet.status == BET_STATUS_RESOLVED
                    || bet.status == BET_STATUS_CANCELLED
                    || now > bet.resolve_deadline
            }
            Self::Pool(pool) => pool.status == POOL_STATUS_RESOLVED || now > pool.resolve_deadline,
            Self::Order(order) => {
                order.status == BET_STATUS_RESOLVED
                    || order.status == BET_STATUS_CANCELLED
                    || now > order.resolve_deadline
            }
        }
    }
}

/// Derived optimistic PDAs for one market.
struct OptimisticPdas {
    state: Pubkey,
    state_bump: u8,
    auth: Pubkey,
    auth_bump: u8,
    vault: Pubkey,
    vault_bump: u8,
}

fn optimistic_pdas(program_id: &Pubkey, market_pda: &Pubkey) -> OptimisticPdas {
    let (state, state_bump) = derive_optimistic_state_pda(program_id, market_pda);
    let (auth, auth_bump) = derive_optimistic_auth_pda(program_id, market_pda);
    let (vault, vault_bump) = derive_optimistic_vault_pda(program_id, market_pda);
    OptimisticPdas {
        state,
        state_bump,
        auth,
        auth_bump,
        vault,
        vault_bump,
    }
}

fn verify_optimistic_state(
    program_id: &Pubkey,
    state_info: &AccountInfo,
    market_info: &AccountInfo,
    market_kind: u8,
) -> Result<Box<OptimisticStateAccount>, ProgramError> {
    let pdas = optimistic_pdas(program_id, market_info.key);
    if state_info.key != &pdas.state {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let state = OptimisticStateAccount::try_from_account_box(state_info, program_id)?;
    if state.market != *market_info.key
        || state.market_kind != market_kind
        || state.bump != pdas.state_bump
        || state.auth_bump != pdas.auth_bump
        || state.vault_bump != pdas.vault_bump
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    Ok(state)
}

fn optimistic_bond_entitlements(
    state: &OptimisticStateAccount,
    market_unresolved: bool,
    now: i64,
    resolve_deadline: i64,
) -> Result<(u64, u64), ProgramError> {
    let bond = state.bond_amount;
    match state.status {
        OPTIMISTIC_STATUS_PROPOSED => {
            if now > state.challenge_deadline || !market_unresolved {
                Ok((bond, 0))
            } else {
                Err(OpenBetSolanaError::ChallengeWindowActive.into())
            }
        }
        OPTIMISTIC_STATUS_CHALLENGED => {
            if now > resolve_deadline || !market_unresolved {
                Ok((bond, bond))
            } else {
                Err(OpenBetSolanaError::OptimisticNotFinalized.into())
            }
        }
        OPTIMISTIC_STATUS_ARBITRATED => {
            if state.refund_both_bonds {
                Ok((bond, bond))
            } else if state.final_outcome == state.proposed_outcome {
                let pot = bond
                    .checked_add(bond)
                    .ok_or(OpenBetSolanaError::AmountOverflow)?;
                Ok((pot, 0))
            } else {
                let pot = bond
                    .checked_add(bond)
                    .ok_or(OpenBetSolanaError::AmountOverflow)?;
                Ok((0, pot))
            }
        }
        _ => Err(OpenBetSolanaError::InvalidStatus.into()),
    }
}

fn load_optimistic_arbiters(
    program_id: &Pubkey,
    config: &OptimisticConfig,
    accounts: &[AccountInfo],
    cursor: &mut usize,
) -> Result<Vec<Pubkey>, ProgramError> {
    match &config.arbiters {
        OptimisticArbiterSpec::Inline(arbiters) => {
            validate_witness_list(arbiters, MAX_INLINE_ARBITERS, true)?;
            validate_threshold(config.arbiter_threshold, arbiters.len())?;
            Ok(arbiters.clone())
        }
        OptimisticArbiterSpec::Set {
            witness_set,
            witness_count,
        } => {
            let set_info = account_at(accounts, *cursor)?;
            *cursor += 1;
            let set = load_checked_witness_set_fields(
                program_id,
                set_info,
                witness_set,
                *witness_count,
                config.arbiter_threshold,
            )?;
            Ok(set.witnesses.clone())
        }
    }
}

/// Resolve the final outcome of an `OptimisticBond` market from its
/// `OptimisticStateAccount` proof, requiring `outcome_or_flag == resolved_outcome`.
#[allow(clippy::too_many_arguments)]
fn resolve_optimistic_outcome(
    program_id: &Pubkey,
    market_info: &AccountInfo,
    proof_info: &AccountInfo,
    market_kind: u8,
    config: &OptimisticConfig,
    outcome_or_flag: u8,
    now: i64,
) -> Result<u8, ProgramError> {
    let pdas = optimistic_pdas(program_id, market_info.key);
    if proof_info.key != &pdas.state {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if proof_info.data_is_empty() {
        return Err(OpenBetSolanaError::OptimisticNotFinalized.into());
    }
    let state = OptimisticStateAccount::try_from_account_box(proof_info, program_id)?;
    if state.market != *market_info.key
        || state.market_kind != market_kind
        || state.bump != pdas.state_bump
        || state.auth_bump != pdas.auth_bump
        || state.vault_bump != pdas.vault_bump
        || state.bond_amount != config.bond_amount
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let resolved_outcome = match state.status {
        OPTIMISTIC_STATUS_PROPOSED => {
            if now <= state.challenge_deadline {
                return Err(OpenBetSolanaError::ChallengeWindowActive.into());
            }
            state.proposed_outcome
        }
        OPTIMISTIC_STATUS_ARBITRATED => state.final_outcome,
        _ => return Err(OpenBetSolanaError::OptimisticNotFinalized.into()),
    };
    if outcome_or_flag != resolved_outcome {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }
    Ok(resolved_outcome)
}

// ---------------------------------------------------------------------------
// Tag 20 — ProposeOptimisticOutcome
// ---------------------------------------------------------------------------

#[inline(never)]
fn propose_optimistic_outcome(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
    outcome: u8,
) -> ProgramResult {
    let proposer = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    let state_info = account_at(accounts, 2)?;
    let auth_info = account_at(accounts, 3)?;
    let vault_info = account_at(accounts, 4)?;
    let mint_info = account_at(accounts, 5)?;
    let proposer_token_account = account_at(accounts, 6)?;
    let token_program_info = account_at(accounts, 7)?;
    let system_program_info = account_at(accounts, 8)?;
    let _rent_sysvar = account_at(accounts, 9)?;

    require_signer(proposer)?;
    require_system_program(system_program_info)?;
    require_classic_token_program(token_program_info)?;

    let clock = Clock::get()?;
    let market = OptimisticMarket::load(program_id, market_info, market_kind)?;
    let config = market.optimistic_config()?;

    match &market {
        OptimisticMarket::Core(bet) => {
            if bet.status != BET_STATUS_LOCKED {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
            if clock.unix_timestamp < bet.locked_at {
                return Err(OpenBetSolanaError::EarlyResolveNotAllowed.into());
            }
            if outcome > 2 {
                return Err(OpenBetSolanaError::InvalidOutcome.into());
            }
        }
        OptimisticMarket::Pool(pool) => {
            if pool.status != POOL_STATUS_OPEN {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
            if clock.unix_timestamp < pool.betting_close_time {
                return Err(OpenBetSolanaError::BettingNotClosed.into());
            }
            if pool.active_outcomes_count < 2 {
                return Err(OpenBetSolanaError::PoolNotUnmatched.into());
            }
            if outcome > pool.num_outcomes {
                return Err(OpenBetSolanaError::InvalidOutcome.into());
            }
        }
        OptimisticMarket::Order(order) => {
            if order.status != BET_STATUS_OPEN {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
            if clock.unix_timestamp < order.fill_close_time {
                return Err(OpenBetSolanaError::BettingNotClosed.into());
            }
            if order.filled_taker_stake == 0 {
                return Err(OpenBetSolanaError::OrderUnmatched.into());
            }
            if outcome > 2 {
                return Err(OpenBetSolanaError::InvalidOutcome.into());
            }
        }
    }

    if !config.allow_early_propose && clock.unix_timestamp < market.expiry() {
        return Err(OpenBetSolanaError::EarlyResolveNotAllowed.into());
    }
    let challenge_window = i64::try_from(config.challenge_window)
        .map_err(|_| OpenBetSolanaError::InvalidOptimisticConfig)?;
    let settlement_buffer = i64::try_from(config.settlement_buffer)
        .map_err(|_| OpenBetSolanaError::InvalidOptimisticConfig)?;
    let challenge_deadline = clock
        .unix_timestamp
        .checked_add(challenge_window)
        .ok_or(OpenBetSolanaError::ProposalWindowClosed)?;
    let settlement_deadline = challenge_deadline
        .checked_add(settlement_buffer)
        .ok_or(OpenBetSolanaError::ProposalWindowClosed)?;
    if settlement_deadline > market.resolve_deadline() {
        return Err(OpenBetSolanaError::ProposalWindowClosed.into());
    }

    let pdas = optimistic_pdas(program_id, market_info.key);
    if auth_info.key != &pdas.auth || vault_info.key != &pdas.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != market.mint() {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if state_info.key != &pdas.state {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if state_info.owner == program_id || !state_info.data_is_empty() {
        return Err(OpenBetSolanaError::ProposalAlreadyExists.into());
    }
    if state_info.owner != &system_program::ID {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    let state_bump_bytes = [pdas.state_bump];
    let state_seeds: &[&[u8]] = &[OPTIMISTIC_SEED, market_info.key.as_ref(), &state_bump_bytes];
    create_pda_account_safe(
        program_id,
        proposer,
        state_info,
        system_program_info,
        &pdas.state,
        OptimisticStateAccount::LEN,
        program_id,
        state_seeds,
    )?;

    let vault_bump_bytes = [pdas.vault_bump];
    let vault_seeds: &[&[u8]] = &[
        OPTIMISTIC_VAULT_SEED,
        market_info.key.as_ref(),
        &vault_bump_bytes,
    ];
    initialize_vault_token_account(
        program_id,
        proposer,
        vault_info,
        mint_info,
        token_program_info,
        system_program_info,
        &pdas.vault,
        &pdas.auth,
        vault_seeds,
    )?;

    deposit_exact_checked(
        token_program_info,
        mint_info,
        proposer_token_account,
        vault_info,
        proposer,
        &pdas.auth,
        config.bond_amount,
    )?;

    let state = OptimisticStateAccount {
        discriminator: OPTIMISTIC_STATE_DISCRIMINATOR,
        bump: pdas.state_bump,
        auth_bump: pdas.auth_bump,
        vault_bump: pdas.vault_bump,
        market_kind,
        status: OPTIMISTIC_STATUS_PROPOSED,
        proposed_outcome: outcome,
        final_outcome: OUTCOME_VOID,
        refund_both_bonds: false,
        proposer_claimed: false,
        challenger_claimed: false,
        reserved: 0,
        market: *market_info.key,
        proposer: *proposer.key,
        challenger: Pubkey::default(),
        bond_amount: config.bond_amount,
        proposed_at: clock.unix_timestamp,
        challenge_deadline,
    };
    state.save(state_info)
}

// ---------------------------------------------------------------------------
// Tag 21 — ChallengeOptimisticOutcome
// ---------------------------------------------------------------------------

#[inline(never)]
fn challenge_optimistic_outcome(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
) -> ProgramResult {
    let challenger = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    let state_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let challenger_token_account = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;

    require_signer(challenger)?;
    require_classic_token_program(token_program_info)?;
    let clock = Clock::get()?;
    let market = OptimisticMarket::load(program_id, market_info, market_kind)?;
    market.optimistic_config()?;
    if !market.market_unresolved() {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let mut state = verify_optimistic_state(program_id, state_info, market_info, market_kind)?;
    if state.status != OPTIMISTIC_STATUS_PROPOSED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    if clock.unix_timestamp > state.challenge_deadline {
        return Err(OpenBetSolanaError::ChallengeWindowActive.into());
    }
    if *challenger.key == state.proposer {
        return Err(OpenBetSolanaError::SelfChallengeForbidden.into());
    }
    let pdas = optimistic_pdas(program_id, market_info.key);
    if vault_info.key != &pdas.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != market.mint() {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    deposit_exact_checked(
        token_program_info,
        mint_info,
        challenger_token_account,
        vault_info,
        challenger,
        &pdas.auth,
        state.bond_amount,
    )?;

    state.status = OPTIMISTIC_STATUS_CHALLENGED;
    state.challenger = *challenger.key;
    state.save(state_info)
}

// ---------------------------------------------------------------------------
// Tag 22 — RecordArbitrateVotes
// ---------------------------------------------------------------------------

#[inline(never)]
fn record_arbitrate_votes(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
    ed25519_ix_index: Option<u8>,
) -> ProgramResult {
    let payer = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    let state_info = account_at(accounts, 2)?;
    let tally_info = account_at(accounts, 3)?;
    let system_program_info = account_at(accounts, 4)?;
    require_signer(payer)?;
    require_system_program(system_program_info)?;

    let clock = Clock::get()?;
    let market = OptimisticMarket::load(program_id, market_info, market_kind)?;
    let config = market.optimistic_config()?;
    let created_slot = market.created_slot();
    let resolve_deadline = market.resolve_deadline();
    let num_outcomes = market.num_outcomes();
    if !market.market_unresolved() {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let state = verify_optimistic_state(program_id, state_info, market_info, market_kind)?;
    if state.status != OPTIMISTIC_STATUS_CHALLENGED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    if clock.unix_timestamp > resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
    }
    if ruling_outcome > num_outcomes {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }

    let forbid_staked_arbiter = config.forbid_staked_arbiter;
    let mut cursor = 5usize;
    let arbiters = load_optimistic_arbiters(program_id, config, accounts, &mut cursor)?;

    let mut candidates: Vec<Pubkey> = Vec::new();
    if let Some(ix_index) = ed25519_ix_index {
        let instructions_sysvar = account_at(accounts, cursor)?;
        cursor += 1;
        let message = format_arbitrate_vote_message(
            program_id,
            market_kind,
            market_info.key,
            created_slot,
            ruling_outcome,
            refund_both_bonds,
        )?;
        let signers =
            extract_verified_ed25519_signers(instructions_sysvar, ix_index, message.as_bytes())?;
        candidates.extend(signers);
    }
    for info in accounts.iter().skip(cursor) {
        if info.is_signer {
            candidates.push(*info.key);
        }
    }

    let (expected_tally, tally_bump) = derive_optimistic_tally_pda(
        program_id,
        market_info.key,
        ruling_outcome,
        refund_both_bonds,
    );
    if tally_info.key != &expected_tally {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let tally_exists = !(tally_info.data_is_empty() && tally_info.owner == &system_program::ID);
    let mut seen_mask: u32 = 0;
    if tally_exists {
        let tally = OptimisticTallyAccount::try_from_account_box(tally_info, program_id)?;
        if tally.market != *market_info.key
            || tally.market_kind != market_kind
            || tally.ruling_outcome != ruling_outcome
            || tally.refund_both_bonds != refund_both_bonds
            || tally.bump != tally_bump
        {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        seen_mask = tally.seen_mask;
    }

    let mut new_mask_bits: u32 = 0;
    let mut new_arbiters: Vec<Pubkey> = Vec::new();
    let mut seen_in_call: u32 = 0;
    for candidate in &candidates {
        let index = arbiters
            .iter()
            .position(|a| a == candidate)
            .ok_or(OpenBetSolanaError::NotAWitness)?;
        let bit = 1u32 << index;
        if seen_in_call & bit != 0 {
            return Err(OpenBetSolanaError::DuplicateSigner.into());
        }
        seen_in_call |= bit;
        if seen_mask & bit != 0 {
            return Err(OpenBetSolanaError::DuplicateSigner.into());
        }
        new_mask_bits |= bit;
        new_arbiters.push(*candidate);
    }
    if new_mask_bits == 0 {
        return Err(OpenBetSolanaError::DuplicateSigner.into());
    }

    if forbid_staked_arbiter {
        match &market {
            OptimisticMarket::Core(bet) => {
                for arbiter in &new_arbiters {
                    if *arbiter == bet.maker || *arbiter == bet.taker {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                }
            }
            OptimisticMarket::Pool(_) => {
                for arbiter in &new_arbiters {
                    let (position_pda, _) =
                        derive_position_pda(program_id, market_info.key, arbiter);
                    let proof = accounts
                        .iter()
                        .skip(cursor)
                        .find(|info| *info.key == position_pda && !info.is_signer)
                        .ok_or(OpenBetSolanaError::StakedWitnessForbidden)?;
                    if proof.owner == &system_program::ID && proof.data_is_empty() {
                        continue;
                    }
                    let position = PoolPositionAccount::try_from_account_box(proof, program_id)
                        .map_err(|_| {
                            ProgramError::from(OpenBetSolanaError::StakedWitnessForbidden)
                        })?;
                    if position.total_stake != 0
                        || position.pool != *market_info.key
                        || position.bettor != *arbiter
                    {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                }
            }
            OptimisticMarket::Order(order) => {
                for arbiter in &new_arbiters {
                    if *arbiter == order.maker {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                    let (fill_pda, _) = derive_order_fill_pda(program_id, market_info.key, arbiter);
                    let proof = accounts
                        .iter()
                        .skip(cursor)
                        .find(|info| *info.key == fill_pda && !info.is_signer)
                        .ok_or(OpenBetSolanaError::StakedWitnessForbidden)?;
                    if proof.owner == &system_program::ID && proof.data_is_empty() {
                        continue;
                    }
                    let fill = OrderFillAccount::try_from_account_box(proof, program_id).map_err(
                        |_| ProgramError::from(OpenBetSolanaError::StakedWitnessForbidden),
                    )?;
                    if fill.taker_stake != 0
                        || fill.matched_maker_stake != 0
                        || fill.order != *market_info.key
                        || fill.filler != *arbiter
                    {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                }
            }
        }
    }

    let new_seen_mask = seen_mask | new_mask_bits;
    if tally_exists {
        let mut tally = OptimisticTallyAccount::try_from_account_box(tally_info, program_id)?;
        tally.seen_mask = new_seen_mask;
        tally.save(tally_info)
    } else {
        let suffix = [ruling_outcome, u8::from(refund_both_bonds)];
        let bump_bytes = [tally_bump];
        let seeds: &[&[u8]] = &[
            OPTIMISTIC_TALLY_SEED,
            market_info.key.as_ref(),
            &suffix,
            &bump_bytes,
        ];
        create_pda_account_safe(
            program_id,
            payer,
            tally_info,
            system_program_info,
            &expected_tally,
            OptimisticTallyAccount::LEN,
            program_id,
            seeds,
        )?;
        let tally = OptimisticTallyAccount {
            discriminator: OPTIMISTIC_TALLY_DISCRIMINATOR,
            bump: tally_bump,
            market_kind,
            ruling_outcome,
            refund_both_bonds,
            payer: *payer.key,
            market: *market_info.key,
            seen_mask: new_seen_mask,
        };
        tally.save(tally_info)
    }
}

// ---------------------------------------------------------------------------
// Tag 23 — ArbitrateOptimisticOutcome
// ---------------------------------------------------------------------------

#[inline(never)]
fn arbitrate_optimistic_outcome(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> ProgramResult {
    let market_info = account_at(accounts, 0)?;
    let state_info = account_at(accounts, 1)?;
    let tally_info = account_at(accounts, 2)?;

    let clock = Clock::get()?;
    let market = OptimisticMarket::load(program_id, market_info, market_kind)?;
    let config = market.optimistic_config()?;
    if !market.market_unresolved() {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let mut state = verify_optimistic_state(program_id, state_info, market_info, market_kind)?;
    if state.status != OPTIMISTIC_STATUS_CHALLENGED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    if clock.unix_timestamp > market.resolve_deadline() {
        return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
    }
    if ruling_outcome > market.num_outcomes() {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }

    let (expected_tally, tally_bump) = derive_optimistic_tally_pda(
        program_id,
        market_info.key,
        ruling_outcome,
        refund_both_bonds,
    );
    if tally_info.key != &expected_tally {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let tally = OptimisticTallyAccount::try_from_account_box(tally_info, program_id)?;
    if tally.bump != tally_bump
        || tally.market != *market_info.key
        || tally.market_kind != market_kind
        || tally.ruling_outcome != ruling_outcome
        || tally.refund_both_bonds != refund_both_bonds
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if tally.seen_mask.count_ones() < u32::from(config.arbiter_threshold) {
        return Err(OpenBetSolanaError::InsufficientSignatures.into());
    }

    state.status = OPTIMISTIC_STATUS_ARBITRATED;
    state.final_outcome = ruling_outcome;
    state.refund_both_bonds = refund_both_bonds;
    state.save(state_info)
}

// ---------------------------------------------------------------------------
// Tag 24 — ClaimOptimisticBond
// ---------------------------------------------------------------------------

#[inline(never)]
fn claim_optimistic_bond(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
) -> ProgramResult {
    let claimant = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    let state_info = account_at(accounts, 2)?;
    let auth_info = account_at(accounts, 3)?;
    let vault_info = account_at(accounts, 4)?;
    let mint_info = account_at(accounts, 5)?;
    let recipient_info = account_at(accounts, 6)?;
    let token_program_info = account_at(accounts, 7)?;

    require_signer(claimant)?;
    require_classic_token_program(token_program_info)?;
    let clock = Clock::get()?;
    let market = OptimisticMarket::load(program_id, market_info, market_kind)?;
    market.optimistic_config()?;
    let mut state = verify_optimistic_state(program_id, state_info, market_info, market_kind)?;
    let pdas = optimistic_pdas(program_id, market_info.key);
    if auth_info.key != &pdas.auth || vault_info.key != &pdas.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != market.mint() {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    let (proposer_entitlement, challenger_entitlement) = optimistic_bond_entitlements(
        &state,
        market.market_unresolved(),
        clock.unix_timestamp,
        market.resolve_deadline(),
    )?;
    let payout = if *claimant.key == state.proposer {
        if proposer_entitlement == 0 {
            return Err(OpenBetSolanaError::NothingToClaim.into());
        }
        if state.proposer_claimed {
            return Err(OpenBetSolanaError::AlreadyClaimed.into());
        }
        state.proposer_claimed = true;
        proposer_entitlement
    } else if state.challenger != Pubkey::default() && *claimant.key == state.challenger {
        if challenger_entitlement == 0 {
            return Err(OpenBetSolanaError::NothingToClaim.into());
        }
        if state.challenger_claimed {
            return Err(OpenBetSolanaError::AlreadyClaimed.into());
        }
        state.challenger_claimed = true;
        challenger_entitlement
    } else {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    };

    // Checks-effects-interactions: persist claimed flag before the SPL payout.
    state.save(state_info)?;
    let auth_bump_bytes = [state.auth_bump];
    let seeds: &[&[u8]] = &[
        OPTIMISTIC_AUTH_SEED,
        market_info.key.as_ref(),
        &auth_bump_bytes,
    ];
    payout_checked(
        token_program_info,
        mint_info,
        vault_info,
        auth_info,
        recipient_info,
        &pdas.auth,
        seeds,
        payout,
    )
}

// ---------------------------------------------------------------------------
// Tag 25 — CloseOptimisticState
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_optimistic_state(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
) -> ProgramResult {
    let caller = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    let state_info = account_at(accounts, 2)?;
    let auth_info = account_at(accounts, 3)?;
    let vault_info = account_at(accounts, 4)?;
    let mint_info = account_at(accounts, 5)?;
    let dust_recipient_info = account_at(accounts, 6)?;
    let destination_info = account_at(accounts, 7)?;
    let token_program_info = account_at(accounts, 8)?;

    require_signer(caller)?;
    require_classic_token_program(token_program_info)?;
    let clock = Clock::get()?;
    let market = OptimisticMarket::load(program_id, market_info, market_kind)?;
    market.optimistic_config()?;
    let state = verify_optimistic_state(program_id, state_info, market_info, market_kind)?;
    // The proposer may choose any destination; any other caller (maker,
    // creator, or keeper) must route the reclaimed rents back to the proposer.
    if *caller.key != state.proposer && *destination_info.key != state.proposer {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    let pdas = optimistic_pdas(program_id, market_info.key);
    if auth_info.key != &pdas.auth || vault_info.key != &pdas.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != market.mint() {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if !market.is_terminal(clock.unix_timestamp) {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }

    let (proposer_entitlement, challenger_entitlement) = optimistic_bond_entitlements(
        &state,
        market.market_unresolved(),
        clock.unix_timestamp,
        market.resolve_deadline(),
    )?;
    if proposer_entitlement > 0 && !state.proposer_claimed {
        return Err(OpenBetSolanaError::OptimisticBondsUnclaimed.into());
    }
    if challenger_entitlement > 0 && !state.challenger_claimed {
        return Err(OpenBetSolanaError::OptimisticBondsUnclaimed.into());
    }

    if destination_info.key == vault_info.key || destination_info.key == state_info.key {
        return Err(ProgramError::InvalidArgument);
    }
    if dust_recipient_info.key == vault_info.key {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let _dust_recipient = parse_classic_token_account(dust_recipient_info, mint_info.key)?;
    let vault = parse_classic_vault(vault_info, mint_info.key, &pdas.auth)?;
    let auth_bump_bytes = [state.auth_bump];
    let seeds: &[&[u8]] = &[
        OPTIMISTIC_AUTH_SEED,
        market_info.key.as_ref(),
        &auth_bump_bytes,
    ];

    // Sweep any residual balance (e.g. unsolicited 1-unit SPL dust) before closing.
    if vault.amount > 0 {
        payout_checked(
            token_program_info,
            mint_info,
            vault_info,
            auth_info,
            dust_recipient_info,
            &pdas.auth,
            seeds,
            vault.amount,
        )?;
    }
    close_vault_token_account(
        token_program_info,
        vault_info,
        destination_info,
        auth_info,
        &pdas.auth,
        seeds,
    )?;
    close_pda_account(state_info, destination_info)
}

// ---------------------------------------------------------------------------
// Tag 26 — CloseOptimisticTally
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_optimistic_tally(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> ProgramResult {
    let payer = account_at(accounts, 0)?;
    let market_info = account_at(accounts, 1)?;
    require_signer(payer)?;
    let clock = Clock::get()?;
    let tombstoned = is_tombstoned_market(market_info, program_id, market_kind);
    let loaded_market = if tombstoned {
        None
    } else {
        let market = OptimisticMarket::load(program_id, market_info, market_kind)?;
        market.optimistic_config()?;
        Some(market)
    };

    let (expected_tally, tally_bump) = derive_optimistic_tally_pda(
        program_id,
        market_info.key,
        ruling_outcome,
        refund_both_bonds,
    );
    let pdas = optimistic_pdas(program_id, market_info.key);
    let second = account_at(accounts, 2)?;
    let (state_info, tally_info, destination_info) = if second.key == &pdas.state {
        (
            Some(second),
            account_at(accounts, 3)?,
            account_at(accounts, 4)?,
        )
    } else if second.key == &expected_tally {
        (None, second, account_at(accounts, 3)?)
    } else {
        return Err(OpenBetSolanaError::InvalidPda.into());
    };
    if tally_info.key != &expected_tally {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let tally = OptimisticTallyAccount::try_from_account_box(tally_info, program_id)?;
    if tally.bump != tally_bump
        || tally.market != *market_info.key
        || tally.market_kind != market_kind
        || tally.ruling_outcome != ruling_outcome
        || tally.refund_both_bonds != refund_both_bonds
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if tally.payer != *payer.key {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }

    let mut state_arbitrated = false;
    let mut state_closed = false;
    if let Some(info) = state_info {
        if info.owner == &system_program::ID && info.data_is_empty() {
            state_closed = true;
        } else if info.owner == program_id {
            let state = OptimisticStateAccount::try_from_account_box(info, program_id)?;
            if state.market != *market_info.key
                || state.market_kind != market_kind
                || state.bump != pdas.state_bump
                || state.auth_bump != pdas.auth_bump
                || state.vault_bump != pdas.vault_bump
            {
                return Err(OpenBetSolanaError::InvalidPda.into());
            }
            state_arbitrated = state.status == OPTIMISTIC_STATUS_ARBITRATED;
        } else {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
    }

    // A tombstoned parent market is terminal and fully settled; the recorded
    // rent payer can close their tally in any order afterwards.
    if tombstoned {
        return close_pda_account(tally_info, destination_info);
    }
    let market = loaded_market.ok_or(OpenBetSolanaError::InvalidPda)?;
    let market_terminal = match &market {
        OptimisticMarket::Core(bet) => {
            bet.status == BET_STATUS_RESOLVED || bet.status == BET_STATUS_CANCELLED
        }
        OptimisticMarket::Pool(pool) => pool.status == POOL_STATUS_RESOLVED,
        OptimisticMarket::Order(order) => {
            order.status == BET_STATUS_RESOLVED || order.status == BET_STATUS_CANCELLED
        }
    };
    if !(market_terminal
        || clock.unix_timestamp > market.resolve_deadline()
        || state_arbitrated
        || state_closed)
    {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }

    close_pda_account(tally_info, destination_info)
}

// ---------------------------------------------------------------------------
// v1.2 tombstone closure, partial-fill order lifecycle (tags 27..=38)
// ---------------------------------------------------------------------------

/// Verify an order PDA's derivation against its stored seeds.
fn verify_order_pda(
    program_id: &Pubkey,
    order_info: &AccountInfo,
    order: &OrderAccount,
) -> ProgramResult {
    let (expected, bump) = derive_order_pda(program_id, &order.maker, order.order_seed);
    if &expected != order_info.key || bump != order.bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    Ok(())
}

/// Compute `(unmatched_remaining, maker_payout)` for a resolved order.
fn compute_order_maker_payout(order: &OrderAccount) -> Result<(u64, u64), ProgramError> {
    let unmatched_remaining = if order.unmatched_withdrawn {
        0
    } else {
        order
            .total_maker_stake
            .checked_sub(order.matched_maker_stake)
            .ok_or(OpenBetSolanaError::AmountOverflow)?
    };
    let payout = match order.final_outcome {
        OUTCOME_VOID => unmatched_remaining
            .checked_add(order.matched_maker_stake)
            .ok_or(OpenBetSolanaError::AmountOverflow)?,
        1 => unmatched_remaining
            .checked_add(order.matched_maker_stake)
            .and_then(|value| value.checked_add(order.filled_taker_stake))
            .ok_or(OpenBetSolanaError::AmountOverflow)?,
        2 => unmatched_remaining,
        _ => return Err(OpenBetSolanaError::InvalidOutcome.into()),
    };
    Ok((unmatched_remaining, payout))
}

/// Require the optimistic state PDA (if the market uses `OptimisticBond`) to be
/// fully closed before the main market can be tombstoned.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn require_optimistic_state_closed(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    optional_index: usize,
    market_info: &AccountInfo,
    market_kind: u8,
    now: i64,
    resolve_deadline: i64,
) -> ProgramResult {
    let state_info = account_at(accounts, optional_index)?;
    let (expected_state, _) = derive_optimistic_state_pda(program_id, market_info.key);
    if state_info.key != &expected_state {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if state_info.owner == &system_program::ID && state_info.data_is_empty() {
        return Ok(());
    }
    if state_info.owner == program_id && !state_info.data_is_empty() {
        if let Ok(state) = OptimisticStateAccount::try_from_account_box(state_info, program_id) {
            if state.market == *market_info.key && state.market_kind == market_kind {
                if let Ok((proposer_entitlement, challenger_entitlement)) =
                    optimistic_bond_entitlements(&state, false, now, resolve_deadline)
                {
                    let proposer_owed = proposer_entitlement > 0 && !state.proposer_claimed;
                    let challenger_owed = challenger_entitlement > 0 && !state.challenger_claimed;
                    if proposer_owed || challenger_owed {
                        return Err(OpenBetSolanaError::OptimisticBondsUnclaimed.into());
                    }
                }
            }
        }
    }
    Err(OpenBetSolanaError::OptimisticNotFinalized.into())
}

// ---------------------------------------------------------------------------
// Tag 27 — CloseBet
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_bet(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let maker = account_at(accounts, 0)?;
    let bet_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let dust_recipient_info = account_at(accounts, 5)?;
    let destination_info = account_at(accounts, 6)?;
    let token_program_info = account_at(accounts, 7)?;

    require_signer(maker)?;
    require_classic_token_program(token_program_info)?;
    let bet = BetAccount::try_from_account_box(bet_info, program_id)?;
    if *maker.key != bet.maker {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    verify_bet_pda(program_id, bet_info, &bet)?;
    let settled = match bet.status {
        BET_STATUS_CANCELLED => bet.maker_claimed,
        BET_STATUS_RESOLVED => match bet.final_outcome {
            OUTCOME_VOID => bet.maker_claimed && bet.taker_claimed,
            1 => bet.maker_claimed,
            2 => bet.taker_claimed,
            _ => return Err(OpenBetSolanaError::InvalidOutcome.into()),
        },
        _ => false,
    };
    if !settled {
        return Err(OpenBetSolanaError::MarketPayoutsUnclaimed.into());
    }

    let (expected_auth, auth_bump) = derive_bet_auth_pda(program_id, bet_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != bet.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_bet_vault_pda(program_id, bet_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != bet.vault_bump
        || bet.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != bet.mint {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if matches!(&bet.resolver, ResolverSpec::OptimisticBond(_)) {
        require_optimistic_state_closed(
            program_id,
            accounts,
            8,
            bet_info,
            MARKET_KIND_CORE,
            Clock::get()?.unix_timestamp,
            bet.resolve_deadline,
        )?;
    }

    if destination_info.key == vault_info.key || destination_info.key == bet_info.key {
        return Err(ProgramError::InvalidArgument);
    }
    if dust_recipient_info.key == vault_info.key {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let _dust_recipient = parse_classic_token_account(dust_recipient_info, mint_info.key)?;
    let vault = parse_classic_vault(vault_info, mint_info.key, &expected_auth)?;
    let auth_bump_bytes = [bet.auth_bump];
    let seeds: &[&[u8]] = &[BET_AUTH_SEED, bet_info.key.as_ref(), &auth_bump_bytes];

    if vault.amount > 0 {
        payout_checked(
            token_program_info,
            mint_info,
            vault_info,
            vault_auth_info,
            dust_recipient_info,
            &expected_auth,
            seeds,
            vault.amount,
        )?;
    }
    close_vault_token_account(
        token_program_info,
        vault_info,
        destination_info,
        vault_auth_info,
        &expected_auth,
        seeds,
    )?;
    tombstone_market_pda(bet_info, destination_info, MARKET_KIND_CORE)
}

// ---------------------------------------------------------------------------
// Tag 28 — ClosePool
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_pool(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let creator = account_at(accounts, 0)?;
    let pool_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let dust_recipient_info = account_at(accounts, 5)?;
    let destination_info = account_at(accounts, 6)?;
    let token_program_info = account_at(accounts, 7)?;

    require_signer(creator)?;
    require_classic_token_program(token_program_info)?;
    let pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if *creator.key != pool.creator {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    if pool.status != POOL_STATUS_RESOLVED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;
    if pool.final_outcome > pool.num_outcomes {
        return Err(OpenBetSolanaError::InvalidOutcome.into());
    }
    let required_eligible_stake = if pool.final_outcome == OUTCOME_VOID {
        pool.total_pool
    } else {
        pool.outcome_pools[usize::from(pool.final_outcome - 1)]
    };
    if required_eligible_stake > 0
        && (!pool_info.is_writable
            || PoolAccount::read_claimed_eligible_stake(pool_info) != Some(required_eligible_stake))
    {
        return Err(OpenBetSolanaError::MarketPayoutsUnclaimed.into());
    }

    let (expected_auth, auth_bump) = derive_pool_auth_pda(program_id, pool_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != pool.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_pool_vault_pda(program_id, pool_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != pool.vault_bump
        || pool.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != pool.mint {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if matches!(&pool.resolver, ResolverSpec::OptimisticBond(_)) {
        require_optimistic_state_closed(
            program_id,
            accounts,
            8,
            pool_info,
            MARKET_KIND_POOL,
            Clock::get()?.unix_timestamp,
            pool.resolve_deadline,
        )?;
    }

    if destination_info.key == vault_info.key || destination_info.key == pool_info.key {
        return Err(ProgramError::InvalidArgument);
    }
    if dust_recipient_info.key == vault_info.key {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let _dust_recipient = parse_classic_token_account(dust_recipient_info, mint_info.key)?;
    let vault = parse_classic_vault(vault_info, mint_info.key, &expected_auth)?;
    let auth_bump_bytes = [pool.auth_bump];
    let seeds: &[&[u8]] = &[POOL_AUTH_SEED, pool_info.key.as_ref(), &auth_bump_bytes];

    if vault.amount > 0 {
        payout_checked(
            token_program_info,
            mint_info,
            vault_info,
            vault_auth_info,
            dust_recipient_info,
            &expected_auth,
            seeds,
            vault.amount,
        )?;
    }
    close_vault_token_account(
        token_program_info,
        vault_info,
        destination_info,
        vault_auth_info,
        &expected_auth,
        seeds,
    )?;
    tombstone_market_pda(pool_info, destination_info, MARKET_KIND_POOL)
}

// ---------------------------------------------------------------------------
// Tag 29 — CreateOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn create_order(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: CreateOrderArgs,
) -> ProgramResult {
    let maker = account_at(accounts, 0)?;
    let order_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let maker_token_account = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;
    let system_program_info = account_at(accounts, 7)?;
    let optional_index = optional_resolver_index(accounts, 8);

    require_signer(maker)?;
    require_system_program(system_program_info)?;
    require_classic_token_program(token_program_info)?;
    require_supported_mint(mint_info.key)?;

    if args.total_maker_stake == 0 || args.total_taker_stake == 0 {
        return Err(OpenBetSolanaError::ZeroAmount.into());
    }
    if args
        .total_maker_stake
        .checked_add(args.total_taker_stake)
        .is_none()
    {
        return Err(OpenBetSolanaError::AmountOverflow.into());
    }
    if args.min_fill_amount > args.total_taker_stake {
        return Err(OpenBetSolanaError::InvalidFillLimits.into());
    }
    if args.max_fill_per_user != 0 && args.min_fill_amount > args.max_fill_per_user {
        return Err(OpenBetSolanaError::InvalidFillLimits.into());
    }

    let clock = Clock::get()?;
    if !(clock.unix_timestamp < args.fill_close_time
        && args.fill_close_time < args.expiry
        && args.expiry < args.resolve_deadline)
    {
        return Err(OpenBetSolanaError::InvalidDeadlines.into());
    }

    let (expected_order, order_bump) = derive_order_pda(program_id, maker.key, args.order_seed);
    if order_info.key != &expected_order {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_order_auth_pda(program_id, &expected_order);
    if vault_auth_info.key != &expected_auth {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_order_vault_pda(program_id, &expected_order);
    if vault_info.key != &expected_vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    preflight_resolver(
        program_id,
        &args.resolver,
        accounts,
        optional_index,
        2,
        args.expiry,
        args.resolve_deadline,
        clock.unix_timestamp,
    )?;

    let order_seed_bytes = args.order_seed.to_le_bytes();
    let order_bump_bytes = [order_bump];
    let order_seeds: &[&[u8]] = &[
        ORDER_SEED,
        maker.key.as_ref(),
        &order_seed_bytes,
        &order_bump_bytes,
    ];
    create_pda_account_safe(
        program_id,
        maker,
        order_info,
        system_program_info,
        &expected_order,
        OrderAccount::LEN,
        program_id,
        order_seeds,
    )?;

    let vault_bump_bytes = [vault_bump];
    let vault_seeds: &[&[u8]] = &[ORDER_VAULT_SEED, expected_order.as_ref(), &vault_bump_bytes];
    initialize_vault_token_account(
        program_id,
        maker,
        vault_info,
        mint_info,
        token_program_info,
        system_program_info,
        &expected_vault,
        &expected_auth,
        vault_seeds,
    )?;

    deposit_exact_checked(
        token_program_info,
        mint_info,
        maker_token_account,
        vault_info,
        maker,
        &expected_auth,
        args.total_maker_stake,
    )?;

    let order = OrderAccount {
        discriminator: ORDER_DISCRIMINATOR,
        bump: order_bump,
        auth_bump,
        vault_bump,
        status: BET_STATUS_OPEN,
        final_outcome: OUTCOME_VOID,
        maker_claimed: false,
        unmatched_withdrawn: false,
        filler_count: 0,
        order_seed: args.order_seed,
        created_slot: clock.slot,
        created_at: clock.unix_timestamp,
        maker: *maker.key,
        mint: *mint_info.key,
        vault: expected_vault,
        gate_signer: args.gate_signer,
        total_maker_stake: args.total_maker_stake,
        total_taker_stake: args.total_taker_stake,
        filled_taker_stake: 0,
        matched_maker_stake: 0,
        claimed_filler_stake: 0,
        min_fill_amount: args.min_fill_amount,
        max_fill_per_user: args.max_fill_per_user,
        fill_close_time: args.fill_close_time,
        expiry: args.expiry,
        resolve_deadline: args.resolve_deadline,
        terms_hash: args.terms_hash,
        resolver: args.resolver,
    };
    order.save(order_info)
}

// ---------------------------------------------------------------------------
// Tag 30 — FillOrder
// ---------------------------------------------------------------------------

/// Verify the optional `OrderInvite` gate for an invite-gated order.
#[allow(clippy::too_many_arguments)]
fn verify_order_gate(
    program_id: &Pubkey,
    order_info: &AccountInfo,
    order: &OrderAccount,
    filler: &AccountInfo,
    accounts: &[AccountInfo],
    remaining_start: usize,
    gate_deadline: i64,
    ed25519_ix_index: Option<u8>,
    clock_unix_timestamp: i64,
) -> ProgramResult {
    if order.gate_signer == Pubkey::default() {
        return Ok(());
    }
    let mut direct_signer = false;
    let mut sysvar_info: Option<&AccountInfo> = None;
    for info in accounts.iter().skip(remaining_start) {
        if *info.key == order.gate_signer && info.is_signer {
            direct_signer = true;
        }
        if *info.key == INSTRUCTIONS_SYSVAR_ID {
            sysvar_info = Some(info);
        }
    }
    if direct_signer {
        return Ok(());
    }
    let ix_index = ed25519_ix_index.ok_or(OpenBetSolanaError::UnauthorizedCaller)?;
    let instructions_sysvar = sysvar_info.ok_or(OpenBetSolanaError::InvalidSignature)?;
    let message = format_order_invite_message(
        program_id,
        order_info.key,
        order.created_slot,
        filler.key,
        gate_deadline,
    );
    let signers =
        extract_verified_ed25519_signers(instructions_sysvar, ix_index, message.as_bytes())?;
    if !signers.contains(&order.gate_signer) {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }
    if clock_unix_timestamp > gate_deadline {
        return Err(OpenBetSolanaError::SignatureExpired.into());
    }
    Ok(())
}

#[inline(never)]
fn fill_order(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    amount: u64,
    expected_user_fill_before: Option<u64>,
    gate_deadline: i64,
    ed25519_ix_index: Option<u8>,
) -> ProgramResult {
    let filler = account_at(accounts, 0)?;
    let order_info = account_at(accounts, 1)?;
    let fill_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let filler_token_account = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;
    let system_program_info = account_at(accounts, 7)?;

    require_signer(filler)?;
    require_system_program(system_program_info)?;
    require_classic_token_program(token_program_info)?;

    let mut order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if order.status != BET_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp >= order.fill_close_time {
        return Err(OpenBetSolanaError::BettingClosed.into());
    }
    if *filler.key == order.maker {
        return Err(OpenBetSolanaError::SelfBetForbidden.into());
    }
    if amount == 0 {
        return Err(OpenBetSolanaError::ZeroAmount.into());
    }
    verify_order_pda(program_id, order_info, &order)?;
    if *mint_info.key != order.mint || *vault_info.key != order.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_order_auth_pda(program_id, order_info.key);
    if auth_bump != order.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_order_vault_pda(program_id, order_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != order.vault_bump
        || order.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_fill, fill_bump) = derive_order_fill_pda(program_id, order_info.key, filler.key);
    if fill_info.key != &expected_fill {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    let fill_exists = !(fill_info.data_is_empty() && fill_info.owner == &system_program::ID);
    let existing_fill = if fill_exists {
        let fill = OrderFillAccount::try_from_account_box(fill_info, program_id)?;
        if fill.order != *order_info.key || fill.filler != *filler.key || fill.bump != fill_bump {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        Some(fill)
    } else {
        None
    };
    let user_stake_before = existing_fill
        .as_ref()
        .map(|fill| fill.taker_stake)
        .unwrap_or(0);
    if let Some(expected) = expected_user_fill_before {
        if expected != user_stake_before {
            return Err(OpenBetSolanaError::CasStakeMismatch.into());
        }
    }

    let remaining = order
        .total_taker_stake
        .checked_sub(order.filled_taker_stake)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    if remaining == 0 {
        return Err(OpenBetSolanaError::OrderAlreadyFilled.into());
    }
    if amount > remaining {
        return Err(OpenBetSolanaError::OrderCapacityExceeded.into());
    }
    let effective_min = order.min_fill_amount.min(remaining);
    if amount < effective_min {
        return Err(OpenBetSolanaError::BelowMinFill.into());
    }
    let new_user_stake = user_stake_before
        .checked_add(amount)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    if order.max_fill_per_user != 0 && new_user_stake > order.max_fill_per_user {
        return Err(OpenBetSolanaError::OrderCapacityExceeded.into());
    }

    let matched_slice = u64::try_from(
        (u128::from(amount) * u128::from(order.total_maker_stake))
            / u128::from(order.total_taker_stake),
    )
    .map_err(|_| OpenBetSolanaError::AmountOverflow)?;
    if matched_slice == 0 {
        return Err(OpenBetSolanaError::FillTooSmall.into());
    }
    let new_filled = order
        .filled_taker_stake
        .checked_add(amount)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    let new_matched = order
        .matched_maker_stake
        .checked_add(matched_slice)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    if new_matched > order.total_maker_stake {
        return Err(OpenBetSolanaError::AmountOverflow.into());
    }

    verify_order_gate(
        program_id,
        order_info,
        &order,
        filler,
        accounts,
        8,
        gate_deadline,
        ed25519_ix_index,
        clock.unix_timestamp,
    )?;

    deposit_exact_checked(
        token_program_info,
        mint_info,
        filler_token_account,
        vault_info,
        filler,
        &expected_auth,
        amount,
    )?;

    let is_first_fill = existing_fill.is_none();
    if let Some(mut fill) = existing_fill {
        fill.taker_stake = new_user_stake;
        fill.matched_maker_stake = fill
            .matched_maker_stake
            .checked_add(matched_slice)
            .ok_or(OpenBetSolanaError::AmountOverflow)?;
        fill.save(fill_info)?;
    } else {
        let fill_bump_bytes = [fill_bump];
        let seeds: &[&[u8]] = &[
            ORDER_FILL_SEED,
            order_info.key.as_ref(),
            filler.key.as_ref(),
            &fill_bump_bytes,
        ];
        create_pda_account_safe(
            program_id,
            filler,
            fill_info,
            system_program_info,
            &expected_fill,
            OrderFillAccount::LEN,
            program_id,
            seeds,
        )?;
        let fill = OrderFillAccount {
            discriminator: ORDER_FILL_DISCRIMINATOR,
            bump: fill_bump,
            claimed: false,
            order: *order_info.key,
            filler: *filler.key,
            taker_stake: amount,
            matched_maker_stake: matched_slice,
        };
        fill.save(fill_info)?;
    }

    order.filled_taker_stake = new_filled;
    order.matched_maker_stake = new_matched;
    if is_first_fill {
        order.filler_count = order
            .filler_count
            .checked_add(1)
            .ok_or(OpenBetSolanaError::AmountOverflow)?;
    }
    order.save(order_info)
}

// ---------------------------------------------------------------------------
// Tag 31 — CancelOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn cancel_order(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let maker = account_at(accounts, 0)?;
    let order_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let recipient_info = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;

    require_signer(maker)?;
    require_classic_token_program(token_program_info)?;
    let mut order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if *maker.key != order.maker {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    if order.status != BET_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    if order.filled_taker_stake != 0 {
        return Err(OpenBetSolanaError::OrderAlreadyFilled.into());
    }
    verify_order_pda(program_id, order_info, &order)?;
    let (expected_auth, auth_bump) = derive_order_auth_pda(program_id, order_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != order.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_order_vault_pda(program_id, order_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != order.vault_bump
        || order.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != order.mint {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    // Checks-effects-interactions: persist cancellation before the SPL CPI.
    let payout = order.total_maker_stake;
    order.status = BET_STATUS_CANCELLED;
    order.maker_claimed = true;
    order.save(order_info)?;

    let auth_bump_bytes = [order.auth_bump];
    let seeds: &[&[u8]] = &[ORDER_AUTH_SEED, order_info.key.as_ref(), &auth_bump_bytes];
    payout_checked(
        token_program_info,
        mint_info,
        vault_info,
        vault_auth_info,
        recipient_info,
        &expected_auth,
        seeds,
        payout,
    )
}

// ---------------------------------------------------------------------------
// Tag 32 — VoidUnmatchedOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn void_unmatched_order(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let order_info = account_at(accounts, 0)?;
    let mut order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if order.status != BET_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < order.fill_close_time {
        return Err(OpenBetSolanaError::BettingNotClosed.into());
    }
    if order.filled_taker_stake != 0 {
        return Err(OpenBetSolanaError::OrderAlreadyFilled.into());
    }
    verify_order_pda(program_id, order_info, &order)?;
    order.final_outcome = OUTCOME_VOID;
    order.status = BET_STATUS_RESOLVED;
    order.save(order_info)
}

// ---------------------------------------------------------------------------
// Tag 33 — WithdrawUnmatchedOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn withdraw_unmatched_order(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let maker = account_at(accounts, 0)?;
    let order_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let recipient_info = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;

    require_signer(maker)?;
    require_classic_token_program(token_program_info)?;
    let mut order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if *maker.key != order.maker {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    if order.status != BET_STATUS_OPEN && order.status != BET_STATUS_RESOLVED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    if order.filled_taker_stake == 0 {
        return Err(OpenBetSolanaError::OrderUnmatched.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < order.fill_close_time
        && order.filled_taker_stake != order.total_taker_stake
    {
        return Err(OpenBetSolanaError::BettingNotClosed.into());
    }
    if order.unmatched_withdrawn {
        return Err(OpenBetSolanaError::AlreadyClaimed.into());
    }
    let unmatched = order
        .total_maker_stake
        .checked_sub(order.matched_maker_stake)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    if unmatched == 0 {
        return Err(OpenBetSolanaError::NothingToClaim.into());
    }
    verify_order_pda(program_id, order_info, &order)?;
    let (expected_auth, auth_bump) = derive_order_auth_pda(program_id, order_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != order.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_order_vault_pda(program_id, order_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != order.vault_bump
        || order.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != order.mint {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    // Checks-effects-interactions: mark withdrawn before the SPL CPI.
    order.unmatched_withdrawn = true;
    order.save(order_info)?;

    let auth_bump_bytes = [order.auth_bump];
    let seeds: &[&[u8]] = &[ORDER_AUTH_SEED, order_info.key.as_ref(), &auth_bump_bytes];
    payout_checked(
        token_program_info,
        mint_info,
        vault_info,
        vault_auth_info,
        recipient_info,
        &expected_auth,
        seeds,
        unmatched,
    )
}

// ---------------------------------------------------------------------------
// Tag 34 — ResolveOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn resolve_order(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    outcome_or_flag: u8,
) -> ProgramResult {
    let order_info = account_at(accounts, 0)?;
    let proof_info = account_at(accounts, 1)?;
    let mut order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if order.status != BET_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < order.fill_close_time {
        return Err(OpenBetSolanaError::BettingNotClosed.into());
    }
    if clock.unix_timestamp > order.resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlinePassed.into());
    }
    if order.filled_taker_stake == 0 {
        return Err(OpenBetSolanaError::OrderUnmatched.into());
    }
    verify_order_pda(program_id, order_info, &order)?;

    let final_outcome = match &order.resolver {
        ResolverSpec::SocialMultisigInline(config) => {
            validate_core_outcome(outcome_or_flag)?;
            verify_tally_proof(
                program_id,
                order_info,
                proof_info,
                MARKET_KIND_ORDER,
                outcome_or_flag,
                config.threshold,
            )?;
            outcome_or_flag
        }
        ResolverSpec::SocialMultisigSet(config) => {
            validate_core_outcome(outcome_or_flag)?;
            verify_tally_proof(
                program_id,
                order_info,
                proof_info,
                MARKET_KIND_ORDER,
                outcome_or_flag,
                config.threshold,
            )?;
            outcome_or_flag
        }
        ResolverSpec::PythPrice(config) => verify_pyth_resolution(
            config,
            proof_info,
            clock.unix_timestamp,
            order.expiry,
            order.fill_close_time,
            is_touch_claim_flag(outcome_or_flag),
        )?,
        ResolverSpec::OptimisticBond(config) => {
            let resolved = resolve_optimistic_outcome(
                program_id,
                order_info,
                proof_info,
                MARKET_KIND_ORDER,
                config,
                outcome_or_flag,
                clock.unix_timestamp,
            )?;
            validate_core_outcome(resolved)?;
            resolved
        }
    };

    order.final_outcome = final_outcome;
    order.status = BET_STATUS_RESOLVED;
    order.save(order_info)
}

// ---------------------------------------------------------------------------
// Tag 35 — TriggerTimeoutVoidOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn trigger_timeout_void_order(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let order_info = account_at(accounts, 0)?;
    let mut order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if order.status != BET_STATUS_OPEN {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp <= order.resolve_deadline {
        return Err(OpenBetSolanaError::ResolveDeadlineNotReached.into());
    }
    verify_order_pda(program_id, order_info, &order)?;
    order.final_outcome = OUTCOME_VOID;
    order.status = BET_STATUS_RESOLVED;
    order.save(order_info)
}

// ---------------------------------------------------------------------------
// Tag 36 — ClaimOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn claim_order(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let claimant = account_at(accounts, 0)?;
    let order_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let recipient_info = account_at(accounts, 5)?;
    let token_program_info = account_at(accounts, 6)?;

    require_signer(claimant)?;
    require_classic_token_program(token_program_info)?;
    let mut order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if order.status != BET_STATUS_RESOLVED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    verify_order_pda(program_id, order_info, &order)?;
    if *mint_info.key != order.mint || *vault_info.key != order.vault {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_auth, auth_bump) = derive_order_auth_pda(program_id, order_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != order.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_order_vault_pda(program_id, order_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != order.vault_bump
        || order.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    let payout: u64;
    if *claimant.key == order.maker {
        if order.maker_claimed {
            return Err(OpenBetSolanaError::AlreadyClaimed.into());
        }
        let (unmatched_remaining, maker_payout) = compute_order_maker_payout(&order)?;
        if maker_payout == 0 {
            return Err(OpenBetSolanaError::NothingToClaim.into());
        }
        order.maker_claimed = true;
        if unmatched_remaining > 0 {
            order.unmatched_withdrawn = true;
        }
        order.save(order_info)?;
        payout = maker_payout;
    } else {
        let fill_info = account_at(accounts, 7)?;
        let (expected_fill, fill_bump) =
            derive_order_fill_pda(program_id, order_info.key, claimant.key);
        if fill_info.key != &expected_fill {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        let mut fill = OrderFillAccount::try_from_account_box(fill_info, program_id)?;
        if fill.order != *order_info.key || fill.filler != *claimant.key || fill.bump != fill_bump {
            return Err(OpenBetSolanaError::InvalidPda.into());
        }
        if fill.claimed {
            return Err(OpenBetSolanaError::AlreadyClaimed.into());
        }
        let filler_payout = match order.final_outcome {
            OUTCOME_VOID => fill.taker_stake,
            1 => 0,
            2 => fill
                .taker_stake
                .checked_add(fill.matched_maker_stake)
                .ok_or(OpenBetSolanaError::AmountOverflow)?,
            _ => return Err(OpenBetSolanaError::InvalidOutcome.into()),
        };
        if filler_payout == 0 {
            return Err(OpenBetSolanaError::NothingToClaim.into());
        }
        // Checks-effects-interactions: mark fill claimed and update tracker.
        fill.claimed = true;
        fill.save(fill_info)?;
        order.claimed_filler_stake = order
            .claimed_filler_stake
            .checked_add(fill.taker_stake)
            .ok_or(OpenBetSolanaError::AmountOverflow)?;
        order.save(order_info)?;
        payout = filler_payout;
    }

    let auth_bump_bytes = [order.auth_bump];
    let seeds: &[&[u8]] = &[ORDER_AUTH_SEED, order_info.key.as_ref(), &auth_bump_bytes];
    payout_checked(
        token_program_info,
        mint_info,
        vault_info,
        vault_auth_info,
        recipient_info,
        &expected_auth,
        seeds,
        payout,
    )
}

// ---------------------------------------------------------------------------
// Tag 37 — CloseOrder
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_order(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let maker = account_at(accounts, 0)?;
    let order_info = account_at(accounts, 1)?;
    let vault_auth_info = account_at(accounts, 2)?;
    let vault_info = account_at(accounts, 3)?;
    let mint_info = account_at(accounts, 4)?;
    let dust_recipient_info = account_at(accounts, 5)?;
    let destination_info = account_at(accounts, 6)?;
    let token_program_info = account_at(accounts, 7)?;

    require_signer(maker)?;
    require_classic_token_program(token_program_info)?;
    let order = OrderAccount::try_from_account_box(order_info, program_id)?;
    if *maker.key != order.maker {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    verify_order_pda(program_id, order_info, &order)?;
    match order.status {
        BET_STATUS_CANCELLED => {}
        BET_STATUS_RESOLVED => {
            let (_, maker_payout) = compute_order_maker_payout(&order)?;
            if maker_payout > 0 && !order.maker_claimed {
                return Err(OpenBetSolanaError::MarketPayoutsUnclaimed.into());
            }
            if !order.unmatched_withdrawn && order.total_maker_stake != order.matched_maker_stake {
                return Err(OpenBetSolanaError::MarketPayoutsUnclaimed.into());
            }
            let required_filler_stake = if order.final_outcome == 1 {
                0
            } else {
                order.filled_taker_stake
            };
            if order.claimed_filler_stake != required_filler_stake {
                return Err(OpenBetSolanaError::MarketPayoutsUnclaimed.into());
            }
        }
        _ => return Err(OpenBetSolanaError::InvalidStatus.into()),
    }

    let (expected_auth, auth_bump) = derive_order_auth_pda(program_id, order_info.key);
    if vault_auth_info.key != &expected_auth || auth_bump != order.auth_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = derive_order_vault_pda(program_id, order_info.key);
    if vault_info.key != &expected_vault
        || vault_bump != order.vault_bump
        || order.vault != expected_vault
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if *mint_info.key != order.mint {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if matches!(&order.resolver, ResolverSpec::OptimisticBond(_)) {
        require_optimistic_state_closed(
            program_id,
            accounts,
            8,
            order_info,
            MARKET_KIND_ORDER,
            Clock::get()?.unix_timestamp,
            order.resolve_deadline,
        )?;
    }

    if destination_info.key == vault_info.key || destination_info.key == order_info.key {
        return Err(ProgramError::InvalidArgument);
    }
    if dust_recipient_info.key == vault_info.key {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let _dust_recipient = parse_classic_token_account(dust_recipient_info, mint_info.key)?;
    let vault = parse_classic_vault(vault_info, mint_info.key, &expected_auth)?;
    let auth_bump_bytes = [order.auth_bump];
    let seeds: &[&[u8]] = &[ORDER_AUTH_SEED, order_info.key.as_ref(), &auth_bump_bytes];

    if vault.amount > 0 {
        payout_checked(
            token_program_info,
            mint_info,
            vault_info,
            vault_auth_info,
            dust_recipient_info,
            &expected_auth,
            seeds,
            vault.amount,
        )?;
    }
    close_vault_token_account(
        token_program_info,
        vault_info,
        destination_info,
        vault_auth_info,
        &expected_auth,
        seeds,
    )?;
    tombstone_market_pda(order_info, destination_info, MARKET_KIND_ORDER)
}

// ---------------------------------------------------------------------------
// Tag 38 — CloseOrderFill
// ---------------------------------------------------------------------------

#[inline(never)]
fn close_order_fill(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let filler = account_at(accounts, 0)?;
    let order_info = account_at(accounts, 1)?;
    let fill_info = account_at(accounts, 2)?;
    let destination_info = account_at(accounts, 3)?;

    require_signer(filler)?;
    let fill = OrderFillAccount::try_from_account_box(fill_info, program_id)?;
    if fill.filler != *filler.key {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    let (expected_fill, fill_bump) = derive_order_fill_pda(program_id, order_info.key, filler.key);
    if fill_info.key != &expected_fill || fill.order != *order_info.key || fill.bump != fill_bump {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if is_tombstoned_market(order_info, program_id, MARKET_KIND_ORDER) {
        return close_pda_account(fill_info, destination_info);
    }
    let order = OrderAccount::try_from_account_box(order_info, program_id)?;
    verify_order_pda(program_id, order_info, &order)?;
    if order.status != BET_STATUS_RESOLVED || (!fill.claimed && order.final_outcome != 1) {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    close_pda_account(fill_info, destination_info)
}
