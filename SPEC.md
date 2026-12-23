# OpenBet v1 Technical Specification (`SPEC.md`)

## 1. 架构目标与工程约束

OpenBet 是一套无管理员权限、不可升级、零外部协议依赖的熟人链上预测与对赌结算协议，采用双核托管 + 共享裁决器（Dual-Core Escrow + Shared Pluggable Resolvers）架构：

* **`OpenBetCore`**：1v1 固定赔率对赌核心，支持非对称筹码、定向或公开链接接单、双方离线签名认输直通车。
* **`OpenBetPool`**：多人浮动赔率彩池核心（Pari-mutuel），原生支持 2 至 32 个互斥选项、单人限额、群主离线邀请门控与单边流局即时退款。
* **共享裁决层（`IResolver`）**：无状态验证器合约，v1 内置 `SocialMultisigResolver`（M-of-N 离线多签）与 `ChainlinkPriceResolver`（到期锚定与区间触碰双模式）。

### 硬性工程规范

* **编译器与框架**：Solidity `^0.8.24`（开启 `via_ir = false` 优先保证编译速度与审计清晰度），Foundry (`forge`)，OpenZeppelin Contracts `v5.x`。
* **目标部署网络**：EVM L2（Base / Arbitrum / Optimism 主网及测试网）。
* **无管理员原则**：核心托管合约严禁引入 `Ownable`、`AccessControl`、暂停开关、手续费抽水或资金紧急提取后门，合约部署即不可变。
* **白名单抵押代币与币本位记账（Coin-Margined）**：EVM 核心合约（`OpenBetCore`、`OpenBetPool`）在构造器中通过不可变常量（`immutable WETH / USDC / USDT`）严格限定仅支持 **ETH（`WETH9` 1:1 包装）**、**USDC** 与 **USDT** 三类资产（其余任意 ERC-20 调用 `createBet` / `createPool` 立即 revert `UnsupportedToken()`）；所有仓位与结算严格按所选抵押代币的原生数量记账（例如以 `1 ETH` 对赌 `1 ETH` 时，无论到期时 ETH/USD 涨跌如何，奖池恒为 `2 ETH`，不做美元法币重估）。
* **代币兼容边界**：使用 `SafeERC20`，所有入金操作强制校验 `balanceAfter - balanceBefore == amount`，显式拒绝通缩税（fee-on-transfer）与弹性供应（rebasing）代币。
* **拉取式提款（Pull Payment）**：严禁在 `resolve`、`triggerTimeoutVoid`、`voidUnmatchedPool` 中向第三方批量推送转账，所有赔付和退款统一由受益人调用 `claim(marketId, recipient)` 拉取，支持指定任意非零 `recipient` 规避稳定币黑名单或钱包损坏风险。
* **智能合约钱包兼容**：所有离线签名验证统一使用 OpenZeppelin `SignatureChecker.isValidSignatureNow`，原生兼容 EOA、Safe 多签及 Base Smart Wallet（ERC-1271）。

---

## 2. 仓库目录结构

```text
openbet-contracts/
├── foundry.toml
├── SPEC.md
├── src/
│   ├── libraries/
│   │   └── BetTypes.sol
│   ├── interfaces/
│   │   ├── IMarketStakeQuery.sol
│   │   ├── IResolver.sol
│   │   ├── IOpenBetCore.sol
│   │   └── IOpenBetPool.sol
│   ├── OpenBetCore.sol
│   ├── OpenBetPool.sol
│   └── resolvers/
│       ├── SocialMultisigResolver.sol
│       └── ChainlinkPriceResolver.sol
└── test/
    ├── mocks/
    │   ├── MockERC20.sol
    │   ├── MockFeeOnTransferERC20.sol
    │   ├── MockAggregatorV3.sol
    │   └── MockSequencerUptimeFeed.sol
    ├── OpenBetCore.t.sol
    ├── OpenBetPool.t.sol
    ├── SocialMultisigResolver.t.sol
    ├── ChainlinkPriceResolver.t.sol
    ├── CrossContractReplay.t.sol
    └── invariants/
        ├── OpenBetCoreInvariant.t.sol
        └── OpenBetPoolInvariant.t.sol
```

---

## 3. 类型、接口、错误与事件定义

### 3.1 `src/libraries/BetTypes.sol`

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

library BetTypes {
    uint8 internal constant OUTCOME_VOID = 0;
    uint8 internal constant OUTCOME_MAKER_WINS = 1;
    uint8 internal constant OUTCOME_TAKER_WINS = 2;

    uint8 internal constant MAX_POOL_OUTCOMES = 32;
    uint8 internal constant MAX_WITNESSES = 32;
    uint64 internal constant MIN_TOUCH_CHALLENGE_WINDOW = 1 hours;
    uint64 internal constant MIN_MAX_STALENESS = 60;
    uint256 internal constant SEQUENCER_GRACE_PERIOD = 1 hours;

    enum BetStatus {
        NONE,
        OPEN,
        LOCKED,
        CANCELLED,
        RESOLVED
    }

    enum PoolStatus {
        NONE,
        OPEN,
        RESOLVED
    }

    enum PriceMode {
        EXPIRY_GTE,
        EXPIRY_LTE,
        TOUCH_GTE,
        TOUCH_LTE
    }

    /// @notice Passed by core contracts to IResolver.verifyResolution
    struct ResolveContext {
        address core;
        uint256 marketId;
        uint8 numOutcomes;
        uint64 observationStart; // OpenBetCore: lockedAt; OpenBetPool: bettingCloseTime
        uint64 expiry;
        uint64 resolveDeadline;
    }

    struct Bet {
        address maker;
        address taker;           // address(0) when open to anyone; populated upon acceptBet
        address token;
        address resolver;
        uint256 makerStake;
        uint256 takerStake;
        uint64 acceptDeadline;
        uint64 lockedAt;
        uint64 expiry;
        uint64 resolveDeadline;
        BetStatus status;
        uint8 finalOutcome;      // 0 = VOID, 1 = MAKER_WINS, 2 = TAKER_WINS
        bytes32 termsHash;
        bytes resolverData;
    }

    struct Pool {
        address creator;
        address token;
        address resolver;
        address gateSigner;      // address(0) = open pool; non-zero = EIP-712 invite required
        uint64 bettingCloseTime;
        uint64 expiry;
        uint64 resolveDeadline;
        uint8 numOutcomes;       // 2..MAX_POOL_OUTCOMES
        uint8 activeOutcomesCount;
        uint8 finalOutcome;      // 0 = VOID, 1..numOutcomes = winning outcome
        PoolStatus status;
        uint256 maxStakePerUser; // 0 = unlimited
        uint256 totalPool;
        bytes32 termsHash;
        bytes resolverData;
    }

    struct MultisigConfig {
        address[] witnesses;
        uint8 threshold;
        bool allowEarlyResolve;
        bool forbidStakedWitness;
    }

    struct MultisigProof {
        uint8 outcome;
        address[] signers;
        bytes[] signatures;
    }

    struct ChainlinkConfig {
        address priceFeed;
        int256 targetPrice;
        PriceMode mode;
        uint64 maxStaleness;
        uint64 touchChallengeWindow; // 0 for EXPIRY_*; >= 1 hours for TOUCH_*
    }

    struct ChainlinkProof {
        bool isTouchClaim; // Ignored for EXPIRY_*; true = touch proof, false = no-touch claim
        uint80 roundId;
        uint80 nextRoundId; // Optional (0 = assert roundId is latestRoundId after expiry)
    }
}
```

### 3.2 共享查询与裁决器接口

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IMarketStakeQuery {
    /// @notice Returns true if `account` has financial exposure in `marketId`
    function hasStake(uint256 marketId, address account) external view returns (bool);
}
```

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../libraries/BetTypes.sol";

