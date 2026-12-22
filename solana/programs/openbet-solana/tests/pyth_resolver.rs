//! Pyth `PriceUpdateV2` creation preflight, expiry crossing anchor and touch
//! challenge-window tests.

mod common;

use borsh::BorshSerialize;
use common::*;
use openbet_solana::{
    error::OpenBetSolanaError,
    pyth::{PRICE_UPDATE_V2_DISCRIMINATOR, PYTH_RECEIVER_PROGRAM_ID},
    state::{PriceMode, PythConfig, ResolverSpec},
};
use solana_program::{program_error::ProgramError, pubkey::Pubkey};

const NOW: i64 = 1_000_000;
const FEED_ID: [u8; 32] = [0x42; 32];
const EXPO: i32 = -8;
const TARGET: i64 = 100_00000000; // 100.0 at expo -8
const MAX_CONF: u64 = 50;
const MAX_STALENESS: u64 = 120;
const CHALLENGE_WINDOW: u64 = 3600;

const ACCEPT_DEADLINE: i64 = NOW + 1_000;
const EXPIRY: i64 = NOW + 5_000;
const RESOLVE_DEADLINE: i64 = NOW + 20_000;

fn err_code(error: OpenBetSolanaError) -> ProgramError {
    ProgramError::Custom(error as u32)
}

fn oracle_key(seed: u8) -> Pubkey {
    let mut bytes = [0x77u8; 32];
    bytes[0] = seed;
    Pubkey::new_from_array(bytes)
}

fn oracle_record(
    seed: u8,
    price: i64,
    conf: u64,
    expo: i32,
    publish_time: i64,
    prev_publish_time: i64,
) -> (Pubkey, AccountRecord) {
    let key = oracle_key(seed);
    let record = build_price_update_v2(
        PYTH_RECEIVER_PROGRAM_ID,
        Pubkey::new_from_array([0x9u8; 32]),
        1, // VerificationLevel::Full
        FEED_ID,
        price,
        conf,
        expo,
        publish_time,
        prev_publish_time,
    );
    (key, record)
}

fn add_oracle(
    env: &mut Env,
    seed: u8,
    price: i64,
    publish_time: i64,
    prev_publish_time: i64,
) -> Pubkey {
    let (key, record) = oracle_record(seed, price, 10, EXPO, publish_time, prev_publish_time);
    env.svm
        .add_account(key, record.owner, record.lamports, record.data);
    key
}

fn expiry_config(mode: PriceMode) -> PythConfig {
    pyth_config(FEED_ID, TARGET, EXPO, MAX_CONF, mode, MAX_STALENESS, 0)
}

fn touch_config(mode: PriceMode) -> PythConfig {
    pyth_config(
        FEED_ID,
        TARGET,
        EXPO,
        MAX_CONF,
        mode,
        MAX_STALENESS,
        CHALLENGE_WINDOW,
    )
}

fn base_bet_params(designated_taker: Pubkey, config: PythConfig) -> BetParams {
    BetParams {
        bet_seed: 21,
        designated_taker,
        maker_stake: 400,
        taker_stake: 600,
        accept_deadline: ACCEPT_DEADLINE,
        expiry: EXPIRY,
        resolve_deadline: RESOLVE_DEADLINE,
        terms_hash: [2u8; 32],
        resolver: ResolverSpec::PythPrice(config),
    }
}

fn try_create_bet_with_oracle(
    env: &mut Env,
    maker: &TestKey,
    maker_ata: Pubkey,
    params: &BetParams,
    oracle: Option<Pubkey>,
) -> Result<usize, ProgramError> {
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
    let ix = create_bet_ix(
        env.mint,
        maker.pubkey(),
        &pdas,
        maker_ata,
        params,
        oracle.map(readonly),
    );
    env.svm.execute(&ix, &[maker])
}

/// Create a funded Pyth Core bet and accept it. Returns the fixture pieces.
fn setup_pyth_bet(
    config: PythConfig,
    _oracle_seed: u8,
    accept_delay: i64,
) -> (Env, TestKey, TestKey, BetPdas) {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let taker = TestKey::new(12);
    let maker_ata = env.fund_token_account(maker.pubkey(), 1_000);
    let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
    // Valid preflight oracle (full verification, fresh publish time).
    let oracle = add_oracle(&mut env, 1, TARGET + 1, NOW - 10, NOW - 100);
    let params = base_bet_params(taker.pubkey(), config);
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
    env.svm
        .execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params,
                Some(readonly(oracle)),
            ),
            &[&maker],
        )
        .expect("create pyth bet");
    if accept_delay > 0 {
        env.svm.advance(accept_delay);
    }
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &pdas, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept pyth bet");
    (env, maker, taker, pdas)
}

fn pool_params(config: PythConfig) -> PoolParams {
    PoolParams {
        pool_seed: 31,
        gate_signer: Pubkey::default(),
        betting_close_time: NOW + 1_000,
        expiry: EXPIRY,
        resolve_deadline: RESOLVE_DEADLINE,
        num_outcomes: 2,
        max_stake_per_user: 0,
        terms_hash: [5u8; 32],
        resolver: ResolverSpec::PythPrice(config),
    }
}

// ---------------------------------------------------------------------------
// Creation preflight
// ---------------------------------------------------------------------------

