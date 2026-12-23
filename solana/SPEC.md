# OpenBet Solana v1.2 Technical Specification (`solana/SPEC.md`)

## 1. Architectural Invariants & Security Parity with EVM `SPEC.md`

OpenBet Solana v1 (`solana/programs/openbet-solana`) brings the adminless, immutable, zero-fee peer-to-peer (`1v1 Core`), multi-outcome pari-mutuel (`Pool`), and partial-fill fixed-odds (`Order`) wagering protocol to Solana, preserving every security invariant of `SPEC.md` while eliminating Solana-specific runtime hazards:

1. **Adminless & Immutable**:
   - Zero admin keys, zero pause switches, zero protocol fees, zero emergency withdrawal backdoors.
   - Mainnet deployments MUST be finalized (`solana program deploy --final` or `solana program set-upgrade-authority <PROGRAM_ID> --final` so `ProgramData.upgrade_authority_address == None`). Both `web/scripts/sync-solana-deployment.mjs` (hard-enforced for `mainnet-beta`) and the web UI (via live `BPFLoaderUpgradeable` `ProgramData` inspection) check and flag any non-null upgrade authority.
2. **Classic SPL Token Safety Boundary & `{SOL, USDC, USDT}` Collateral Allowlist (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`)**:
   - v1 strictly enforces the **Classic SPL Token Program** (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) on all mints, source token accounts, PDA vaults, and claim recipient token accounts. Token-2022 mints/accounts are rejected at the owner check, structurally eliminating `TransferFee`, `PermanentDelegate`, `TransferHook` CPI reentrancy, `Pausable`, `DefaultAccountState::Frozen`, and `ConfidentialTransfer`.
   - Collateral mints are strictly restricted on-chain (`OpenBetSolanaError::UnsupportedMint = 46`) to **SOL** (`wSOL` `So11111111111111111111111111111111111111112`), **USDC** (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` on Mainnet-Beta; `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` under `--features devnet-mints`), and **USDT** (`Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB` on Mainnet-Beta; `EJwZgeZrdC8TXTQbQBoL6bfuAnFUUy1PVCMB4DYPzVaS` under `--features devnet-mints`). All stakes, bonds, and payouts are 100% coin-margined in raw token units (`lamports` for `wSOL`), never revalued in USD when SOL/USD fluctuates.
   - Every deposit executes `SPL Token TransferChecked` (tag `12`, verifying `mint.decimals`) and asserts exact vault balance delta `vault_after - vault_before == amount`, plus verifies vault `owner == vault_authority_pda`, `delegate == None`, and `close_authority == None`.
   - Every payout (`CancelBet`, `ClaimBet`, `ClaimPool`) is pull-based, updates `claimed` / `Cancelled` state **before** invoking SPL Token CPI (Checks-Effects-Interactions), requires the rightful beneficiary (`maker`, `taker`, or `bettor`) to be a transaction `Signer`, and allows routing funds to **any** initialized Classic SPL Token Account of the market's `mint` (`recipient_token_account != vault_token_account`).