interface IResolver {
    /// @notice Called during market creation to fail fast on invalid resolver parameters
    function validateConfig(
        uint8 numOutcomes,
        uint64 expiry,
        uint64 resolveDeadline,
        bytes calldata resolverData
    ) external view;

    /// @notice Stateless verification returning 0 (VOID) or 1..ctx.numOutcomes
    function verifyResolution(
        BetTypes.ResolveContext calldata ctx,
        bytes calldata resolverData,
        bytes calldata proof
    ) external view returns (uint8 outcome);
}
```

### 3.3 `IOpenBetCore.sol`（1v1 核心接口、错误与事件）

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../libraries/BetTypes.sol";
import {IMarketStakeQuery} from "./IMarketStakeQuery.sol";

interface IOpenBetCore is IMarketStakeQuery {
    struct CreateBetParams {
        address taker;           // address(0) for open link
        address token;
        address resolver;
        uint256 makerStake;
        uint256 takerStake;
        uint64 acceptDeadline;
        uint64 expiry;
        uint64 resolveDeadline;
        bytes32 termsHash;
        bytes resolverData;
    }

    // --- Custom Errors ---
    error ZeroAddress();
    error ZeroAmount();
    error InvalidDeadlines();
    error InvalidOutcome();
    error InvalidStatus(BetTypes.BetStatus expected, BetTypes.BetStatus actual);
    error UnauthorizedCaller();
    error SelfBetForbidden();
    error AcceptDeadlinePassed();
    error ResolveDeadlinePassed();
    error ResolveDeadlineNotReached();
    error SignatureExpired();
    error InvalidSignature();
    error UnsupportedTokenTransfer();
    error AlreadyClaimed();
    error NothingToClaim();

    // --- Events ---
    event BetCreated(
        uint256 indexed betId,
        address indexed maker,
        address indexed designatedTaker,
        address token,
        uint256 makerStake,
        uint256 takerStake,
        address resolver,
        uint64 acceptDeadline,
        uint64 expiry,
        uint64 resolveDeadline,
        bytes32 termsHash
    );
    event BetAccepted(uint256 indexed betId, address indexed taker, uint64 lockedAt);
    event BetCancelled(uint256 indexed betId, address indexed maker, address recipient, uint256 refundAmount);
    event BetResolved(uint256 indexed betId, uint8 outcome, uint8 resolutionPath); // 1=Resolver, 2=Mutual, 3=TimeoutVoid
    event BetClaimed(uint256 indexed betId, address indexed account, address indexed recipient, uint256 amount);

    // --- Functions ---
    function createBet(CreateBetParams calldata params) external returns (uint256 betId);
    function acceptBet(uint256 betId) external;
    function cancelBet(uint256 betId, address recipient) external;
    function resolve(uint256 betId, bytes calldata proof) external;
    function mutualResolve(
        uint256 betId,
        uint8 outcome,
        uint256 sigDeadline,
        bytes calldata makerSig,
        bytes calldata takerSig
    ) external;
    function triggerTimeoutVoid(uint256 betId) external;
    function claim(uint256 betId, address recipient) external;

    function getBet(uint256 betId) external view returns (BetTypes.Bet memory);
    function nextBetId() external view returns (uint256);
}
```

### 3.4 `IOpenBetPool.sol`（多人彩池核心接口、错误与事件）

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BetTypes} from "../libraries/BetTypes.sol";
import {IMarketStakeQuery} from "./IMarketStakeQuery.sol";

interface IOpenBetPool is IMarketStakeQuery {
    struct CreatePoolParams {
        address token;
        address resolver;
        address gateSigner;      // address(0) for public pool
        uint64 bettingCloseTime;
        uint64 expiry;
        uint64 resolveDeadline;
        uint8 numOutcomes;
        uint256 maxStakePerUser; // 0 for unlimited
        bytes32 termsHash;
        bytes resolverData;
    }

    // --- Custom Errors ---
    error ZeroAddress();
    error ZeroAmount();
    error InvalidNumOutcomes();
    error InvalidDeadlines();
    error InvalidOutcome();
    error InvalidStatus(BetTypes.PoolStatus expected, BetTypes.PoolStatus actual);
    error BettingClosed();
    error BettingNotClosed();
    error PoolNotUnmatched();
    error MaxStakeExceeded();
    error InviteExpired();
    error InvalidInviteSignature();
    error ResolveDeadlinePassed();
    error ResolveDeadlineNotReached();
    error UnsupportedTokenTransfer();
    error AlreadyClaimed();
    error NothingToClaim();

    // --- Events ---
    event PoolCreated(
        uint256 indexed poolId,
        address indexed creator,
        address token,
        address resolver,
        address gateSigner,
        uint8 numOutcomes,
        uint256 maxStakePerUser,
        uint64 bettingCloseTime,
        uint64 expiry,
        uint64 resolveDeadline,
        bytes32 termsHash
    );
    event BetPlaced(
        uint256 indexed poolId,
        address indexed bettor,
        uint8 indexed outcomeId,
        uint256 amount,
        uint256 newOutcomeTotal,
        uint256 newPoolTotal
    );
    event PoolResolved(
        uint256 indexed poolId,
        uint8 finalOutcome,
        uint8 rawOutcome,
        uint8 resolutionPath // 1=Resolver, 2=UnmatchedVoid, 3=TimeoutVoid
    );
    event PoolClaimed(uint256 indexed poolId, address indexed account, address indexed recipient, uint256 amount);

    // --- Functions ---
    function createPool(CreatePoolParams calldata params) external returns (uint256 poolId);
    function placeBet(
        uint256 poolId,
        uint8 outcomeId,
        uint256 amount,
        uint256 gateDeadline,
        bytes calldata gateSig
    ) external;
    function voidUnmatchedPool(uint256 poolId) external;
    function resolve(uint256 poolId, bytes calldata proof) external;
    function triggerTimeoutVoid(uint256 poolId) external;
    function claim(uint256 poolId, address recipient) external;