#[test]
fn pyth_creation_preflight_rejects_bad_configs_and_oracles() {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker = TestKey::new(12);

    // Valid baseline: creation succeeds.
    let good_oracle = add_oracle(&mut env, 10, TARGET + 1, NOW - 10, NOW - 100);
    let params = base_bet_params(taker.pubkey(), expiry_config(PriceMode::ExpiryGte));
    try_create_bet_with_oracle(&mut env, &maker, maker_ata, &params, Some(good_oracle))
        .expect("baseline pyth create");

    // --- static config validation (InvalidPythConfig) ---
    let cases: Vec<(&str, PythConfig)> = vec![
        (
            "target_price <= 0",
            PythConfig {
                target_price: 0,
                ..expiry_config(PriceMode::ExpiryGte)
            },
        ),
        (
            "max_conf == 0",
            PythConfig {
                max_conf: 0,
                ..expiry_config(PriceMode::ExpiryGte)
            },
        ),
        (
            "max_staleness < 60",
            PythConfig {
                max_staleness: 59,
                ..expiry_config(PriceMode::ExpiryGte)
            },
        ),
        (
            "Expiry mode with non-zero challenge window",
            PythConfig {
                touch_challenge_window: 3600,
                ..expiry_config(PriceMode::ExpiryGte)
            },
        ),
        (
            "Touch mode with challenge window < 3600",
            PythConfig {
                touch_challenge_window: 3599,
                ..touch_config(PriceMode::TouchGte)
            },
        ),
        (
            "Touch window does not fit resolve_deadline",
            PythConfig {
                touch_challenge_window: (RESOLVE_DEADLINE - EXPIRY + 1) as u64,
                ..touch_config(PriceMode::TouchGte)
            },
        ),
    ];
    for (index, (name, config)) in cases.iter().enumerate() {
        let mut p = base_bet_params(taker.pubkey(), *config);
        p.bet_seed = 100 + index as u64;
        assert_eq!(
            try_create_bet_with_oracle(&mut env, &maker, maker_ata, &p, Some(good_oracle)),
            Err(err_code(OpenBetSolanaError::InvalidPythConfig)),
            "expected InvalidPythConfig for case: {name}"
        );
    }

    // --- oracle account validation (InvalidPythAccount) ---
    let mut bad_oracles: Vec<(String, Pubkey)> = Vec::new();
    // Wrong expected_expo in config.
    let mut wrong_expo_params =
        base_bet_params(taker.pubkey(), expiry_config(PriceMode::ExpiryGte));
    wrong_expo_params.resolver = ResolverSpec::PythPrice(PythConfig {
        expected_expo: -6,
        ..expiry_config(PriceMode::ExpiryGte)
    });
    wrong_expo_params.bet_seed = 200;
    assert_eq!(
        try_create_bet_with_oracle(
            &mut env,
            &maker,
            maker_ata,
            &wrong_expo_params,
            Some(good_oracle)
        ),
        Err(err_code(OpenBetSolanaError::InvalidPythAccount))
    );
    // Stale publish_time.
    let stale = add_oracle(
        &mut env,
        11,
        TARGET + 1,
        NOW - MAX_STALENESS as i64 - 1,
        NOW - 500,
    );
    bad_oracles.push(("stale feed".into(), stale));
    // conf > max_conf.
    let (high_conf_key, high_conf_record) =
        oracle_record(12, TARGET + 1, MAX_CONF + 1, EXPO, NOW - 10, NOW - 100);
    env.svm.add_account(
        high_conf_key,
        high_conf_record.owner,
        high_conf_record.lamports,
        high_conf_record.data,
    );
    bad_oracles.push(("conf > max_conf".into(), high_conf_key));
    // price <= 0.
    let zero_price = add_oracle(&mut env, 13, 0, NOW - 10, NOW - 100);
    bad_oracles.push(("price <= 0".into(), zero_price));
    // prev_publish_time == 0.
    let zero_prev = add_oracle(&mut env, 14, TARGET + 1, NOW - 10, 0);
    bad_oracles.push(("prev_publish_time == 0".into(), zero_prev));
    // Wrong feed id.
    let (wrong_feed_key, mut wrong_feed_record) =
        oracle_record(15, TARGET + 1, 10, EXPO, NOW - 10, NOW - 100);
    wrong_feed_record.data[41] ^= 0xFF;
    env.svm.add_account(
        wrong_feed_key,
        wrong_feed_record.owner,
        wrong_feed_record.lamports,
        wrong_feed_record.data,
    );
    bad_oracles.push(("wrong feed id".into(), wrong_feed_key));
    // VerificationLevel::Partial (byte[40] == 0).
    let (partial_key, mut partial_record) =
        oracle_record(16, TARGET + 1, 10, EXPO, NOW - 10, NOW - 100);
    partial_record.data[40] = 0;
    env.svm.add_account(
        partial_key,
        partial_record.owner,
        partial_record.lamports,
        partial_record.data,
    );
    bad_oracles.push(("Partial verification level".into(), partial_key));
    // VerificationLevel invalid tag (2).
    let (bad_level_key, mut bad_level_record) =
        oracle_record(17, TARGET + 1, 10, EXPO, NOW - 10, NOW - 100);
    bad_level_record.data[40] = 2;
    env.svm.add_account(
        bad_level_key,
        bad_level_record.owner,
        bad_level_record.lamports,
        bad_level_record.data,
    );
    bad_oracles.push(("invalid verification tag".into(), bad_level_key));
    // Wrong discriminator.
    let (bad_disc_key, mut bad_disc_record) =
        oracle_record(18, TARGET + 1, 10, EXPO, NOW - 10, NOW - 100);
    bad_disc_record.data[0] ^= 0x01;
    env.svm.add_account(
        bad_disc_key,
        bad_disc_record.owner,
        bad_disc_record.lamports,
        bad_disc_record.data,
    );
    bad_oracles.push(("wrong discriminator".into(), bad_disc_key));
    // Wrong owner (Pyth receiver vs another program).
    let (wrong_owner_key, mut wrong_owner_record) =
        oracle_record(19, TARGET + 1, 10, EXPO, NOW - 10, NOW - 100);
    wrong_owner_record.owner = TestKey::new(200).pubkey();
    env.svm.add_account(
        wrong_owner_key,
        wrong_owner_record.owner,
        wrong_owner_record.lamports,
        wrong_owner_record.data,
    );
    bad_oracles.push(("wrong owner".into(), wrong_owner_key));
    // Truncated account data.
    let (short_key, mut short_record) =
        oracle_record(20, TARGET + 1, 10, EXPO, NOW - 10, NOW - 100);
    short_record.data.truncate(132);
    env.svm.add_account(
        short_key,
        short_record.owner,
        short_record.lamports,
        short_record.data,
    );
    bad_oracles.push(("too short".into(), short_key));

    for (index, (name, oracle)) in bad_oracles.iter().enumerate() {
        let mut p = base_bet_params(taker.pubkey(), expiry_config(PriceMode::ExpiryGte));
        p.bet_seed = 300 + index as u64;
        assert_eq!(
            try_create_bet_with_oracle(&mut env, &maker, maker_ata, &p, Some(*oracle)),
            Err(err_code(OpenBetSolanaError::InvalidPythAccount)),
            "expected InvalidPythAccount for case: {name}"
        );
    }

    // Missing oracle account entirely -> NotEnoughAccountKeys.
    let mut p = base_bet_params(taker.pubkey(), expiry_config(PriceMode::ExpiryGte));
    p.bet_seed = 400;
    assert_eq!(
        try_create_bet_with_oracle(&mut env, &maker, maker_ata, &p, None),
        Err(ProgramError::NotEnoughAccountKeys)
    );

    // Pyth pool requires num_outcomes == 2.
    let bad_pool = PoolParams {
        pool_seed: 32,
        num_outcomes: 3,
        ..pool_params(expiry_config(PriceMode::ExpiryGte))
    };
    let pdas = pool_pdas(&TestKey::new(41).pubkey(), 32);
    assert_eq!(
        env.svm.execute(
            &create_pool_ix(
                env.mint,
                TestKey::new(41).pubkey(),
                &pdas,
                &bad_pool,
                Some(readonly(good_oracle)),
            ),
            &[&TestKey::new(41)],
        ),
        Err(err_code(OpenBetSolanaError::UnsupportedOutcomeCount))
    );

    // Shared constants sanity.
    assert_eq!(
        &PRICE_UPDATE_V2_DISCRIMINATOR,
        &[34u8, 241, 35, 99, 157, 126, 244, 205]
    );
    let _ = (maker_ata, BorshSerialize::serialize(&1u8, &mut Vec::new()));
}