3. **SBF 4096-Byte Stack Safety & Pre-Funded PDA DoS Immunity**:
   - All stored token amounts use `u64` (matching SPL Token's `u64` supply limit); `u128` is used **only** for intermediate `mul_div_floor(win_stake, total_pool, win_pool)` payout arithmetic. Large accounts (`BetAccount`, `PoolAccount`, `PoolPositionAccount`, `WitnessSetAccount`) are deserialized onto the heap (`Box<T>`).
   - Every deterministic PDA initialization (`create_pda_account_safe`) tolerates pre-existing lamports (`account.lamports() > 0 && account.data_is_empty() && account.owner == &system_program::ID`): it tops up only `rent_minimum.saturating_sub(current_lamports)`, then `invoke_signed` `allocate` + `assign`, defeating 1-lamport pre-funding griefing.
4. **Full `1..=32` M-of-N Multisig & Smart-Wallet / Squads Compatibility Within `1232`-Byte Packets**:
   - Supports inline `witnesses` (`1..=16` unique non-default pubkeys in `ResolverSpec::SocialMultisigInline`) **and** reusable `WitnessSetAccount` (`1..=32` unique non-default pubkeys in `ResolverSpec::SocialMultisigSet`, built via `InitWitnessSet` + `AppendWitnesses` + `FreezeWitnessSet`) so even 32-witness configs never exceed Solana's `1232`-byte packet limit.
   - Supports multi-transaction and smart-wallet witness voting via `VoteTallyAccount` (`PDA ["tally", market_pda, &[outcome]]` with `seen_mask: u32`): `RecordWitnessVotes` accepts **both** direct on-chain transaction signers (`account.is_signer == true`, natively supporting Squads multisig PDAs and hardware wallets) **and** off-chain `Ed25519SigVerify` precompile signatures (1..5 per batch tx). Small thresholds (`<= 4`) can settle in a single atomic transaction (`Ed25519SigVerify` + `RecordWitnessVotes` + `ResolveBet`/`ResolvePool`).
   - Similarly, `ApproveMutualResolveBet` records on-chain maker/taker consent on `BetAccount` so two Squads PDAs or hardware wallets can settle sequentially, alongside single-tx `MutualResolveBet` (via co-signers or `Ed25519SigVerify`).
5. **Bonded Optimistic Escalation (`OptimisticBond`) & Dust-Proof Closure**:
   - `ResolverSpec::OptimisticBond(OptimisticConfig)` (variant `3`) lets anyone propose an outcome by posting a Classic SPL bond (`0 < bond_amount <= u64::MAX / 2`) into a per-market optimistic vault (`["optimistic_vault", market_pda]`, authority `["optimistic_auth", market_pda]`), with `challenge_window >= 3600`, `settlement_buffer >= 3600`, and `expiry + challenge_window + settlement_buffer <= resolve_deadline`.
   - Proposal always enforces `observation_start` (`bet.locked_at` for Core, `pool.betting_close_time` for Pool, plus `pool.active_outcomes_count >= 2`) even when `allow_early_propose == true`, and `clock + challenge_window + settlement_buffer <= resolve_deadline`.
   - A non-proposer may challenge during the window (`clock <= challenge_deadline`) while the market is still unresolved by posting a matching bond; self-challenge and challenges on already-resolved markets are rejected. Unchallenged proposals resolve only after `clock > challenge_deadline`.
   - Challenged proposals escalate to an M-of-N arbiter set (`Inline` `1..=12` or frozen `WitnessSetAccount` `1..=32`, including 20-of-32 multi-transaction batching): `RecordArbitrateVotes` + `ArbitrateOptimisticOutcome` bind `ruling_outcome` and `refund_both_bonds` into both the `OptimisticTallyAccount` PDA seeds and the canonical `ArbitrateVote` Ed25519 message. `ResolveBet`/`ResolvePool` require `outcome_or_flag == resolved_outcome`.
   - Bond settlement: unchallenged proposer reclaims `1 * bond_amount`; arbitrated winner takes `2 * bond_amount` (or both sides reclaim `1 * bond_amount` when `refund_both_bonds == true`); a challenged deadlock past `resolve_deadline` or early mutual resolution refunds both sides `1 * bond_amount`. `CloseOptimisticState` requires all owed bonds to be claimed, sweeps any residual SPL balance (defeating 1-unit unsolicited dust donation griefing) to `dust_recipient_token_account`, then closes both the SPL vault and `OptimisticStateAccount`. Once the market is terminal and all owed bonds are claimed, **any signer** may call `CloseOptimisticState`; if the caller is not `state.proposer`, `destination` MUST equal `state.proposer` so the proposer always receives the state + vault rent (preventing an offline proposer from hostage-locking main-market closure).
   - All optimistic PDA creations use `create_pda_account_safe` / `initialize_vault_token_account`, preserving 1-lamport pre-funding immunity on `OptimisticStateAccount`, `OptimisticVault`, and `OptimisticTallyAccount`.
6. **Anti-Resurrection 9-Byte `*b"OBCLOSED"` Tombstone Closure (`CloseBet`, `ClosePool`, `CloseOrder`)**:
   - Once a main market reaches a fully settled state (all required payouts claimed and any optimistic state closed), its maker/creator can reclaim nearly all rent via `CloseBet` (Tag 27), `ClosePool` (Tag 28), or `CloseOrder` (Tag 37).
   - The SPL vault is swept of any residual/rounding/donated dust to `dust_recipient_token_account` and then **fully closed** (165-byte Classic SPL Token account) via `CloseAccount` to `destination`.
   - The main market PDA (`BetAccount`, `PoolAccount`, or `OrderAccount`) is **never** assigned back to `system_program` or reduced to zero data. Instead it is shrunk to a permanent 9-byte tombstone owned by the program: `bytes[0..8] = *b"OBCLOSED"` and `bytes[8] = market_kind` (`1 = Core`, `2 = Pool`, `3 = Order`). Surplus lamports above `Rent::minimum_balance(9)` are transferred to `destination`.
   - Because the PDA stays owned by the program with non-empty data, `create_pda_account_safe` permanently rejects re-creating the same `(maker/creator, seed)` PDA, preventing replay against leftover child PDAs (`VoteTallyAccount`, `OptimisticTallyAccount`, `PoolPositionAccount`, `OrderFillAccount`).
   - After the parent market is tombstoned, `is_tombstoned_market` treats it as terminal and 100% winner-settled: `CloseClaimedPosition` (Tag 18), `CloseVoteTally` (Tag 19), `CloseOptimisticTally` (Tag 26), and `CloseOrderFill` (Tag 38) allow losing bettors, losing/unclaimed fillers, and third-party tally rent payers to close their child PDAs in any order.
7. **Partial-Fill Fixed-Odds Orders (`OrderAccount` / `OrderFillAccount`, Tags 29..=38)**:
   - `CreateOrder` locks `total_maker_stake` in the per-order `OrderVault` and sets `total_taker_stake`, `min_fill_amount` (tail-clamped to remaining capacity), `max_fill_per_user`, deadlines (`fill_close_time < expiry < resolve_deadline`), optional `gate_signer`, and a 2-outcome `ResolverSpec` (`SocialMultisig*`, `PythPrice`, or `OptimisticBond`).
   - `FillOrder` accepts partial fills until `fill_close_time`: per-fill matched maker slice is `floor(amount * total_maker_stake / total_taker_stake)` (must be `> 0` else `FillTooSmall`); each filler has one `OrderFillAccount` tracking cumulative `taker_stake` and `matched_maker_stake` with CAS `expected_user_fill_before` and optional direct/Ed25519 `OrderInvite` gate.
   - Unmatched maker stake (`total_maker_stake - matched_maker_stake`) can be withdrawn early once fully filled or after `fill_close_time` (`WithdrawUnmatchedOrder`); unfilled orders can be cancelled by the maker (`CancelOrder`) or permissionlessly voided after `fill_close_time` (`VoidUnmatchedOrder`); timeout voids past `resolve_deadline` (`TriggerTimeoutVoidOrder`).
   - `ClaimOrder`: maker payout = `u_rem + matched_maker_stake` (VOID), `u_rem + matched_maker_stake + filled_taker_stake` (MakerWins), or `u_rem` (TakersWin), where `u_rem = 0` if unmatched was already withdrawn else `total_maker_stake - matched_maker_stake`; filler payout = `taker_stake` (VOID), `0` (MakerWins), or `taker_stake + matched_maker_stake` (TakersWin). Filler claims increment `claimed_filler_stake += taker_stake`.
   - `CloseOrder` requires `status == Cancelled`, or `status == Resolved` with maker payout zero/claimed, unmatched stake withdrawn or fully matched, and `claimed_filler_stake == (0 if MakerWins else filled_taker_stake)`; then sweeps vault dust, closes `OrderVault`, and tombstones `OrderAccount`. `CloseOrderFill` lets each filler reclaim `OrderFillAccount` rent once `fill.claimed` or `MakerWins`, or after the order tombstone.
   - `RecordWitnessVotes` (Tag 6) and `OptimisticBond` (Tags 20..=26) support `market_kind = 3` (`"order"` Ed25519 kind string); `forbid_staked_witness`/`forbid_staked_arbiter` forbid `order.maker` and any signer with a non-empty `OrderFillAccount` (`taker_stake > 0` or `matched_maker_stake > 0`), verified via non-signer PDA proof accounts in remaining accounts.

---

## 2. PDA Seeds, Discriminators & Binary Account Layouts (Borsh)

All program accounts start with an **8-byte ASCII magic discriminator**:

| Account Type | 8-Byte Discriminator | PDA Seeds | Closeable? |
| --- | --- | --- | --- |
| `WitnessSetAccount` | `*b"OBWSETv1"` | `["witness_set", creator, &set_seed_le_u64]` | Never once `frozen == true` |
| `BetAccount` | `*b"OBBET1v1"` | `["bet", maker, &bet_seed_le_u64]` | Shrunk by `CloseBet` to a 9-byte `*b"OBCLOSED"` tombstone (`kind = 1`) |
| `PoolAccount` | `*b"OBPOOLv1"` | `["pool", creator, &pool_seed_le_u64]` | Shrunk by `ClosePool` to a 9-byte `*b"OBCLOSED"` tombstone (`kind = 2`) |
| `OrderAccount` | `*b"OBORDRv1"` | `["order", maker, &order_seed_le_u64]` | Shrunk by `CloseOrder` to a 9-byte `*b"OBCLOSED"` tombstone (`kind = 3`) |
| `PoolPositionAccount` | `*b"OBPOS1v1"` | `["position", pool_pda, bettor]` | Yes, via `CloseClaimedPosition` when `pool.status == Resolved` and (`position.claimed` or `compute_pool_payout == 0`), OR when the pool is tombstoned |
| `OrderFillAccount` | `*b"OBFILLv1"` | `["order_fill", order_pda, filler]` | Yes, via `CloseOrderFill` when order is `Resolved` and (`fill.claimed` or `final_outcome == 1`), OR when the order is tombstoned |
| `VoteTallyAccount` | `*b"OBTALYv1"` | `["tally", market_pda, &[outcome]]` | Yes, via `CloseVoteTally` when market is `Resolved`/`Cancelled`, order is `Resolved`/`Cancelled`, OR parent market is tombstoned |
| `OptimisticStateAccount` | `*b"OBOPTIv1"` | `["optimistic", market_pda]` | Yes, via `CloseOptimisticState` when market is terminal (`Resolved`/`Cancelled` or `clock > resolve_deadline`) and all owed bond entitlements are claimed; caller may be anyone if `destination == state.proposer` |
| `OptimisticTallyAccount` | `*b"OBOTALv1"` | `["opt_tally", market_pda, &[ruling_outcome, u8::from(refund_both_bonds)]]` | Yes, via `CloseOptimisticTally` when market is `Resolved`/`Cancelled`, `clock > resolve_deadline`, `OptimisticStateAccount` is `Arbitrated`/closed, OR parent market is tombstoned |
| `ClosedMarketTombstone` | `*b"OBCLOSED"` + `u8` kind | Same PDA as the closed main market | Permanent (`9` bytes, owned by program, retains `Rent::minimum_balance(9)`); `kind`: `1 = Core`, `2 = Pool`, `3 = Order` |
| `BetVault` (SPL Token Account) | SPL `165B` | `["bet_vault", bet_pda]`, authority PDA `["bet_auth", bet_pda]` | Closed by `CloseBet` after dust sweep |
| `PoolVault` (SPL Token Account) | SPL `165B` | `["pool_vault", pool_pda]`, authority PDA `["pool_auth", pool_pda]` | Closed by `ClosePool` after dust sweep |
| `OrderVault` (SPL Token Account) | SPL `165B` | `["order_vault", order_pda]`, authority PDA `["order_auth", order_pda]` | Closed by `CloseOrder` after dust sweep |
| `OptimisticVault` (SPL Token Account) | SPL `165B` | `["optimistic_vault", market_pda]`, authority PDA `["optimistic_auth", market_pda]` | Closed by `CloseOptimisticState` after dust sweep |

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
pub enum OptimisticArbiterSpec {
    Inline(Vec<Pubkey>),               // variant 0: 1..=12 unique non-default pubkeys
    Set {                              // variant 1: frozen WitnessSetAccount (1..=32 unique non-default pubkeys)
        witness_set: Pubkey,
        witness_count: u8,
    },
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct OptimisticConfig {
    pub bond_amount: u64,              // 0 < bond_amount <= u64::MAX / 2
    pub challenge_window: u64,         // >= 3600 and <= i64::MAX as u64
    pub settlement_buffer: u64,        // >= 3600 and <= i64::MAX as u64
    pub arbiters: OptimisticArbiterSpec,
    pub arbiter_threshold: u8,         // 1..=arbiter_count
    pub allow_early_propose: bool,     // Still requires clock >= observation_start
    pub forbid_staked_arbiter: bool,   // Checked only on signing arbiters
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum ResolverSpec {
    SocialMultisigInline(MultisigInlineConfig), // variant 0
    SocialMultisigSet(MultisigSetConfig),       // variant 1
    PythPrice(PythConfig),                      // variant 2
    OptimisticBond(OptimisticConfig),           // variant 3
}
```

`OptimisticBond` creation-time validation (`CreateBet`/`CreatePool`): `0 < bond_amount <= u64::MAX / 2`, `challenge_window >= MIN_OPTIMISTIC_CHALLENGE_WINDOW (3600)`, `settlement_buffer >= MIN_OPTIMISTIC_SETTLEMENT_BUFFER (3600)`, checked `u64 -> i64` conversion and `expiry.checked_add(challenge_window).and_then(|v| v.checked_add(settlement_buffer)) <= resolve_deadline` (else `InvalidOptimisticConfig`); `Inline` requires `1..=MAX_INLINE_ARBITERS (12)` unique non-default pubkeys (`InvalidWitnessList`) and `1..=len` threshold (`InvalidThreshold`); `Set` requires the optional trailing frozen `WitnessSetAccount` owned by the program with `witnesses.len() == witness_count` (`1..=32`) and threshold `1..=witness_count`. The worst-case inline `OptimisticConfig` serializes to `416` bytes (`417` including the `ResolverSpec` tag), so `RESOLVER_SPEC_MAX_LEN` remains `519` and `BetAccount`/`PoolAccount` sizes do not grow.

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

- **`PoolAccount`** (v1.2 account size `PoolAccount::LEN = 1023`: Borsh payload up to `POOL_ACCOUNT_V1_1_LEN = 1015` bytes followed by an 8-byte little-endian `claimed_eligible_stake: u64` tail at offset `1015..1023`; `PoolAccount::save` preserves this tail across rewrites, and legacy 1015-byte pools remain readable):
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
  3. `market_kind: u8` (`1 = Core, 2 = Pool, 3 = Order`)
  4. `outcome: u8`
  5. `payer: Pubkey`
  6. `market: Pubkey`
  7. `seen_mask: u32`

- **`OptimisticStateAccount`** (`139` bytes):
  1. `discriminator: [u8; 8]` (`*b"OBOPTIv1"`)
  2. `bump: u8`
  3. `auth_bump: u8`
  4. `vault_bump: u8`
  5. `market_kind: u8` (`1 = Core, 2 = Pool, 3 = Order`)
  6. `status: u8` (`1 = Proposed, 2 = Challenged, 3 = Arbitrated`)
  7. `proposed_outcome: u8` (`0..=num_outcomes`)
  8. `final_outcome: u8` (`0..=num_outcomes`)
  9. `refund_both_bonds: bool`
  10. `proposer_claimed: bool`
  11. `challenger_claimed: bool`
  12. `reserved: u8` (`0`)
  13. `market: Pubkey`
  14. `proposer: Pubkey`
  15. `challenger: Pubkey` (`Pubkey::default()` while `Proposed`)
  16. `bond_amount: u64`
  17. `proposed_at: i64`
  18. `challenge_deadline: i64` (`proposed_at + challenge_window`)

- **`OptimisticTallyAccount`** (`80` bytes):
  1. `discriminator: [u8; 8]` (`*b"OBOTALv1"`)
  2. `bump: u8`
  3. `market_kind: u8` (`1 = Core, 2 = Pool, 3 = Order`)
  4. `ruling_outcome: u8` (`0..=num_outcomes`)
  5. `refund_both_bonds: bool`
  6. `payer: Pubkey`
  7. `market: Pubkey`
  8. `seen_mask: u32` (bit `i` = `arbiters[i]` signed this ruling/refund pair)

- **`OrderAccount`** (`ORDER_ACCOUNT_FIXED_LEN = 283` bytes before `resolver`; `OrderAccount::LEN = 803` max):
  1. `discriminator: [u8; 8]` (`*b"OBORDRv1"`)
  2. `bump: u8`
  3. `auth_bump: u8`
  4. `vault_bump: u8`
  5. `status: u8` (`1 = Open, 3 = Cancelled, 4 = Resolved`)
  6. `final_outcome: u8` (`0 = Void, 1 = MakerWins, 2 = TakersWin`)
  7. `maker_claimed: bool`
  8. `unmatched_withdrawn: bool`
  9. `filler_count: u32`
  10. `order_seed: u64`
  11. `created_slot: u64`
  12. `created_at: i64`
  13. `maker: Pubkey`
  14. `mint: Pubkey`
  15. `vault: Pubkey`
  16. `gate_signer: Pubkey` (`Pubkey::default()` = public order)
  17. `total_maker_stake: u64`
  18. `total_taker_stake: u64`
  19. `filled_taker_stake: u64`
  20. `matched_maker_stake: u64`
  21. `claimed_filler_stake: u64`
  22. `min_fill_amount: u64`
  23. `max_fill_per_user: u64` (`0` = unlimited)
  24. `fill_close_time: i64`
  25. `expiry: i64`
  26. `resolve_deadline: i64`
  27. `terms_hash: [u8; 32]`
  28. `resolver: ResolverSpec`

- **`OrderFillAccount`** (`90` bytes):
  1. `discriminator: [u8; 8]` (`*b"OBFILLv1"`)
  2. `bump: u8`
  3. `claimed: bool`
  4. `order: Pubkey`
  5. `filler: Pubkey`
  6. `taker_stake: u64`
  7. `matched_maker_stake: u64`

- **`ClosedMarketTombstone`** (`9` bytes, replaces `BetAccount` / `PoolAccount` / `OrderAccount` data after `CloseBet` / `ClosePool` / `CloseOrder`):
  1. `discriminator: [u8; 8]` (`*b"OBCLOSED"`)
  2. `market_kind: u8` (`1 = Core, 2 = Pool, 3 = Order`)
  The tombstone remains owned by the program and retains exactly `Rent::minimum_balance(9)` lamports; all remaining lamports are transferred to `destination`.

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
   kind: <core|pool|order>
   market: <base58_market_pda>
   slot: <decimal_created_slot>
   outcome: <decimal_outcome>
   ```
4. **`ArbitrateVote` (OptimisticBond Arbitration)**:
   ```text
   OpenBetSolanaArbitrateVote v1
   program: <base58_program_id>
   kind: <core|pool|order>
   market: <base58_market_pda>
   slot: <decimal_created_slot>
   ruling: <decimal_ruling_outcome>
   refund_both_bonds: <0|1>
   ```
   Exact 7 lines joined by `\n`, no trailing newline, binding `program_id`, `market_kind`, `market_pda`, `created_slot`, `ruling_outcome`, and `refund_both_bonds` into every arbiter signature.
5. **`OrderInvite` (Gated Order)**:
   ```text
   OpenBetSolanaOrderInvite
   program: <base58_program_id>
   order: <base58_order_pda>
   created_slot: <decimal_created_slot>
   filler: <base58_filler_pubkey>
   deadline: <decimal_gate_deadline>
   ```
   Exact 6 lines joined by `\n`, no trailing newline.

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
     - When `is_touch_claim == true`: requires `observation_start <= publish_time && publish_time <= expiry` (`observation_start = bet.locked_at` for Core, `pool.betting_close_time` for Pool, `order.fill_close_time` for Order) and touch condition met (`price >= target_price` for `TouchGte`, `price <= target_price` for `TouchLte`) -> returns `1`.
     - When `is_touch_claim == false`: requires `clock.unix_timestamp >= expiry` first (else `ExpiryNotReached`), then `clock.unix_timestamp >= expiry + touch_challenge_window` (with checked `i64::try_from(config.touch_challenge_window)` and `checked_add`; else `TouchChallengeWindowActive`) -> returns `2` (no oracle account read needed at no-touch settlement since creation preflight already proved feed configuration validity!).

---

## 5. Exact Borsh Instruction Set (`OpenBetInstruction`, Variants `0..=38`)

All instructions serialize via Borsh `OpenBetInstruction` enum (1-byte variant index `0..=38` followed by Borsh payload fields in exact declaration order):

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
    ///   [1] market_pda                  — BetAccount (market_kind=1), PoolAccount (2), or OrderAccount (3)
    ///   [2] tally_pda (writable)        — `["tally", market_pda, &[outcome]]`
    ///   [3] system_program
    ///   Remaining accounts:
    ///     - If `SocialMultisigSet`: first remaining account MUST be `witness_set_pda`
    ///     - If `ed25519_ix_index.is_some()`: next remaining account MUST be `instructions_sysvar`
    ///     - Zero or more direct on-chain witness `Signer` accounts (`is_signer == true`)
    ///     - If `market_kind == 2` and `forbid_staked_witness == true`: for EVERY witness being newly counted in this call, their derived `["position", pool_pda, witness]` PDA MUST appear in remaining accounts (verified uninitialized or `total_stake == 0`)!
    ///     - If `market_kind == 3` and `forbid_staked_witness == true`: `order.maker` is forbidden and for EVERY new witness their derived `["order_fill", order_pda, witness]` PDA MUST appear as a non-signer proof account (verified uninitialized or `taker_stake == 0 && matched_maker_stake == 0`).
    ///   Gates: Core `status == Locked`; Pool `status == Open && clock >= betting_close_time`; Order `status == Open && clock >= fill_close_time`;
    ///   all enforce `clock <= resolve_deadline` and `allow_early_resolve || clock >= expiry`. Witness Ed25519 kind is `"core"`, `"pool"`, or `"order"`.
    RecordWitnessVotes {
        market_kind: u8,              // 1 = Core, 2 = Pool, 3 = Order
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
    ///   [1] pool_pda (writable to enable v1.2 tail tracking; legacy read-only txs remain accepted)
    ///   [2] position_pda (writable)
    ///   [3] vault_auth_pda
    ///   [4] vault_pda (writable)
    ///   [5] mint
    ///   [6] recipient_token_account (writable, != vault_pda)
    ///   [7] token_program
    ///   When `pool_pda` is writable and `data_len >= PoolAccount::LEN (1023)`, atomically increments the
    ///   little-endian tail `claimed_eligible_stake` (offset 1015..1023) by the position's eligible piece:
    ///   `position.total_stake` for `VOID`, else `position.outcome_stakes[final_outcome - 1]`.
    ///   Legacy 1015-byte pools and read-only `pool_pda` transactions skip the tail update without failing.
    ClaimPool,

    /// Tag 18 — Close PoolPositionAccount to Reclaim Rent
    /// Requires `pool.status == Resolved` and `position.claimed || compute_pool_payout(pool, position) == 0`:
    /// unclaimed positive-payout positions (winners and unclaimed VOID-pool bettors) are rejected with `InvalidStatus`,
    /// while claimed winners and zero-payout losing bettors can reclaim 100% of the position's rent lamports.
    /// If `pool_pda` is a 9-byte `*b"OBCLOSED"` tombstone (`MARKET_KIND_POOL`), the pool is terminal and 100% settled:
    /// any remaining position may close in any order.
    /// Accounts: [0] bettor (signer), [1] pool_pda, [2] position_pda (writable), [3] destination_lamports (writable)
    CloseClaimedPosition,

    /// Tag 19 — Close Settled VoteTallyAccount to Reclaim Rent
    /// Allowed when the parent market is tombstoned (`is_tombstoned_market` with `tally.market_kind`), OR
    /// Core `Resolved | Cancelled`, Pool `Resolved`, Order `Resolved | Cancelled`.
    /// Accounts: [0] payer (signer, matches `tally.payer`), [1] market_pda, [2] tally_pda (writable), [3] destination_lamports (writable)
    CloseVoteTally,

    /// Tag 20 — Propose an outcome for an `OptimisticBond` market (pulls `bond_amount` into the optimistic vault).
    /// Accounts: [0] proposer (signer, writable), [1] market_pda, [2] optimistic_state_pda (writable),
    ///   [3] optimistic_auth_pda, [4] optimistic_vault_pda (writable), [5] mint, [6] proposer_token_account (writable),
    ///   [7] token_program, [8] system_program, [9] rent_sysvar.
    /// Gates: Core `status == Locked && clock >= locked_at && outcome <= 2`; Pool `status == Open && clock >= betting_close_time
    ///   && active_outcomes_count >= 2 && outcome <= num_outcomes`; `allow_early_propose || clock >= expiry`;
    ///   `clock + challenge_window + settlement_buffer <= resolve_deadline` (`ProposalWindowClosed`);
    ///   `optimistic_state_pda` must be uninitialized (`ProposalAlreadyExists` otherwise). Uses pre-fund-safe PDA init.
    ProposeOptimisticOutcome {
        market_kind: u8, // 1 = Core, 2 = Pool
        outcome: u8,
    },

    /// Tag 21 — Challenge an unchallenged optimistic proposal (pulls matching `bond_amount` into the vault).
    /// Accounts: [0] challenger (signer, writable), [1] market_pda, [2] optimistic_state_pda (writable),
    ///   [3] optimistic_vault_pda (writable), [4] mint, [5] challenger_token_account (writable), [6] token_program.
    /// Requires `state.status == Proposed`, `clock <= state.challenge_deadline` (else `ChallengeWindowActive`),
    /// `challenger != state.proposer` (`SelfChallengeForbidden`), and market still unresolved (`Core: Locked`, `Pool: Open`).
    ChallengeOptimisticOutcome { market_kind: u8 },

    /// Tag 22 — Record arbiter votes into `OptimisticTallyAccount` (`["opt_tally", market_pda, &[ruling_outcome, u8::from(refund_both_bonds)]]`).
    /// Accounts: [0] payer (signer, writable), [1] market_pda, [2] optimistic_state_pda, [3] opt_tally_pda (writable),
    ///   [4] system_program; remaining accounts: optional `witness_set_pda` (if `OptimisticArbiterSpec::Set`), optional
    ///   `instructions_sysvar` (if `ed25519_ix_index.is_some()`), direct arbiter signer accounts, and for Pool with
    ///   `forbid_staked_arbiter == true` each signing arbiter's `["position", pool_pda, arbiter]` PDA proof.
    /// Requires `state.status == Challenged`, `clock <= resolve_deadline`, market unresolved, `ruling_outcome <= num_outcomes`,
    /// arbiter membership / uniqueness, Ed25519 signatures over `ArbitrateVote` (bound to `refund_both_bonds`) and/or direct
    /// signers; `forbid_staked_arbiter` is enforced ONLY on signing arbiters (`StakedWitnessForbidden`).
    RecordArbitrateVotes {
        market_kind: u8,
        ruling_outcome: u8,
        refund_both_bonds: bool,
        ed25519_ix_index: Option<u8>,
    },

    /// Tag 23 — Finalize arbitration once the tally reaches `arbiter_threshold`.
    /// Accounts: [0] market_pda, [1] optimistic_state_pda (writable), [2] opt_tally_pda.
    /// Requires `state.status == Challenged`, `clock <= resolve_deadline`, market unresolved, `ruling_outcome <= num_outcomes`,
    /// tally PDA/fields match `(market, ruling_outcome, refund_both_bonds)`, and `seen_mask.count_ones() >= arbiter_threshold`
    /// (`InsufficientSignatures`). Sets `status = Arbitrated`, `final_outcome = ruling_outcome`, `refund_both_bonds`.
    ArbitrateOptimisticOutcome {
        market_kind: u8,
        ruling_outcome: u8,
        refund_both_bonds: bool,
    },

    /// Tag 24 — Claim a proposer or challenger bond entitlement.
    /// Accounts: [0] claimant (signer), [1] market_pda, [2] optimistic_state_pda (writable), [3] optimistic_auth_pda,
    ///   [4] optimistic_vault_pda (writable), [5] mint, [6] recipient_token_account (writable), [7] token_program.
    /// Entitlements: `Proposed` -> `(bond, 0)` if `clock > challenge_deadline || !market_unresolved` else `ChallengeWindowActive`;
    /// `Arbitrated` -> `(bond, bond)` if `refund_both_bonds`, else `(2 * bond, 0)` if `final_outcome == proposed_outcome`
    /// else `(0, 2 * bond)`; `Challenged` -> `(bond, bond)` if `clock > resolve_deadline || !market_unresolved` else
    /// `OptimisticNotFinalized`. Persists claimed flag BEFORE `TransferChecked`.
    ClaimOptimisticBond { market_kind: u8 },

    /// Tag 25 — Close a settled `OptimisticStateAccount` and its vault (dust-proof rent reclamation).
    /// Accounts: [0] caller (signer), [1] market_pda, [2] optimistic_state_pda (writable),
    ///   [3] optimistic_auth_pda, [4] optimistic_vault_pda (writable), [5] mint, [6] dust_recipient_token_account (writable,
    ///   Classic SPL account of market mint, `!= optimistic_vault_pda`), [7] destination (writable lamport recipient),
    ///   [8] token_program.
    /// Requires market terminal (`Core: Resolved | Cancelled`, `Pool: Resolved`, `Order: Resolved | Cancelled`, OR
    /// `clock > resolve_deadline`) and all non-zero bond entitlements claimed (`OptimisticBondsUnclaimed`).
    /// If `caller != state.proposer`, `destination` MUST equal `state.proposer` (else `UnauthorizedCaller`), letting
    /// makers/creators/keepers trigger closure while still routing all state + vault rents to the proposer. The proposer
    /// may choose any destination. Sweeps any residual vault SPL balance to `dust_recipient_token_account` FIRST, then
    /// closes `optimistic_vault_pda` via SPL `CloseAccount` and `optimistic_state_pda` via `close_pda_account`, sending
    /// both rents to `destination`.
    CloseOptimisticState { market_kind: u8 },

    /// Tag 26 — Close a settled `OptimisticTallyAccount` to reclaim rent.
    /// Accounts: [0] payer (signer, matches `tally.payer`), [1] market_pda, [2] optimistic_state_pda,
    ///   [3] opt_tally_pda (writable), [4] destination (writable). `[2] optimistic_state_pda` may be omitted when
    ///   gating solely via market terminal status or `clock > resolve_deadline`.
    /// Allowed when the parent market is tombstoned (`is_tombstoned_market(market_kind)`), OR market is
    /// `Resolved`/`Cancelled` (`Order` included), OR `clock > resolve_deadline`, OR `optimistic_state_pda` is `Arbitrated`
    /// or already closed.
    CloseOptimisticTally {
        market_kind: u8,
        ruling_outcome: u8,
        refund_both_bonds: bool,
    },

    /// Tag 27 — Close a fully settled 1v1 Bet into a 9-byte `*b"OBCLOSED"` tombstone.
    /// Accounts: [0] maker (signer, must equal `bet.maker`), [1] bet_pda (writable), [2] vault_auth_pda,
    ///   [3] vault_pda (writable), [4] mint, [5] dust_recipient_token_account (writable, Classic SPL account of
    ///   `bet.mint`, `!= vault_pda`), [6] destination (writable, `!= bet_pda && != vault_pda`), [7] token_program,
    ///   and if `bet.resolver` is `OptimisticBond`: [8] `optimistic_state_pda` (derived `["optimistic", bet_pda]`,
    ///   must be system-owned + empty; else `OptimisticBondsUnclaimed` if owed bonds remain or `OptimisticNotFinalized`).
    /// Settlement required: `status == Cancelled && maker_claimed`, OR `status == Resolved` with
    ///   `final_outcome == 0 => maker_claimed && taker_claimed`, `1 => maker_claimed`, `2 => taker_claimed`
    ///   (else `MarketPayoutsUnclaimed`). Sweeps residual vault SPL balance to `dust_recipient_token_account`, closes
    ///   `vault_pda` to `destination`, then calls `tombstone_market_pda(bet_pda, destination, 1)`.
    CloseBet,

    /// Tag 28 — Close a fully settled Pool into a 9-byte `*b"OBCLOSED"` tombstone.
    /// Accounts: [0] creator (signer, must equal `pool.creator`), [1] pool_pda (writable), [2] vault_auth_pda,
    ///   [3] vault_pda (writable), [4] mint, [5] dust_recipient_token_account (writable, `!= vault_pda`),
    ///   [6] destination (writable, `!= pool_pda && != vault_pda`), [7] token_program, and if `OptimisticBond`:
    ///   [8] `optimistic_state_pda` (system-owned + empty).
    /// Requires `status == Resolved`. `required_eligible_stake = total_pool` if `final_outcome == 0`, else
    /// `outcome_pools[final_outcome - 1]`. If `required_eligible_stake > 0`, requires `pool_pda.is_writable` and
    /// `PoolAccount::read_claimed_eligible_stake(pool_pda) == Some(required_eligible_stake)` (else
    /// `MarketPayoutsUnclaimed`). Sweeps residual vault SPL dust, closes `vault_pda`, then tombstones `pool_pda` with
    /// kind `2`.
    ClosePool,

    /// Tag 29 — Create a partial-fill fixed-odds Order (`OrderAccount` + `OrderVault`).
    /// Accounts: [0] maker (signer, writable), [1] order_pda (writable), [2] vault_auth_pda, [3] vault_pda (writable),
    ///   [4] mint, [5] maker_token_account (writable), [6] token_program, [7] system_program, [8] rent_sysvar,
    ///   optional [9] witness_set_account (for `SocialMultisigSet`) OR pyth_price_account (for `PythPrice` preflight).
    /// Validates `require_supported_mint`, `total_maker_stake > 0`, `total_taker_stake > 0`,
    /// `total_maker_stake.checked_add(total_taker_stake).is_some()`, `min_fill_amount <= total_taker_stake`,
    /// `max_fill_per_user == 0 || min_fill_amount <= max_fill_per_user` (`InvalidFillLimits`),
    /// `clock < fill_close_time < expiry < resolve_deadline`, and `preflight_resolver(2 outcomes, ...)`; pulls
    /// `total_maker_stake` into `OrderVault`.
    CreateOrder {
        order_seed: u64,
        gate_signer: Pubkey, // Pubkey::default() for a public order
        total_maker_stake: u64, // > 0
        total_taker_stake: u64, // > 0
        min_fill_amount: u64,   // <= total_taker_stake; tail-clamped to remaining at fill time
        max_fill_per_user: u64, // 0 = unlimited; non-zero >= min_fill_amount
        fill_close_time: i64,   // clock < fill_close_time < expiry < resolve_deadline
        expiry: i64,
        resolve_deadline: i64,
        terms_hash: [u8; 32],
        resolver: ResolverSpec,
    },

    /// Tag 30 — Fill an Open Order (partial fills until `fill_close_time`).
    /// Accounts: [0] filler (signer, writable), [1] order_pda (writable), [2] order_fill_pda (writable),
    ///   [3] vault_pda (writable), [4] mint, [5] filler_token_account (writable), [6] token_program,
    ///   [7] system_program, optional [8..] instructions_sysvar (for Ed25519 `OrderInvite`) and/or direct
    ///   `gate_signer` signer.
    /// Requires `status == Open`, `clock < fill_close_time`, `filler != order.maker`, `amount > 0`,
    /// `amount <= total_taker_stake - filled_taker_stake` (`OrderAlreadyFilled` if remaining == 0 else
    /// `OrderCapacityExceeded`), tail-clamped `effective_min = min_fill_amount.min(remaining)` (`BelowMinFill`),
    /// per-filler cap `taker_stake + amount <= max_fill_per_user` if non-zero (`OrderCapacityExceeded`), CAS
    /// `expected_user_fill_before == existing_fill.taker_stake` (`CasStakeMismatch`), optional `OrderInvite` gate.
    /// Computes `matched_slice = floor(amount * total_maker_stake / total_taker_stake)`; `matched_slice == 0` returns
    /// `FillTooSmall`. Pulls `amount` into `OrderVault`, updates `OrderFillAccount` (`taker_stake += amount`,
    /// `matched_maker_stake += matched_slice`) and `OrderAccount` (`filled_taker_stake += amount`,
    /// `matched_maker_stake += matched_slice`, `filler_count += 1` on the filler's first fill).
    FillOrder {
        amount: u64,
        expected_user_fill_before: Option<u64>,
        gate_deadline: i64,
        ed25519_ix_index: Option<u8>,
    },

    /// Tag 31 — Cancel an Open Order with zero fills (maker only; refunds `total_maker_stake`).
    /// Accounts: [0] maker (signer), [1] order_pda (writable), [2] vault_auth_pda, [3] vault_pda (writable),
    ///   [4] mint, [5] recipient_token_account (writable), [6] token_program.
    /// Requires `status == Open` (`InvalidStatus`) and `filled_taker_stake == 0` (`OrderAlreadyFilled`); sets
    /// `status = Cancelled`, `maker_claimed = true` before payout.
    CancelOrder,

    /// Tag 32 — Permissionlessly void an unfilled Open Order after `fill_close_time`.
    /// Accounts: [0] order_pda (writable).
    /// Requires `status == Open`, `clock >= fill_close_time` (`BettingNotClosed`), `filled_taker_stake == 0`
    /// (`OrderAlreadyFilled`); sets `status = Resolved`, `final_outcome = Void`.
    VoidUnmatchedOrder,

    /// Tag 33 — Maker withdraws unmatched maker stake (`total_maker_stake - matched_maker_stake`).
    /// Accounts: [0] maker (signer), [1] order_pda (writable), [2] vault_auth_pda, [3] vault_pda (writable),
    ///   [4] mint, [5] recipient_token_account (writable), [6] token_program.
    /// Requires `status == Open | Resolved`, `filled_taker_stake > 0` (`OrderUnmatched`),
    /// `clock >= fill_close_time || filled_taker_stake == total_taker_stake` (`BettingNotClosed`),
    /// `!unmatched_withdrawn` (`AlreadyClaimed`), `unmatched > 0` (`NothingToClaim`); sets
    /// `unmatched_withdrawn = true` before payout.
    WithdrawUnmatchedOrder,

    /// Tag 34 — Resolve a filled Open Order (`SocialMultisig*`, `PythPrice`, or `OptimisticBond`).
    /// Accounts: [0] order_pda (writable), [1] proof_account (`VoteTallyAccount` / `PriceUpdateV2` /
    ///   `OptimisticStateAccount`).
    /// Requires `status == Open`, `fill_close_time <= clock <= resolve_deadline`, `filled_taker_stake > 0`
    /// (`OrderUnmatched`), and valid 2-outcome proof (`MARKET_KIND_ORDER = 3`; Pyth `observation_start =
    /// fill_close_time`). Sets `status = Resolved`, `final_outcome = resolved_outcome`.
    ResolveOrder { outcome_or_flag: u8 },

    /// Tag 35 — Permissionlessly timeout-void an Open Order past `resolve_deadline`.
    /// Accounts: [0] order_pda (writable).
    /// Requires `status == Open` and `clock > resolve_deadline` (`ResolveDeadlineNotReached`); sets
    /// `status = Resolved`, `final_outcome = Void`.
    TriggerTimeoutVoidOrder,

    /// Tag 36 — Pull-payment claim for the maker or a filler on a resolved Order.
    /// Accounts: [0] claimant (signer), [1] order_pda (writable), [2] vault_auth_pda, [3] vault_pda (writable),
    ///   [4] mint, [5] recipient_token_account (writable), [6] token_program, and when `claimant != order.maker`:
    ///   [7] order_fill_pda (writable).
    /// Requires `status == Resolved`. Maker: `u_rem = 0` if `unmatched_withdrawn` else `total_maker_stake -
    /// matched_maker_stake`; payout = `u_rem + matched_maker_stake` (VOID), `u_rem + matched_maker_stake +
    /// filled_taker_stake` (MakerWins), `u_rem` (TakersWin), else `NothingToClaim`; marks `maker_claimed = true`
    /// and if `u_rem > 0` sets `unmatched_withdrawn = true`. Filler: payout = `taker_stake` (VOID), `0`
    /// (MakerWins -> `NothingToClaim`), `taker_stake + matched_maker_stake` (TakersWin); marks `fill.claimed = true`
    /// and increments `order.claimed_filler_stake += fill.taker_stake`.
    ClaimOrder,

    /// Tag 37 — Close a fully settled Order into a 9-byte `*b"OBCLOSED"` tombstone.
    /// Accounts: [0] maker (signer), [1] order_pda (writable), [2] vault_auth_pda, [3] vault_pda (writable),
    ///   [4] mint, [5] dust_recipient_token_account (writable, `!= vault_pda`), [6] destination (writable,
    ///   `!= order_pda && != vault_pda`), [7] token_program, and if `OptimisticBond`: [8] `optimistic_state_pda`
    ///   (system-owned + empty).
    /// Requires `status == Cancelled`, OR `status == Resolved` with `(maker_payout == 0 || maker_claimed)`,
    /// `(unmatched_withdrawn || total_maker_stake == matched_maker_stake)`, and
    /// `claimed_filler_stake == (0 if final_outcome == 1 else filled_taker_stake)` (else `MarketPayoutsUnclaimed`).
    /// Sweeps residual vault SPL dust, closes `vault_pda`, then tombstones `order_pda` with kind `3`.
    CloseOrder,

    /// Tag 38 — Close a filler's `OrderFillAccount` to reclaim rent.
    /// Accounts: [0] filler (signer, must equal `fill.filler`), [1] order_pda, [2] order_fill_pda (writable),
    ///   [3] destination (writable). Allowed when the parent order is tombstoned (`MARKET_KIND_ORDER`), OR the
    ///   order is `Resolved` and (`fill.claimed || final_outcome == 1`).
    CloseOrderFill,
}
```

**`OptimisticBond` resolution (`ResolveBet` Tag 7 / `ResolvePool` Tag 15):**

- `proof_account` MUST be `["optimistic", market_pda]`, owned by the program, discriminator `*b"OBOPTIv1"`, with `state.market == market_pda`. `OptimisticBond` also supports `MARKET_KIND_ORDER = 3` (`ProposeOptimisticOutcome` on Order requires `status == Open && clock >= fill_close_time && filled_taker_stake > 0 && outcome <= 2`, and `ResolveOrder` uses `proof_account = optimistic_state_pda`).
- If `state.status == Proposed`: requires `clock > state.challenge_deadline` (else `ChallengeWindowActive`), `resolved_outcome = state.proposed_outcome`.
- If `state.status == Arbitrated`: `resolved_outcome = state.final_outcome`.
- If `state.status == Challenged` (unarbitrated) or the state account is missing/empty: `OptimisticNotFinalized`.
- MUST require `outcome_or_flag == resolved_outcome` (`InvalidOutcome` otherwise); `ResolvePool` preserves empty-winner auto-downgrade to `VOID`.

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
| `39` | `InvalidOptimisticConfig` | Invalid `OptimisticBond` config (`bond_amount == 0`, `bond_amount > u64::MAX / 2`, windows `< 3600`, `u64 -> i64` / `checked_add` overflow, or `expiry + challenge_window + settlement_buffer > resolve_deadline`) |
| `40` | `ProposalWindowClosed` | `clock + challenge_window + settlement_buffer > resolve_deadline` |
| `41` | `ProposalAlreadyExists` | `OptimisticStateAccount` PDA is already initialized |
| `42` | `ChallengeWindowActive` | `clock <= challenge_deadline` when resolving/claiming unchallenged, or `clock > challenge_deadline` when challenging |
| `43` | `SelfChallengeForbidden` | Challenger equals the proposer |
| `44` | `OptimisticNotFinalized` | `ResolveBet`/`ResolvePool` while `Challenged` and unarbitrated, or credit/claim while challenged before deadline, or `OptimisticStateAccount` missing |
| `45` | `OptimisticBondsUnclaimed` | `CloseOptimisticState` / main-market closure attempted before all owed optimistic bond entitlements are claimed |
| `46` | `UnsupportedMint` | SPL mint is not in the `{SOL/wSOL, USDC, USDT}` collateral allowlist |
| `47` | `MarketPayoutsUnclaimed` | `CloseBet` / `ClosePool` / `CloseOrder` attempted before required payouts / claimed-stake tracking are complete, or the optimistic state is still open with bonds outstanding |
| `48` | `InvalidFillLimits` | `CreateOrder` invalid `min_fill_amount` / `max_fill_per_user` bounds (`min_fill_amount > total_taker_stake` or non-zero `max_fill_per_user < min_fill_amount`) |
| `49` | `OrderCapacityExceeded` | `FillOrder` exceeds remaining taker capacity or the per-filler `max_fill_per_user` cap |
| `50` | `BelowMinFill` | `FillOrder` `amount < min_fill_amount.min(remaining)` |
| `51` | `FillTooSmall` | `FillOrder` matched maker slice rounds down to zero |
| `52` | `OrderAlreadyFilled` | `CancelOrder` / `VoidUnmatchedOrder` attempted after a fill, or `FillOrder` attempted with zero remaining capacity |
| `53` | `OrderUnmatched` | `WithdrawUnmatchedOrder` / `ResolveOrder` / optimistic proposal attempted before any taker stake is filled |