    function getPool(uint256 poolId) external view returns (BetTypes.Pool memory);
    function outcomePool(uint256 poolId, uint8 outcomeId) external view returns (uint256);
    function userOutcomeStake(uint256 poolId, uint8 outcomeId, address user) external view returns (uint256);
    function userTotalStake(uint256 poolId, address user) external view returns (uint256);
    function nextPoolId() external view returns (uint256);
}
```

### 3.5 Resolver 自定义错误清单

* **`SocialMultisigResolver` Errors**：
  * `InvalidWitnessList()`（空列表、超过 `MAX_WITNESSES`、含零地址或存在重复见证者）
  * `InvalidThreshold()`（`threshold == 0` 或 `threshold` 大于 `witnesses.length`）
  * `EarlyResolveNotAllowed()`（`!allowEarlyResolve` 且 `block.timestamp` 小于 `ctx.expiry`）
  * `InvalidOutcome()`（`proof.outcome` 大于 `ctx.numOutcomes`）
  * `InsufficientSignatures()`（`signers.length != signatures.length` 或小于 `threshold`）
  * `NotAWitness(address signer)`
  * `DuplicateSigner(address signer)`
  * `StakedWitnessForbidden(address signer)`
  * `InvalidWitnessSignature(address signer)`

* **`ChainlinkPriceResolver` Errors**：
  * `UnsupportedOutcomeCount()`（`numOutcomes != 2`）
  * `InvalidPriceFeed()`（`priceFeed == address(0)`）
  * `InvalidTargetPrice()`（`targetPrice` 小于等于 0）
  * `InvalidMaxStaleness()`（`maxStaleness` 小于 60）
  * `InvalidTouchChallengeWindow()`（`EXPIRY_*` 模式下非零，或 `TOUCH_*` 模式下小于 1 小时，或 `expiry + touchChallengeWindow` 大于 `resolveDeadline`）
  * `SequencerDown()`
  * `SequencerGracePeriodNotOver()`
  * `ExpiryNotReached()`
  * `TouchChallengeWindowActive()`
  * `InvalidRoundData()`（`roundId` 不匹配、`updatedAt == 0` 或 `answer` 小于等于 0）
  * `StalePrice()`（`ctx.expiry - updatedAt` 大于 `maxStaleness`）
  * `RoundOutsideWindow()`（`EXPIRY` 模式下 `updatedAt` 大于 `ctx.expiry`，或 `TOUCH` 模式下 `updatedAt` 不在 `[observationStart, expiry]` 区间内）
  * `InvalidNextRound()`（`nextRoundId` 不是 `roundId` 的紧邻下一轮，或 `nextUpdatedAt` 小于等于 `ctx.expiry`，或 `nextRoundId == 0` 时不满足 `latestRoundId == roundId` 且 `block.timestamp` 大于 `ctx.expiry`）
  * `TouchConditionNotMet()`

---

## 4. EIP-712 域分隔符与类型结构体规范

所有需要签名验证的合约继承 OpenZeppelin `EIP712`，均自动绑定 `chainId` 与 `verifyingContract`（当前合约地址）。

| 所属合约 | EIP-712 Domain Name | Version | TypeString 与结构体定义 | 关键防重放字段 |
| --- | --- | --- | --- | --- |
| `OpenBetCore` | `"OpenBetCore"` | `"1"` | `MutualResolve(uint256 betId,uint8 outcome,uint256 deadline)` | `betId`、`deadline`、合约地址、`chainId` |
| `OpenBetPool` | `"OpenBetPool"` | `"1"` | `PoolInvite(uint256 poolId,address bettor,uint256 deadline)` | `poolId`、`bettor`、`deadline`、合约地址、`chainId` |
| `SocialMultisigResolver` | `"OpenBetSocialMultisigResolver"` | `"1"` | `WitnessVote(address core,uint256 marketId,uint8 outcome)` | `core`（防跨核心重放）、`marketId`、Resolver 地址、`chainId` |

**强制要求**：

* 三个合约均需对外暴露只读函数 `DOMAIN_SEPARATOR() external view returns (bytes32)` 与对应 `hash...(...)` 辅助函数，便于前端和脚本直接核对待签哈希。
* `SocialMultisigResolver` 在验签时必须使用 `ctx.core`（由调用方核心合约传入 `address(this)`），严禁忽略 `core` 地址，确保 `OpenBetCore #1` 的见证签名绝不能重放到 `OpenBetPool #1`。

---

## 5. 双核状态机转换表

### 5.1 `OpenBetCore`（1v1）状态机

时间轴强制约束：创建时 `block.timestamp` 严格小于 `acceptDeadline` 严格小于 `expiry` 严格小于 `resolveDeadline`。

| 当前状态 | 触发函数 | 调用者权限 | 前置条件（全部满足） | 目标状态 | 资金与关键状态变更 |
| --- | --- | --- | --- | --- | --- |
| `NONE` | `createBet` | 任意地址（Maker） | 筹码非零；时间轴合法；`validateConfig` 通过；余额增量精确等于 `makerStake` | `OPEN` | 锁定 `makerStake`；写入 `Bet` |
| `OPEN` | `cancelBet` | 仅 `maker` | `recipient` 非零（不限是否在 `acceptDeadline` 之前） | `CANCELLED` | 立即转回 `makerStake` 至 `recipient` |
| `OPEN` | `acceptBet` | 指定 `taker` 或任意非 `maker` | `block.timestamp` 小于等于 `acceptDeadline`；余额增量精确等于 `takerStake` | `LOCKED` | 锁定 `takerStake`；写入 `taker` 与 `lockedAt` |
| `LOCKED` | `resolve` | 任意地址 | `block.timestamp` 小于等于 `resolveDeadline`；`IResolver.verifyResolution` 返回 0、1 或 2 | `RESOLVED` | 写入 `finalOutcome`；等待拉取提款 |
| `LOCKED` | `mutualResolve` | 任意地址 | `outcome` 为 0、1 或 2；未超 `sigDeadline`；`maker` 与 `taker` 双签均有效 | `RESOLVED` | 写入 `finalOutcome`（可突破 `resolveDeadline` 只要仍处于 `LOCKED`） |
| `LOCKED` | `triggerTimeoutVoid` | 任意地址 | `block.timestamp` 严格大于 `resolveDeadline` | `RESOLVED` | 强制 `finalOutcome = 0 (VOID)` |
| `RESOLVED` | `claim` | `maker` 或 `taker` | 未领取；`recipient` 非零；对应方向可领金额大于 0 | `RESOLVED` | 标记 `claimed[betId][msg.sender] = true`；转出全额奖池或各自本金 |

### 5.2 `OpenBetPool`（多人彩池）状态机

时间轴强制约束：创建时 `block.timestamp` 严格小于 `bettingCloseTime` 严格小于 `expiry` 严格小于 `resolveDeadline`。**封盘前禁止撤单**，杜绝赔率诱多（Odds Spoofing）。

| 当前状态 | 触发函数 | 调用者权限 | 前置条件（全部满足） | 目标状态 | 资金与关键状态变更 |
| --- | --- | --- | --- | --- | --- |
| `NONE` | `createPool` | 任意地址（Creator） | `numOutcomes` 在 2 至 32；时间轴合法；`validateConfig` 通过 | `OPEN` | 初始化 `Pool`；`totalPool = 0` |
| `OPEN` | `placeBet` | 公开或持有效邀请签 | `block.timestamp` 严格小于 `bettingCloseTime`；选项在 `1..numOutcomes`；不超单人上限；余额增量精确等于 `amount` | `OPEN` | 累加 `outcomePool`、`userOutcomeStake`、`userTotalStake`、`totalPool`；首次注资该选项则 `activeOutcomesCount++` |
| `OPEN` | `voidUnmatchedPool` | 任意地址 | `block.timestamp` 大于等于 `bettingCloseTime`；`activeOutcomesCount` 小于 2 | `RESOLVED` | 强制 `finalOutcome = 0 (VOID)`；立即释放单边资金 |
| `OPEN` | `resolve` | 任意地址 | `block.timestamp` 在 `[bettingCloseTime, resolveDeadline]`；`IResolver` 返回合法 `rawOutcome` | `RESOLVED` | 若 `rawOutcome != 0` 且对应子池余额为 0，自动降级 `finalOutcome = 0`；否则取 `rawOutcome` |
| `OPEN` | `triggerTimeoutVoid` | 任意地址 | `block.timestamp` 严格大于 `resolveDeadline` | `RESOLVED` | 强制 `finalOutcome = 0 (VOID)` |
| `RESOLVED` | `claim` | 下注用户 | 未领取；`recipient` 非零；计算出的 `payout` 大于 0 | `RESOLVED` | 标记 `claimed[poolId][msg.sender] = true`；`VOID` 退 `userTotalStake`，胜出按 `Math.mulDiv(winStake, totalPool, winPool)` 向下取整赔付 |