// ---------------------------------------------------------------------------
// Expiry modes: unique crossing anchor
// ---------------------------------------------------------------------------

#[test]
fn pyth_expiry_gte_unique_crossing_anchor() {
    let (mut env, _maker, _taker, pdas) = setup_pyth_bet(expiry_config(PriceMode::ExpiryGte), 1, 0);

    // One second before expiry -> ExpiryNotReached.
    env.svm.unix_timestamp = EXPIRY - 1;
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, pdas.bet, 1), &[&_maker]),
        Err(err_code(OpenBetSolanaError::ExpiryNotReached))
    );
    env.svm.unix_timestamp = EXPIRY;

    // At expiry: pre-expiry VAA (publish_time < expiry) is rejected.
    let pre_key = add_oracle(&mut env, 30, TARGET + 10, EXPIRY - 100, EXPIRY - 200);
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, pre_key, 0), &[&_maker]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );

    // Non-crossing post-expiry VAA (prev_publish_time >= expiry) is rejected:
    // prevents cherry-picking an arbitrary later price.
    let non_crossing = add_oracle(&mut env, 31, TARGET + 10, EXPIRY + 50, EXPIRY);
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, non_crossing, 0), &[&_maker]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );
    let non_crossing2 = add_oracle(&mut env, 32, TARGET + 10, EXPIRY + 50, EXPIRY + 10);
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, non_crossing2, 0), &[&_maker]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );

    // publish_time beyond expiry + max_staleness rejected.
    let too_late = add_oracle(
        &mut env,
        33,
        TARGET + 10,
        EXPIRY + MAX_STALENESS as i64 + 1,
        EXPIRY - 5,
    );
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, too_late, 0), &[&_maker]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );

    // Partial verification level at resolution rejected.
    let (partial_key, mut partial_record) =
        oracle_record(34, TARGET + 10, 10, EXPO, EXPIRY + 10, EXPIRY - 5);
    partial_record.data[40] = 0;
    env.svm.add_account(
        partial_key,
        partial_record.owner,
        partial_record.lamports,
        partial_record.data,
    );
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, partial_key, 0), &[&_maker]),
        Err(err_code(OpenBetSolanaError::InvalidPythAccount))
    );

    // Valid crossing anchor: prev < expiry <= publish <= expiry + max_staleness.
    let crossing = add_oracle(&mut env, 35, TARGET + 1, EXPIRY + 10, EXPIRY - 5);
    env.svm
        .execute(&resolve_bet_ix(pdas.bet, crossing, 0), &[&_maker])
        .expect("resolve gte above target");
    assert_eq!(env.svm.account(&pdas.bet).unwrap().data[12], 1);

    // Price below target selects outcome 2 (fresh bet, same clock window).
    let (mut env2, maker2, _taker2, pdas2) = {
        let (env, maker, taker, pdas) = setup_pyth_bet(expiry_config(PriceMode::ExpiryLte), 1, 0);
        (env, maker, taker, pdas)
    };
    env2.svm.advance(EXPIREY_DELTA);
    // ExpiryLte: price <= target -> 1; above -> 2.
    let below = add_oracle(&mut env2, 36, TARGET - 1, EXPIRY + 5, EXPIRY - 5);
    env2.svm
        .execute(&resolve_bet_ix(pdas2.bet, below, 0), &[&maker2])
        .expect("resolve lte below target");
    assert_eq!(env2.svm.account(&pdas2.bet).unwrap().data[12], 1);

    let (mut env3, maker3, _taker3, pdas3) =
        setup_pyth_bet(expiry_config(PriceMode::ExpiryLte), 1, 0);
    env3.svm.advance(EXPIREY_DELTA);
    let above = add_oracle(&mut env3, 37, TARGET + 1, EXPIRY + 5, EXPIRY - 5);
    env3.svm
        .execute(&resolve_bet_ix(pdas3.bet, above, 0), &[&maker3])
        .expect("resolve lte above target");
    assert_eq!(env3.svm.account(&pdas3.bet).unwrap().data[12], 2);

    // After resolve_deadline -> ResolveDeadlinePassed.
    let (mut late_env, late_maker, _late_taker, late_pdas) =
        setup_pyth_bet(expiry_config(PriceMode::ExpiryGte), 1, 0);
    late_env.svm.unix_timestamp = RESOLVE_DEADLINE + 1;
    let late_oracle = add_oracle(&mut late_env, 38, TARGET + 1, EXPIRY + 5, EXPIRY - 5);
    assert_eq!(
        late_env.svm.execute(
            &resolve_bet_ix(late_pdas.bet, late_oracle, 0),
            &[&late_maker]
        ),
        Err(err_code(OpenBetSolanaError::ResolveDeadlinePassed))
    );
}

