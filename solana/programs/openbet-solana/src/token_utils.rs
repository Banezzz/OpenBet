//! Zero-external-crate Classic SPL Token boundary.
//!
//! v1 strictly supports the Classic SPL Token program
//! (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) and rejects Token-2022
//! mints/accounts at the owner check. Every deposit uses `TransferChecked`
//! (tag 12) and asserts an exact vault balance delta; every payout is
//! `TransferChecked` signed by the market vault authority PDA.

use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
};

use crate::{error::OpenBetSolanaError, pda::create_pda_account_safe};

/// Classic SPL Token program ID.
pub const SPL_TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

/// Native SOL wrapper (`wSOL`, 9 decimals — all Solana clusters).
pub const WSOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
/// Circle USD Coin on Solana Mainnet-Beta (`USDC`, 6 decimals).
pub const USDC_MAINNET_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
/// Tether USD on Solana Mainnet-Beta (`USDT`, 6 decimals).
pub const USDT_MAINNET_MINT: Pubkey = pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
/// Circle USD Coin on Solana Devnet (`USDC`, 6 decimals — enabled only under `devnet-mints`).
pub const USDC_DEVNET_MINT: Pubkey = pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
/// Tether USD on Solana Devnet (`USDT`, 6 decimals — enabled only under `devnet-mints`).
pub const USDT_DEVNET_MINT: Pubkey = pubkey!("EJwZgeZrdC8TXTQbQBoL6bfuAnFUUy1PVCMB4DYPzVaS");

/// Serialized size of a Classic SPL Token mint.
pub const MINT_ACCOUNT_LEN: usize = 82;
/// Serialized size of a Classic SPL Token token account.
pub const TOKEN_ACCOUNT_LEN: usize = 165;

/// Offset of `Mint::decimals`.
const MINT_DECIMALS_OFFSET: usize = 44;
/// Offset of `Mint::is_initialized`.
const MINT_IS_INITIALIZED_OFFSET: usize = 45;

/// Offset of `Account::state`.
const TOKEN_STATE_OFFSET: usize = 108;
/// Offset of `Account::delegate` (`COption<Pubkey>` tag).
const TOKEN_DELEGATE_TAG_OFFSET: usize = 72;
/// Offset of `Account::close_authority` (`COption<Pubkey>` tag).
const TOKEN_CLOSE_AUTHORITY_TAG_OFFSET: usize = 129;

/// Classic SPL Token `AccountState::Initialized`.
const TOKEN_STATE_INITIALIZED: u8 = 1;

/// SPL Token instruction tag: `InitializeAccount3`.
const SPL_IX_INITIALIZE_ACCOUNT3: u8 = 18;
/// SPL Token instruction tag: `TransferChecked`.
const SPL_IX_TRANSFER_CHECKED: u8 = 12;
/// SPL Token instruction tag: `CloseAccount`.
const SPL_IX_CLOSE_ACCOUNT: u8 = 9;

/// Parsed Classic SPL Token mint.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClassicMint {
    /// Mint decimals.
    pub decimals: u8,
}

/// Parsed Classic SPL Token account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClassicTokenAccount {
    /// Mint the account is bound to.
    pub mint: Pubkey,
    /// Account authority.
    pub owner: Pubkey,
    /// Token amount.
    pub amount: u64,
    /// Whether a delegate is set.
    pub has_delegate: bool,
    /// Whether a close authority is set.
    pub has_close_authority: bool,
}

/// Verify that `token_program_info` is the Classic SPL Token program.
pub fn require_classic_token_program(token_program_info: &AccountInfo) -> ProgramResult {
    if token_program_info.key != &SPL_TOKEN_PROGRAM_ID {
        return Err(OpenBetSolanaError::UnsupportedTokenProgram.into());
    }
    Ok(())
}

/// Returns `true` when `mint` belongs to the `{SOL/wSOL, USDC, USDT}` collateral allowlist.
#[cfg(not(feature = "devnet-mints"))]
pub fn is_supported_mint(mint: &Pubkey) -> bool {
    mint == &WSOL_MINT || mint == &USDC_MAINNET_MINT || mint == &USDT_MAINNET_MINT
}

/// Returns `true` when `mint` belongs to the Devnet `{SOL/wSOL, USDC, USDT}` collateral allowlist.
#[cfg(feature = "devnet-mints")]
pub fn is_supported_mint(mint: &Pubkey) -> bool {
    mint == &WSOL_MINT
        || mint == &USDC_DEVNET_MINT
        || mint == &USDT_DEVNET_MINT
        || mint == &USDC_MAINNET_MINT
        || mint == &USDT_MAINNET_MINT
}

/// Verify that `mint` is in the `{SOL/wSOL, USDC, USDT}` collateral allowlist.
pub fn require_supported_mint(mint: &Pubkey) -> ProgramResult {
    if !is_supported_mint(mint) {
        return Err(OpenBetSolanaError::UnsupportedMint.into());
    }
    Ok(())
}

