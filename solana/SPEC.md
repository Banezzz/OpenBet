# OpenBet Solana v1 Technical Specification (`solana/SPEC.md`)

## 1. Architectural Invariants & Security Parity with EVM `SPEC.md`

OpenBet Solana v1 (`solana/programs/openbet-solana`) brings the adminless, immutable, zero-fee peer-to-peer (`1v1 Core`) and multi-outcome pari-mutuel (`Pool`) wagering protocol to Solana, preserving every security invariant of `SPEC.md` while eliminating Solana-specific runtime hazards:

1. **Adminless & Immutable**:
   - Zero admin keys, zero pause switches, zero protocol fees, zero emergency withdrawal backdoors.
   - Mainnet deployments MUST be finalized (`solana program deploy --final` or `solana program set-upgrade-authority <PROGRAM_ID> --final` so `ProgramData.upgrade_authority_address == None`). Both `web/scripts/sync-solana-deployment.mjs` (hard-enforced for `mainnet-beta`) and the web UI (via live `BPFLoaderUpgradeable` `ProgramData` inspection) check and flag any non-null upgrade authority.
2. **Classic SPL Token Safety Boundary (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`)**:
   - v1 strictly enforces the **Classic SPL Token Program** (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) on all mints, source token accounts, PDA vaults, and claim recipient token accounts. Token-2022 mints/accounts are rejected at the owner check, structurally eliminating `TransferFee`, `PermanentDelegate`, `TransferHook` CPI reentrancy, `Pausable`, `DefaultAccountState::Frozen`, and `ConfidentialTransfer`.
   - Every deposit executes `SPL Token TransferChecked` (tag `12`, verifying `mint.decimals`) and asserts exact vault balance delta `vault_after - vault_before == amount`, plus verifies vault `owner == vault_authority_pda`, `delegate == None`, and `close_authority == None`.
   - Every payout (`CancelBet`, `ClaimBet`, `ClaimPool`) is pull-based, updates `claimed` / `Cancelled` state **before** invoking SPL Token CPI (Checks-Effects-Interactions), requires the rightful beneficiary (`maker`, `taker`, or `bettor`) to be a transaction `Signer`, and allows routing funds to **any** initialized Classic SPL Token Account of the market's `mint` (`recipient_token_account != vault_token_account`).
3. **SBF 4096-Byte Stack Safety & Pre-Funded PDA DoS Immunity**:
   - All stored token amounts use `u64` (matching SPL Token's `u64` supply limit); `u128` is used **only** for intermediate `mul_div_floor(win_stake, total_pool, win_pool)` payout arithmetic. Large accounts (`BetAccount`, `PoolAccount`, `PoolPositionAccount`, `WitnessSetAccount`) are deserialized onto the heap (`Box<T>`).
   - Every deterministic PDA initialization (`create_pda_account_safe`) tolerates pre-existing lamports (`account.lamports() > 0 && account.data_is_empty() && account.owner == &system_program::ID`): it tops up only `rent_minimum.saturating_sub(current_lamports)`, then `invoke_signed` `allocate` + `assign`, defeating 1-lamport pre-funding griefing.
4. **Full `1..=32` M-of-N Multisig & Smart-Wallet / Squads Compatibility Within `1232`-Byte Packets**:
   - Supports inline `witnesses` (`1..=16` unique non-default pubkeys in `ResolverSpec::SocialMultisigInline`) **and** reusable `WitnessSetAccount` (`1..=32` unique non-default pubkeys in `ResolverSpec::SocialMultisigSet`, built via `InitWitnessSet` + `AppendWitnesses` + `FreezeWitnessSet`) so even 32-witness configs never exceed Solana's `1232`-byte packet limit.
   - Supports multi-transaction and smart-wallet witness voting via `VoteTallyAccount` (`PDA ["tally", market_pda, &[outcome]]` with `seen_mask: u32`): `RecordWitnessVotes` accepts **both** direct on-chain transaction signers (`account.is_signer == true`, natively supporting Squads multisig PDAs and hardware wallets) **and** off-chain `Ed25519SigVerify` precompile signatures (1..5 per batch tx). Small thresholds (`<= 4`) can settle in a single atomic transaction (`Ed25519SigVerify` + `RecordWitnessVotes` + `ResolveBet`/`ResolvePool`).
   - Similarly, `ApproveMutualResolveBet` records on-chain maker/taker consent on `BetAccount` so two Squads PDAs or hardware wallets can settle sequentially, alongside single-tx `MutualResolveBet` (via co-signers or `Ed25519SigVerify`).

---

## 2. PDA Seeds, Discriminators & Binary Account Layouts (Borsh)

All program accounts start with an **8-byte ASCII magic discriminator**:

| Account Type | 8-Byte Discriminator | PDA Seeds | Closeable? |
| --- | --- | --- | --- |
| `WitnessSetAccount` | `*b"OBWSETv1"` | `["witness_set", creator, &set_seed_le_u64]` | Never once `frozen == true` |
| `BetAccount` | `*b"OBBET1v1"` | `["bet", maker, &bet_seed_le_u64]` | Never (permanent tombstone prevents seed replay) |
| `PoolAccount` | `*b"OBPOOLv1"` | `["pool", creator, &pool_seed_le_u64]` | Never (permanent tombstone prevents seed replay) |
| `PoolPositionAccount` | `*b"OBPOS1v1"` | `["position", pool_pda, bettor]` | Yes, via `CloseClaimedPosition` ONLY when `pool.status == Resolved` and either `position.claimed` or `compute_pool_payout(pool, position) == 0` |
| `VoteTallyAccount` | `*b"OBTALYv1"` | `["tally", market_pda, &[outcome]]` | Yes, via `CloseVoteTally` ONLY when market is `Resolved` or `Cancelled` |
| `BetVault` (SPL Token Account) | SPL `165B` | `["bet_vault", bet_pda]`, authority PDA `["bet_auth", bet_pda]` | Managed by program |
| `PoolVault` (SPL Token Account) | SPL `165B` | `["pool_vault", pool_pda]`, authority PDA `["pool_auth", pool_pda]` | Managed by program |

### 2.1 `ResolverSpec` & Supporting Structs

```rust
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PriceMode {
    ExpiryGte = 0,
    ExpiryLte = 1,
    TouchGte = 2,
    TouchLte = 3,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct MultisigInlineConfig {
    pub witnesses: Vec<Pubkey>, // 1..=16 unique non-default pubkeys (fits single 1232B create tx)
    pub threshold: u8,          // 1..=witnesses.len()
    pub allow_early_resolve: bool,
    pub forbid_staked_witness: bool,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct MultisigSetConfig {
    pub witness_set: Pubkey,    // Frozen WitnessSetAccount with 1..=32 unique non-default pubkeys
    pub witness_count: u8,      // Cached frozen length (1..=32)
    pub threshold: u8,          // 1..=witness_count
    pub allow_early_resolve: bool,
    pub forbid_staked_witness: bool,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PythConfig {
    pub feed_id: [u8; 32],
    pub target_price: i64,             // > 0
    pub expected_expo: i32,            // Must match live PriceUpdateV2 at creation & resolution
    pub max_conf: u64,                 // > 0; requires PriceUpdateV2.conf <= max_conf
    pub mode: PriceMode,
    pub max_staleness: u64,            // >= 60 seconds and <= i64::MAX as u64
    pub touch_challenge_window: u64,   // 0 for Expiry*; >= 3600 and <= i64::MAX as u64 for Touch*, checked expiry + window <= resolve_deadline
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum ResolverSpec {
    SocialMultisigInline(MultisigInlineConfig), // variant 0
    SocialMultisigSet(MultisigSetConfig),       // variant 1
    PythPrice(PythConfig),                      // variant 2
}
```

### 2.2 Fixed Header Fields for Efficient RPC `getProgramAccounts` Explorer Slices

Both `BetAccount` and `PoolAccount` place fixed-width metadata before variable-length `ResolverSpec` so `MarketExplorer` can query `memcmp` on `[0..8]` discriminator and `dataSlice` without downloading full accounts:

- **`BetAccount`**:
  1. `discriminator: [u8; 8]` (`*b"OBBET1v1"`)
  2. `bump: u8`
  3. `auth_bump: u8`
  4. `vault_bump: u8`
  5. `status: u8` (`1 = Open, 2 = Locked, 3 = Cancelled, 4 = Resolved`)
  6. `final_outcome: u8` (`0 = Void, 1 = MakerWins, 2 = TakerWins`)
  7. `maker_claimed: bool`
  8. `taker_claimed: bool`
  9. `bet_seed: u64`
  10. `created_slot: u64`
  11. `created_at: i64`
  12. `maker: Pubkey`
  13. `taker: Pubkey` (`Pubkey::default()` when open link; populated upon `AcceptBet`)
  14. `mint: Pubkey`
  15. `vault: Pubkey`
  16. `maker_stake: u64`
  17. `taker_stake: u64`
  18. `accept_deadline: i64`
  19. `locked_at: i64`
  20. `expiry: i64`
  21. `resolve_deadline: i64`
  22. `terms_hash: [u8; 32]`
  23. `maker_mutual_outcome: u8` (`255` = none; `0..=2` = approved outcome)
  24. `maker_mutual_deadline: i64`
  25. `taker_mutual_outcome: u8` (`255` = none; `0..=2` = approved outcome)
  26. `taker_mutual_deadline: i64`
  27. `resolver: ResolverSpec`

- **`PoolAccount`**:
  1. `discriminator: [u8; 8]` (`*b"OBPOOLv1"`)
  2. `bump: u8`
  3. `auth_bump: u8`
  4. `vault_bump: u8`
  5. `status: u8` (`1 = Open, 2 = Resolved`)
  6. `num_outcomes: u8` (`2..=32`)
  7. `active_outcomes_count: u8`
  8. `final_outcome: u8` (`0 = Void, 1..=num_outcomes = Winner`)
  9. `pool_seed: u64`
  10. `created_slot: u64`
  11. `created_at: i64`
  12. `creator: Pubkey`
  13. `mint: Pubkey`
  14. `vault: Pubkey`
  15. `gate_signer: Pubkey` (`Pubkey::default()` = public pool)
  16. `betting_close_time: i64`
  17. `expiry: i64`
  18. `resolve_deadline: i64`
  19. `max_stake_per_user: u64` (`0` = unlimited)
  20. `total_pool: u64`
  21. `outcome_pools: [u64; 32]` (**index `(outcome_id - 1) as usize`** for `outcome_id in 1..=32`)
  22. `terms_hash: [u8; 32]`
  23. `resolver: ResolverSpec`

- **`PoolPositionAccount`**:
  1. `discriminator: [u8; 8]` (`*b"OBPOS1v1"`)
  2. `bump: u8`
  3. `claimed: bool`
  4. `pool: Pubkey`
  5. `bettor: Pubkey`
  6. `total_stake: u64`
  7. `outcome_stakes: [u64; 32]` (index `(outcome_id - 1) as usize`)

- **`WitnessSetAccount`**:
  1. `discriminator: [u8; 8]` (`*b"OBWSETv1"`)
  2. `bump: u8`
  3. `frozen: bool`
  4. `set_seed: u64`
  5. `creator: Pubkey`
  6. `witnesses: Vec<Pubkey>` (`1..=32` unique non-default pubkeys)

- **`VoteTallyAccount`**:
  1. `discriminator: [u8; 8]` (`*b"OBTALYv1"`)
  2. `bump: u8`
  3. `market_kind: u8` (`1 = Core, 2 = Pool`)
  4. `outcome: u8`
  5. `payer: Pubkey`
  6. `market: Pubkey`
  7. `seen_mask: u32`

---

## 3. Canonical Human-Readable UTF-8 Off-Chain Signature Envelopes & Ed25519 Introspection

All off-chain Ed25519 messages are **strictly printable ASCII UTF-8** (no `\x00` bytes, no raw binary keys, trailing `\n` omitted, `\n` line separators), preventing blind-signing phishing in browser wallets and binding `program_id`, `market_pda`, and `created_slot`:

1. **`MutualResolve` (1v1 Core)**:
   ```text
   OpenBet Solana v1 - MutualResolve
   program: <base58_program_id>
   bet: <base58_bet_pda>
   slot: <decimal_created_slot>
   outcome: <decimal_outcome>
   deadline: <decimal_sig_deadline>
   ```
2. **`PoolInvite` (Gated Pool)**:
   ```text
   OpenBet Solana v1 - PoolInvite
   program: <base58_program_id>
   pool: <base58_pool_pda>
   slot: <decimal_created_slot>
   bettor: <base58_bettor_pubkey>
   deadline: <decimal_gate_deadline>
   ```
3. **`WitnessVote` (Social Multisig)**:
   ```text
   OpenBet Solana v1 - WitnessVote
   program: <base58_program_id>
   kind: <core|pool>
   market: <base58_market_pda>
   slot: <decimal_created_slot>
   outcome: <decimal_outcome>
   ```

### Ed25519 Sysvar Introspection Rules
When verifying off-chain Ed25519 signatures via `sysvar::instructions` (`Sysvar1nstructions1111111111111111111111111`):
1. Verify `instructions_sysvar.key == &solana_program::sysvar::instructions::ID` and load the referenced instruction via `load_instruction_at_checked(ed25519_ix_index, instructions_sysvar)`.
2. Verify `ix.program_id == solana_program::ed25519_program::ID` (`Ed25519SigVerify111111111111111111111111111`).
3. Parse `num_signatures = ix.data[0] as usize` (`>= 1`, `ix.data[1] == 0`, `ix.data.len() >= 2 + 14 * num_signatures`).
4. For EVERY entry `k in 0..num_signatures` in `ix.data[2 + 14*k .. 2 + 14*(k+1)]`:
   - `signature_offset: u16`, `signature_instruction_index: u16`, `public_key_offset: u16`, `public_key_instruction_index: u16`, `message_data_offset: u16`, `message_data_size: u16`, `message_instruction_index: u16`.
   - **MUST assert all three instruction indices equal `u16::MAX` (`0xFFFF`)** (self-contained within `ix.data`, defeating cross-instruction offset redirection!).
   - **MUST bounds-check** `sig_offset + 64 <= ix.data.len()`, `pk_offset + 32 <= ix.data.len()`, and `msg_offset + msg_size <= ix.data.len()`, and ensure the signature `[sig_offset..+64]` does not overlap header bytes `[0 .. 2 + 14*num_signatures]`.
   - Extract `signer_pk = Pubkey::new_from_array(ix.data[pk_offset..pk_offset+32])` and `msg_bytes = &ix.data[msg_offset..msg_offset+msg_size]`, and require `msg_bytes == expected_utf8_message.as_bytes()`!

---

## 4. Pyth `PriceUpdateV2` Verification Rules

1. **Trusted Receiver Owner**:
   - Production constant: `PYTH_RECEIVER_PROGRAM_ID = rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`.
   - Under `#[cfg(feature = "test-oracle")]` ONLY (never enabled in `cargo build-sbf --no-default-features`!), also accepts deterministic test oracle owner `PythTest11111111111111111111111111111111111`.
2. **Exact Binary Validation (`PriceUpdateV2`)**:
   - `oracle_account.owner` matches trusted Pyth Receiver ID.
   - `data.len() >= 133` (`PRICE_UPDATE_V2_MIN_LEN = 133`). Upstream `pyth_solana_receiver_sdk::price_update::PriceUpdateV2::LEN == 134` (`8` Anchor discriminator + `32` write_authority + `2` worst-case `VerificationLevel` + `84` `PriceFeedMessage` + `8` posted_slot), where `PriceFeedMessage` is `84` bytes including `ema_price: i64` and `ema_conf: u64`. `VerificationLevel::Full` serializes as a 1-byte tag `[1]`, yielding the actual `133`-byte Borsh payload (`8 + 32 + 1 + 84 + 8 = 133`), so the minimum accepted length is `133`.
   - `data[0..8] == [34, 241, 35, 99, 157, 126, 244, 205]` (`sha256("account:PriceUpdateV2")[..8]`).
   - **`data[40] == 1` (`VerificationLevel::Full`)** — rejects `0` (`Partial { num_signatures }`) immediately!
   - `feed_id = data[41..73]` == `config.feed_id`.
   - `price = i64::from_le_bytes(data[73..81])` > `0`.
   - `conf = u64::from_le_bytes(data[81..89])` <= `config.max_conf`.
   - `expo = i32::from_le_bytes(data[89..93])` == `config.expected_expo`.
   - `publish_time = i64::from_le_bytes(data[93..101])`.
   - `prev_publish_time = i64::from_le_bytes(data[101..109])` > `0`.
3. **Mode Semantics**:
   - **Static Config Validation**: `max_staleness` and `touch_challenge_window` are converted with `i64::try_from` (`duration_u64_to_i64`), so any value `> i64::MAX as u64` is rejected immediately at creation with `InvalidPythConfig` (preventing `u64 -> i64` signed truncation wraparound). All subsequent timestamp arithmetic uses `checked_add` / `checked_sub` on `i64`.
   - **Creation Preflight (`CreateBet` / `CreatePool`)**: requires passing a live `Full` `PriceUpdateV2` account matching `feed_id`, `expected_expo`, `price > 0`, `conf <= max_conf`, and `publish_time >= clock.unix_timestamp - max_staleness` (with checked `i64::try_from(config.max_staleness)` and `checked_sub`) so honeypot markets with impossible `expected_expo` / `max_conf = 0` / dead `feed_id` fail at creation!
   - **`ExpiryGte` / `ExpiryLte`**:
     - Requires `clock.unix_timestamp >= expiry` (and `<= resolve_deadline`, plus `>= betting_close_time` on Pool).
     - **Unique Crossing Anchor**: requires `prev_publish_time < expiry && expiry <= publish_time && publish_time <= expiry + max_staleness` (with checked `i64::try_from(config.max_staleness)` and `checked_add`).
     - **Creation-Time Overflow Guard**: for `ExpiryGte` / `ExpiryLte`, `CreateBet` / `CreatePool` validate `expiry.checked_add(i64::try_from(config.max_staleness))` and reject any `i64` overflow immediately at creation with `InvalidPythConfig`, so the crossing-anchor window is always computable at resolution.
     - Outcome: `ExpiryGte`: `if price >= target_price { 1 } else { 2 }`; `ExpiryLte`: `if price <= target_price { 1 } else { 2 }`.
   - **`TouchGte` / `TouchLte`**:
     - When `is_touch_claim == true`: requires `observation_start <= publish_time && publish_time <= expiry` (`observation_start = bet.locked_at` for Core, `pool.betting_close_time` for Pool) and touch condition met (`price >= target_price` for `TouchGte`, `price <= target_price` for `TouchLte`) -> returns `1`.
     - When `is_touch_claim == false`: requires `clock.unix_timestamp >= expiry` first (else `ExpiryNotReached`), then `clock.unix_timestamp >= expiry + touch_challenge_window` (with checked `i64::try_from(config.touch_challenge_window)` and `checked_add`; else `TouchChallengeWindowActive`) -> returns `2` (no oracle account read needed at no-touch settlement since creation preflight already proved feed configuration validity!).

---

## 5. Exact Borsh Instruction Set (`OpenBetInstruction`, Variants `0..=19`)

All instructions serialize via Borsh `OpenBetInstruction` enum (1-byte variant index `0..=19` followed by Borsh payload fields in exact declaration order):

```rust
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum OpenBetInstruction {
    /// Tag 0 — Initialize a WitnessSetAccount PDA `["witness_set", creator, &set_seed_le_u64]`
    /// Accounts: [0] creator (signer, writable), [1] witness_set_pda (writable), [2] system_program
    InitWitnessSet {
        set_seed: u64,
        initial_witnesses: Vec<Pubkey>, // 0..=16 unique non-default pubkeys
    },

    /// Tag 1 — Append unique non-default pubkeys to an unfrozen WitnessSetAccount (up to 32 total)
    /// Accounts: [0] creator (signer), [1] witness_set_pda (writable)
    AppendWitnesses {
        witnesses: Vec<Pubkey>,
    },

    /// Tag 2 — Freeze a WitnessSetAccount (requires 1..=32 witnesses)
    /// Accounts: [0] creator (signer), [1] witness_set_pda (writable)
    FreezeWitnessSet,

    /// Tag 3 — Create 1v1 Fixed-Odds Bet (`BetAccount` + SPL `BetVault`)
    /// Accounts:
    ///   [0] maker (signer, writable)
    ///   [1] bet_pda (writable)          — `["bet", maker, &bet_seed_le_u64]`
    ///   [2] vault_auth_pda              — `["bet_auth", bet_pda]`
    ///   [3] vault_pda (writable)        — `["bet_vault", bet_pda]`
    ///   [4] mint                        — Classic SPL Token Mint
    ///   [5] maker_token_account (writable)
    ///   [6] token_program               — `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`
    ///   [7] system_program
    ///   [8] rent_sysvar                 — `SysvarRent111111111111111111111111111111111`
    ///   Optional [9]: witness_set_account (when `SocialMultisigSet`) OR pyth_price_account (when `PythPrice` preflight)
    CreateBet {
        bet_seed: u64,
        designated_taker: Pubkey, // Pubkey::default() for open link; must != maker
        maker_stake: u64,         // > 0, maker_stake.checked_add(taker_stake).is_some()
        taker_stake: u64,         // > 0
        accept_deadline: i64,     // clock < accept_deadline < expiry < resolve_deadline
        expiry: i64,
        resolve_deadline: i64,
        terms_hash: [u8; 32],
        resolver: ResolverSpec,
    },

    /// Tag 4 — Cancel Open 1v1 Bet (Maker only; refunds `maker_stake` to `recipient_token_account`)
    /// Accounts:
    ///   [0] maker (signer)
    ///   [1] bet_pda (writable)
    ///   [2] vault_auth_pda
    ///   [3] vault_pda (writable)
    ///   [4] mint
    ///   [5] recipient_token_account (writable, != vault_pda)
    ///   [6] token_program
    CancelBet,

    /// Tag 5 — Accept Open 1v1 Bet (locks `taker_stake`, transitions Open -> Locked)
    /// Accounts:
    ///   [0] taker (signer, writable)
    ///   [1] bet_pda (writable)
    ///   [2] vault_pda (writable)
    ///   [3] mint
    ///   [4] taker_token_account (writable)
    ///   [5] token_program
    AcceptBet,

    /// Tag 6 — Record Witness Votes into `VoteTallyAccount` (`["tally", market_pda, &[outcome]]`)
    /// Supports direct on-chain witness signers AND/OR off-chain Ed25519 precompile instruction!
    /// Accounts:
    ///   [0] payer (signer, writable)
    ///   [1] market_pda                  — BetAccount (market_kind=1) or PoolAccount (market_kind=2)
    ///   [2] tally_pda (writable)        — `["tally", market_pda, &[outcome]]`
    ///   [3] system_program
    ///   Remaining accounts:
    ///     - If `SocialMultisigSet`: first remaining account MUST be `witness_set_pda`
    ///     - If `ed25519_ix_index.is_some()`: next remaining account MUST be `instructions_sysvar`
    ///     - Zero or more direct on-chain witness `Signer` accounts (`is_signer == true`)
    ///     - If `market_kind == 2` and `forbid_staked_witness == true`: for EVERY witness being newly counted in this call, their derived `["position", pool_pda, witness]` PDA MUST appear in remaining accounts (verified uninitialized or `total_stake == 0`)!
    RecordWitnessVotes {
        market_kind: u8,              // 1 = Core, 2 = Pool
        outcome: u8,                  // 0..=num_outcomes
        ed25519_ix_index: Option<u8>, // Optional Ed25519SigVerify instruction index in same tx
    },

    /// Tag 7 — Resolve 1v1 Bet (Locked -> Resolved via SocialMultisig or PythPrice, requires `clock <= resolve_deadline`)
    /// Accounts:
    ///   [0] bet_pda (writable)
    ///   [1] proof_account:
    ///       - SocialMultisig*: `VoteTallyAccount` PDA `["tally", bet_pda, &[outcome]]` with `seen_mask.count_ones() >= threshold`
    ///       - PythPrice (`is_touch_claim == true` or `Expiry*`): `PriceUpdateV2` oracle account (for `Touch*` with `is_touch_claim == false`, may be any dummy account e.g. `bet_pda`)
    ResolveBet {
        outcome_or_flag: u8, // SocialMultisig*: target outcome (0..=2); PythPrice: 1 = is_touch_claim(true), 0 = is_touch_claim(false)
    },

    /// Tag 8 — Sequential On-Chain Mutual Resolution Consent (Smart-Wallet / Squads Friendly)
    /// Accounts: [0] participant (signer — maker or taker), [1] bet_pda (writable)
    /// Allowed while `status == Locked` (even after `resolve_deadline`), provided `clock <= deadline`.
    /// If both maker and taker have active non-expired approvals for the SAME `outcome`, immediately transitions `BetAccount` to `Resolved` (`final_outcome = outcome`)!
    ApproveMutualResolveBet {
        outcome: u8,   // 0..=2
        deadline: i64, // clock <= deadline
    },

    /// Tag 9 — Single-Transaction Off-Chain Ed25519 Dual-Signature Mutual Resolution
    /// Accounts: [0] bet_pda (writable), [1] instructions_sysvar
    /// Verifies BOTH `maker` and `taker` signed canonical `MutualResolve` UTF-8 message in `ed25519_ix_index` (`clock <= deadline`, `status == Locked`).
    MutualResolveBet {
        outcome: u8,   // 0..=2
        deadline: i64,
        ed25519_ix_index: u8,
    },

    /// Tag 10 — Trigger Timeout Void on 1v1 Bet (`status == Locked && clock > resolve_deadline` -> `VOID`)
    /// Accounts: [0] bet_pda (writable)
    TriggerTimeoutVoidBet,

    /// Tag 11 — Pull-Payment Claim on Resolved 1v1 Bet
    /// Accounts:
    ///   [0] claimant (signer — maker or taker)
    ///   [1] bet_pda (writable)
    ///   [2] vault_auth_pda
    ///   [3] vault_pda (writable)
    ///   [4] mint
    ///   [5] recipient_token_account (writable, != vault_pda)
    ///   [6] token_program
    ClaimBet,

    /// Tag 12 — Create Multi-Outcome Pari-Mutuel Pool (`PoolAccount` + SPL `PoolVault`)
    /// Accounts:
    ///   [0] creator (signer, writable)
    ///   [1] pool_pda (writable)         — `["pool", creator, &pool_seed_le_u64]`
    ///   [2] vault_auth_pda              — `["pool_auth", pool_pda]`
    ///   [3] vault_pda (writable)        — `["pool_vault", pool_pda]`
    ///   [4] mint
    ///   [5] token_program
    ///   [6] system_program
    ///   [7] rent_sysvar
    ///   Optional [8]: witness_set_account (when `SocialMultisigSet`) OR pyth_price_account (when `PythPrice` preflight)
    CreatePool {
        pool_seed: u64,
        gate_signer: Pubkey,      // Pubkey::default() for public pool
        betting_close_time: i64,  // clock < betting_close_time < expiry < resolve_deadline
        expiry: i64,
        resolve_deadline: i64,
        num_outcomes: u8,         // 2..=32
        max_stake_per_user: u64,  // 0 for unlimited
        terms_hash: [u8; 32],
        resolver: ResolverSpec,
    },

    /// Tag 13 — Place Bet into Open Pool (with CAS idempotency guard & optional `PoolInvite` gate)
    /// Accounts:
    ///   [0] bettor (signer, writable)
    ///   [1] pool_pda (writable)
    ///   [2] position_pda (writable)     — `["position", pool_pda, bettor]`
    ///   [3] vault_pda (writable)
    ///   [4] mint
    ///   [5] bettor_token_account (writable)
    ///   [6] token_program
    ///   [7] system_program
    ///   Optional [8]: instructions_sysvar (when `gate_signer != Pubkey::default()` and `!gate_signer_account.is_signer`) OR direct `gate_signer` Signer
    PlaceBet {
        outcome_id: u8,                          // 1..=num_outcomes (stored at index outcome_id - 1)
        amount: u64,                             // > 0
        expected_user_total_before: Option<u64>, // CAS idempotency guard against blockhash-retry double-bet
        gate_deadline: i64,                      // Used when pool is invite-gated (`clock <= gate_deadline`)
        ed25519_ix_index: Option<u8>,            // Ed25519SigVerify ix index for off-chain PoolInvite
    },

    /// Tag 14 — Void Unmatched Pool (`status == Open && clock >= betting_close_time && active_outcomes_count < 2` -> `VOID`)
    /// Accounts: [0] pool_pda (writable)
    VoidUnmatchedPool,

    /// Tag 15 — Resolve Pool (`status == Open && betting_close_time <= clock <= resolve_deadline`)
    /// Empty-winner auto-downgrade: if `raw_outcome != 0` and `outcome_pools[(raw_outcome - 1) as usize] == 0`, sets `final_outcome = 0 (VOID)`.
    /// Accounts:
    ///   [0] pool_pda (writable)
    ///   [1] proof_account (`VoteTallyAccount` or `PriceUpdateV2` oracle account)
    ResolvePool {
        outcome_or_flag: u8,
    },

    /// Tag 16 — Trigger Timeout Void on Pool (`status == Open && clock > resolve_deadline` -> `VOID`)
    /// Accounts: [0] pool_pda (writable)
    TriggerTimeoutVoidPool,

    /// Tag 17 — Pull-Payment Claim on Resolved Pool
    /// Accounts:
    ///   [0] bettor (signer)
    ///   [1] pool_pda
    ///   [2] position_pda (writable)
    ///   [3] vault_auth_pda
    ///   [4] vault_pda (writable)
    ///   [5] mint
    ///   [6] recipient_token_account (writable, != vault_pda)
    ///   [7] token_program
    ClaimPool,

    /// Tag 18 — Close PoolPositionAccount to Reclaim Rent
    /// Requires `pool.status == Resolved` and `position.claimed || compute_pool_payout(pool, position) == 0`:
    /// unclaimed positive-payout positions (winners and unclaimed VOID-pool bettors) are rejected with `InvalidStatus`,
    /// while claimed winners and zero-payout losing bettors can reclaim 100% of the position's rent lamports.
    /// Accounts: [0] bettor (signer), [1] pool_pda, [2] position_pda (writable), [3] destination_lamports (writable)
    CloseClaimedPosition,

    /// Tag 19 — Close Settled VoteTallyAccount to Reclaim Rent (market `status == Resolved | Cancelled`)
    /// Accounts: [0] payer (signer, matches `tally.payer`), [1] market_pda, [2] tally_pda (writable), [3] destination_lamports (writable)
    CloseVoteTally,
}
```

---

## 6. Custom Program Errors (`OpenBetSolanaError`, `ProgramError::Custom(code)`)

| Code | Variant Name | Meaning |
| --- | --- | --- |
| `0` | `ZeroAddress` | Pubkey must not be `Pubkey::default()` |
| `1` | `ZeroAmount` | Stake or bet amount must be `> 0` |
| `2` | `AmountOverflow` | Checked `u64` / `u128` addition or vault total overflow |
| `3` | `InvalidDeadlines` | Strict deadline ordering violated |
| `4` | `InvalidNumOutcomes` | `num_outcomes` not in `2..=32` |
| `5` | `InvalidOutcome` | Outcome outside valid range for market |
| `6` | `InvalidStatus` | Market status does not allow this transition |
| `7` | `UnauthorizedCaller` | Required signer missing or unauthorized |
| `8` | `SelfBetForbidden` | Maker cannot be designated taker or accept own bet |
| `9` | `AcceptDeadlinePassed` | `clock > accept_deadline` |
| `10` | `BettingClosed` | `clock >= betting_close_time` |
| `11` | `BettingNotClosed` | `clock < betting_close_time` |
| `12` | `PoolNotUnmatched` | `active_outcomes_count >= 2` |
| `13` | `MaxStakeExceeded` | Per-user pool stake limit exceeded |
| `14` | `CasStakeMismatch` | `expected_user_total_before` did not match current `position.total_stake` |
| `15` | `ResolveDeadlinePassed` | `clock > resolve_deadline` |
| `16` | `ResolveDeadlineNotReached` | `clock <= resolve_deadline` |
| `17` | `SignatureExpired` | `clock > sig_deadline` or `gate_deadline` |
| `18` | `InvalidSignature` | Ed25519 sysvar introspection or signature mismatch |
| `19` | `UnsupportedTokenProgram` | Account/mint not owned by Classic SPL Token `Tokenkeg...` |
| `20` | `InvalidTokenAccount` | Invalid SPL mint, owner, vault authority, delegate, or self-vault destination |
| `21` | `UnsupportedTokenTransfer` | Vault balance delta did not equal exact requested deposit |
| `22` | `AlreadyClaimed` | Payout already claimed |
| `23` | `NothingToClaim` | Computed payout is zero |
| `24` | `InvalidPda` | Derived PDA address or discriminator mismatch |
| `25` | `InvalidWitnessList` | Empty, `> MAX`, default pubkey, duplicate witness, or unfrozen set |
| `26` | `WitnessSetAlreadyFrozen` | Attempted to mutate a frozen `WitnessSetAccount` |
| `27` | `InvalidThreshold` | `threshold == 0` or `threshold > witness_count` |
| `28` | `EarlyResolveNotAllowed` | `!allow_early_resolve && clock < expiry` |
| `29` | `InsufficientSignatures` | `seen_mask.count_ones() < threshold` |
| `30` | `NotAWitness` | Signer is not in configured witness list |
| `31` | `DuplicateSigner` | Witness vote submitted twice in proof/call |
| `32` | `StakedWitnessForbidden` | Signing witness has financial stake (or missing required `PoolPositionAccount` proof) |
| `33` | `UnsupportedOutcomeCount` | `PythPrice` requires `num_outcomes == 2` |
| `34` | `InvalidPythConfig` | Invalid `target_price`, `max_conf`, `max_staleness`, or `touch_challenge_window` |
| `35` | `InvalidPythAccount` | Wrong oracle owner, discriminator, non-`Full` verification level, `feed_id`, `expo`, `price <= 0`, or `conf > max_conf` |
| `36` | `ExpiryNotReached` | `clock < expiry` |
| `37` | `TouchChallengeWindowActive` | `clock < expiry + touch_challenge_window` |
| `38` | `PythPublishTimeInvalid` | `Expiry*` failed unique crossing `prev_publish_time < expiry <= publish_time <= expiry + max_staleness`, or `Touch*` outside `[observation_start, expiry]` / touch condition not met |
