import { getAddress } from "viem";
import { describe, expect, it } from "vitest";

import { getDictionary } from "../i18n";
import {
  classifyPortfolioAction,
  countActionCenterEntriesByCategory,
  deriveActionCenterEntries,
} from "../lib/action-center";
import {
  buildEvmActionCenterRows,
  buildSolanaActionCenterRows,
} from "../components/portfolio/action-center-rows";
import {
  EMPTY_EVM_PORTFOLIO_SNAPSHOT,
  shareInflightLoad,
  type EvmPortfolioItem,
} from "../components/portfolio/evm-portfolio";
import type { SolanaPortfolioItem } from "../components/solana/solana-portfolio-data";

const dict = getDictionary("en");
const CORE = getAddress(`0x${"11".repeat(20)}`);
const POOL = getAddress(`0x${"22".repeat(20)}`);
const PROGRAM = "Bet1111111111111111111111111111111111111111";
const MARKET_A = "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw";
const MARKET_B = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

function evm(
  kind: EvmPortfolioItem["kind"],
  marketId: string,
  action: string,
  contract = CORE,
): EvmPortfolioItem {
  return {
    key: `${kind}:${marketId}:${action}`,
    kind,
    contract,
    marketId,
    status: "",
    action,
    amount: "",
    reason: "",
  };
}

function sol(kind: SolanaPortfolioItem["kind"], market: string, action: string): SolanaPortfolioItem {
  return {
    key: `${kind}:${market}:${action}`,
    kind,
    program: null,
    market,
    account: null,
    status: "",
    action,
    amount: "",
    accountType: "",
    lamports: "",
  };
}

describe("action center derivation", () => {
  it("classifies Companion and direct-RPC action names and ignores optional moves", () => {
    expect(classifyPortfolioAction("ClaimOrder")).toBe("claim");
    expect(classifyPortfolioAction("withdrawUnmatched")).toBe("claim");
    expect(classifyPortfolioAction("AcceptBet")).toBe("invite");
    expect(classifyPortfolioAction("signWitnessVote")).toBe("vote");
    expect(classifyPortfolioAction("RecordArbitrateVotes")).toBe("vote");
    expect(classifyPortfolioAction("ResolveOrder")).toBe("resolve");
    expect(classifyPortfolioAction("proposeOutcome")).toBe("resolve");
    expect(classifyPortfolioAction("TriggerTimeoutVoidPool")).toBe("timeoutVoid");
    expect(classifyPortfolioAction("voidUnmatchedOrder")).toBe("timeoutVoid");
    for (const optional of ["cancelOrder", "CancelOrder", "challengeOutcome", "CloseBet", "closeAccount", "", "toString"]) {
      expect(classifyPortfolioAction(optional)).toBeNull();
    }
  });

  it("counts a market once per category, treats bare payouts as claims, and sorts money first", () => {
    const entries = deriveActionCenterEntries(
      {
        pendingActions: [
          evm("core", "3", "triggerTimeoutVoid"),
          evm("core", "1", "claim"),
          evm("pool", "2", "resolve", POOL),
          evm("core", "4", "acceptBet"),
          evm("order", "5", "cancelOrder"),
          evm("core", "6", "signWitnessVote"),
        ],
        claimablePayouts: [evm("core", "1", ""), evm("pool", "9", "", POOL)],
      },
      (item) => `${item.kind}:${item.contract}:${item.marketId}`,
    );
    expect(entries.map((entry) => `${entry.category}:${entry.item.kind}#${entry.item.marketId}`)).toEqual([
      "claim:core#1",
      "claim:pool#9",
      "invite:core#4",
      "vote:core#6",
      "resolve:pool#2",
      "timeoutVoid:core#3",
    ]);
    expect(countActionCenterEntriesByCategory(entries)).toEqual({
      claim: 2,
      invite: 1,
      vote: 1,
      resolve: 1,
      timeoutVoid: 1,
    });
  });

  it("builds EVM rows with localized labels and canonical deep links", () => {
    const rows = buildEvmActionCenterRows(
      {
        pendingActions: [evm("pool", "2", "resolve", POOL)],
        claimablePayouts: [evm("core", "7", "")],
      },
      31337,
      dict,
    );
    expect(rows).toEqual([
      {
        id: `claim:core:${CORE.toLowerCase()}:7`,
        category: "claim",
        title: "CORE #7",
        detail: dict.core.claim.action,
        query: `chain=31337&kind=core&contract=${CORE}&id=7`,
      },
      {
        id: `resolve:pool:${POOL.toLowerCase()}:2`,
        category: "resolve",
        title: "POOL #2",
        detail: dict.pool.resolve.action,
        query: `chain=31337&kind=pool&contract=${POOL}&id=2`,
      },
    ]);
    expect(buildEvmActionCenterRows(EMPTY_EVM_PORTFOLIO_SNAPSHOT, 31337, dict)).toEqual([]);
  });

  it("builds Solana rows, falls back to the active program, and drops unlinkable rows", () => {
    const rows = buildSolanaActionCenterRows(
      {
        pendingActions: [
          sol("order", MARKET_B, "TriggerTimeoutVoidOrder"),
          sol(null, MARKET_A, "ResolveBet"),
        ],
        claimablePayouts: [sol("core", MARKET_A, "ClaimBet")],
      },
      "localnet",
      PROGRAM,
      dict,
    );
    expect(rows.map((row) => [row.category, row.title, row.detail])).toEqual([
      ["claim", "CORE 93Zk…mDiw", dict.solana.coreDetail.claimAction],
      ["timeoutVoid", "ORDER 4Nd1…DB4T", dict.order.timeoutVoidAction],
    ]);
    expect(rows[0].query).toContain("family=solana");
    expect(rows[0].query).toContain(`program=${PROGRAM}`);
    expect(rows[0].query).toContain(`market=${MARKET_A}`);
    expect(
      buildSolanaActionCenterRows(
        { pendingActions: [sol("core", MARKET_A, "AcceptBet")], claimablePayouts: [] },
        "localnet",
        null,
        dict,
      ),
    ).toEqual([]);
  });
});

describe("shared in-flight portfolio loads", () => {
  it("lets a joining consumer reuse a pending load while a leader always starts fresh", async () => {
    const registry = new Map<string, Promise<number>>();
    let calls = 0;
    let release!: () => void;
    const slow = () =>
      new Promise<number>((resolve) => {
        calls += 1;
        const value = calls;
        release = () => resolve(value);
      });
    const lead = shareInflightLoad(registry, "k", "lead", slow);
    const join = shareInflightLoad(registry, "k", "join", slow);
    expect(join).toBe(lead);
    expect(calls).toBe(1);
    const freshLead = shareInflightLoad(registry, "k", "lead", slow);
    expect(freshLead).not.toBe(lead);
    expect(calls).toBe(2);
    release();
    expect(await freshLead).toBe(2);
    await Promise.resolve();
    expect(registry.has("k")).toBe(false);
    const afterSettle = shareInflightLoad(registry, "k", "join", async () => 42);
    expect(await afterSettle).toBe(42);
  });
});