---

## 6. 核心实现细节与安全边界

### 6.1 `SocialMultisigResolver` 实现细则

1. **配置校验（`validateConfig`）**：
   * 断言 `witnesses.length` 在 `1..32` 之间，`threshold` 在 `1..witnesses.length` 之间。
   * 两重循环校验 `witnesses` 无 `address(0)` 且无重复地址（上限 32，部署/创建期 Gas 极低）。

2. **防 DoS 的利益冲突校验**：
   * 当 `config.forbidStakedWitness == true` 时，**仅对实际提交签名的 `proof.signers[i]`** 调用 `IMarketStakeQuery(ctx.core).hasStake(ctx.marketId, signer)`。若返回 `true` 则 revert `StakedWitnessForbidden`。
   * **禁止检查未签名的见证者**：防止 2-of-3 多签中某一个恶意见证者故意往池子里下注 1 wei，从而瘫痪另外 2 名诚实见证者的裁决权。

3. **查重与验签**：
   * 使用 `uint256 seenMask` 位图追踪每个 `signers[i]` 在 `config.witnesses` 中的下标 `idx`，若 `(seenMask & (1 << idx)) != 0` 则 revert `DuplicateSigner`。
   * 至少收集到 `config.threshold` 个有效且去重的签名即返回 `proof.outcome`。

### 6.2 `ChainlinkPriceResolver` 实现细则

1. **构造器参数**：
   * `AggregatorV3Interface public immutable SEQUENCER_UPTIME_FEED;`（部署在 Arbitrum / Optimism / Base 等 L2 时传入官方 Uptime Feed 地址，主网或测试网无此 Feed 时传 `address(0)`）。
   * 每次 `verifyResolution` 开头：若 `address(SEQUENCER_UPTIME_FEED) != address(0)`，读取 `latestRoundData()`，要求 `answer == 0`（运行正常）且 `block.timestamp - startedAt` 大于 `SEQUENCER_GRACE_PERIOD`（3600 秒）。

2. **欧式到期锚定（`EXPIRY_GTE` / `EXPIRY_LTE`）**：
   * 要求 `block.timestamp` 大于等于 `ctx.expiry`。
   * 读取 `proof.roundId` 数据，要求 `rId == proof.roundId`、`updatedAt` 大于 0、`answer` 大于 0、`updatedAt` 小于等于 `ctx.expiry` 且 `ctx.expiry - updatedAt` 小于等于 `config.maxStaleness`。
   * **后继轮次验证（二选一）**：
     * 情况 A（`proof.nextRoundId == 0`）：必须满足 `block.timestamp` **严格大于** `ctx.expiry`（规避同区块 `transmit` 竞态），且 `feed.latestRoundData()` 返回的 `latestRoundId == proof.roundId`。
     * 情况 B（`proof.nextRoundId != 0`）：读取 `nextRoundId` 要求其 `nextUpdatedAt` 严格大于 `ctx.expiry`，并且 `nextRoundId` 必须是 `roundId` 的紧邻下一轮——满足 `nextRoundId == roundId + 1`，或者跨 Phase 升级条件：`uint16(nextRoundId >> 64) == uint16(roundId >> 64) + 1`、`uint64(nextRoundId) == 1` 且 `try feed.getRoundData(roundId + 1)` 发生 revert 或返回 `updatedAt == 0`。
   * 比较结果：`EXPIRY_GTE` 下 `answer` 大于等于 `targetPrice` 返回 `1` 否则 `2`；`EXPIRY_LTE` 下 `answer` 小于等于 `targetPrice` 返回 `1` 否则 `2`。

3. **美式触碰证明（`TOUCH_GTE` / `TOUCH_LTE`）**：
   * 当 `proof.isTouchClaim == true`：可在 `ctx.observationStart` 之后任意时刻提交（天然支持提前结算）。验证 `proof.roundId` 有效且 `updatedAt` 落在 `[ctx.observationStart, ctx.expiry]` 闭区间内，且价格满足触碰条件，通过即返回 `1`。
   * 当 `proof.isTouchClaim == false`（声明未触碰）：必须等到挑战窗口期结束，即 `block.timestamp` 大于等于 `uint256(ctx.expiry) + config.touchChallengeWindow`，方可返回 `2`。防止到期瞬间 `NO` 方抢跑跳过真实的触碰证明。

### 6.3 资金记账与安全细则

* 所有涉及 ERC-20 转账的外部写函数均使用 OpenZeppelin `ReentrancyGuard` 的 `nonReentrant` 修饰符。
* 彩池赔付采用 `Math.mulDiv(winningStake, pool.totalPool, outcomePool[poolId][finalOutcome])`（默认向下取整），保证单池累计提现额严格小于等于 `totalPool`，最大残留粉尘严格小于赢家人数（单位：wei），永不出现最后一名赢家提款余额不足 revert 的情况。
* `OpenBetCore` 和 `OpenBetPool` 的 `nextBetId` / `nextPoolId` 均从 `1` 开始自增（`0` 保留作无效哨兵值）。

---

## 7. Foundry 验收清单（Acceptance & Invariant Tests）

Coding Agent 完成编码后，必须执行 `forge test -vvv` 并确保以下全部用例与不变量 100% 通过：

### 7.1 单元测试必测矩阵

| 测试文件 | 必测用例（每条需覆盖正向与异常 Revert 路径） |
| --- | --- |
| `OpenBetCore.t.sol` | 非对称筹码 1v1 创建/接单/结算/拉取提款；公开链接与指定 `taker` 权限拦截；`maker` 自接单拒绝；到期前/后 `cancelBet` 指定任意 `recipient` 退款；`mutualResolve` 三态结算与超时/伪造签名拒绝；`triggerTimeoutVoid` 双方各自领回本金；`MockFeeOnTransferERC20` 入金拦截；重复 `claim` 拦截 |
| `OpenBetPool.t.sol` | 3 选项多人下注、同一用户追加下注与分仓下注；封盘时间边界拒绝下注；`maxStakePerUser` 单人限额拦截；`gateSigner` 有效/过期/错人/错池邀请签名校验；单边池（0 边或 1 边）封盘后 `voidUnmatchedPool` 立即退款；空赢家（仅投 1、2 但裁定 3 胜）自动降级为 `VOID`；`triggerTimeoutVoid` 退款；拉取式赔付精度与零赢家报错校验 |
| `SocialMultisigResolver.t.sol` | 2-of-3 / 3-of-5 正常裁决与 `VOID` 裁决；重复见证者地址配置拒绝；同一签名者提交两次签名拒绝（位图查重）；`allowEarlyResolve = false` 时提前裁决拒绝；`forbidStakedWitness = true` 时验证“下注见证者本人投票被拒，但其余未下注见证者仍可凑齐阈值完成裁决（抗 DoS）”；ERC-1271 模拟智能钱包签名通过 |
| `ChainlinkPriceResolver.t.sol` | `EXPIRY_GTE` / `EXPIRY_LTE` 跨到期前后轮次精确锚定；跨 Phase 升级边界轮次锚定；`nextRoundId == 0` 在 `block.timestamp == expiry` 被拒而在 `expiry + 1` 通过；过期报价 `StalePrice` 拒绝；`TOUCH_GTE` / `TOUCH_LTE` 在 `[observationStart, expiry]` 内提前触碰结算；在 `createdAt` 与 `observationStart` 之间（封盘前）插针提交被拒；挑战窗口内抢跑提交 `isTouchClaim = false` 被拒，窗口期后通过；L2 Sequencer 宕机及宽限期内拒绝结算 |
| `CrossContractReplay.t.sol` | 同一组见证者在 `OpenBetCore #1` 与 `OpenBetPool #1` 上签发 `WitnessVote`，将 Core 的合法签名重放至 Pool（及反向重放），断言必然 revert |