const EXPIREY_DELTA: i64 = EXPIRY - NOW;

#[test]
fn pyth_config_rejects_signed_truncation_values() {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker = TestKey::new(12);
    let creator = TestKey::new(41);
    let good_oracle = add_oracle(&mut env, 95, TARGET + 1, NOW - 10, NOW - 100);

    let bad_configs: Vec<(&str, PythConfig)> = vec![
        (
            "touch_challenge_window = 0xC000_0000_0000_0000",
            PythConfig {
                touch_challenge_window: 0xC000_0000_0000_0000,
                ..touch_config(PriceMode::TouchGte)
            },
        ),
        (
            "touch_challenge_window = (-86_400i64) as u64",
            PythConfig {
                touch_challenge_window: (-86_400i64) as u64,
                ..touch_config(PriceMode::TouchLte)
            },
        ),
        (
            "max_staleness = u64::MAX",
            PythConfig {
                max_staleness: u64::MAX,
                ..touch_config(PriceMode::TouchGte)
            },
        ),
        (
            "max_staleness = (i64::MAX as u64) + 1",
            PythConfig {
                max_staleness: (i64::MAX as u64) + 1,
                ..expiry_config(PriceMode::ExpiryGte)
            },
        ),
        (
            "touch_challenge_window = (i64::MAX as u64) + 1",
            PythConfig {
                touch_challenge_window: (i64::MAX as u64) + 1,
                ..touch_config(PriceMode::TouchGte)
            },
        ),
    ];

    for (index, (name, config)) in bad_configs.iter().enumerate() {
        let mut bet = base_bet_params(taker.pubkey(), *config);
        bet.bet_seed = 500 + index as u64;
        assert_eq!(
            try_create_bet_with_oracle(&mut env, &maker, maker_ata, &bet, Some(good_oracle)),
            Err(err_code(OpenBetSolanaError::InvalidPythConfig)),
            "CreateBet expected InvalidPythConfig for case: {name}"
        );

        let mut pool = pool_params(*config);
        pool.pool_seed = 600 + index as u64;
        let pdas = pool_pdas(&creator.pubkey(), pool.pool_seed);
        assert_eq!(
            env.svm.execute(
                &create_pool_ix(
                    env.mint,
                    creator.pubkey(),
                    &pdas,
                    &pool,
                    Some(readonly(good_oracle)),
                ),
                &[&creator],
            ),
            Err(err_code(OpenBetSolanaError::InvalidPythConfig)),
            "CreatePool expected InvalidPythConfig for case: {name}"
        );
    }
}

// ---------------------------------------------------------------------------
// Expiry modes: checked_add(expiry, max_staleness) creation invariant
// ---------------------------------------------------------------------------

