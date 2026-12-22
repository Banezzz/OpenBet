//! Instruction handlers for all 20 OpenBet Solana v1 instructions (tags `0..=19`).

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
        extract_verified_ed25519_signers, format_mutual_resolve_message,
        format_pool_invite_message, format_witness_vote_message,
    },
    error::OpenBetSolanaError,
    instruction::OpenBetInstruction,
    pda::{
        close_pda_account, create_pda_account_safe, derive_bet_auth_pda, derive_bet_pda,
        derive_bet_vault_pda, derive_pool_auth_pda, derive_pool_pda, derive_pool_vault_pda,
        derive_position_pda, derive_tally_pda, derive_witness_set_pda, BET_AUTH_SEED, BET_SEED,
        BET_VAULT_SEED, POOL_AUTH_SEED, POOL_SEED, POOL_VAULT_SEED, POSITION_SEED, TALLY_SEED,
        WITNESS_SET_SEED,
    },
    pyth::{
        validate_pyth_config_and_preflight, validate_touch_window_fits_deadline,
        verify_pyth_resolution,
    },
    state::{
        BetAccount, MultisigInlineConfig, MultisigSetConfig, PoolAccount, PoolPositionAccount,
        ResolverSpec, VoteTallyAccount, WitnessSetAccount, BET_DISCRIMINATOR, BET_STATUS_CANCELLED,
        BET_STATUS_LOCKED, BET_STATUS_OPEN, BET_STATUS_RESOLVED, MARKET_KIND_CORE,
        MARKET_KIND_POOL, MAX_INLINE_WITNESSES, MAX_POOL_OUTCOMES, MAX_WITNESSES, MUTUAL_NONE,
        OUTCOME_VOID, POOL_DISCRIMINATOR, POOL_POSITION_DISCRIMINATOR, POOL_STATUS_OPEN,
        POOL_STATUS_RESOLVED, VOTE_TALLY_DISCRIMINATOR, WITNESS_SET_DISCRIMINATOR,
    },
    token_utils::{
        deposit_exact_checked, initialize_vault_token_account, payout_checked,
        require_classic_token_program,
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

/// Load the frozen witness set referenced by a `MultisigSetConfig`.
fn load_checked_witness_set(
    program_id: &Pubkey,
    set_info: &AccountInfo,
    config: &MultisigSetConfig,
) -> Result<Box<WitnessSetAccount>, ProgramError> {
    if set_info.key != &config.witness_set {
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
    if set.witnesses.len() != config.witness_count as usize {
        return Err(OpenBetSolanaError::InvalidWitnessList.into());
    }
    validate_threshold(config.threshold, set.witnesses.len())?;
    Ok(set)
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
        core_stakes,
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
                ResolverSpec::PythPrice(_) => return Err(ProgramError::InvalidInstructionData),
            };
            (
                bet.created_slot,
                2u8,
                snapshot.allow_early_resolve,
                bet.expiry,
                bet.resolve_deadline,
                snapshot,
                Some((bet.maker, bet.taker)),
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
                ResolverSpec::PythPrice(_) => return Err(ProgramError::InvalidInstructionData),
            };
            (
                pool.created_slot,
                pool.num_outcomes,
                snapshot.allow_early_resolve,
                pool.expiry,
                pool.resolve_deadline,
                snapshot,
                None,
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
        let kind_str = if market_kind == MARKET_KIND_CORE {
            "core"
        } else {
            "pool"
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
        if market_kind == MARKET_KIND_CORE {
            if let Some((maker_key, taker_key)) = core_stakes {
                for witness in &new_witnesses {
                    if *witness == maker_key || *witness == taker_key {
                        return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
                    }
                }
            }
        } else {
            for witness in &new_witnesses {
                let (position_pda, _) = derive_position_pda(program_id, market_info.key, witness);
                let proof = accounts
                    .iter()
                    .skip(cursor)
                    .find(|info| *info.key == position_pda && !info.is_signer)
                    .ok_or(OpenBetSolanaError::StakedWitnessForbidden)?;
                if proof.owner == &system_program::ID && proof.data_is_empty() {
                    continue;
                }
                let position = PoolPositionAccount::try_from_account_box(proof, program_id)
                    .map_err(|_| ProgramError::from(OpenBetSolanaError::StakedWitnessForbidden))?;
                if position.total_stake != 0
                    || position.pool != *market_info.key
                    || position.bettor != *witness
                {
                    return Err(OpenBetSolanaError::StakedWitnessForbidden.into());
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
    let pool = PoolAccount::try_from_account_box(pool_info, program_id)?;
    if pool.status != POOL_STATUS_RESOLVED {
        return Err(OpenBetSolanaError::InvalidStatus.into());
    }
    verify_pool_pda(program_id, pool_info, &pool)?;
    let position = PoolPositionAccount::try_from_account_box(position_info, program_id)?;
    let (expected_position, _) = derive_position_pda(program_id, pool_info.key, bettor.key);
    if position_info.key != &expected_position
        || position.pool != *pool_info.key
        || position.bettor != *bettor.key
    {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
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

    match tally.market_kind {
        MARKET_KIND_CORE => {
            let bet = BetAccount::try_from_account_box(market_info, program_id)?;
            if bet.status != BET_STATUS_RESOLVED && bet.status != BET_STATUS_CANCELLED {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
        }
        MARKET_KIND_POOL => {
            let pool = PoolAccount::try_from_account_box(market_info, program_id)?;
            if pool.status != POOL_STATUS_RESOLVED {
                return Err(OpenBetSolanaError::InvalidStatus.into());
            }
        }
        _ => return Err(OpenBetSolanaError::InvalidPda.into()),
    }

    close_pda_account(tally_info, destination_info)
}
