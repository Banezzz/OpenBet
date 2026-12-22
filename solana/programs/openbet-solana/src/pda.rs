//! Canonical PDA derivation and pre-fund-safe PDA account creation.
//!
//! Every deterministic PDA initialization goes through
//! [`create_pda_account_safe`], which tolerates attacker pre-funding
//! (`lamports > 0`, empty data, system-owned) by topping up only the missing
//! rent lamports and then `allocate` + `assign`ing via `invoke_signed`.

use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};

use crate::error::OpenBetSolanaError;

/// Seed prefix for `WitnessSetAccount`.
pub const WITNESS_SET_SEED: &[u8] = b"witness_set";
/// Seed prefix for `BetAccount`.
pub const BET_SEED: &[u8] = b"bet";
/// Seed prefix for the bet vault authority PDA.
pub const BET_AUTH_SEED: &[u8] = b"bet_auth";
/// Seed prefix for the bet vault SPL token account PDA.
pub const BET_VAULT_SEED: &[u8] = b"bet_vault";
/// Seed prefix for `PoolAccount`.
pub const POOL_SEED: &[u8] = b"pool";
/// Seed prefix for the pool vault authority PDA.
pub const POOL_AUTH_SEED: &[u8] = b"pool_auth";
/// Seed prefix for the pool vault SPL token account PDA.
pub const POOL_VAULT_SEED: &[u8] = b"pool_vault";
/// Seed prefix for `PoolPositionAccount`.
pub const POSITION_SEED: &[u8] = b"position";
/// Seed prefix for `VoteTallyAccount`.
pub const TALLY_SEED: &[u8] = b"tally";
/// Seed prefix for `OptimisticStateAccount`.
pub const OPTIMISTIC_SEED: &[u8] = b"optimistic";
/// Seed prefix for the optimistic vault authority PDA.
pub const OPTIMISTIC_AUTH_SEED: &[u8] = b"optimistic_auth";
/// Seed prefix for the optimistic vault SPL token account PDA.
pub const OPTIMISTIC_VAULT_SEED: &[u8] = b"optimistic_vault";
/// Seed prefix for `OptimisticTallyAccount`.
pub const OPTIMISTIC_TALLY_SEED: &[u8] = b"opt_tally";

/// Derive `["witness_set", creator, &set_seed_le_u64]`.
pub fn derive_witness_set_pda(
    program_id: &Pubkey,
    creator: &Pubkey,
    set_seed: u64,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[WITNESS_SET_SEED, creator.as_ref(), &set_seed.to_le_bytes()],
        program_id,
    )
}

/// Derive `["bet", maker, &bet_seed_le_u64]`.
pub fn derive_bet_pda(program_id: &Pubkey, maker: &Pubkey, bet_seed: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[BET_SEED, maker.as_ref(), &bet_seed.to_le_bytes()],
        program_id,
    )
}

/// Derive `["bet_auth", bet_pda]`.
pub fn derive_bet_auth_pda(program_id: &Pubkey, bet_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[BET_AUTH_SEED, bet_pda.as_ref()], program_id)
}

/// Derive `["bet_vault", bet_pda]`.
pub fn derive_bet_vault_pda(program_id: &Pubkey, bet_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[BET_VAULT_SEED, bet_pda.as_ref()], program_id)
}

/// Derive `["pool", creator, &pool_seed_le_u64]`.
pub fn derive_pool_pda(program_id: &Pubkey, creator: &Pubkey, pool_seed: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[POOL_SEED, creator.as_ref(), &pool_seed.to_le_bytes()],
        program_id,
    )
}

/// Derive `["pool_auth", pool_pda]`.
pub fn derive_pool_auth_pda(program_id: &Pubkey, pool_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[POOL_AUTH_SEED, pool_pda.as_ref()], program_id)
}

/// Derive `["pool_vault", pool_pda]`.
pub fn derive_pool_vault_pda(program_id: &Pubkey, pool_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[POOL_VAULT_SEED, pool_pda.as_ref()], program_id)
}

/// Derive `["position", pool_pda, bettor]`.
pub fn derive_position_pda(
    program_id: &Pubkey,
    pool_pda: &Pubkey,
    bettor: &Pubkey,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[POSITION_SEED, pool_pda.as_ref(), bettor.as_ref()],
        program_id,
    )
}

