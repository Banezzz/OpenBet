//! Thread-local stateful `TestSvm` syscall harness.
//!
//! * Syscall stubs are installed **once** via `std::sync::Once`; all mutable
//!   state lives in `thread_local!` cells so tests run concurrently with zero
//!   shared state.
//! * Emulates `sol_get_clock_sysvar`, `sol_get_rent_sysvar` and
//!   `sol_invoke_signed` (System Program + Classic SPL Token Program).
//! * Serializes a legacy transaction packet and enforces the 1232-byte limit.
//! * Verifies `Ed25519SigVerify` precompile instructions cryptographically.
//! * Populates a real `Sysvar1nstructions...` account via
//!   `construct_instructions_data` and calls `openbet_solana::process_instruction`.
//! * Transactions are atomic: a failing instruction rolls back all mutations.

#![allow(dead_code)]

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    sync::Once,
};

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use openbet_solana::{
    instruction::OpenBetInstruction,
    state::{
        MultisigInlineConfig, MultisigSetConfig, OptimisticArbiterSpec, OptimisticConfig,
        PriceMode, PythConfig, ResolverSpec, MAX_POOL_OUTCOMES, MAX_WITNESSES,
    },
    token_utils::SPL_TOKEN_PROGRAM_ID,
};
use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    ed25519_program,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program_error::ProgramError,
    program_stubs::{set_syscall_stubs, SyscallStubs},
    pubkey::Pubkey,
    rent::Rent,
    system_program,
    sysvar::{
        self,
        instructions::{
            construct_instructions_data, store_current_index, BorrowedAccountMeta,
            BorrowedInstruction, ID as INSTRUCTIONS_SYSVAR_ID,
        },
    },
};

/// Maximum serialized legacy transaction size (bytes).
pub const MAX_TRANSACTION_PACKET_BYTES: usize = 1232;
/// Sentinel `ProgramError::Custom` code returned when a tx packet would exceed 1232 bytes.
pub const PACKET_TOO_LARGE_CUSTOM: u32 = 0xDEAD_0001;
/// Head-room reserved for every account data buffer so `allocate`/`create_account`
/// can grow the logical length without moving the backing allocation.
const MAX_DATA_CAPACITY: usize = 8192;
/// Default airdrop for system accounts.
pub const DEFAULT_LAMPORTS: u64 = 100_000_000_000;

// ---------------------------------------------------------------------------
// Thread-local state + syscall stubs
// ---------------------------------------------------------------------------

thread_local! {
    static CLOCK_SLOT: Cell<u64> = const { Cell::new(100) };
    static CLOCK_TS: Cell<i64> = const { Cell::new(1_000_000) };
    static CURRENT_PROGRAM: Cell<Pubkey> = const { Cell::new(system_program::ID) };
    static RENT: RefCell<Rent> = RefCell::new(Rent::default());
}

/// Test keys are deterministic (`SigningKey::from_bytes(&[seed; 32])`).
#[derive(Clone)]
pub struct TestKey {
    signing: SigningKey,
}

impl TestKey {
    /// Deterministic key derived from a single seed byte.
    pub fn new(seed: u8) -> Self {
        Self {
            signing: SigningKey::from_bytes(&[seed; 32]),
        }
    }

    /// Public key of this test key.
    pub fn pubkey(&self) -> Pubkey {
        Pubkey::new_from_array(self.signing.verifying_key().to_bytes())
    }

    /// Sign `message`, returning the 64-byte signature.
    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.signing.sign(message).to_bytes()
    }
}

struct OpenBetTestStubs;

static STUB_INIT: Once = Once::new();

/// Install the test syscall stubs exactly once per process.
pub fn install_syscall_stubs() {
    STUB_INIT.call_once(|| {
        let _ = set_syscall_stubs(Box::new(OpenBetTestStubs));
    });
}

impl SyscallStubs for OpenBetTestStubs {
    fn sol_log(&self, message: &str) {
        if std::env::var_os("OB_SOLANA_LOG").is_some() {
            eprintln!("[program] {message}");
        }
    }

    fn sol_get_clock_sysvar(&self, var_addr: *mut u8) -> u64 {
        let clock = Clock {
            slot: CLOCK_SLOT.with(|c| c.get()),
            epoch_start_timestamp: 0,
            epoch: 1,
            leader_schedule_epoch: 1,
            unix_timestamp: CLOCK_TS.with(|c| c.get()),
        };
        // SAFETY: the caller passes a pointer to a properly aligned `Clock`.
        unsafe {
            std::ptr::write(var_addr as *mut Clock, clock);
        }
        0
    }

    fn sol_get_rent_sysvar(&self, var_addr: *mut u8) -> u64 {
        let rent = RENT.with(|r| r.borrow().clone());
        // SAFETY: the caller passes a pointer to a properly aligned `Rent`.
        unsafe {
            std::ptr::write(var_addr as *mut Rent, rent);
        }
        0
    }

    fn sol_invoke_signed(
        &self,
        instruction: &Instruction,
        account_infos: &[AccountInfo],
        signers_seeds: &[&[&[u8]]],
    ) -> ProgramResult {
        emulate_cpi(instruction, account_infos, signers_seeds)
    }
}

// ---------------------------------------------------------------------------
// CPI emulation
// ---------------------------------------------------------------------------

fn find_account<'a, 'b>(
    account_infos: &'a [AccountInfo<'b>],
    key: &Pubkey,
) -> Result<&'a AccountInfo<'b>, ProgramError> {
    account_infos
        .iter()
        .find(|info| info.key == key)
        .ok_or(ProgramError::NotEnoughAccountKeys)
}

fn require_cpi_signer(info: &AccountInfo, derived: &[Pubkey]) -> ProgramResult {
    if info.is_signer || derived.contains(info.key) {
        Ok(())
    } else {
        Err(ProgramError::MissingRequiredSignature)
    }
}

fn resize_account_data(info: &AccountInfo, new_len: usize) -> ProgramResult {
    let (ptr, old_len) = {
        let data = info.data.borrow();
        (data.as_ptr() as *mut u8, data.len())
    };
    if new_len > MAX_DATA_CAPACITY {
        return Err(ProgramError::AccountDataTooSmall);
    }
    if new_len > old_len {
        // SAFETY: harness buffers are allocated with MAX_DATA_CAPACITY capacity.
        unsafe {
            std::ptr::write_bytes(ptr.add(old_len), 0, new_len - old_len);
        }
    }
    // SAFETY: the pointer stays valid for the whole transaction (fixed capacity).
    let new_slice: &mut [u8] = unsafe { std::slice::from_raw_parts_mut(ptr, new_len) };
    match info.data.try_borrow_mut() {
        Ok(mut guard) => {
            *guard = new_slice;
            Ok(())
        }
        Err(_) => Err(ProgramError::AccountBorrowFailed),
    }
}

fn system_error(code: u32) -> ProgramError {
    ProgramError::Custom(code)
}

