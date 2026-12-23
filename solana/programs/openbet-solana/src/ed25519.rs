//! Printable UTF-8 off-chain signature envelopes and anti-spoof Ed25519
//! precompile introspection via the instructions sysvar (`solana/SPEC.md` §3).

use solana_program::{
    account_info::AccountInfo,
    ed25519_program,
    instruction::{AccountMeta, Instruction},
    program_error::ProgramError,
    pubkey::Pubkey,
    sysvar::instructions::{load_instruction_at_checked, ID as INSTRUCTIONS_SYSVAR_ID},
};

use crate::error::OpenBetSolanaError;

/// Size of an Ed25519 signature.
const SIGNATURE_LEN: usize = 64;
/// Size of an Ed25519 public key.
const PUBLIC_KEY_LEN: usize = 32;
/// Fixed Ed25519 precompile header (`num_signatures` + padding byte).
const HEADER_PREFIX_LEN: usize = 2;
/// Size of one Ed25519 precompile signature-offset entry.
const ENTRY_LEN: usize = 14;

/// Format the canonical `MutualResolve` message (no trailing newline).
pub fn format_mutual_resolve_message(
    program_id: &Pubkey,
    bet_pda: &Pubkey,
    created_slot: u64,
    outcome: u8,
    deadline: i64,
) -> String {
    format!(
        "OpenBet Solana v1 - MutualResolve\nprogram: {program_id}\nbet: {bet_pda}\nslot: {created_slot}\noutcome: {outcome}\ndeadline: {deadline}"
    )
}

/// Format the canonical `PoolInvite` message (no trailing newline).
pub fn format_pool_invite_message(
    program_id: &Pubkey,
    pool_pda: &Pubkey,
    created_slot: u64,
    bettor: &Pubkey,
    deadline: i64,
) -> String {
    format!(
        "OpenBet Solana v1 - PoolInvite\nprogram: {program_id}\npool: {pool_pda}\nslot: {created_slot}\nbettor: {bettor}\ndeadline: {deadline}"
    )
}

/// Format the canonical `OrderInvite` message (no trailing newline).
pub fn format_order_invite_message(
    program_id: &Pubkey,
    order_pda: &Pubkey,
    created_slot: u64,
    filler: &Pubkey,
    deadline: i64,
) -> String {
    format!(
        "OpenBetSolanaOrderInvite\nprogram: {program_id}\norder: {order_pda}\ncreated_slot: {created_slot}\nfiller: {filler}\ndeadline: {deadline}"
    )
}

/// Format the canonical `WitnessVote` message (no trailing newline).
///
/// `kind` MUST be `"core"` for 1v1 bets, `"pool"` for pools, and `"order"` for orders.
pub fn format_witness_vote_message(
    program_id: &Pubkey,
    kind: &str,
    market_pda: &Pubkey,
    created_slot: u64,
    outcome: u8,
) -> String {
    format!(
        "OpenBet Solana v1 - WitnessVote\nprogram: {program_id}\nkind: {kind}\nmarket: {market_pda}\nslot: {created_slot}\noutcome: {outcome}"
    )
}