/// Parse and validate a Classic SPL Token mint account.
pub fn parse_classic_mint(mint_info: &AccountInfo) -> Result<ClassicMint, ProgramError> {
    if mint_info.owner != &SPL_TOKEN_PROGRAM_ID {
        return Err(OpenBetSolanaError::UnsupportedTokenProgram.into());
    }
    let data = mint_info.try_borrow_data()?;
    if data.len() != MINT_ACCOUNT_LEN {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    if data[MINT_IS_INITIALIZED_OFFSET] != 1 {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    require_supported_mint(mint_info.key)?;
    Ok(ClassicMint {
        decimals: data[MINT_DECIMALS_OFFSET],
    })
}

/// Parse and validate a Classic SPL Token account for `expected_mint`.
///
/// Rejects uninitialized (`0`) and frozen (`2`) accounts.
pub fn parse_classic_token_account(
    account_info: &AccountInfo,
    expected_mint: &Pubkey,
) -> Result<ClassicTokenAccount, ProgramError> {
    if account_info.owner != &SPL_TOKEN_PROGRAM_ID {
        return Err(OpenBetSolanaError::UnsupportedTokenProgram.into());
    }
    let data = account_info.try_borrow_data()?;
    if data.len() != TOKEN_ACCOUNT_LEN {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    if data[TOKEN_STATE_OFFSET] != TOKEN_STATE_INITIALIZED {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let mint = Pubkey::new_from_array(
        data[0..32]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    );
    if &mint != expected_mint {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let owner = Pubkey::new_from_array(
        data[32..64]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    );
    let amount = u64::from_le_bytes(
        data[64..72]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    );
    let has_delegate = u32::from_le_bytes(
        data[TOKEN_DELEGATE_TAG_OFFSET..TOKEN_DELEGATE_TAG_OFFSET + 4]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    ) != 0;
    let has_close_authority = u32::from_le_bytes(
        data[TOKEN_CLOSE_AUTHORITY_TAG_OFFSET..TOKEN_CLOSE_AUTHORITY_TAG_OFFSET + 4]
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?,
    ) != 0;
    Ok(ClassicTokenAccount {
        mint,
        owner,
        amount,
        has_delegate,
        has_close_authority,
    })
}

/// Parse and validate a program-owned vault token account: authority, no
/// delegate and no close authority.
pub fn parse_classic_vault(
    vault_info: &AccountInfo,
    expected_mint: &Pubkey,
    expected_authority: &Pubkey,
) -> Result<ClassicTokenAccount, ProgramError> {
    let vault = parse_classic_token_account(vault_info, expected_mint)?;
    if &vault.owner != expected_authority || vault.has_delegate || vault.has_close_authority {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    Ok(vault)
}

/// Create a 165-byte PDA token account owned by the Classic SPL Token program and
/// initialize it with `InitializeAccount3` (tag 18) to `vault_authority`.
#[allow(clippy::too_many_arguments)]
pub fn initialize_vault_token_account<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    vault_info: &AccountInfo<'a>,
    mint_info: &AccountInfo<'a>,
    token_program_info: &AccountInfo<'a>,
    system_program_info: &AccountInfo<'a>,
    expected_vault_pda: &Pubkey,
    vault_authority: &Pubkey,
    vault_signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_classic_token_program(token_program_info)?;
    // Validate the mint before creating anything.
    let _mint = parse_classic_mint(mint_info)?;
    create_pda_account_safe(
        program_id,
        payer,
        vault_info,
        system_program_info,
        expected_vault_pda,
        TOKEN_ACCOUNT_LEN,
        &SPL_TOKEN_PROGRAM_ID,
        vault_signer_seeds,
    )?;
    let mut data = Vec::with_capacity(1 + 32);
    data.push(SPL_IX_INITIALIZE_ACCOUNT3);
    data.extend_from_slice(vault_authority.as_ref());
    let instruction = Instruction {
        program_id: SPL_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*vault_info.key, false),
            AccountMeta::new_readonly(*mint_info.key, false),
        ],
        data,
    };
    invoke_signed(
        &instruction,
        &[vault_info.clone(), mint_info.clone()],
        &[vault_signer_seeds],
    )
}

/// Deposit exactly `amount` tokens from `source` into `vault` using
/// `TransferChecked` and verify the exact vault balance delta.
#[allow(clippy::too_many_arguments)]
pub fn deposit_exact_checked<'a>(
    token_program_info: &AccountInfo<'a>,
    mint_info: &AccountInfo<'a>,
    source_info: &AccountInfo<'a>,
    vault_info: &AccountInfo<'a>,
    depositor: &AccountInfo<'a>,
    expected_vault_authority: &Pubkey,
    amount: u64,
) -> ProgramResult {
    require_classic_token_program(token_program_info)?;
    if !depositor.is_signer {
        return Err(OpenBetSolanaError::UnauthorizedCaller.into());
    }
    let mint = parse_classic_mint(mint_info)?;
    let source = parse_classic_token_account(source_info, mint_info.key)?;
    if source.owner != *depositor.key {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let vault_before = parse_classic_vault(vault_info, mint_info.key, expected_vault_authority)?;

    let mut data = Vec::with_capacity(1 + 8 + 1);
    data.push(SPL_IX_TRANSFER_CHECKED);
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(mint.decimals);
    let instruction = Instruction {
        program_id: SPL_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*source_info.key, false),
            AccountMeta::new_readonly(*mint_info.key, false),
            AccountMeta::new(*vault_info.key, false),
            AccountMeta::new_readonly(*depositor.key, true),
        ],
        data,
    };
    invoke_signed(
        &instruction,
        &[
            source_info.clone(),
            mint_info.clone(),
            vault_info.clone(),
            depositor.clone(),
            token_program_info.clone(),
        ],
        &[],
    )?;

    let vault_after = parse_classic_vault(vault_info, mint_info.key, expected_vault_authority)?;
    let delta = vault_after.amount.checked_sub(vault_before.amount);
    if delta != Some(amount) {
        return Err(OpenBetSolanaError::UnsupportedTokenTransfer.into());
    }
    Ok(())
}

/// Close a program-owned Classic SPL Token vault account, sending all vault
/// lamports (rent) to `destination_info`, signed by the vault authority PDA.
#[allow(clippy::too_many_arguments)]
pub fn close_vault_token_account<'a>(
    token_program_info: &AccountInfo<'a>,
    vault_info: &AccountInfo<'a>,
    destination_info: &AccountInfo<'a>,
    vault_authority_info: &AccountInfo<'a>,
    expected_vault_authority: &Pubkey,
    vault_signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_classic_token_program(token_program_info)?;
    if vault_authority_info.key != expected_vault_authority {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if destination_info.key == vault_info.key {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let instruction = Instruction {
        program_id: SPL_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*vault_info.key, false),
            AccountMeta::new(*destination_info.key, false),
            AccountMeta::new_readonly(*vault_authority_info.key, true),
        ],
        data: vec![SPL_IX_CLOSE_ACCOUNT],
    };
    invoke_signed(
        &instruction,
        &[
            vault_info.clone(),
            destination_info.clone(),
            vault_authority_info.clone(),
            token_program_info.clone(),
        ],
        &[vault_signer_seeds],
    )
}