### 7.2 模糊测试与不变量测试（Fuzz & Invariant）

* **运行要求**：`foundry.toml` 中设置 `[fuzz] runs = 1000` 与 `[invariant] runs = 256, depth = 64`。
* **`OpenBetCoreInvariant.t.sol` 必须断言**：
  1. 合约持有的 ERC-20 余额恒大于等于所有未完成提款赌约的净锁定总额。
  2. 任意单个 `betId` 累计被 `claim` 或 `cancelBet` 转出的总额，绝不超过已实际转入该 `betId` 的总额。
  3. 任意处于 `LOCKED` 状态且已过 `resolveDeadline` 的赌约，调用 `triggerTimeoutVoid` 绝不 revert，且双方随后均可领回 100% 本金。

* **`OpenBetPoolInvariant.t.sol` 必须断言**：
  1. 随机生成 1 至 15 个用户、随机下注 2 至 8 个选项、随机裁定结果后，所有有资格领奖的用户逐一 `claim()` 均不 revert。
  2. 单个 `poolId` 累计提现总额恒小于等于 `pool.totalPool`，且在非 `VOID` 胜出情形下，残留粉尘（`totalPool - sumClaimed`）严格小于该池赢家人数；在 `VOID` 情形下残留粉尘严格等于 `0`。
  3. `pool.totalPool` 恒等于所有 `outcomePool[poolId][1..numOutcomes]` 之和，且恒等于所有参与者的 `userTotalStake` 之和。

---

## 8. 可直接复制给 Coding Agent 的施工 Prompt

将上述 1–7 节保存为 `SPEC.md` 后，直接把下面这段提示词发给你的 Coding Agent：

```text
请严格阅读当前仓库根目录的 `SPEC.md`，按以下步骤从零实现 OpenBet v1 智能合约套件与完整 Foundry 测试：

1. 初始化 Foundry 项目（`forge init --no-git` 或补齐 `foundry.toml`），安装 `openzeppelin/openzeppelin-contracts` v5 与 `smartcontractkit/chainlink-brownie-contracts`（或内置极简 `AggregatorV3Interface.sol` 以保持零外部重依赖）。
2. 严格按照 `SPEC.md` 第 2–6 节的目录结构、接口签名、自定义错误、事件名、EIP-712 类型字符串与安全约束，依次编写：
   - `src/libraries/BetTypes.sol`
   - `src/interfaces/IMarketStakeQuery.sol`、`IResolver.sol`、`IOpenBetCore.sol`、`IOpenBetPool.sol`
   - `src/OpenBetCore.sol`
   - `src/OpenBetPool.sol`
   - `src/resolvers/SocialMultisigResolver.sol`
   - `src/resolvers/ChainlinkPriceResolver.sol`
3. 严禁擅自删减安全校验（包括余额增量校验、跨合约 core 防重放、抗 DoS 的已下注见证者仅查签名者、Chainlink 跨 Phase 轮次锚定与 Touch 挑战窗口、L2 Sequencer 宽限期检查、空赢家自动降级 VOID）。
4. 编写 `SPEC.md` 第 7 节要求的全部 Mock 合约、单元测试、跨合约重放测试以及 Handler 驱动的 Foundry Invariant 测试。
5. 运行 `forge build --sizes` 检查合约体积（确保每个合约远小于 24KB EIP-170 上限），并运行 `forge test -vvv` 直到所有 Unit、Fuzz（runs=1000）与 Invariant（runs=256, depth=64）测试 100% 通过。
6. 最后输出一份简明的实现摘要，列出：每个合约的部署字节码大小、测试通过统计，以及是否存在任何与 `SPEC.md` 的偏差或值得人工复审的边界点。
```

---

## 9. v1.1 扩展：`OptimisticBondResolver`（乐观保证金裁决器）

> 本节仅新增 v1.1 扩展内容，不改变第 1–8 节已定义的 v1.0 核心合约、接口与不变量。

### 9.1 概览与配置（`OptimisticConfig`）

`OptimisticBondResolver` 同时实现 `IResolver` 与 `IOptimisticBondResolver`，为 `OpenBetCore`（`marketKind = 1`）与 `OpenBetPool`（`marketKind = 2`）提供乐观公告 + 挑战 + M-of-N 仲裁的裁决流程。保证金代币固定为市场自身 `token`（`bet.token` / `pool.token`），不接受额外 `bondToken` 参数，从结构上消除恶意 ERC-20 保证金攻击。

`resolverData = abi.encode(OptimisticConfig)`，其中：

| 字段 | 约束 |
| --- | --- |
| `bondAmount` | `0 < bondAmount <= type(uint128).max`（`InvalidBondAmount`），保证 `2 * bondAmount` 永不溢出 |
| `challengeWindow` | `>= MIN_CHALLENGE_WINDOW = 1 hours`（`InvalidChallengeWindow`） |
| `settlementBuffer` | `>= MIN_SETTLEMENT_BUFFER = 1 hours`（`InvalidSettlementBuffer`） |
| `expiry / resolveDeadline` | 创建时要求 `expiry + challengeWindow + settlementBuffer <= resolveDeadline`（`InvalidSettlementBuffer`） |
| `arbiters` | 1..=32 个非零、互不重复地址（`InvalidArbiterList`） |
| `arbiterThreshold` | `1..=arbiters.length`（`InvalidArbiterThreshold`） |
| `allowEarlyPropose` | 为 `false` 时 `proposeOutcome` 要求 `block.timestamp >= expiry`（`EarlyProposeNotAllowed`） |
| `forbidStakedArbiter` | 为 `true` 时仅对实际签名的 `signers[i]` 检查 `IMarketStakeQuery(core).hasStake(marketId, signer)` |

`MIN_CHALLENGE_WINDOW()`、`MIN_SETTLEMENT_BUFFER()`、`MARKET_KIND_CORE()`、`MARKET_KIND_POOL()` 对外公开。

### 9.2 市场读取与 `observationStart` 门控

`proposeOutcome(address core, uint8 marketKind, uint256 marketId, uint8 proposedOutcome)` 必须从权威核心合约读取实时市场状态：