/// Format the canonical `ArbitrateVote` message (no trailing newline).
///
/// Binds `program_id`, `market_kind`, `market_pda`, `created_slot`,
/// `ruling_outcome` and `refund_both_bonds` into every arbiter signature.
pub fn format_arbitrate_vote_message(
    program_id: &Pubkey,
    market_kind: u8,
    market_pda: &Pubkey,
    created_slot: u64,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> Result<String, ProgramError> {
    let kind = match market_kind {
        1 => "core",
        2 => "pool",
        3 => "order",
        _ => return Err(ProgramError::InvalidInstructionData),
    };
    Ok(format!(
        "OpenBetSolanaArbitrateVote v1\nprogram: {program_id}\nkind: {kind}\nmarket: {market_pda}\nslot: {created_slot}\nruling: {ruling_outcome}\nrefund_both_bonds: {}",
        u8::from(refund_both_bonds)
    ))
}

/// Extract signer pubkeys from an `Ed25519SigVerify` precompile instruction in
/// the same transaction, requiring every signature entry to be self-contained
/// (all instruction indices `u16::MAX`) and to cover exactly `expected_message`.
pub fn extract_verified_ed25519_signers(
    instructions_sysvar: &AccountInfo,
    ed25519_ix_index: u8,
    expected_message: &[u8],
) -> Result<Vec<Pubkey>, ProgramError> {
    if instructions_sysvar.key != &INSTRUCTIONS_SYSVAR_ID {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }
    let ix = load_instruction_at_checked(ed25519_ix_index as usize, instructions_sysvar)
        .map_err(|_| OpenBetSolanaError::InvalidSignature)?;
    if ix.program_id != ed25519_program::ID {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }
    let data = ix.data.as_slice();
    if data.len() < HEADER_PREFIX_LEN {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }
    let num_signatures = data[0] as usize;
    if num_signatures == 0 || data[1] != 0 {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }
    let header_end = HEADER_PREFIX_LEN
        .checked_add(ENTRY_LEN * num_signatures)
        .ok_or(OpenBetSolanaError::InvalidSignature)?;
    if header_end > data.len() {
        return Err(OpenBetSolanaError::InvalidSignature.into());
    }

    let mut signers = Vec::with_capacity(num_signatures);
    for k in 0..num_signatures {
        let base = HEADER_PREFIX_LEN + ENTRY_LEN * k;
        let entry = &data[base..base + ENTRY_LEN];
        let sig_offset = u16::from_le_bytes([entry[0], entry[1]]) as usize;
        let sig_ix = u16::from_le_bytes([entry[2], entry[3]]);
        let pk_offset = u16::from_le_bytes([entry[4], entry[5]]) as usize;
        let pk_ix = u16::from_le_bytes([entry[6], entry[7]]);
        let msg_offset = u16::from_le_bytes([entry[8], entry[9]]) as usize;
        let msg_size = u16::from_le_bytes([entry[10], entry[11]]) as usize;
        let msg_ix = u16::from_le_bytes([entry[12], entry[13]]);
        // Reject any cross-instruction offset redirection.
        if sig_ix != u16::MAX || pk_ix != u16::MAX || msg_ix != u16::MAX {
            return Err(OpenBetSolanaError::InvalidSignature.into());
        }
        let sig_end = sig_offset
            .checked_add(SIGNATURE_LEN)
            .ok_or(OpenBetSolanaError::InvalidSignature)?;
        let pk_end = pk_offset
            .checked_add(PUBLIC_KEY_LEN)
            .ok_or(OpenBetSolanaError::InvalidSignature)?;
        let msg_end = msg_offset
            .checked_add(msg_size)
            .ok_or(OpenBetSolanaError::InvalidSignature)?;
        if sig_offset < header_end
            || sig_end > data.len()
            || pk_offset < header_end
            || pk_end > data.len()
            || msg_offset < header_end
            || msg_end > data.len()
        {
            return Err(OpenBetSolanaError::InvalidSignature.into());
        }
        if &data[msg_offset..msg_end] != expected_message {
            return Err(OpenBetSolanaError::InvalidSignature.into());
        }
        let pk_bytes: [u8; PUBLIC_KEY_LEN] = data[pk_offset..pk_end]
            .try_into()
            .map_err(|_| OpenBetSolanaError::InvalidSignature)?;
        signers.push(Pubkey::new_from_array(pk_bytes));
    }
    Ok(signers)
}

/// Build a self-contained `Ed25519SigVerify` precompile instruction where all
/// entries sign the same `shared_message` (stored once at the end of `data`).
///
/// Layout: `[num_signatures, 0] || N * 14-byte entries || N * (sig || pk) || shared_message`.
pub fn build_ed25519_instruction_for_signatures(
    entries: &[(Pubkey, [u8; 64])],
    shared_message: &[u8],
) -> Instruction {
    let count = entries.len();
    assert!(
        count > 0 && count <= u8::MAX as usize,
        "unsupported signer count"
    );
    let header_end = HEADER_PREFIX_LEN + ENTRY_LEN * count;
    let msg_offset = header_end + (SIGNATURE_LEN + PUBLIC_KEY_LEN) * count;
    let total = msg_offset + shared_message.len();
    assert!(
        total <= u16::MAX as usize,
        "ed25519 instruction data overflow"
    );

    let mut data = Vec::with_capacity(total);
    data.push(count as u8);
    data.push(0u8);
    for k in 0..count {
        let sig_offset = header_end + (SIGNATURE_LEN + PUBLIC_KEY_LEN) * k;
        let pk_offset = sig_offset + SIGNATURE_LEN;
        data.extend_from_slice(&(sig_offset as u16).to_le_bytes());
        data.extend_from_slice(&u16::MAX.to_le_bytes());
        data.extend_from_slice(&(pk_offset as u16).to_le_bytes());
        data.extend_from_slice(&u16::MAX.to_le_bytes());
        data.extend_from_slice(&(msg_offset as u16).to_le_bytes());
        data.extend_from_slice(&(shared_message.len() as u16).to_le_bytes());
        data.extend_from_slice(&u16::MAX.to_le_bytes());
    }
    for (pubkey, signature) in entries {
        data.extend_from_slice(signature);
        data.extend_from_slice(pubkey.as_ref());
    }
    data.extend_from_slice(shared_message);

    Instruction {
        program_id: ed25519_program::ID,
        accounts: Vec::<AccountMeta>::new(),
        data,
    }
}