fn read_u32_le(data: &[u8], offset: usize) -> Result<u32, ProgramError> {
    let bytes: [u8; 4] = data
        .get(offset..offset + 4)
        .ok_or(ProgramError::InvalidInstructionData)?
        .try_into()
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_u64_le(data: &[u8], offset: usize) -> Result<u64, ProgramError> {
    let bytes: [u8; 8] = data
        .get(offset..offset + 8)
        .ok_or(ProgramError::InvalidInstructionData)?
        .try_into()
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    Ok(u64::from_le_bytes(bytes))
}

fn emulate_cpi(
    instruction: &Instruction,
    account_infos: &[AccountInfo],
    signers_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let current_program = CURRENT_PROGRAM.with(|c| c.get());
    let mut derived: Vec<Pubkey> = Vec::new();
    for seeds in signers_seeds {
        let pda = Pubkey::create_program_address(seeds, &current_program)
            .map_err(|_| ProgramError::InvalidSeeds)?;
        if !instruction.accounts.iter().any(|meta| meta.pubkey == pda) {
            return Err(ProgramError::NotEnoughAccountKeys);
        }
        derived.push(pda);
    }

    if instruction.program_id == system_program::ID {
        emulate_system(instruction, account_infos, &derived)
    } else if instruction.program_id == SPL_TOKEN_PROGRAM_ID {
        emulate_spl_token(instruction, account_infos, &derived)
    } else {
        Err(ProgramError::IncorrectProgramId)
    }
}

/// System Program instruction tags (bincode `u32` enum discriminants).
const SYS_CREATE_ACCOUNT: u32 = 0;
const SYS_ASSIGN: u32 = 1;
const SYS_TRANSFER: u32 = 2;
const SYS_ALLOCATE: u32 = 8;

fn emulate_system(
    instruction: &Instruction,
    account_infos: &[AccountInfo],
    derived: &[Pubkey],
) -> ProgramResult {
    let data = &instruction.data;
    let tag = read_u32_le(data, 0)?;
    let metas = &instruction.accounts;
    match tag {
        SYS_CREATE_ACCOUNT => {
            if metas.len() < 2 {
                return Err(ProgramError::NotEnoughAccountKeys);
            }
            let lamports = read_u64_le(data, 4)?;
            let space = read_u64_le(data, 12)?;
            let owner = Pubkey::new_from_array(
                data.get(20..52)
                    .ok_or(ProgramError::InvalidInstructionData)?
                    .try_into()
                    .map_err(|_| ProgramError::InvalidInstructionData)?,
            );
            let from = find_account(account_infos, &metas[0].pubkey)?;
            let to = find_account(account_infos, &metas[1].pubkey)?;
            require_cpi_signer(from, derived)?;
            require_cpi_signer(to, derived)?;
            if to.lamports() != 0 {
                // Real runtime: `AccountAlreadyInitialized` for pre-funded accounts.
                return Err(system_error(0));
            }
            if !to.data_is_empty() || to.owner != &system_program::ID {
                return Err(system_error(0));
            }
            if from.lamports() < lamports {
                return Err(system_error(1));
            }
            {
                let mut from_lamports = from.try_borrow_mut_lamports()?;
                **from_lamports -= lamports;
            }
            {
                let mut to_lamports = to.try_borrow_mut_lamports()?;
                **to_lamports += lamports;
            }
            resize_account_data(to, space as usize)?;
            to.assign(&owner);
            Ok(())
        }
        SYS_ASSIGN => {
            if metas.is_empty() {
                return Err(ProgramError::NotEnoughAccountKeys);
            }
            let owner = Pubkey::new_from_array(
                data.get(4..36)
                    .ok_or(ProgramError::InvalidInstructionData)?
                    .try_into()
                    .map_err(|_| ProgramError::InvalidInstructionData)?,
            );
            let account = find_account(account_infos, &metas[0].pubkey)?;
            require_cpi_signer(account, derived)?;
            if account.owner != &system_program::ID {
                return Err(system_error(2)); // ModifiedProgramId
            }
            account.assign(&owner);
            Ok(())
        }
        SYS_TRANSFER => {
            if metas.len() < 2 {
                return Err(ProgramError::NotEnoughAccountKeys);
            }
            let lamports = read_u64_le(data, 4)?;
            let from = find_account(account_infos, &metas[0].pubkey)?;
            let to = find_account(account_infos, &metas[1].pubkey)?;
            require_cpi_signer(from, derived)?;
            if from.lamports() < lamports {
                return Err(system_error(1));
            }
            {
                let mut from_lamports = from.try_borrow_mut_lamports()?;
                **from_lamports -= lamports;
            }
            {
                let mut to_lamports = to.try_borrow_mut_lamports()?;
                **to_lamports += lamports;
            }
            Ok(())
        }
        SYS_ALLOCATE => {
            if metas.is_empty() {
                return Err(ProgramError::NotEnoughAccountKeys);
            }
            let space = read_u64_le(data, 4)? as usize;
            let account = find_account(account_infos, &metas[0].pubkey)?;
            require_cpi_signer(account, derived)?;
            if account.owner != &system_program::ID {
                return Err(system_error(2));
            }
            if !account.data_is_empty() {
                return Err(system_error(0));
            }
            let rent = RENT.with(|r| r.borrow().clone());
            if account.lamports() < rent.minimum_balance(space) {
                return Err(system_error(3)); // AccountNotRentExempt
            }
            resize_account_data(account, space)
        }
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

/// SPL Token instruction tags.
const SPL_IX_TRANSFER: u8 = 3;
const SPL_IX_CLOSE_ACCOUNT: u8 = 9;
const SPL_IX_TRANSFER_CHECKED: u8 = 12;
const SPL_IX_INITIALIZE_ACCOUNT3: u8 = 18;

const TOKEN_STATE_UNINITIALIZED: u8 = 0;
const TOKEN_STATE_INITIALIZED: u8 = 1;
const TOKEN_STATE_FROZEN: u8 = 2;

fn spl_error(code: u32) -> ProgramError {
    ProgramError::Custom(code)
}

fn emulate_spl_token(
    instruction: &Instruction,
    account_infos: &[AccountInfo],
    derived: &[Pubkey],
) -> ProgramResult {
    let tag = *instruction
        .data
        .first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let metas = &instruction.accounts;
    match tag {
        SPL_IX_TRANSFER => {
            if metas.len() < 3 || instruction.data.len() < 9 {
                return Err(ProgramError::InvalidInstructionData);
            }
            let amount = read_u64_le(&instruction.data, 1)?;
            let source = find_account(account_infos, &metas[0].pubkey)?;
            let destination = find_account(account_infos, &metas[1].pubkey)?;
            let authority = find_account(account_infos, &metas[2].pubkey)?;
            require_cpi_signer(authority, derived)?;
            if source.owner != &SPL_TOKEN_PROGRAM_ID || destination.owner != &SPL_TOKEN_PROGRAM_ID {
                return Err(spl_error(0));
            }
            let mut source_data = source.try_borrow_mut_data()?;
            let mut destination_data = destination.try_borrow_mut_data()?;
            if source_data.len() != 165 || destination_data.len() != 165 {
                return Err(spl_error(1));
            }
            if source_data[0..32] != destination_data[0..32] {
                return Err(spl_error(1));
            }
            if source_data[108] != TOKEN_STATE_INITIALIZED
                || destination_data[108] != TOKEN_STATE_INITIALIZED
            {
                return Err(spl_error(1));
            }
            if &source_data[32..64] != authority.key.as_ref() {
                return Err(spl_error(1));
            }
            let source_amount = u64::from_le_bytes(source_data[64..72].try_into().unwrap());
            if source_amount < amount {
                return Err(spl_error(2));
            }
            let destination_amount =
                u64::from_le_bytes(destination_data[64..72].try_into().unwrap());
            let new_destination = destination_amount
                .checked_add(amount)
                .ok_or_else(|| spl_error(3))?;
            source_data[64..72].copy_from_slice(&(source_amount - amount).to_le_bytes());
            destination_data[64..72].copy_from_slice(&new_destination.to_le_bytes());
            Ok(())
        }
        SPL_IX_CLOSE_ACCOUNT => {
            if metas.len() < 3 || instruction.data.len() != 1 {
                return Err(ProgramError::InvalidInstructionData);
            }
            let account = find_account(account_infos, &metas[0].pubkey)?;
            let destination = find_account(account_infos, &metas[1].pubkey)?;
            let authority = find_account(account_infos, &metas[2].pubkey)?;
            require_cpi_signer(authority, derived)?;
            if account.owner != &SPL_TOKEN_PROGRAM_ID {
                return Err(spl_error(0));
            }
            let mut account_data = account.try_borrow_mut_data()?;
            if account_data.len() != 165 {
                return Err(spl_error(1));
            }
            if account_data[108] != TOKEN_STATE_INITIALIZED {
                return Err(spl_error(1));
            }
            if &account_data[32..64] != authority.key.as_ref() {
                return Err(spl_error(1));
            }
            let amount = u64::from_le_bytes(account_data[64..72].try_into().unwrap());
            if amount != 0 {
                return Err(spl_error(11)); // NonNativeHasBalance
            }
            account_data.fill(0);
            drop(account_data);
            let lamports = account.lamports();
            {
                let mut source_lamports = account.try_borrow_mut_lamports()?;
                **source_lamports = 0;
            }
            {
                let mut destination_lamports = destination.try_borrow_mut_lamports()?;
                let new_lamports = (**destination_lamports)
                    .checked_add(lamports)
                    .ok_or(ProgramError::ArithmeticOverflow)?;
                **destination_lamports = new_lamports;
            }
            Ok(())
        }
        SPL_IX_INITIALIZE_ACCOUNT3 => {
            if metas.len() < 2 || instruction.data.len() < 33 {
                return Err(ProgramError::InvalidInstructionData);
            }
            let account = find_account(account_infos, &metas[0].pubkey)?;
            let mint = find_account(account_infos, &metas[1].pubkey)?;
            require_cpi_signer(account, derived)?;
            if account.owner != &SPL_TOKEN_PROGRAM_ID || mint.owner != &SPL_TOKEN_PROGRAM_ID {
                return Err(spl_error(0)); // IncorrectProgramId
            }
            let mint_data = mint.try_borrow_data()?;
            if mint_data.len() != 82 || mint_data[45] != 1 {
                return Err(spl_error(1));
            }
            drop(mint_data);
            let mut account_data = account.try_borrow_mut_data()?;
            if account_data.len() != 165 {
                return Err(spl_error(1));
            }
            if account_data[108] != TOKEN_STATE_UNINITIALIZED {
                return Err(spl_error(0)); // AlreadyInUse
            }
            account_data[0..32].copy_from_slice(mint.key.as_ref());
            account_data[32..64].copy_from_slice(&instruction.data[1..33]);
            account_data[108] = TOKEN_STATE_INITIALIZED;
            Ok(())
        }
        SPL_IX_TRANSFER_CHECKED => {
            if metas.len() < 4 || instruction.data.len() < 10 {
                return Err(ProgramError::InvalidInstructionData);
            }
            let amount = read_u64_le(&instruction.data, 1)?;
            let decimals = instruction.data[9];
            let source = find_account(account_infos, &metas[0].pubkey)?;
            let mint = find_account(account_infos, &metas[1].pubkey)?;
            let destination = find_account(account_infos, &metas[2].pubkey)?;
            let authority = find_account(account_infos, &metas[3].pubkey)?;
            require_cpi_signer(authority, derived)?;
            if source.owner != &SPL_TOKEN_PROGRAM_ID
                || destination.owner != &SPL_TOKEN_PROGRAM_ID
                || mint.owner != &SPL_TOKEN_PROGRAM_ID
            {
                return Err(spl_error(0));
            }
            let mint_data = mint.try_borrow_data()?;
            if mint_data.len() != 82 || mint_data[45] != 1 {
                return Err(spl_error(1));
            }
            if mint_data[44] != decimals {
                return Err(spl_error(1)); // MintDecimalsMismatch
            }
            drop(mint_data);

            let mut source_data = source.try_borrow_mut_data()?;
            let mut destination_data = destination.try_borrow_mut_data()?;
            if source_data.len() != 165 || destination_data.len() != 165 {
                return Err(spl_error(1));
            }
            if &source_data[0..32] != mint.key.as_ref()
                || &destination_data[0..32] != mint.key.as_ref()
            {
                return Err(spl_error(1)); // WrongMint
            }
            if source_data[108] != TOKEN_STATE_INITIALIZED {
                return Err(spl_error(1)); // FrozenAccount / Uninitialized
            }
            if destination_data[108] == TOKEN_STATE_FROZEN
                || destination_data[108] == TOKEN_STATE_UNINITIALIZED
            {
                return Err(spl_error(1));
            }
            if &source_data[32..64] != authority.key.as_ref() {
                return Err(spl_error(1)); // OwnerMismatch
            }
            let source_amount = u64::from_le_bytes(source_data[64..72].try_into().unwrap());
            if source_amount < amount {
                return Err(spl_error(2)); // InsufficientFunds
            }
            let destination_amount =
                u64::from_le_bytes(destination_data[64..72].try_into().unwrap());
            let new_destination = destination_amount
                .checked_add(amount)
                .ok_or_else(|| spl_error(3))?;
            source_data[64..72].copy_from_slice(&(source_amount - amount).to_le_bytes());
            destination_data[64..72].copy_from_slice(&new_destination.to_le_bytes());
            Ok(())
        }
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------------------------------------------------------------------------
// Ed25519 precompile verification
// ---------------------------------------------------------------------------

fn verify_ed25519_instruction(instruction: &Instruction) -> ProgramResult {
    if !instruction.accounts.is_empty() {
        return Err(ProgramError::InvalidInstructionData);
    }
    let data = &instruction.data;
    if data.len() < 2 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let num_signatures = data[0] as usize;
    if num_signatures == 0 || data[1] != 0 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let header_end = 2 + 14 * num_signatures;
    if data.len() < header_end {
        return Err(ProgramError::InvalidInstructionData);
    }
    for k in 0..num_signatures {
        let entry = &data[2 + 14 * k..2 + 14 * (k + 1)];
        let sig_offset = u16::from_le_bytes([entry[0], entry[1]]) as usize;
        let sig_ix = u16::from_le_bytes([entry[2], entry[3]]);
        let pk_offset = u16::from_le_bytes([entry[4], entry[5]]) as usize;
        let pk_ix = u16::from_le_bytes([entry[6], entry[7]]);
        let msg_offset = u16::from_le_bytes([entry[8], entry[9]]) as usize;
        let msg_size = u16::from_le_bytes([entry[10], entry[11]]) as usize;
        let msg_ix = u16::from_le_bytes([entry[12], entry[13]]);
        if sig_ix != u16::MAX || pk_ix != u16::MAX || msg_ix != u16::MAX {
            return Err(ProgramError::InvalidInstructionData);
        }
        let sig_end = sig_offset
            .checked_add(64)
            .ok_or(ProgramError::InvalidInstructionData)?;
        let pk_end = pk_offset
            .checked_add(32)
            .ok_or(ProgramError::InvalidInstructionData)?;
        let msg_end = msg_offset
            .checked_add(msg_size)
            .ok_or(ProgramError::InvalidInstructionData)?;
        if sig_offset < header_end
            || sig_end > data.len()
            || pk_offset < header_end
            || pk_end > data.len()
            || msg_offset < header_end
            || msg_end > data.len()
        {
            return Err(ProgramError::InvalidInstructionData);
        }
        let sig_bytes: [u8; 64] = data[sig_offset..sig_end].try_into().unwrap();
        let pk_bytes: [u8; 32] = data[pk_offset..pk_end].try_into().unwrap();
        let verifying_key = VerifyingKey::from_bytes(&pk_bytes)
            .map_err(|_| ProgramError::InvalidInstructionData)?;
        let signature = Signature::from_bytes(&sig_bytes);
        verifying_key
            .verify_strict(&data[msg_offset..msg_end], &signature)
            .map_err(|_| ProgramError::InvalidInstructionData)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Workspace account records
// ---------------------------------------------------------------------------

/// Persistent account state stored in a `TestSvm`.
#[derive(Clone, Debug)]
pub struct AccountRecord {
    /// Lamports.
    pub lamports: u64,
    /// Owner program.
    pub owner: Pubkey,
    /// Logical account data (exact length, trailing bytes zeroed).
    pub data: Vec<u8>,
    /// Executable flag.
    pub executable: bool,
}

struct WorkAccount {
    key: Pubkey,
    lamports: u64,
    owner: Box<Pubkey>,
    data: Vec<u8>,
    executable: bool,
}

/// Layout prefix expected by `AccountInfo::original_data_len` (reads 4 bytes
/// immediately before `key`).
#[repr(C)]
struct KeySlot {
    original_data_len: u32,
    key: Pubkey,
}

impl WorkAccount {
    fn fresh(key: Pubkey) -> Self {
        Self {
            key,
            lamports: 0,
            owner: Box::new(system_program::ID),
            data: Vec::with_capacity(MAX_DATA_CAPACITY),
            executable: false,
        }
    }

    fn from_record(key: Pubkey, record: &AccountRecord) -> Self {
        let mut data = Vec::with_capacity(MAX_DATA_CAPACITY.max(record.data.len()));
        data.extend_from_slice(&record.data);
        Self {
            key,
            lamports: record.lamports,
            owner: Box::new(record.owner),
            data,
            executable: record.executable,
        }
    }
}

// ---------------------------------------------------------------------------
// Legacy transaction packet serialization
// ---------------------------------------------------------------------------

fn compact_u16(out: &mut Vec<u8>, mut value: usize) {
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            break;
        }
        byte |= 0x80;
        out.push(byte);
    }
}

fn register_key(
    order: &mut Vec<Pubkey>,
    flags: &mut HashMap<Pubkey, (bool, bool)>,
    key: Pubkey,
    is_signer: bool,
    is_writable: bool,
) {
    match flags.get_mut(&key) {
        Some(entry) => {
            entry.0 |= is_signer;
            entry.1 |= is_writable;
        }
        None => {
            flags.insert(key, (is_signer, is_writable));
            order.push(key);
        }
    }
}

/// Build a serialized legacy transaction packet (dummy 64-byte signatures).
fn build_legacy_packet(
    instructions: &[Instruction],
    signer_keys: &[Pubkey],
) -> Result<Vec<u8>, ProgramError> {
    let mut order: Vec<Pubkey> = Vec::new();
    let mut flags: HashMap<Pubkey, (bool, bool)> = HashMap::new();
    for meta in instructions.iter().flat_map(|ix| ix.accounts.iter()) {
        if meta.is_signer && !signer_keys.contains(&meta.pubkey) {
            return Err(ProgramError::MissingRequiredSignature);
        }
        register_key(
            &mut order,
            &mut flags,
            meta.pubkey,
            meta.is_signer,
            meta.is_writable,
        );
    }
    for ix in instructions {
        register_key(&mut order, &mut flags, ix.program_id, false, false);
    }
    for key in signer_keys {
        register_key(&mut order, &mut flags, *key, true, true);
    }

    let payer = signer_keys.first().copied();
    let mut keys: Vec<Pubkey> = Vec::with_capacity(order.len());
    if let Some(payer_key) = payer {
        keys.push(payer_key);
    }
    for key in &order {
        if Some(*key) != payer && flags[key].0 && flags[key].1 {
            keys.push(*key);
        }
    }
    for key in &order {
        if Some(*key) != payer && flags[key].0 && !flags[key].1 {
            keys.push(*key);
        }
    }
    for key in &order {
        if !flags[key].0 && flags[key].1 {
            keys.push(*key);
        }
    }
    for key in &order {
        if !flags[key].0 && !flags[key].1 {
            keys.push(*key);
        }
    }
    if keys.len() > u8::MAX as usize {
        return Err(ProgramError::InvalidInstructionData);
    }

    let num_required_signatures = keys
        .iter()
        .filter(|key| flags.get(key).map(|f| f.0).unwrap_or(false))
        .count();
    let num_readonly_signed = keys
        .iter()
        .filter(|key| {
            let f = flags.get(key).copied().unwrap_or((false, false));
            f.0 && !f.1
        })
        .count();
    let num_readonly_unsigned = keys
        .iter()
        .filter(|key| {
            let f = flags.get(key).copied().unwrap_or((false, false));
            !f.0 && !f.1
        })
        .count();
    let index_of = |key: &Pubkey| -> Result<u8, ProgramError> {
        keys.iter()
            .position(|k| k == key)
            .map(|i| i as u8)
            .ok_or(ProgramError::InvalidInstructionData)
    };

    let mut message: Vec<u8> = Vec::new();
    message.push(num_required_signatures as u8);
    message.push(num_readonly_signed as u8);
    message.push(num_readonly_unsigned as u8);
    compact_u16(&mut message, keys.len());
    for key in &keys {
        message.extend_from_slice(key.as_ref());
    }
    message.extend_from_slice(&[0u8; 32]); // recent blockhash placeholder
    compact_u16(&mut message, instructions.len());
    for ix in instructions {
        message.push(index_of(&ix.program_id)?);
        compact_u16(&mut message, ix.accounts.len());
        for meta in &ix.accounts {
            message.push(index_of(&meta.pubkey)?);
        }
        compact_u16(&mut message, ix.data.len());
        message.extend_from_slice(&ix.data);
    }

    let mut packet: Vec<u8> = Vec::new();
    compact_u16(&mut packet, num_required_signatures);
    for _ in 0..num_required_signatures {
        packet.extend_from_slice(&[0u8; 64]);
    }
    packet.extend_from_slice(&message);
    Ok(packet)
}

// ---------------------------------------------------------------------------
// TestSvm
// ---------------------------------------------------------------------------

/// In-process SVM emulator backed by a per-instance account map.
pub struct TestSvm {
    /// Account store keyed by pubkey.
    pub accounts: HashMap<Pubkey, AccountRecord>,
    /// Current slot exposed through `Clock::get()`.
    pub slot: u64,
    /// Current unix timestamp exposed through `Clock::get()`.
    pub unix_timestamp: i64,
    /// Rent sysvar returned by `Rent::get()`.
    pub rent: Rent,
}

impl Default for TestSvm {
    fn default() -> Self {
        Self::new()
    }
}

impl TestSvm {
    /// Create a fresh VM with the default clock (`slot = 100`, `unix_timestamp = 1_000_000`).
    pub fn new() -> Self {
        install_syscall_stubs();
        Self {
            accounts: HashMap::new(),
            slot: 100,
            unix_timestamp: 1_000_000,
            rent: Rent::default(),
        }
    }

    /// Set the clock exposed to programs.
    pub fn set_clock(&mut self, slot: u64, unix_timestamp: i64) {
        self.slot = slot;
        self.unix_timestamp = unix_timestamp;
    }

    /// Advance the clock by `seconds` (and one slot per call).
    pub fn advance(&mut self, seconds: i64) {
        self.unix_timestamp += seconds;
        self.slot += 1;
    }

    /// Insert a raw account.
    pub fn add_account(&mut self, key: Pubkey, owner: Pubkey, lamports: u64, data: Vec<u8>) {
        self.accounts.insert(
            key,
            AccountRecord {
                lamports,
                owner,
                data,
                executable: false,
            },
        );
    }

    /// Insert a system-owned, data-less account with `lamports`.
    pub fn add_system_account(&mut self, key: Pubkey, lamports: u64) {
        self.add_account(key, system_program::ID, lamports, Vec::new());
    }

    /// Insert a Classic SPL Token mint account.
    pub fn add_mint(&mut self, mint: Pubkey, decimals: u8, mint_authority: Pubkey) {
        let mut data = vec![0u8; 82];
        data[0..4].copy_from_slice(&1u32.to_le_bytes()); // COption::Some
        data[4..36].copy_from_slice(mint_authority.as_ref());
        data[44] = decimals;
        data[45] = 1; // is_initialized
        self.add_account(mint, SPL_TOKEN_PROGRAM_ID, 1_461_600, data);
    }

    /// Insert a Classic SPL Token token account in the `Initialized` state.
    pub fn add_token_account(&mut self, key: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64) {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(mint.as_ref());
        data[32..64].copy_from_slice(owner.as_ref());
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = TOKEN_STATE_INITIALIZED;
        self.add_account(key, SPL_TOKEN_PROGRAM_ID, 2_039_280, data);
    }

    /// Patch a token account's state byte (e.g. `2` = Frozen).
    pub fn set_token_state(&mut self, key: &Pubkey, state: u8) {
        let record = self.accounts.get_mut(key).expect("token account exists");
        record.data[108] = state;
    }

    /// Patch a token account's `delegate` COption tag.
    pub fn set_token_delegate_tag(&mut self, key: &Pubkey, tag: u32) {
        let record = self.accounts.get_mut(key).expect("token account exists");
        record.data[72..76].copy_from_slice(&tag.to_le_bytes());
    }

    /// Patch a token account's `close_authority` COption tag.
    pub fn set_token_close_authority_tag(&mut self, key: &Pubkey, tag: u32) {
        let record = self.accounts.get_mut(key).expect("token account exists");
        record.data[129..133].copy_from_slice(&tag.to_le_bytes());
    }

    /// Replace an account's owner (e.g. simulate a Token-2022 account).
    pub fn set_owner(&mut self, key: &Pubkey, owner: Pubkey) {
        let record = self.accounts.get_mut(key).expect("account exists");
        record.owner = owner;
    }

    /// Replace an account's data.
    pub fn set_data(&mut self, key: &Pubkey, data: Vec<u8>) {
        let record = self.accounts.get_mut(key).expect("account exists");
        record.data = data;
    }

    /// Read an account record.
    pub fn account(&self, key: &Pubkey) -> Option<&AccountRecord> {
        self.accounts.get(key)
    }

    /// Read an account's lamports (`0` if the account does not exist).
    pub fn lamports(&self, key: &Pubkey) -> u64 {
        self.accounts.get(key).map(|r| r.lamports).unwrap_or(0)
    }

    /// Read an account's owner (system program if missing).
    pub fn owner(&self, key: &Pubkey) -> Pubkey {
        self.accounts
            .get(key)
            .map(|r| r.owner)
            .unwrap_or(system_program::ID)
    }

    /// Read a token account's `amount`.
    pub fn token_amount(&self, key: &Pubkey) -> u64 {
        let record = self.accounts.get(key).expect("token account exists");
        assert_eq!(record.data.len(), 165, "not a token account");
        u64::from_le_bytes(record.data[64..72].try_into().unwrap())
    }

    /// Execute a single instruction.
    pub fn execute(
        &mut self,
        instruction: &Instruction,
        signers: &[&TestKey],
    ) -> Result<usize, ProgramError> {
        self.execute_tx(std::slice::from_ref(instruction), signers)
    }

    /// Execute an atomic transaction. Returns the serialized packet length on success.
    pub fn execute_tx(
        &mut self,
        instructions: &[Instruction],
        signers: &[&TestKey],
    ) -> Result<usize, ProgramError> {
        install_syscall_stubs();
        let signer_keys: Vec<Pubkey> = signers.iter().map(|s| s.pubkey()).collect();
        let packet = build_legacy_packet(instructions, &signer_keys)?;
        let packet_len = packet.len();
        if packet_len > MAX_TRANSACTION_PACKET_BYTES {
            return Err(ProgramError::Custom(PACKET_TOO_LARGE_CUSTOM));
        }

        // Convenience faucet: newly seen transaction signers start funded with
        // `DEFAULT_LAMPORTS` (explicitly created accounts keep their balance).
        for signer in signers {
            let key = signer.pubkey();
            self.accounts.entry(key).or_insert_with(|| AccountRecord {
                lamports: DEFAULT_LAMPORTS,
                owner: system_program::ID,
                data: Vec::new(),
                executable: false,
            });
        }

        CLOCK_SLOT.with(|c| c.set(self.slot));
        CLOCK_TS.with(|c| c.set(self.unix_timestamp));
        RENT.with(|r| *r.borrow_mut() = self.rent.clone());

        let mut working: Vec<WorkAccount> = self
            .accounts
            .iter()
            .map(|(key, record)| WorkAccount::from_record(*key, record))
            .collect();
        working.sort_by_key(|wa| wa.key.to_bytes());

        let borrowed: Vec<BorrowedInstruction> = instructions
            .iter()
            .map(|ix| BorrowedInstruction {
                program_id: &ix.program_id,
                accounts: ix
                    .accounts
                    .iter()
                    .map(|meta| BorrowedAccountMeta {
                        pubkey: &meta.pubkey,
                        is_signer: meta.is_signer,
                        is_writable: meta.is_writable,
                    })
                    .collect(),
                data: &ix.data,
            })
            .collect();

        for (ix_index, instruction) in instructions.iter().enumerate() {
            let mut sysvar_data = construct_instructions_data(&borrowed);
            store_current_index(&mut sysvar_data, ix_index as u16);
            run_one(instruction, &signer_keys, &sysvar_data, &mut working)?;
        }

        // Commit: zero-lamport accounts are purged (matches runtime behaviour).
        let mut committed: HashMap<Pubkey, AccountRecord> = HashMap::new();
        for wa in working {
            if wa.lamports == 0 {
                continue;
            }
            committed.insert(
                wa.key,
                AccountRecord {
                    lamports: wa.lamports,
                    owner: *wa.owner,
                    data: wa.data,
                    executable: wa.executable,
                },
            );
        }
        self.accounts = committed;
        Ok(packet_len)
    }
}

fn run_one(
    instruction: &Instruction,
    signer_keys: &[Pubkey],
    sysvar_data: &[u8],
    working: &mut Vec<WorkAccount>,
) -> ProgramResult {
    let program_id = instruction.program_id;
    if !working.iter().any(|wa| wa.key == program_id) {
        working.push(WorkAccount::fresh(program_id));
    }
    for meta in &instruction.accounts {
        if !working.iter().any(|wa| wa.key == meta.pubkey) {
            working.push(WorkAccount::fresh(meta.pubkey));
        }
    }
    if let Some(wa) = working
        .iter_mut()
        .find(|wa| wa.key == INSTRUCTIONS_SYSVAR_ID)
    {
        wa.data.clear();
        wa.data.extend_from_slice(sysvar_data);
        *wa.owner = sysvar::ID;
        if wa.lamports == 0 {
            wa.lamports = 1;
        }
    }

    let mut updates: Vec<(Pubkey, usize, Pubkey)> = Vec::with_capacity(instruction.accounts.len());
    let mut padded_buffers: Vec<(Pubkey, Vec<u8>)> = Vec::new();
    let mut key_slots: Vec<Box<KeySlot>> = Vec::new();
    let result: ProgramResult = {
        // Split the working set into disjoint mutable borrows (one per distinct key);
        // duplicate keys in an instruction share the same cloned `AccountInfo`.
        let mut distinct_keys: Vec<Pubkey> = Vec::new();
        for meta in &instruction.accounts {
            if !distinct_keys.contains(&meta.pubkey) {
                distinct_keys.push(meta.pubkey);
            }
        }
        let mut slots: Vec<Option<&mut WorkAccount>> = working.iter_mut().map(Some).collect();
        let mut unique_infos: Vec<AccountInfo> = Vec::with_capacity(distinct_keys.len());
        for key in &distinct_keys {
            let position = slots
                .iter()
                .position(|slot| slot.as_ref().map(|wa| wa.key == *key).unwrap_or(false))
                .expect("account ensured above");
            let wa = slots[position].take().expect("account selected once");
            let WorkAccount {
                key: wa_key,
                lamports,
                owner,
                data,
                executable,
            } = wa;
            let is_signer = signer_keys.contains(wa_key);
            let is_writable = instruction
                .accounts
                .iter()
                .filter(|meta| meta.pubkey == *key)
                .any(|meta| meta.is_writable);
            let initial_len = data.len();
            // Mirror the runtime serialized-account layout: 8-byte length prefix
            // immediately before data (used by `AccountInfo::realloc`).
            let mut padded = Vec::with_capacity(8 + MAX_DATA_CAPACITY.max(initial_len));
            padded.extend_from_slice(&(initial_len as u64).to_le_bytes());
            padded.extend_from_slice(data);
            let data_ptr = padded.as_mut_ptr();
            padded_buffers.push((*key, padded));
            // SAFETY: `padded_buffers` is kept alive and untouched until after
            // `process_instruction`; the slice points into the Vec's heap buffer.
            let data_slice: &mut [u8] =
                unsafe { std::slice::from_raw_parts_mut(data_ptr.add(8), initial_len) };
            let key_slot = Box::new(KeySlot {
                original_data_len: initial_len as u32,
                key: *wa_key,
            });
            let key_ptr: *const KeySlot = &*key_slot;
            key_slots.push(key_slot);
            // SAFETY: the Box stays allocated in `key_slots` until `run_one`
            // returns, after all `AccountInfo`s have been dropped.
            let key_ref: &Pubkey = unsafe { &(*key_ptr).key };
            unique_infos.push(AccountInfo::new(
                key_ref,
                is_signer,
                is_writable,
                lamports,
                data_slice,
                owner,
                *executable,
                0,
            ));
        }
        let mut infos: Vec<AccountInfo> = Vec::with_capacity(instruction.accounts.len());
        for meta in &instruction.accounts {
            infos.push(
                unique_infos
                    .iter()
                    .find(|info| *info.key == meta.pubkey)
                    .expect("unique info exists")
                    .clone(),
            );
        }
        let update_sources: Vec<(Pubkey, AccountInfo)> = unique_infos
            .iter()
            .map(|info| (*info.key, info.clone()))
            .collect();

        let res = if program_id == ed25519_program::ID {
            verify_ed25519_instruction(instruction)
        } else if program_id == openbet_solana::id() {
            CURRENT_PROGRAM.with(|c| c.set(program_id));
            openbet_solana::process_instruction(&program_id, &infos, &instruction.data)
        } else if program_id == SPL_TOKEN_PROGRAM_ID {
            emulate_spl_token(instruction, &infos, &[])
        } else {
            Err(ProgramError::IncorrectProgramId)
        };

        for (key, info) in &update_sources {
            let data_len = info
                .data
                .try_borrow()
                .map(|guard| guard.len())
                .map_err(|_| ProgramError::AccountBorrowFailed)?;
            updates.push((*key, data_len, *info.owner));
        }
        res
    };
    result?;

    for (key, data_len, owner) in updates {
        let wa = working
            .iter_mut()
            .find(|wa| wa.key == key)
            .expect("account ensured above");
        let padded = padded_buffers
            .iter()
            .find(|(buffered_key, _)| *buffered_key == key)
            .map(|(_, buffer)| buffer)
            .expect("padded buffer exists");
        if 8 + data_len > padded.capacity() || data_len > wa.data.capacity() {
            return Err(ProgramError::AccountDataTooSmall);
        }
        // SAFETY: `data_len` was produced from the slice into this exact padded
        // buffer and stays within its capacity.
        let new_bytes = unsafe { std::slice::from_raw_parts(padded.as_ptr().add(8), data_len) };
        wa.data.clear();
        wa.data.extend_from_slice(new_bytes);
        *wa.owner = owner;
    }
    // Keep key slots alive through the commit loop (referenced by AccountInfos).
    drop(key_slots);
    Ok(())
}

// ---------------------------------------------------------------------------
// Account meta helpers
// ---------------------------------------------------------------------------

/// Writable, non-signer meta.
pub fn writable(key: Pubkey) -> AccountMeta {
    AccountMeta::new(key, false)
}

/// Read-only, non-signer meta.
pub fn readonly(key: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(key, false)
}

/// Writable signer meta.
pub fn signer_writable(key: Pubkey) -> AccountMeta {
    AccountMeta::new(key, true)
}

/// Read-only signer meta.
pub fn signer(key: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(key, true)
}

/// Build an OpenBet instruction with explicit accounts.
pub fn ix(data: OpenBetInstruction, accounts: Vec<AccountMeta>) -> Instruction {
    Instruction {
        program_id: openbet_solana::id(),
        accounts,
        data: data.pack(),
    }
}

/// System program account meta (read-only).
pub fn system_meta() -> AccountMeta {
    readonly(system_program::ID)
}

/// Instructions sysvar account meta (read-only).
pub fn instructions_sysvar_meta() -> AccountMeta {
    readonly(INSTRUCTIONS_SYSVAR_ID)
}

/// Common test fixtures: a mint, an authority and helper token accounts.
pub struct Env {
    pub svm: TestSvm,
    pub mint: Pubkey,
    pub decimals: u8,
    pub next_key_seed: u8,
}

impl Env {
    /// Create a fresh environment with one allowlisted Classic SPL USDC mint (`decimals = 6`).
    pub fn new() -> Self {
        let mut svm = TestSvm::new();
        #[cfg(not(feature = "devnet-mints"))]
        let mint = openbet_solana::token_utils::USDC_MAINNET_MINT;
        #[cfg(feature = "devnet-mints")]
        let mint = openbet_solana::token_utils::USDC_DEVNET_MINT;
        svm.add_mint(mint, 6, Pubkey::new_from_array([0xAB; 32]));
        Self {
            svm,
            mint,
            decimals: 6,
            next_key_seed: 1,
        }
    }

    /// Create a fresh deterministic pubkey for token accounts / vaults under test.
    pub fn fresh_key(&mut self) -> Pubkey {
        let seed = self.next_key_seed;
        self.next_key_seed = self.next_key_seed.wrapping_add(1);
        Pubkey::new_from_array([seed; 32])
    }

    /// Fund `owner` with a token account holding `amount` and return its pubkey.
    pub fn fund_token_account(&mut self, owner: Pubkey, amount: u64) -> Pubkey {
        let key = self.fresh_key();
        self.svm.add_token_account(key, self.mint, owner, amount);
        key
    }

    /// `Rent::minimum_balance(space)` under the current rent.
    pub fn rent_min(space: usize) -> u64 {
        Rent::default().minimum_balance(space)
    }
}

impl Default for Env {
    fn default() -> Self {
        Self::new()
    }
}

/// Convert a `Pubkey` into a fresh deterministic pubkey for arbitrary test roles.
pub fn pubkey_from_byte(byte: u8) -> Pubkey {
    Pubkey::new_from_array([byte; 32])
}

/// Build a `MultisigInlineConfig`.
pub fn inline_config(
    witnesses: Vec<Pubkey>,
    threshold: u8,
    allow_early_resolve: bool,
    forbid_staked_witness: bool,
) -> ResolverSpec {
    ResolverSpec::SocialMultisigInline(MultisigInlineConfig {
        witnesses,
        threshold,
        allow_early_resolve,
        forbid_staked_witness,
    })
}

/// Build a `MultisigSetConfig`.
pub fn set_config(
    witness_set: Pubkey,
    witness_count: u8,
    threshold: u8,
    allow_early_resolve: bool,
    forbid_staked_witness: bool,
) -> ResolverSpec {
    ResolverSpec::SocialMultisigSet(MultisigSetConfig {
        witness_set,
        witness_count,
        threshold,
        allow_early_resolve,
        forbid_staked_witness,
    })
}

/// Build an `OptimisticConfig` wrapped in `ResolverSpec::OptimisticBond`.
#[allow(clippy::too_many_arguments)]
pub fn optimistic_config(
    bond_amount: u64,
    challenge_window: u64,
    settlement_buffer: u64,
    arbiters: OptimisticArbiterSpec,
    arbiter_threshold: u8,
    allow_early_propose: bool,
    forbid_staked_arbiter: bool,
) -> ResolverSpec {
    ResolverSpec::OptimisticBond(OptimisticConfig {
        bond_amount,
        challenge_window,
        settlement_buffer,
        arbiters,
        arbiter_threshold,
        allow_early_propose,
        forbid_staked_arbiter,
    })
}

/// Build a `PythConfig`.
pub fn pyth_config(
    feed_id: [u8; 32],
    target_price: i64,
    expected_expo: i32,
    max_conf: u64,
    mode: PriceMode,
    max_staleness: u64,
    touch_challenge_window: u64,
) -> PythConfig {
    PythConfig {
        feed_id,
        target_price,
        expected_expo,
        max_conf,
        mode,
        max_staleness,
        touch_challenge_window,
    }
}

/// Encode a synthetic Pyth `PriceUpdateV2` account owned by `owner`.
#[allow(clippy::too_many_arguments)]
pub fn build_price_update_v2(
    owner: Pubkey,
    write_authority: Pubkey,
    verification_level: u8,
    feed_id: [u8; 32],
    price: i64,
    conf: u64,
    expo: i32,
    publish_time: i64,
    prev_publish_time: i64,
) -> AccountRecord {
    let mut data = vec![0u8; 133];
    data[0..8].copy_from_slice(&[34, 241, 35, 99, 157, 126, 244, 205]);
    data[8..40].copy_from_slice(write_authority.as_ref());
    data[40] = verification_level;
    data[41..73].copy_from_slice(&feed_id);
    data[73..81].copy_from_slice(&price.to_le_bytes());
    data[81..89].copy_from_slice(&conf.to_le_bytes());
    data[89..93].copy_from_slice(&expo.to_le_bytes());
    data[93..101].copy_from_slice(&publish_time.to_le_bytes());
    data[101..109].copy_from_slice(&prev_publish_time.to_le_bytes());
    let ema_price: i64 = price;
    data[109..117].copy_from_slice(&ema_price.to_le_bytes());
    data[117..125].copy_from_slice(&conf.to_le_bytes());
    data[125..133].copy_from_slice(&0u64.to_le_bytes());
    AccountRecord {
        lamports: 1_000_000,
        owner,
        data,
        executable: false,
    }
}

/// Maximum array sizes exposed for assertions in tests.
pub const MAX_OUTCOMES: usize = MAX_POOL_OUTCOMES;
/// Maximum witness count exposed for assertions in tests.
pub const MAX_WITNESS_COUNT: usize = MAX_WITNESSES;

/// Convenience: `Result` assertion helper returning the custom error code.
pub fn custom_code(result: Result<usize, ProgramError>) -> Option<u32> {
    match result {
        Err(ProgramError::Custom(code)) => Some(code),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Instruction builders (single source of truth for account ordering)
// ---------------------------------------------------------------------------

/// Derived PDAs for a 1v1 `BetAccount`.
pub struct BetPdas {
    pub bet: Pubkey,
    pub bet_bump: u8,
    pub vault_auth: Pubkey,
    pub auth_bump: u8,
    pub vault: Pubkey,
    pub vault_bump: u8,
}

/// Derive all bet PDAs.
pub fn bet_pdas(maker: &Pubkey, bet_seed: u64) -> BetPdas {
    let program_id = openbet_solana::id();
    let (bet, bet_bump) = openbet_solana::pda::derive_bet_pda(&program_id, maker, bet_seed);
    let (vault_auth, auth_bump) = openbet_solana::pda::derive_bet_auth_pda(&program_id, &bet);
    let (vault, vault_bump) = openbet_solana::pda::derive_bet_vault_pda(&program_id, &bet);
    BetPdas {
        bet,
        bet_bump,
        vault_auth,
        auth_bump,
        vault,
        vault_bump,
    }
}

/// Derived PDAs for a `PoolAccount`.
pub struct PoolPdas {
    pub pool: Pubkey,
    pub pool_bump: u8,
    pub vault_auth: Pubkey,
    pub auth_bump: u8,
    pub vault: Pubkey,
    pub vault_bump: u8,
}

/// Derive all pool PDAs.
pub fn pool_pdas(creator: &Pubkey, pool_seed: u64) -> PoolPdas {
    let program_id = openbet_solana::id();
    let (pool, pool_bump) = openbet_solana::pda::derive_pool_pda(&program_id, creator, pool_seed);
    let (vault_auth, auth_bump) = openbet_solana::pda::derive_pool_auth_pda(&program_id, &pool);
    let (vault, vault_bump) = openbet_solana::pda::derive_pool_vault_pda(&program_id, &pool);
    PoolPdas {
        pool,
        pool_bump,
        vault_auth,
        auth_bump,
        vault,
        vault_bump,
    }
}

/// Derive the position PDA for `(pool, bettor)`.
pub fn position_pda(pool: &Pubkey, bettor: &Pubkey) -> (Pubkey, u8) {
    let program_id = openbet_solana::id();
    openbet_solana::pda::derive_position_pda(&program_id, pool, bettor)
}

/// Derive the tally PDA for `(market, outcome)`.
pub fn tally_pda(market: &Pubkey, outcome: u8) -> (Pubkey, u8) {
    let program_id = openbet_solana::id();
    openbet_solana::pda::derive_tally_pda(&program_id, market, outcome)
}

/// Derive the witness-set PDA for `(creator, set_seed)`.
pub fn witness_set_pda(creator: &Pubkey, set_seed: u64) -> (Pubkey, u8) {
    let program_id = openbet_solana::id();
    openbet_solana::pda::derive_witness_set_pda(&program_id, creator, set_seed)
}

/// Parameters of `CreateBet`.
#[derive(Clone)]
pub struct BetParams {
    /// Bet seed.
    pub bet_seed: u64,
    /// Designated taker (`Pubkey::default()` for open link).
    pub designated_taker: Pubkey,
    /// Maker stake.
    pub maker_stake: u64,
    /// Taker stake.
    pub taker_stake: u64,
    /// Accept deadline.
    pub accept_deadline: i64,
    /// Expiry.
    pub expiry: i64,
    /// Resolve deadline.
    pub resolve_deadline: i64,
    /// Terms hash.
    pub terms_hash: [u8; 32],
    /// Resolution spec.
    pub resolver: ResolverSpec,
}

/// Build `CreateBet`.
#[allow(clippy::too_many_arguments)]
pub fn create_bet_ix(
    mint: Pubkey,
    maker: Pubkey,
    pdas: &BetPdas,
    maker_ata: Pubkey,
    params: &BetParams,
    optional: Option<AccountMeta>,
) -> Instruction {
    let mut accounts = vec![
        signer_writable(maker),
        writable(pdas.bet),
        readonly(pdas.vault_auth),
        writable(pdas.vault),
        readonly(mint),
        writable(maker_ata),
        readonly(SPL_TOKEN_PROGRAM_ID),
        system_meta(),
        readonly(solana_program::sysvar::rent::ID),
    ];
    if let Some(meta) = optional {
        accounts.push(meta);
    }
    ix(
        OpenBetInstruction::CreateBet {
            bet_seed: params.bet_seed,
            designated_taker: params.designated_taker,
            maker_stake: params.maker_stake,
            taker_stake: params.taker_stake,
            accept_deadline: params.accept_deadline,
            expiry: params.expiry,
            resolve_deadline: params.resolve_deadline,
            terms_hash: params.terms_hash,
            resolver: params.resolver.clone(),
        },
        accounts,
    )
}

/// Build `CancelBet`.
pub fn cancel_bet_ix(
    maker: Pubkey,
    pdas: &BetPdas,
    mint: Pubkey,
    recipient: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::CancelBet,
        vec![
            signer(maker),
            writable(pdas.bet),
            readonly(pdas.vault_auth),
            writable(pdas.vault),
            readonly(mint),
            writable(recipient),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `AcceptBet`.
pub fn accept_bet_ix(
    taker: Pubkey,
    pdas: &BetPdas,
    mint: Pubkey,
    taker_ata: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::AcceptBet,
        vec![
            signer_writable(taker),
            writable(pdas.bet),
            writable(pdas.vault),
            readonly(mint),
            writable(taker_ata),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `RecordWitnessVotes`.
pub fn record_witness_votes_ix(
    payer: Pubkey,
    market: Pubkey,
    tally: Pubkey,
    market_kind: u8,
    outcome: u8,
    ed25519_ix_index: Option<u8>,
    remaining: Vec<AccountMeta>,
) -> Instruction {
    let mut accounts = vec![
        signer_writable(payer),
        writable(market),
        writable(tally),
        system_meta(),
    ];
    accounts.extend(remaining);
    ix(
        OpenBetInstruction::RecordWitnessVotes {
            market_kind,
            outcome,
            ed25519_ix_index,
        },
        accounts,
    )
}

/// Build `ResolveBet`.
pub fn resolve_bet_ix(bet: Pubkey, proof: Pubkey, outcome_or_flag: u8) -> Instruction {
    ix(
        OpenBetInstruction::ResolveBet { outcome_or_flag },
        vec![writable(bet), readonly(proof)],
    )
}

/// Build `ApproveMutualResolveBet`.
pub fn approve_mutual_resolve_ix(
    participant: Pubkey,
    bet: Pubkey,
    outcome: u8,
    deadline: i64,
) -> Instruction {
    ix(
        OpenBetInstruction::ApproveMutualResolveBet { outcome, deadline },
        vec![signer(participant), writable(bet)],
    )
}

/// Build `MutualResolveBet`.
pub fn mutual_resolve_ix(
    bet: Pubkey,
    outcome: u8,
    deadline: i64,
    ed25519_ix_index: u8,
) -> Instruction {
    ix(
        OpenBetInstruction::MutualResolveBet {
            outcome,
            deadline,
            ed25519_ix_index,
        },
        vec![writable(bet), instructions_sysvar_meta()],
    )
}

/// Build `TriggerTimeoutVoidBet`.
pub fn trigger_timeout_void_bet_ix(bet: Pubkey) -> Instruction {
    ix(
        OpenBetInstruction::TriggerTimeoutVoidBet,
        vec![writable(bet)],
    )
}

/// Build `ClaimBet`.
pub fn claim_bet_ix(
    claimant: Pubkey,
    pdas: &BetPdas,
    mint: Pubkey,
    recipient: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::ClaimBet,
        vec![
            signer(claimant),
            writable(pdas.bet),
            readonly(pdas.vault_auth),
            writable(pdas.vault),
            readonly(mint),
            writable(recipient),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Parameters of `CreatePool`.
#[derive(Clone)]
pub struct PoolParams {
    /// Pool seed.
    pub pool_seed: u64,
    /// Gate signer (`Pubkey::default()` for public pools).
    pub gate_signer: Pubkey,
    /// Betting close time.
    pub betting_close_time: i64,
    /// Expiry.
    pub expiry: i64,
    /// Resolve deadline.
    pub resolve_deadline: i64,
    /// Number of outcomes.
    pub num_outcomes: u8,
    /// Per-user stake cap (`0` = unlimited).
    pub max_stake_per_user: u64,
    /// Terms hash.
    pub terms_hash: [u8; 32],
    /// Resolver spec.
    pub resolver: ResolverSpec,
}

/// Build `CreatePool`.
#[allow(clippy::too_many_arguments)]
pub fn create_pool_ix(
    mint: Pubkey,
    creator: Pubkey,
    pdas: &PoolPdas,
    params: &PoolParams,
    optional: Option<AccountMeta>,
) -> Instruction {
    let mut accounts = vec![
        signer_writable(creator),
        writable(pdas.pool),
        readonly(pdas.vault_auth),
        writable(pdas.vault),
        readonly(mint),
        readonly(SPL_TOKEN_PROGRAM_ID),
        system_meta(),
        readonly(solana_program::sysvar::rent::ID),
    ];
    if let Some(meta) = optional {
        accounts.push(meta);
    }
    ix(
        OpenBetInstruction::CreatePool {
            pool_seed: params.pool_seed,
            gate_signer: params.gate_signer,
            betting_close_time: params.betting_close_time,
            expiry: params.expiry,
            resolve_deadline: params.resolve_deadline,
            num_outcomes: params.num_outcomes,
            max_stake_per_user: params.max_stake_per_user,
            terms_hash: params.terms_hash,
            resolver: params.resolver.clone(),
        },
        accounts,
    )
}

/// Build `PlaceBet`.
#[allow(clippy::too_many_arguments)]
pub fn place_bet_ix(
    bettor: Pubkey,
    pdas: &PoolPdas,
    position: Pubkey,
    mint: Pubkey,
    bettor_ata: Pubkey,
    outcome_id: u8,
    amount: u64,
    expected_user_total_before: Option<u64>,
    gate_deadline: i64,
    ed25519_ix_index: Option<u8>,
    extra_accounts: Vec<AccountMeta>,
) -> Instruction {
    let mut accounts = vec![
        signer_writable(bettor),
        writable(pdas.pool),
        writable(position),
        writable(pdas.vault),
        readonly(mint),
        writable(bettor_ata),
        readonly(SPL_TOKEN_PROGRAM_ID),
        system_meta(),
    ];
    accounts.extend(extra_accounts);
    ix(
        OpenBetInstruction::PlaceBet {
            outcome_id,
            amount,
            expected_user_total_before,
            gate_deadline,
            ed25519_ix_index,
        },
        accounts,
    )
}

/// Build `VoidUnmatchedPool`.
pub fn void_unmatched_pool_ix(pool: Pubkey) -> Instruction {
    ix(OpenBetInstruction::VoidUnmatchedPool, vec![writable(pool)])
}

/// Build `ResolvePool`.
pub fn resolve_pool_ix(pool: Pubkey, proof: Pubkey, outcome_or_flag: u8) -> Instruction {
    ix(
        OpenBetInstruction::ResolvePool { outcome_or_flag },
        vec![writable(pool), readonly(proof)],
    )
}

/// Build `TriggerTimeoutVoidPool`.
pub fn trigger_timeout_void_pool_ix(pool: Pubkey) -> Instruction {
    ix(
        OpenBetInstruction::TriggerTimeoutVoidPool,
        vec![writable(pool)],
    )
}

/// Build `ClaimPool`.
#[allow(clippy::too_many_arguments)]
pub fn claim_pool_ix(
    bettor: Pubkey,
    pdas: &PoolPdas,
    position: Pubkey,
    mint: Pubkey,
    recipient: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::ClaimPool,
        vec![
            signer(bettor),
            writable(pdas.pool),
            writable(position),
            readonly(pdas.vault_auth),
            writable(pdas.vault),
            readonly(mint),
            writable(recipient),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `CloseClaimedPosition`.
pub fn close_claimed_position_ix(
    bettor: Pubkey,
    pool: Pubkey,
    position: Pubkey,
    destination: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::CloseClaimedPosition,
        vec![
            signer(bettor),
            readonly(pool),
            writable(position),
            writable(destination),
        ],
    )
}

/// Build `CloseVoteTally`.
pub fn close_vote_tally_ix(
    payer: Pubkey,
    market: Pubkey,
    tally: Pubkey,
    destination: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::CloseVoteTally,
        vec![
            signer(payer),
            readonly(market),
            writable(tally),
            writable(destination),
        ],
    )
}

/// Build `InitWitnessSet`.
pub fn init_witness_set_ix(
    creator: Pubkey,
    witness_set: Pubkey,
    set_seed: u64,
    initial_witnesses: Vec<Pubkey>,
) -> Instruction {
    ix(
        OpenBetInstruction::InitWitnessSet {
            set_seed,
            initial_witnesses,
        },
        vec![
            signer_writable(creator),
            writable(witness_set),
            system_meta(),
        ],
    )
}

/// Build `AppendWitnesses`.
pub fn append_witnesses_ix(
    creator: Pubkey,
    witness_set: Pubkey,
    witnesses: Vec<Pubkey>,
) -> Instruction {
    ix(
        OpenBetInstruction::AppendWitnesses { witnesses },
        vec![signer(creator), writable(witness_set)],
    )
}

/// Build `FreezeWitnessSet`.
pub fn freeze_witness_set_ix(creator: Pubkey, witness_set: Pubkey) -> Instruction {
    ix(
        OpenBetInstruction::FreezeWitnessSet,
        vec![signer(creator), writable(witness_set)],
    )
}

// ---------------------------------------------------------------------------
// OptimisticBond resolver helpers & instruction builders
// ---------------------------------------------------------------------------

/// Derived PDAs for an `OptimisticBond` market.
pub struct OptimisticPdas {
    pub state: Pubkey,
    pub state_bump: u8,
    pub auth: Pubkey,
    pub auth_bump: u8,
    pub vault: Pubkey,
    pub vault_bump: u8,
}

/// Derive the optimistic state, authority and vault PDAs for `market`.
pub fn optimistic_pdas(market: &Pubkey) -> OptimisticPdas {
    let program_id = openbet_solana::id();
    let (state, state_bump) = openbet_solana::pda::derive_optimistic_state_pda(&program_id, market);
    let (auth, auth_bump) = openbet_solana::pda::derive_optimistic_auth_pda(&program_id, market);
    let (vault, vault_bump) = openbet_solana::pda::derive_optimistic_vault_pda(&program_id, market);
    OptimisticPdas {
        state,
        state_bump,
        auth,
        auth_bump,
        vault,
        vault_bump,
    }
}

/// Derive the optimistic tally PDA for `(market, ruling_outcome, refund_both_bonds)`.
pub fn optimistic_tally_pda(
    market: &Pubkey,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> (Pubkey, u8) {
    let program_id = openbet_solana::id();
    openbet_solana::pda::derive_optimistic_tally_pda(
        &program_id,
        market,
        ruling_outcome,
        refund_both_bonds,
    )
}

/// Build `ProposeOptimisticOutcome`.
#[allow(clippy::too_many_arguments)]
pub fn propose_optimistic_outcome_ix(
    proposer: Pubkey,
    market: Pubkey,
    pdas: &OptimisticPdas,
    mint: Pubkey,
    proposer_token_account: Pubkey,
    market_kind: u8,
    outcome: u8,
) -> Instruction {
    ix(
        OpenBetInstruction::ProposeOptimisticOutcome {
            market_kind,
            outcome,
        },
        vec![
            signer_writable(proposer),
            readonly(market),
            writable(pdas.state),
            readonly(pdas.auth),
            writable(pdas.vault),
            readonly(mint),
            writable(proposer_token_account),
            readonly(SPL_TOKEN_PROGRAM_ID),
            system_meta(),
            readonly(solana_program::sysvar::rent::ID),
        ],
    )
}

/// Build `ChallengeOptimisticOutcome`.
#[allow(clippy::too_many_arguments)]
pub fn challenge_optimistic_outcome_ix(
    challenger: Pubkey,
    market: Pubkey,
    pdas: &OptimisticPdas,
    mint: Pubkey,
    challenger_token_account: Pubkey,
    market_kind: u8,
) -> Instruction {
    ix(
        OpenBetInstruction::ChallengeOptimisticOutcome { market_kind },
        vec![
            signer_writable(challenger),
            readonly(market),
            writable(pdas.state),
            writable(pdas.vault),
            readonly(mint),
            writable(challenger_token_account),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `RecordArbitrateVotes`.
#[allow(clippy::too_many_arguments)]
pub fn record_arbitrate_votes_ix(
    payer: Pubkey,
    market: Pubkey,
    state: Pubkey,
    tally: Pubkey,
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
    ed25519_ix_index: Option<u8>,
    remaining: Vec<AccountMeta>,
) -> Instruction {
    let mut accounts = vec![
        signer_writable(payer),
        readonly(market),
        readonly(state),
        writable(tally),
        system_meta(),
    ];
    accounts.extend(remaining);
    ix(
        OpenBetInstruction::RecordArbitrateVotes {
            market_kind,
            ruling_outcome,
            refund_both_bonds,
            ed25519_ix_index,
        },
        accounts,
    )
}

/// Build `ArbitrateOptimisticOutcome`.
pub fn arbitrate_optimistic_outcome_ix(
    market: Pubkey,
    state: Pubkey,
    tally: Pubkey,
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> Instruction {
    ix(
        OpenBetInstruction::ArbitrateOptimisticOutcome {
            market_kind,
            ruling_outcome,
            refund_both_bonds,
        },
        vec![readonly(market), writable(state), readonly(tally)],
    )
}

/// Build `ClaimOptimisticBond`.
#[allow(clippy::too_many_arguments)]
pub fn claim_optimistic_bond_ix(
    claimant: Pubkey,
    market: Pubkey,
    pdas: &OptimisticPdas,
    mint: Pubkey,
    recipient: Pubkey,
    market_kind: u8,
) -> Instruction {
    ix(
        OpenBetInstruction::ClaimOptimisticBond { market_kind },
        vec![
            signer(claimant),
            readonly(market),
            writable(pdas.state),
            readonly(pdas.auth),
            writable(pdas.vault),
            readonly(mint),
            writable(recipient),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `CloseOptimisticState`.
#[allow(clippy::too_many_arguments)]
pub fn close_optimistic_state_ix(
    proposer: Pubkey,
    market: Pubkey,
    pdas: &OptimisticPdas,
    mint: Pubkey,
    dust_recipient: Pubkey,
    destination: Pubkey,
    market_kind: u8,
) -> Instruction {
    ix(
        OpenBetInstruction::CloseOptimisticState { market_kind },
        vec![
            signer(proposer),
            readonly(market),
            writable(pdas.state),
            readonly(pdas.auth),
            writable(pdas.vault),
            readonly(mint),
            writable(dust_recipient),
            writable(destination),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `CloseOptimisticTally`.
#[allow(clippy::too_many_arguments)]
pub fn close_optimistic_tally_ix(
    payer: Pubkey,
    market: Pubkey,
    state: Pubkey,
    tally: Pubkey,
    destination: Pubkey,
    market_kind: u8,
    ruling_outcome: u8,
    refund_both_bonds: bool,
) -> Instruction {
    ix(
        OpenBetInstruction::CloseOptimisticTally {
            market_kind,
            ruling_outcome,
            refund_both_bonds,
        },
        vec![
            signer(payer),
            readonly(market),
            readonly(state),
            writable(tally),
            writable(destination),
        ],
    )
}

// ---------------------------------------------------------------------------
// v1.2 tombstone closure & partial-fill order builders
// ---------------------------------------------------------------------------

/// Derived PDAs for an `OrderAccount`.
pub struct OrderPdas {
    pub order: Pubkey,
    pub order_bump: u8,
    pub vault_auth: Pubkey,
    pub auth_bump: u8,
    pub vault: Pubkey,
    pub vault_bump: u8,
}

/// Derive all order PDAs for `(maker, order_seed)`.
pub fn order_pdas(maker: &Pubkey, order_seed: u64) -> OrderPdas {
    let program_id = openbet_solana::id();
    let (order, order_bump) = openbet_solana::pda::derive_order_pda(&program_id, maker, order_seed);
    let (vault_auth, auth_bump) = openbet_solana::pda::derive_order_auth_pda(&program_id, &order);
    let (vault, vault_bump) = openbet_solana::pda::derive_order_vault_pda(&program_id, &order);
    OrderPdas {
        order,
        order_bump,
        vault_auth,
        auth_bump,
        vault,
        vault_bump,
    }
}

/// Derive the order fill PDA for `(order, filler)`.
pub fn order_fill_pda(order: &Pubkey, filler: &Pubkey) -> (Pubkey, u8) {
    let program_id = openbet_solana::id();
    openbet_solana::pda::derive_order_fill_pda(&program_id, order, filler)
}

/// Parameters of `CreateOrder`.
#[derive(Clone)]
pub struct OrderParams {
    pub order_seed: u64,
    pub gate_signer: Pubkey,
    pub total_maker_stake: u64,
    pub total_taker_stake: u64,
    pub min_fill_amount: u64,
    pub max_fill_per_user: u64,
    pub fill_close_time: i64,
    pub expiry: i64,
    pub resolve_deadline: i64,
    pub terms_hash: [u8; 32],
    pub resolver: ResolverSpec,
}

/// Build `CreateOrder`.
#[allow(clippy::too_many_arguments)]
pub fn create_order_ix(
    mint: Pubkey,
    maker: Pubkey,
    pdas: &OrderPdas,
    maker_ata: Pubkey,
    params: &OrderParams,
    optional: Option<AccountMeta>,
) -> Instruction {
    let mut accounts = vec![
        signer_writable(maker),
        writable(pdas.order),
        readonly(pdas.vault_auth),
        writable(pdas.vault),
        readonly(mint),
        writable(maker_ata),
        readonly(SPL_TOKEN_PROGRAM_ID),
        system_meta(),
        readonly(solana_program::sysvar::rent::ID),
    ];
    if let Some(meta) = optional {
        accounts.push(meta);
    }
    ix(
        OpenBetInstruction::CreateOrder {
            order_seed: params.order_seed,
            gate_signer: params.gate_signer,
            total_maker_stake: params.total_maker_stake,
            total_taker_stake: params.total_taker_stake,
            min_fill_amount: params.min_fill_amount,
            max_fill_per_user: params.max_fill_per_user,
            fill_close_time: params.fill_close_time,
            expiry: params.expiry,
            resolve_deadline: params.resolve_deadline,
            terms_hash: params.terms_hash,
            resolver: params.resolver.clone(),
        },
        accounts,
    )
}

/// Build `FillOrder`.
#[allow(clippy::too_many_arguments)]
pub fn fill_order_ix(
    filler: Pubkey,
    pdas: &OrderPdas,
    order_fill: Pubkey,
    mint: Pubkey,
    filler_ata: Pubkey,
    amount: u64,
    expected_user_fill_before: Option<u64>,
    gate_deadline: i64,
    ed25519_ix_index: Option<u8>,
    extra_accounts: Vec<AccountMeta>,
) -> Instruction {
    let mut accounts = vec![
        signer_writable(filler),
        writable(pdas.order),
        writable(order_fill),
        writable(pdas.vault),
        readonly(mint),
        writable(filler_ata),
        readonly(SPL_TOKEN_PROGRAM_ID),
        system_meta(),
    ];
    accounts.extend(extra_accounts);
    ix(
        OpenBetInstruction::FillOrder {
            amount,
            expected_user_fill_before,
            gate_deadline,
            ed25519_ix_index,
        },
        accounts,
    )
}

/// Build `CancelOrder`.
pub fn cancel_order_ix(
    maker: Pubkey,
    pdas: &OrderPdas,
    mint: Pubkey,
    recipient: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::CancelOrder,
        vec![
            signer(maker),
            writable(pdas.order),
            readonly(pdas.vault_auth),
            writable(pdas.vault),
            readonly(mint),
            writable(recipient),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `VoidUnmatchedOrder`.
pub fn void_unmatched_order_ix(order: Pubkey) -> Instruction {
    ix(
        OpenBetInstruction::VoidUnmatchedOrder,
        vec![writable(order)],
    )
}

/// Build `WithdrawUnmatchedOrder`.
pub fn withdraw_unmatched_order_ix(
    maker: Pubkey,
    pdas: &OrderPdas,
    mint: Pubkey,
    recipient: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::WithdrawUnmatchedOrder,
        vec![
            signer(maker),
            writable(pdas.order),
            readonly(pdas.vault_auth),
            writable(pdas.vault),
            readonly(mint),
            writable(recipient),
            readonly(SPL_TOKEN_PROGRAM_ID),
        ],
    )
}

/// Build `ResolveOrder`.
pub fn resolve_order_ix(order: Pubkey, proof: Pubkey, outcome_or_flag: u8) -> Instruction {
    ix(
        OpenBetInstruction::ResolveOrder { outcome_or_flag },
        vec![writable(order), readonly(proof)],
    )
}

/// Build `TriggerTimeoutVoidOrder`.
pub fn trigger_timeout_void_order_ix(order: Pubkey) -> Instruction {
    ix(
        OpenBetInstruction::TriggerTimeoutVoidOrder,
        vec![writable(order)],
    )
}

/// Build `ClaimOrder`.
pub fn claim_order_ix(
    claimant: Pubkey,
    pdas: &OrderPdas,
    mint: Pubkey,
    recipient: Pubkey,
    order_fill: Option<Pubkey>,
) -> Instruction {
    let mut accounts = vec![
        signer(claimant),
        writable(pdas.order),
        readonly(pdas.vault_auth),
        writable(pdas.vault),
        readonly(mint),
        writable(recipient),
        readonly(SPL_TOKEN_PROGRAM_ID),
    ];
    if let Some(fill) = order_fill {
        accounts.push(writable(fill));
    }
    ix(OpenBetInstruction::ClaimOrder, accounts)
}

/// Build `CloseBet`.
#[allow(clippy::too_many_arguments)]
pub fn close_bet_ix(
    maker: Pubkey,
    pdas: &BetPdas,
    mint: Pubkey,
    dust_recipient: Pubkey,
    destination: Pubkey,
    optimistic_state: Option<Pubkey>,
) -> Instruction {
    let mut accounts = vec![
        signer(maker),
        writable(pdas.bet),
        readonly(pdas.vault_auth),
        writable(pdas.vault),
        readonly(mint),
        writable(dust_recipient),
        writable(destination),
        readonly(SPL_TOKEN_PROGRAM_ID),
    ];
    if let Some(state) = optimistic_state {
        accounts.push(readonly(state));
    }
    ix(OpenBetInstruction::CloseBet, accounts)
}

/// Build `ClosePool`.
#[allow(clippy::too_many_arguments)]
pub fn close_pool_ix(
    creator: Pubkey,
    pdas: &PoolPdas,
    mint: Pubkey,
    dust_recipient: Pubkey,
    destination: Pubkey,
    optimistic_state: Option<Pubkey>,
) -> Instruction {
    let mut accounts = vec![
        signer(creator),
        writable(pdas.pool),
        readonly(pdas.vault_auth),
        writable(pdas.vault),
        readonly(mint),
        writable(dust_recipient),
        writable(destination),
        readonly(SPL_TOKEN_PROGRAM_ID),
    ];
    if let Some(state) = optimistic_state {
        accounts.push(readonly(state));
    }
    ix(OpenBetInstruction::ClosePool, accounts)
}

/// Build `CloseOrder`.
#[allow(clippy::too_many_arguments)]
pub fn close_order_ix(
    maker: Pubkey,
    pdas: &OrderPdas,
    mint: Pubkey,
    dust_recipient: Pubkey,
    destination: Pubkey,
    optimistic_state: Option<Pubkey>,
) -> Instruction {
    let mut accounts = vec![
        signer(maker),
        writable(pdas.order),
        readonly(pdas.vault_auth),
        writable(pdas.vault),
        readonly(mint),
        writable(dust_recipient),
        writable(destination),
        readonly(SPL_TOKEN_PROGRAM_ID),
    ];
    if let Some(state) = optimistic_state {
        accounts.push(readonly(state));
    }
    ix(OpenBetInstruction::CloseOrder, accounts)
}

/// Build `CloseOrderFill`.
pub fn close_order_fill_ix(
    filler: Pubkey,
    order: Pubkey,
    order_fill: Pubkey,
    destination: Pubkey,
) -> Instruction {
    ix(
        OpenBetInstruction::CloseOrderFill,
        vec![
            signer(filler),
            readonly(order),
            writable(order_fill),
            writable(destination),
        ],
    )
}

/// Build a raw Classic SPL Token `Transfer` (tag 3) instruction.
pub fn spl_transfer_ix(
    source: Pubkey,
    destination: Pubkey,
    authority: Pubkey,
    amount: u64,
) -> Instruction {
    let mut data = Vec::with_capacity(9);
    data.push(3u8);
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: SPL_TOKEN_PROGRAM_ID,
        accounts: vec![writable(source), writable(destination), signer(authority)],
        data,
    }
}