- `core == address(0) || core.code.length == 0` -> `InvalidCoreContract()`；`marketKind` 非 1/2 -> `InvalidMarketKind()`。
- Core（`marketKind == 1`）：读取 `IOpenBetCore(core).getBet(marketId)`，要求 `bet.resolver == address(this)`（`MarketResolverMismatch`）、`bet.status == LOCKED`（`MarketNotOpenForProposal`，禁止 `OPEN`/`CANCELLED`/`RESOLVED` 公告）、`block.timestamp >= bet.lockedAt`（否则 `ObservationNotStarted`）；`observationStart = bet.lockedAt`，`numOutcomes = 2`。
- Pool（`marketKind == 2`）：读取 `IOpenBetPool(core).getPool(marketId)`，要求 `pool.resolver == address(this)`、`pool.status == OPEN`（`MarketNotOpenForProposal`）、`block.timestamp >= pool.bettingCloseTime`（`BettingNotClosed`）、`pool.activeOutcomesCount >= 2`（`PoolUnmatched`，禁止单边池锁定保证金）；`observationStart = pool.bettingCloseTime`，`numOutcomes = pool.numOutcomes`。
- 要求 `proposedOutcome <= numOutcomes`（`InvalidOutcome`）；每个 `(core, marketId)` 仅允许一次公告（`computeProposalKey = keccak256(abi.encode(core, marketId))`），重复公告 `ProposalAlreadyExists`。
- 提案窗口：`block.timestamp + challengeWindow + settlementBuffer <= resolveDeadline`（否则 `ProposalWindowClosed`）；即使最新合法公告时刻也至少保留 `settlementBuffer >= 1 hours` 的无人挑战结算/仲裁窗口。
- 入金使用 `SafeERC20` 且要求 `balanceAfter - balanceBefore == bondAmount`，否则 `UnsupportedTokenTransfer`（拒绝 fee-on-transfer / rebasing 代币）；先写存储后转账。

### 9.3 状态机

`ProposalStatus`: `NONE -> PROPOSED -> CHALLENGED -> ARBITRATED`。

| 状态 | 入口 | 前置条件 | 说明 |
| --- | --- | --- | --- |
| `NONE` | `proposeOutcome` | 见 9.2 | 记录 `proposer`、`token`、`bondAmount`、`observationStart`、`proposedAt`、`challengeDeadline = proposedAt + challengeWindow`、`resolveDeadline` |
| `PROPOSED` | `challengeOutcome(core, marketId)` | `block.timestamp <= challengeDeadline`（`ChallengeWindowClosed`）、`msg.sender != proposer`（`SelfChallengeForbidden`）、市场仍未结算（`MarketAlreadySettled`） | 挑战者缴纳同额保证金，状态变为 `CHALLENGED` |
| `CHALLENGED` | `arbitrateDispute(...)` | `block.timestamp <= resolveDeadline`（`ResolveDeadlinePassed`）、市场仍未结算（`MarketAlreadySettled`）、从核心重读 `resolverData` 与 `numOutcomes`、`rulingOutcome <= numOutcomes`（`InvalidOutcome`） | 验签后写入 `ARBITRATED`、`finalOutcome`、`refundBothBonds` |

`challengeOutcome` 与 `arbitrateDispute` 均拒绝已通过 `OpenBetCore.mutualResolve` 或超时/流局提前结算的市场，防止对已结算市场发起无意义挑战或仲裁。

### 9.4 EIP-712 仲裁签名

- Domain：`EIP712("OpenBetOptimisticBondResolver", "1")`，对外暴露 `DOMAIN_SEPARATOR()`。
- 类型字符串：`ArbitrateDispute(address core,uint256 marketId,uint8 rulingOutcome,bool refundBothBonds)`，对应 `ARBITRATE_DISPUTE_TYPEHASH` 与 `hashArbitrateDispute(...)`。
- 验签要求：`signers.length == signatures.length && signers.length >= arbiterThreshold`（`InsufficientSignatures`）；每位 `signers[i]` 必须属于 `cfg.arbiters`（`NotAnArbiter`）且不重复（`DuplicateArbiter`，使用 `seenMask` 位图）；`forbidStakedArbiter` 为真时仅对实际签名者检查质押暴露（`StakedArbiterForbidden`）；使用 `SignatureChecker.isValidSignatureNow` 同时兼容 EOA 与 ERC-1271 智能合约钱包（`InvalidArbiterSignature`）。
- 签名消息包含 `core` 与 `marketId`，`OpenBetCore #N` 的仲裁签名不可重放到 `OpenBetPool #N`。

### 9.5 裁决读取（`verifyResolution`）

- 解码并校验 `resolverData`；读取 `proposal = _proposals[computeProposalKey(ctx.core, ctx.marketId)]`。
- 要求 `proposal.status != NONE` 且 `proposal.proposedAt >= ctx.observationStart`（`ProposalNotFinalized`）。
- `PROPOSED`：必须满足 `block.timestamp > challengeDeadline`（否则 `ChallengeWindowActive`），返回 `proposedOutcome`。
- `ARBITRATED`：返回 `finalOutcome`（立即可结算）。
- `CHALLENGED`：尚未仲裁时返回 `ProposalChallengedNotArbitrated`。

### 9.6 保证金提取与守恒规则

`previewClaimableBond(core, marketId, account)` 为只读估算；`claimBond(core, marketId, recipient)` 要求 `recipient != address(0)`（`ZeroAddress`），采用 `nonReentrant` 与严格 CEI（先置位 `proposerClaimed` / `challengerClaimed` 再 `safeTransfer`），重复领取 `AlreadyClaimed`，无权利或未到期 `NothingToClaim`。

| Proposal 状态与条件 | Proposer | Challenger |
| --- | --- | --- |
| `PROPOSED` 且未过 `challengeDeadline` 且市场未提前结算 | 0 | 0 |
| `PROPOSED` 且（`block.timestamp > challengeDeadline` 或市场已提前结算） | `1 * bondAmount` | — |
| `CHALLENGED` 且未过 `resolveDeadline` 且市场未提前结算 | 0 | 0 |
| `CHALLENGED` 且（`block.timestamp > resolveDeadline` 或市场已提前结算） | `1 * bondAmount` | `1 * bondAmount` |
| `ARBITRATED` 且 `refundBothBonds == true` | `1 * bondAmount` | `1 * bondAmount` |
| `ARBITRATED` 且 `refundBothBonds == false` 且 `finalOutcome == proposedOutcome` | `2 * bondAmount` | 0 |
| `ARBITRATED` 且 `refundBothBonds == false` 且 `finalOutcome != proposedOutcome` | 0 | `2 * bondAmount` |

- 无论市场通过 `resolve`、`mutualResolve` 还是 `triggerTimeoutVoid` 结束，每个市场的两笔保证金（`2 * bondAmount`）最终均可被 proposer / challenger 全额领回，不产生永久锁死资金。
- 合约持有的市场代币余额恒等于所有市场未领取保证金负债之和；不同市场共享同一代币时的交错领取不会发生双花。
- 所有外部写入（`proposeOutcome`、`challengeOutcome`、`arbitrateDispute`、`claimBond`）均受 `ReentrancyGuard` 保护，并发射事件：`OutcomeProposed`、`OutcomeChallenged`、`DisputeArbitrated`、`OptimisticBondClaimed`。

### 9.7 部署与本地开发配套