#[test]
fn pyth_expiry_rejects_max_staleness_overflow_at_creation_and_resolves_at_boundary() {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker = TestKey::new(12);
    let creator = TestKey::new(41);
    let good_oracle = add_oracle(&mut env, 96, TARGET + 1, NOW - 10, NOW - 100);

    // max_staleness = i64::MAX overflows expiry + max_staleness for both
    // Expiry modes: CreateBet and CreatePool must reject it immediately.
    for (index, mode) in [PriceMode::ExpiryGte, PriceMode::ExpiryLte]
        .into_iter()
        .enumerate()
    {
        let config = PythConfig {
            max_staleness: i64::MAX as u64,
            ..expiry_config(mode)
        };

        let mut bet = base_bet_params(taker.pubkey(), config);
        bet.bet_seed = 700 + index as u64;
        assert_eq!(
            try_create_bet_with_oracle(&mut env, &maker, maker_ata, &bet, Some(good_oracle)),
            Err(err_code(OpenBetSolanaError::InvalidPythConfig)),
            "CreateBet expected InvalidPythConfig for {mode:?}"
        );

        let mut pool = pool_params(config);
        pool.pool_seed = 800 + index as u64;
        let pool_pdas_value = pool_pdas(&creator.pubkey(), pool.pool_seed);
        assert_eq!(
            env.svm.execute(
                &create_pool_ix(
                    env.mint,
                    creator.pubkey(),
                    &pool_pdas_value,
                    &pool,
                    Some(readonly(good_oracle)),
                ),
                &[&creator],
            ),
            Err(err_code(OpenBetSolanaError::InvalidPythConfig)),
            "CreatePool expected InvalidPythConfig for {mode:?}"
        );
    }

    // max_staleness = i64::MAX - expiry fits exactly: creation succeeds and
    // resolution reaches the crossing-anchor check without overflow.
    let boundary_config = PythConfig {
        max_staleness: (i64::MAX - EXPIRY) as u64,
        ..expiry_config(PriceMode::ExpiryGte)
    };
    let bet_params = base_bet_params(taker.pubkey(), boundary_config);
    let bet_pdas_value = bet_pdas(&maker.pubkey(), bet_params.bet_seed);
    env.svm
        .execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &bet_pdas_value,
                maker_ata,
                &bet_params,
                Some(readonly(good_oracle)),
            ),
            &[&maker],
        )
        .expect("create bet at max_staleness boundary");
    let taker_ata = env.fund_token_account(taker.pubkey(), 1_000);
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &bet_pdas_value, env.mint, taker_ata),
            &[&taker],
        )
        .expect("accept boundary bet");
    env.svm.unix_timestamp = EXPIRY;
    let crossing = add_oracle(&mut env, 97, TARGET + 1, EXPIRY + 10, EXPIRY - 5);
    env.svm
        .execute(&resolve_bet_ix(bet_pdas_value.bet, crossing, 0), &[&maker])
        .expect("resolve bet at max_staleness boundary");
    assert_eq!(env.svm.account(&bet_pdas_value.bet).unwrap().data[12], 1);

    // Pool with the same exact boundary config also creates and resolves.
    let mut pool_env = Env::new();
    let pool_creator = TestKey::new(42);
    let pool_oracle = add_oracle(&mut pool_env, 98, TARGET + 1, NOW - 10, NOW - 100);
    let mut pool_boundary = pool_params(boundary_config);
    pool_boundary.pool_seed = 900;
    let pool_pdas_value = pool_pdas(&pool_creator.pubkey(), pool_boundary.pool_seed);
    pool_env
        .svm
        .execute(
            &create_pool_ix(
                pool_env.mint,
                pool_creator.pubkey(),
                &pool_pdas_value,
                &pool_boundary,
                Some(readonly(pool_oracle)),
            ),
            &[&pool_creator],
        )
        .expect("create pool at max_staleness boundary");
    pool_env.svm.unix_timestamp = EXPIRY;
    let pool_crossing = add_oracle(&mut pool_env, 99, TARGET + 1, EXPIRY + 10, EXPIRY - 5);
    pool_env
        .svm
        .execute(
            &resolve_pool_ix(pool_pdas_value.pool, pool_crossing, 0),
            &[&pool_creator],
        )
        .expect("resolve pool at max_staleness boundary");
}

// ---------------------------------------------------------------------------
// Touch modes
// ---------------------------------------------------------------------------