/// Transfer `amount` tokens from the program-owned `vault` to
/// `recipient_info`, signed by the vault authority PDA seeds.
#[allow(clippy::too_many_arguments)]
pub fn payout_checked<'a>(
    token_program_info: &AccountInfo<'a>,
    mint_info: &AccountInfo<'a>,
    vault_info: &AccountInfo<'a>,
    vault_authority_info: &AccountInfo<'a>,
    recipient_info: &AccountInfo<'a>,
    expected_vault_authority: &Pubkey,
    vault_signer_seeds: &[&[u8]],
    amount: u64,
) -> ProgramResult {
    require_classic_token_program(token_program_info)?;
    if vault_authority_info.key != expected_vault_authority {
        return Err(OpenBetSolanaError::InvalidPda.into());
    }
    if recipient_info.key == vault_info.key {
        return Err(OpenBetSolanaError::InvalidTokenAccount.into());
    }
    let mint = parse_classic_mint(mint_info)?;
    let vault = parse_classic_vault(vault_info, mint_info.key, expected_vault_authority)?;
    if vault.amount < amount {
        return Err(OpenBetSolanaError::UnsupportedTokenTransfer.into());
    }
    // Recipient must be any initialized Classic SPL Token account of the market mint.
    let _recipient = parse_classic_token_account(recipient_info, mint_info.key)?;

    let mut data = Vec::with_capacity(1 + 8 + 1);
    data.push(SPL_IX_TRANSFER_CHECKED);
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(mint.decimals);
    let instruction = Instruction {
        program_id: SPL_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*vault_info.key, false),
            AccountMeta::new_readonly(*mint_info.key, false),
            AccountMeta::new(*recipient_info.key, false),
            AccountMeta::new_readonly(*vault_authority_info.key, true),
        ],
        data,
    };
    invoke_signed(
        &instruction,
        &[
            vault_info.clone(),
            mint_info.clone(),
            recipient_info.clone(),
            vault_authority_info.clone(),
            token_program_info.clone(),
        ],
        &[vault_signer_seeds],
    )?;

    let vault_after = parse_classic_vault(vault_info, mint_info.key, expected_vault_authority)?;
    let expected_after = vault
        .amount
        .checked_sub(amount)
        .ok_or(OpenBetSolanaError::UnsupportedTokenTransfer)?;
    if vault_after.amount != expected_after {
        return Err(OpenBetSolanaError::UnsupportedTokenTransfer.into());
    }
    Ok(())
}