/// Derive `["tally", market_pda, &[outcome]]`.
pub fn derive_tally_pda(program_id: &Pubkey, market_pda: &Pubkey, outcome: u8) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[TALLY_SEED, market_pda.as_ref(), &[outcome]], program_id)
}

/// Derive `["optimistic", market_pda]`.
pub fn derive_optimistic_state_pda(program_id: &Pubkey, market_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[OPTIMISTIC_SEED, market_pda.as_ref()], program_id)
}

/// Derive `["optimistic_auth", market_pda]`.
pub fn derive_optimistic_auth_pda(program_id: &Pubkey, market_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[OPTIMISTIC_AUTH_SEED, market_pda.as_ref()], program_id)
}

/// Derive `["optimistic_vault", market_pda]`.
pub fn derive_optimistic_vault_pda(program_id: &Pubkey, market_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[OPTIMISTIC_VAULT_SEED, market_pda.as_ref()], program_id)
}

/// Derive `["opt_tally", market_pda, &[ruling_outcome, u8::from(refund_both_bonds)]]`.
pub fn derive_optimistic_tally_pda(
    program_id: &Pubkey,
    market_pda: &Pubkey,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> (Pubkey, u8) {
    let suffix = [ruling_outcome, u8::from(refund_both_bonds)];
    Pubkey::find_program_address(
        &[OPTIMISTIC_TALLY_SEED, market_pda.as_ref(), &suffix],
        program_id,
    )
}

/// Create (or initialize a pre-funded) PDA account owned by `owner_program`.
///
/// * `target.key` MUST equal `expected_pda`, be owned by the system program and
///   have empty data.
/// * If the account holds no lamports, a single `CreateAccount` CPI is used.
/// * If an attacker pre-funded the account with `1..` lamports, only the missing
///   rent difference is transferred, followed by `Allocate` + `Assign` signed by
///   the PDA seeds. This defeats 1-lamport pre-funding griefing.
#[allow(clippy::too_many_arguments)]
pub fn create_pda_account_safe<'a>(
    _program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_info: &AccountInfo<'a>,
    expected_pda: &Pubkey,
    space: usize,
    owner_program: &Pubkey,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    if target.key != expected_pda || target.owner != &system_program::ID || !target.data_is_empty()
    {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if system_program_info.key != &system_program::ID {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }

    let required_lamports = Rent::get()?.minimum_balance(space);
    let current_lamports = target.lamports();

    if current_lamports == 0 {
        invoke_signed(
            &system_instruction::create_account(
                payer.key,
                target.key,
                required_lamports,
                space as u64,
                owner_program,
            ),
            &[payer.clone(), target.clone(), system_program_info.clone()],
            &[signer_seeds],
        )?;
    } else {
        let diff = required_lamports.saturating_sub(current_lamports);
        if diff > 0 {
            invoke(
                &system_instruction::transfer(payer.key, target.key, diff),
                &[payer.clone(), target.clone(), system_program_info.clone()],
            )?;
        }
        invoke_signed(
            &system_instruction::allocate(target.key, space as u64),
            &[target.clone(), system_program_info.clone()],
            &[signer_seeds],
        )?;
        invoke_signed(
            &system_instruction::assign(target.key, owner_program),
            &[target.clone(), system_program_info.clone()],
            &[signer_seeds],
        )?;
    }

    Ok(())
}

/// Close a program-owned PDA: zero its data, drain all lamports to `destination`
/// and assign it back to the system program.
pub fn close_pda_account(source: &AccountInfo, destination: &AccountInfo) -> ProgramResult {
    if source.key == destination.key {
        return Err(ProgramError::InvalidArgument);
    }
    let lamports = source.lamports();
    {
        let mut data = source.try_borrow_mut_data()?;
        data.fill(0);
    }
    let dest_lamports = destination
        .lamports()
        .checked_add(lamports)
        .ok_or(OpenBetSolanaError::AmountOverflow)?;
    {
        let mut source_lamports = source.try_borrow_mut_lamports()?;
        **source_lamports = 0;
    }
    {
        let mut dest_lamports_ref = destination.try_borrow_mut_lamports()?;
        **dest_lamports_ref = dest_lamports;
    }
    source.assign(&system_program::ID);
    Ok(())
}
