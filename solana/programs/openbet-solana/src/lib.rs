//! OpenBet v1 Native Solana Settlement Program.
//!
//! Adminless, immutable, zero-fee peer-to-peer (`1v1 Core`) and multi-outcome
//! pari-mutuel (`Pool`) wagering protocol. See `solana/SPEC.md` for the full
//! binary specification.

use solana_program::{
    account_info::AccountInfo, declare_id, entrypoint::ProgramResult, pubkey::Pubkey,
};

pub mod ed25519;
pub mod error;
pub mod instruction;
pub mod pda;
pub mod processor;
pub mod pyth;
pub mod state;
pub mod token_utils;

declare_id!("Bet1111111111111111111111111111111111111111");

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

/// Entrypoint: dispatch a Borsh-encoded [`instruction::OpenBetInstruction`].
pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    processor::process(program_id, accounts, instruction_data)
}