- `DeployOpenBet.deployWithFeed` 额外部署 `OptimisticBondResolver` 并在 `DeploymentResult.optimisticBondResolver` 返回。
- `script/LocalDevMocks.sol` 新增 `LocalDevWETH9`（`"Wrapped Ether"` / `"WETH"`，支持 `deposit()`、`withdraw(uint256)` 与 `receive()` 自动包装），`DeployLocalDev` 保持 `usdc`、`mWeth`、`ethUsdFeed` 原有创建顺序并新增部署 `LocalDevWETH9`（`mockWeth9`）。
- 测试覆盖见 `test/OptimisticBondResolver.t.sol`、`test/invariants/OptimisticBondInvariant.t.sol` 与更新后的 `test/DeployOpenBet.t.sol`。

---

## 10. v1.2 Extension: `OpenBetNativeRouter` and `OpenBetOrder`

> This section is additive. It does not change the v1.0 Core/Pool contracts, interfaces, or invariants in Sections 1–8, nor the v1.1 `OptimisticBondResolver` in Section 9.

### 10.1 Overview and Immutable Bidirectional Binding

v1.2 adds a fixed-odds, partially fillable order product:

* **`OpenBetOrder`** (EVM order core) and **`OrderAccount`** (Solana PDA account) hold maker stake `TotalMakerStake` against opposing taker stake `TotalTakerStake` at fixed odds. Independent fillers (`f1`, `f2` in the formal bounds) fill additive slices; each 1-unit taker fill matches `MatchedSlice` units of maker stake.
* **`OpenBetNativeRouter`** is an adminless, non-upgradeable native-asset adapter. It accepts the chain's native asset, wraps/unwraps only through the canonical wrapped-native token (`WETH9` on EVM; Classic SPL wSOL on Solana), and forwards exact value to the bound order.
* **Bidirectional immutable binding:** `OpenBetNativeRouter` stores `CORE()`, `POOL()`, `ORDER()`, `OPTIMISTIC_RESOLVER()`, and `WETH()` as immutable deployment values, and verifies bidirectional binding at construction time (`_verifyBinding` checks `target.TRUSTED_ROUTER() == address(this)` and `target.WETH() == WETH`).
  * `OpenBetCore`, `OpenBetPool`, `OpenBetOrder`, and `OptimisticBondResolver` store the router as an immutable value (`TRUSTED_ROUTER()`) and enforce `msg.sender == TRUSTED_ROUTER` on every `*FromRouter` entrypoint;
  * `OpenBetNativeRouter` never accepts caller-supplied approval targets and always forwards to its immutable deployment addresses.
  Neither the router address nor the target addresses can be changed after deployment; there is no owner, proxy, pause, or emergency withdrawal.

### 10.2 `OpenBetNativeRouter` Interface

`OpenBetNativeRouter` (`src/OpenBetNativeRouter.sol`, `src/interfaces/IOpenBetNativeRouter.sol`) binds all four immutable protocol targets (`CORE`, `POOL`, `ORDER`, `OPTIMISTIC_RESOLVER`) and canonical `WETH` at construction time (`_verifyBinding` checks `target.TRUSTED_ROUTER() == address(this)` and `target.WETH() == WETH`), never accepting arbitrary caller-supplied approval targets:

* **EIP-2612 Permit-Routed Entries** (`createBetWithPermit`, `acceptBetWithPermit`, `placeBetWithPermit`, `createOrderWithPermit`, `fillOrderWithPermit`, `proposeOutcomeWithPermit`, `challengeWithPermit`): require `permit.value == exactStake` (`InvalidPermitAmount`), wrap `IERC20PermitMinimal.permit(...)` in `try/catch` to prevent mempool permit front-running DoS, pull exact tokens with balance-delta checks, clear allowance, and assert zero router token balance delta.
* **Native ETH Auto-Wrap Entries** (`createBetWithEth`, `acceptBetWithEth`, `placeBetWithEth`, `createOrderWithEth`, `fillOrderWithEth`, `proposeOutcomeWithEth`, `challengeWithEth`): require `token == WETH` and `msg.value == exactStake` (`InvalidMsgValue`), wrap via `IWETH9.deposit`, invoke `*FromRouter(msg.sender, ...)`, and assert zero router `WETH` delta.
* **Native ETH Single-Tx Unwrap Claim & Refund Entries** (`cancelBetWithEth`, `claimBetWithEth`, `claimPoolWithEth`, `cancelOrderWithEth`, `withdrawUnmatchedOrderWithEth`, `claimOrderWithEth`, `claimOptimisticBondWithEth`): invoke `*FromRouter(msg.sender, ..., address(this))`, unwrap exact `WETH` delta via `IWETH9.withdraw`, forward native ETH to `recipient`, and revert atomically (`EthTransferFailed`) if `recipient` rejects ETH so the claimant can retry with an alternate `recipient`. Direct ETH transfers outside `WETH` revert with `DirectEthTransferForbidden`.

### 10.3 `OpenBetOrder` / Solana `OrderAccount` Interface and State

* **EVM (`src/OpenBetOrder.sol`, `src/interfaces/IOpenBetOrder.sol`)**: implements `EIP712("OpenBetOrder", "1")` (`OrderInvite(uint256 orderId,address filler,uint256 deadline)`), `ReentrancyGuard`, `IMarketStakeQuery` (`hasStake`), immutable `{WETH, USDC, USDT, TRUSTED_ROUTER}`, `createOrder` / `createOrderFromRouter`, `fillOrder` / `fillOrderFromRouter`, `cancelOrder` / `cancelOrderFromRouter`, `voidUnmatchedOrder`, `withdrawUnmatched` / `withdrawUnmatchedFromRouter`, `resolve`, `triggerTimeoutVoid`, and `claim` / `claimFromRouter`. `OptimisticBondResolver` natively supports `MARKET_KIND_ORDER = 3` (`observationStart = order.fillCloseTime`, proposable once `status == OPEN && block.timestamp >= fillCloseTime && filledTakerStake > 0`).
* **Solana (`solana/programs/openbet-solana`)**: implements `CloseBet` (`Tag 27`), `ClosePool` (`Tag 28`, 8-byte `claimed_eligible_stake` tail at `[1015..1023]` preserving legacy 1015-byte pool compatibility), and `MARKET_KIND_ORDER = 3` (`OrderAccount` `*b"OBORDRv1"`, `OrderFillAccount` `*b"OBFILLv1"`, instructions `Tags 29..=38`: `CreateOrder`, `FillOrder`, `CancelOrder`, `VoidUnmatchedOrder`, `WithdrawUnmatchedOrder`, `ResolveOrder`, `TriggerTimeoutVoidOrder`, `ClaimOrder`, `CloseOrder`, `CloseOrderFill`), plus `CloseOptimisticState` (`Tag 25`) permissionless rent return to `state.proposer`.

**Solana 9-byte `OBCLOSED` anti-resurrection tombstone:**

* Terminal main-market closure (`CloseBet`, `ClosePool`, `CloseOrder`) sweeps residual/rounding SPL dust, closes the 165-byte SPL vault account, and shrinks the main market PDA via `realloc(9, true)` to a **9-byte `*b"OBCLOSED" + [market_kind]` tombstone** still owned by the program, transferring all excess rent lamports above 9-byte rent exemption to `destination`.
* Keeping the 9-byte program-owned tombstone permanently prevents same-seed PDA resurrection (`AttemptReinitSameSeed`) while allowing `CloseClaimedPosition` (`Tag 18`), `CloseVoteTally` (`Tag 19`), `CloseOptimisticTally` (`Tag 26`), and `CloseOrderFill` (`Tag 38`) to verify the tombstoned parent and close child PDAs in any order.

### 10.4 Fixed-Odds Partial-Fill Zero-Dust Math