#[test]
fn pyth_touch_gte_early_touch_prepublish_and_no_touch_window() {
    // Accept at NOW + 100 so observation_start = locked_at = NOW + 100.
    let (mut env, maker, _taker, pdas) = setup_pyth_bet(touch_config(PriceMode::TouchGte), 1, 100);
    assert_eq!(env.svm.unix_timestamp, NOW + 100);

    // No-touch claim before expiry -> ExpiryNotReached (checked before challenge window).
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, pdas.bet, 0), &[&maker]),
        Err(err_code(OpenBetSolanaError::ExpiryNotReached))
    );

    // Pre-observation spike (publish_time < locked_at) is rejected even if price touched.
    let pre_spike = add_oracle(&mut env, 40, TARGET + 10, NOW + 50, NOW + 10);
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, pre_spike, 1), &[&maker]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );

    // Post-expiry publish time rejected for touch claims.
    let post_expiry = add_oracle(&mut env, 41, TARGET + 10, EXPIRY + 1, EXPIRY - 10);
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, post_expiry, 1), &[&maker]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );

    // Price did not satisfy the touch condition -> PythPublishTimeInvalid.
    let no_touch_price = add_oracle(&mut env, 42, TARGET - 1, NOW + 500, NOW + 100);
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, no_touch_price, 1), &[&maker]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );

    // No-touch claim during the challenge window -> TouchChallengeWindowActive.
    env.svm.unix_timestamp = EXPIRY + CHALLENGE_WINDOW as i64 - 1;
    assert_eq!(
        env.svm
            .execute(&resolve_bet_ix(pdas.bet, pdas.bet, 0), &[&maker]),
        Err(err_code(OpenBetSolanaError::TouchChallengeWindowActive))
    );

    // Early touch claim inside [observation_start, expiry] resolves immediately (outcome 1).
    env.svm.unix_timestamp = NOW + 500;
    let touch = add_oracle(&mut env, 43, TARGET, NOW + 400, NOW + 200);
    env.svm
        .execute(&resolve_bet_ix(pdas.bet, touch, 1), &[&maker])
        .expect("early touch resolve");
    assert_eq!(env.svm.account(&pdas.bet).unwrap().data[12], 1);

    // --- Separate bet: no-touch settles after expiry + challenge window ---
    let (mut env2, maker2, _taker2, pdas2) =
        setup_pyth_bet(touch_config(PriceMode::TouchGte), 1, 100);
    env2.svm.unix_timestamp = EXPIRY + CHALLENGE_WINDOW as i64;
    // Dummy proof account (`bet_pda` itself) is accepted for no-touch settlement.
    env2.svm
        .execute(&resolve_bet_ix(pdas2.bet, pdas2.bet, 0), &[&maker2])
        .expect("no-touch resolve");
    assert_eq!(env2.svm.account(&pdas2.bet).unwrap().data[12], 2);

    // --- TouchLte: price <= target triggers outcome 1 ---
    let (mut env3, maker3, _taker3, pdas3) =
        setup_pyth_bet(touch_config(PriceMode::TouchLte), 1, 100);
    let touch_lte = add_oracle(&mut env3, 44, TARGET - 5, NOW + 300, NOW + 150);
    env3.svm
        .execute(&resolve_bet_ix(pdas3.bet, touch_lte, 1), &[&maker3])
        .expect("touch lte resolve");
    assert_eq!(env3.svm.account(&pdas3.bet).unwrap().data[12], 1);

    // TouchLte with price above target does not trigger.
    let (mut env4, maker4, _taker4, pdas4) =
        setup_pyth_bet(touch_config(PriceMode::TouchLte), 1, 100);
    let above = add_oracle(&mut env4, 45, TARGET + 1, NOW + 300, NOW + 150);
    assert_eq!(
        env4.svm
            .execute(&resolve_bet_ix(pdas4.bet, above, 1), &[&maker4]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );
    // After the challenge window, TouchLte no-touch settles to outcome 2.
    env4.svm.unix_timestamp = EXPIRY + CHALLENGE_WINDOW as i64;
    env4.svm
        .execute(&resolve_bet_ix(pdas4.bet, pdas4.bet, 0), &[&maker4])
        .expect("touch lte no-touch");
    assert_eq!(env4.svm.account(&pdas4.bet).unwrap().data[12], 2);
}

// ---------------------------------------------------------------------------
// Pyth pools
// ---------------------------------------------------------------------------

#[test]
fn pyth_pool_expiry_resolution_empty_winner_downgrade_and_void() {
    // ExpiryGte pool: bets on outcome 1 only; oracle says outcome 2 -> downgrade VOID.
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let pdas = pool_pdas(&creator.pubkey(), 31);
    let oracle = add_oracle(&mut env, 50, TARGET + 1, NOW - 10, NOW - 100);
    let params = pool_params(expiry_config(PriceMode::ExpiryGte));
    env.svm
        .execute(
            &create_pool_ix(
                env.mint,
                creator.pubkey(),
                &pdas,
                &params,
                Some(readonly(oracle)),
            ),
            &[&creator],
        )
        .expect("create pyth pool");

    let bettor = TestKey::new(51);
    let bettor_ata = env.fund_token_account(bettor.pubkey(), 1_000);
    let (position, _) = position_pda(&pdas.pool, &bettor.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor.pubkey(),
                &pdas,
                position,
                env.mint,
                bettor_ata,
                1,
                250,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor],
        )
        .expect("bet outcome 1");

    // Before betting close -> BettingNotClosed.
    env.svm.unix_timestamp = NOW + 500;
    let oracle_before_close = add_oracle(&mut env, 51, TARGET + 1, EXPIRY - 20, EXPIRY - 100);
    assert_eq!(
        env.svm.execute(
            &resolve_pool_ix(pdas.pool, oracle_before_close, 0),
            &[&creator]
        ),
        Err(err_code(OpenBetSolanaError::BettingNotClosed))
    );

    // At expiry, resolve with price below target -> raw outcome 2, empty winner -> VOID.
    env.svm.unix_timestamp = EXPIRY;
    let oracle_low = add_oracle(&mut env, 52, TARGET - 1, EXPIRY + 10, EXPIRY - 10);
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, oracle_low, 0), &[&creator])
        .expect("resolve pool");
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data[14], 0);

    // VOID refunds the sole bettor.
    let recipient = env.fund_token_account(bettor.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(bettor.pubkey(), &pdas, position, env.mint, recipient),
            &[&bettor],
        )
        .expect("void refund");
    assert_eq!(env.svm.token_amount(&recipient), 250);

    // ExpiryLte pool: price above target -> raw outcome 2 -> VOID downgrade.
    let (mut env2, creator2, pdas2) = {
        let mut e = Env::new();
        let c = TestKey::new(42);
        let p = pool_pdas(&c.pubkey(), 32);
        let o = add_oracle(&mut e, 60, TARGET + 1, NOW - 10, NOW - 100);
        let mut params2 = pool_params(expiry_config(PriceMode::ExpiryLte));
        params2.pool_seed = 32;
        e.svm
            .execute(
                &create_pool_ix(e.mint, c.pubkey(), &p, &params2, Some(readonly(o))),
                &[&c],
            )
            .expect("create lte pool");
        (e, c, p)
    };
    // No bets at all: raw outcome 2 is also empty -> VOID.
    env2.svm.unix_timestamp = EXPIRY;
    let oracle_high = add_oracle(&mut env2, 61, TARGET + 1, EXPIRY + 5, EXPIRY - 5);
    env2.svm
        .execute(&resolve_pool_ix(pdas2.pool, oracle_high, 0), &[&creator2])
        .expect("resolve empty lte pool");
    assert_eq!(env2.svm.account(&pdas2.pool).unwrap().data[14], 0);
}