Formal model bounds: `TotalMakerStake = 4`, `TotalTakerStake = 2` (2:1 odds), two independent fillers each filling `t_i = 1` unit with additive `matchedSlice = m_i = 2`. Let:

```
F = filledTakerStake = sum_i t_i                 (0..2)
M_matched = sum_i m_i = 2F                       (0..4)
M_unmatched = TotalMakerStake - M_matched = 4 - 2F
```

For every outcome (`0 = VOID`, `1 = MAKER_WINS`, `2 = TAKERS_WIN`):

| Outcome | Maker entitlement | Filler `i` entitlement | Total paid |
| --- | --- | --- | --- |
| `VOID (0)` | `M = 4` | `t_i = 1` | `4 + F` |
| `MAKER_WINS (1)` | `M + F = 4 + F` | `0` | `4 + F` |
| `TAKERS_WIN (2)` | `M_unmatched = 4 - 2F` | `t_i + m_i = 3` | `4 + F` |

No division is performed, so there is zero rounding dust:

```
unmatchedPaid + makerPaid + f1Paid + f2Paid
    <= TotalMakerStake + filledTakerStake          (all states)
    =  TotalMakerStake + filledTakerStake          (when vaultOpen = FALSE)
```

`WithdrawUnmatchedMaker` and `ClaimMaker` share the single `unmatchedWithdrawn` latch. `ClaimMaker` always sets `unmatchedWithdrawn = TRUE`, even when it pays the unmatched component in `TAKERS_WIN`; either ordering of the two calls pays `M_unmatched` at most once.

### 10.5 State Transitions

| Current phase | Action | Guards | Effect |
| --- | --- | --- | --- |
| `FILLING_OPEN` | `FillF1` / `FillF2` | `fillingOpen`, not cancelled/resolved, slot not filled | set `f1Filled` / `f2Filled`; add 1 taker unit and `matchedSlice = 2` maker match |
| `FILLING_OPEN` / `FILLING_CLOSED` | `CancelUnfilled` | not cancelled/resolved, zero fills (`¬f1Filled ∧ ¬f2Filled`), `vaultOpen`, `LIVE` | `fillingOpen = FALSE`, `cancelled = TRUE`, `makerClaimed = TRUE`, `unmatchedWithdrawn = TRUE`, refund `TotalMakerStake` |
| `FILLING_OPEN` | `CloseFillingWindow` | `fillingOpen` | `fillingOpen = FALSE` |
| `FILLING_OPEN` / `FILLING_CLOSED` | `WithdrawUnmatchedMaker` | not cancelled, `filledTakerStake > 0`, (`¬fillingOpen` or 100% filled), `unmatchedMakerStake > 0`, `¬unmatchedWithdrawn`, `vaultOpen`, `LIVE` | pay `M_unmatched`, set `unmatchedWithdrawn = TRUE` |
| `FILLING_CLOSED` | `OpenOptimisticProposal` | not cancelled/resolved, `filledTakerStake > 0`, `optState = NONE`, `LIVE`, `vaultOpen` | `optState = PROPOSED` |
| `RESOLVED` | `SettleOptimisticBonds` | `optState = PROPOSED`, `LIVE`, `vaultOpen` | `optState = SETTLED_UNCLAIMED` |
| `RESOLVED` | `CloseOptimisticStateAnyCaller` | `optState = SETTLED_UNCLAIMED`, `LIVE` | `optState = CLOSED` |
| `FILLING_CLOSED` | `ResolveOrder(o)` | `o ∈ {0,1,2}`, not cancelled/resolved, `filledTakerStake > 0`, `LIVE`, `vaultOpen` | `resolved = TRUE`, `resolvedOutcome = o` |
| `FILLING_CLOSED` | `TriggerTimeoutVoid` | not cancelled/resolved, `LIVE`, `vaultOpen` | `resolved = TRUE`, `resolvedOutcome = 0` |
| `RESOLVED` | `ClaimMaker` | not cancelled, `¬makerClaimed`, positive remaining payout, `vaultOpen`, `LIVE` | pay unmatched component if not already withdrawn + `makerMatchedEntitlement`; set `makerClaimed = TRUE` and `unmatchedWithdrawn = TRUE` |
| `RESOLVED` | `ClaimF1` / `ClaimF2` | not cancelled, slot filled, not claimed, positive entitlement, `vaultOpen`, `LIVE` | pay `1` or `3` entitlement, set claimed flag |
| `CANCELLED` / `RESOLVED` | `CloseOrderToTombstone` | `cancelled ∨ resolved`, all owed claims settled, `optState ∈ {NONE, CLOSED}`, `vaultOpen`, `LIVE` | sweep `vaultDust`, set `vaultOpen = FALSE`, write 9-byte `OBCLOSED` `TOMBSTONED` |
| `TOMBSTONED` | `CloseF1Child` / `CloseF2Child` | child filled, open, claimed or losing (`MAKER_WINS`) | close child; remains callable after tombstone |
| `TOMBSTONED` | `CloseVoteTally` | tally open and cancelled/resolved/closed/tombstoned | close tally; remains callable after tombstone |
| Any live open vault | `DonateVaultDust` | `vaultOpen`, `vaultDust < MaxVaultDust` | `vaultDust += 1` (adversarial dust model) |
| `TOMBSTONED` | `AttemptReinitSameSeed` | impossible in normal model; Mutation G only (`EMPTY`) | must fail; never sets `reinitSucceeded` on tombstoned accounts |

### 10.6 v1.2 Invariants and Formal Verification

`formal/OrderTombstone.tla` (+ `formal/OrderTombstone.cfg`) is directly AST-evaluated by `formal/verify-statechart.mjs` over all reachable states:

1. **`OrderVaultSolvency`** — total withdrawals never exceed `TotalMakerStake + filledTakerStake`; at terminal vault closure (`vaultOpen = FALSE`) exact equality holds with zero dust.
2. **`NoDoubleUnmatchedPayout`** — `unmatchedPaid <= TotalMakerStake - matchedMakerStake` and `unmatchedWithdrawn ⇒ unmatchedPaid = TotalMakerStake - matchedMakerStake`; `WithdrawUnmatchedMaker` and `ClaimMaker` cannot pay unmatched stake twice in either order.
3. **`TombstoneAntiResurrection`** — `reinitSucceeded = FALSE` across all reachable states; once `marketAccountState = TOMBSTONED` (9-byte `OBCLOSED`), `AttemptReinitSameSeed` is permanently disabled.
4. **`NoPrematureTombstone`** — `TOMBSTONED` implies `(cancelled ∨ resolved)`, all owed maker/filler payouts are settled, `optState ∈ {NONE, CLOSED}`, and `vaultOpen = FALSE`.
5. **`OrderIndependentChildClosure`** — after tombstone, unclosed losing/claimed `OrderFill` children and `VoteTally` remain closable.
6. **`UniversalRentRecovery` (`AG EF AllAccountsReclaimed`)** — reverse BFS proves every reachable state reaches a fully reclaimed state; verified counts are **1,486 states**, **4,601 transitions** (including **24** terminal stutter self-loops), **0 deadlocks**, **0 unrecoverable states**, with negative mutations **F, G, H** caught. Combined with the preserved OptimisticEscrow results (**78,578 states**, **186,680 transitions**, **5/5** A–E mutations), the gate reports **8/8** mutations caught.