#[test]
fn pyth_pool_touch_observation_start_is_betting_close() {
    let mut env = Env::new();
    let creator = TestKey::new(41);
    let pdas = pool_pdas(&creator.pubkey(), 31);
    let oracle = add_oracle(&mut env, 70, TARGET + 1, NOW - 10, NOW - 100);
    let params = PoolParams {
        resolver: ResolverSpec::PythPrice(touch_config(PriceMode::TouchGte)),
        ..pool_params(touch_config(PriceMode::TouchGte))
    };
    env.svm
        .execute(
            &create_pool_ix(
                env.mint,
                creator.pubkey(),
                &pdas,
                &params,
                Some(readonly(oracle)),
            ),
            &[&creator],
        )
        .expect("create touch pool");

    let bettor = TestKey::new(51);
    let bettor_ata = env.fund_token_account(bettor.pubkey(), 1_000);
    let (pos1, _) = position_pda(&pdas.pool, &bettor.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor.pubkey(),
                &pdas,
                pos1,
                env.mint,
                bettor_ata,
                1,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor],
        )
        .expect("bet outcome 1");
    let bettor2 = TestKey::new(52);
    let bettor2_ata = env.fund_token_account(bettor2.pubkey(), 1_000);
    let (pos2, _) = position_pda(&pdas.pool, &bettor2.pubkey());
    env.svm
        .execute(
            &place_bet_ix(
                bettor2.pubkey(),
                &pdas,
                pos2,
                env.mint,
                bettor2_ata,
                2,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor2],
        )
        .expect("bet outcome 2");

    // After betting close but before expiry: a pre-close spike is rejected.
    env.svm.unix_timestamp = NOW + 2_000;
    let pre_close_spike = add_oracle(&mut env, 71, TARGET + 50, NOW + 500, NOW + 100);
    assert_eq!(
        env.svm
            .execute(&resolve_pool_ix(pdas.pool, pre_close_spike, 1), &[&creator]),
        Err(err_code(OpenBetSolanaError::PythPublishTimeInvalid))
    );

    // Touch inside [betting_close_time, expiry] settles early to outcome 1.
    let touch = add_oracle(&mut env, 72, TARGET + 5, NOW + 1_500, NOW + 1_200);
    env.svm
        .execute(&resolve_pool_ix(pdas.pool, touch, 1), &[&creator])
        .expect("resolve touch pool");
    assert_eq!(env.svm.account(&pdas.pool).unwrap().data[14], 1);
    let recipient = env.fund_token_account(bettor.pubkey(), 0);
    env.svm
        .execute(
            &claim_pool_ix(bettor.pubkey(), &pdas, pos1, env.mint, recipient),
            &[&bettor],
        )
        .expect("winner claim");
    assert_eq!(env.svm.token_amount(&recipient), 200);

    // --- Separate pool: no-touch only after expiry + challenge window ---
    let mut env2 = Env::new();
    let creator2 = TestKey::new(41);
    let pdas2 = pool_pdas(&creator2.pubkey(), 31);
    let oracle2 = add_oracle(&mut env2, 80, TARGET + 1, NOW - 10, NOW - 100);
    env2.svm
        .execute(
            &create_pool_ix(
                env2.mint,
                creator2.pubkey(),
                &pdas2,
                &params,
                Some(readonly(oracle2)),
            ),
            &[&creator2],
        )
        .expect("create touch pool 2");
    let bettor_b = TestKey::new(53);
    let ata_b = env2.fund_token_account(bettor_b.pubkey(), 1_000);
    let (pos_b, _) = position_pda(&pdas2.pool, &bettor_b.pubkey());
    env2.svm
        .execute(
            &place_bet_ix(
                bettor_b.pubkey(),
                &pdas2,
                pos_b,
                env2.mint,
                ata_b,
                1,
                100,
                None,
                0,
                None,
                vec![],
            ),
            &[&bettor_b],
        )
        .expect("bet");
    env2.svm.unix_timestamp = EXPIRY + CHALLENGE_WINDOW as i64 - 1;
    assert_eq!(
        env2.svm
            .execute(&resolve_pool_ix(pdas2.pool, pdas2.pool, 0), &[&creator2]),
        Err(err_code(OpenBetSolanaError::TouchChallengeWindowActive))
    );
    env2.svm.unix_timestamp = EXPIRY + CHALLENGE_WINDOW as i64;
    env2.svm
        .execute(&resolve_pool_ix(pdas2.pool, pdas2.pool, 0), &[&creator2])
        .expect("no-touch resolves after challenge window");
    // Only outcome 1 was staked -> outcome 2 is empty -> auto-downgrade to VOID.
    assert_eq!(env2.svm.account(&pdas2.pool).unwrap().data[14], 0);
}

// ---------------------------------------------------------------------------
// Test-oracle owner gating (`--features test-oracle` only)
// ---------------------------------------------------------------------------

#[cfg(feature = "test-oracle")]
#[test]
fn pyth_test_oracle_owner_accepted_only_with_feature() {
    use openbet_solana::pyth::PYTH_TEST_ORACLE_PROGRAM_ID;
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker = TestKey::new(12);
    let params = base_bet_params(taker.pubkey(), expiry_config(PriceMode::ExpiryGte));
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
    let key = oracle_key(90);
    let record = build_price_update_v2(
        PYTH_TEST_ORACLE_PROGRAM_ID,
        Pubkey::new_from_array([0x9u8; 32]),
        1,
        FEED_ID,
        TARGET + 1,
        10,
        EXPO,
        NOW - 10,
        NOW - 100,
    );
    env.svm
        .add_account(key, record.owner, record.lamports, record.data);
    env.svm
        .execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params,
                Some(readonly(key)),
            ),
            &[&maker],
        )
        .expect("test oracle owner accepted under test-oracle feature");
}

fn assert_create_bet_rejects_oracle_owner(owner: Pubkey, seed: u8) {
    let mut env = Env::new();
    let maker = TestKey::new(11);
    let maker_ata = env.fund_token_account(maker.pubkey(), 10_000);
    let taker = TestKey::new(12);
    let params = base_bet_params(taker.pubkey(), expiry_config(PriceMode::ExpiryGte));
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);
    let key = oracle_key(seed);
    let record = build_price_update_v2(
        owner,
        Pubkey::new_from_array([0x9u8; 32]),
        1,
        FEED_ID,
        TARGET + 1,
        10,
        EXPO,
        NOW - 10,
        NOW - 100,
    );
    env.svm
        .add_account(key, record.owner, record.lamports, record.data);
    assert_eq!(
        env.svm.execute(
            &create_bet_ix(
                env.mint,
                maker.pubkey(),
                &pdas,
                maker_ata,
                &params,
                Some(readonly(key)),
            ),
            &[&maker],
        ),
        Err(err_code(OpenBetSolanaError::InvalidPythAccount))
    );
}

#[test]
fn pyth_arbitrary_foreign_oracle_owner_rejected_in_both_feature_modes() {
    assert_create_bet_rejects_oracle_owner(Pubkey::new_from_array([0x99; 32]), 91);
}

#[cfg(not(feature = "test-oracle"))]
#[test]
fn pyth_test_oracle_owner_rejected_without_feature() {
    // `PythTest...` owner must be rejected when `test-oracle` is not enabled.
    let test_oracle_owner = solana_program::pubkey!("PythTest11111111111111111111111111111111111");
    assert_create_bet_rejects_oracle_owner(test_oracle_owner, 92);
}

#[test]
fn coin_margined_wsol_bet_payout_unchanged_when_sol_price_drops_2000_to_1000() {
    use openbet_solana::token_utils::WSOL_MINT;

    let mut env = Env::new();
    env.svm.unix_timestamp = NOW;
    env.svm
        .add_mint(WSOL_MINT, 9, Pubkey::new_from_array([0xAB; 32]));

    let maker = TestKey::new(61);
    let taker = TestKey::new(62);
    let one_sol = 1_000_000_000u64;
    let maker_wsol = env.fresh_key();
    let taker_wsol = env.fresh_key();
    let payout_wsol = env.fresh_key();
    env.svm
        .add_token_account(maker_wsol, WSOL_MINT, maker.pubkey(), one_sol);
    env.svm
        .add_token_account(taker_wsol, WSOL_MINT, taker.pubkey(), one_sol);
    env.svm
        .add_token_account(payout_wsol, WSOL_MINT, maker.pubkey(), 0);

    // Initial oracle price $2,000 (2000 * 10^8) -> target <= $1,500 at expiry.
    let target_1500 = 150_000_000_000i64;
    let price_2000 = 200_000_000_000i64;
    let price_1000 = 100_000_000_000i64;
    let cfg = pyth_config(
        FEED_ID,
        target_1500,
        EXPO,
        500_000_000,
        PriceMode::ExpiryLte,
        MAX_STALENESS,
        0,
    );
    let mut params = base_bet_params(taker.pubkey(), cfg);
    params.maker_stake = one_sol;
    params.taker_stake = one_sol;
    let pdas = bet_pdas(&maker.pubkey(), params.bet_seed);

    let preflight_oracle = add_oracle(&mut env, 93, price_2000, NOW - 5, NOW - 15);
    env.svm
        .execute(
            &create_bet_ix(
                WSOL_MINT,
                maker.pubkey(),
                &pdas,
                maker_wsol,
                &params,
                Some(readonly(preflight_oracle)),
            ),
            &[&maker],
        )
        .expect("create 1 SOL coin-margined bet");
    env.svm
        .execute(
            &accept_bet_ix(taker.pubkey(), &pdas, WSOL_MINT, taker_wsol),
            &[&taker],
        )
        .expect("accept 1 SOL coin-margined bet");

    // Price drops from $2,000 to $1,000 crossing expiry -> Maker wins exact 2 SOL (2_000_000_000 lamports).
    env.svm.unix_timestamp = EXPIRY + 5;
    let crossing_oracle = add_oracle(&mut env, 94, price_1000, EXPIRY + 1, EXPIRY - 5);
    env.svm
        .execute(&resolve_bet_ix(pdas.bet, crossing_oracle, 0), &[&maker])
        .expect("resolve bet after price drop");
    env.svm
        .execute(
            &claim_bet_ix(maker.pubkey(), &pdas, WSOL_MINT, payout_wsol),
            &[&maker],
        )
        .expect("claim exact 2 SOL pot");
    assert_eq!(env.svm.token_amount(&payout_wsol), 2 * one_sol);
}
