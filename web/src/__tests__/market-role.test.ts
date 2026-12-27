import { describe, expect, it } from "vitest";

import {
  deriveMarketRole,
  isAddressInList,
  type MarketRoleInput,
} from "../lib/market-role";

function baseInput(overrides: Partial<MarketRoleInput> = {}): MarketRoleInput {
  return {
    kind: "core",
    status: "open",
    connected: true,
    isMaker: false,
    isParticipant: false,
    entryOpen: true,
    canResolveNow: false,
    canTimeoutVoid: false,
    ...overrides,
  };
}

describe("deriveMarketRole", () => {
  it("identifies claimableWinner and claimableRefund on resolved markets", () => {
    const win = deriveMarketRole(
      baseInput({
        status: "resolved",
        claimablePayout: 200_000_000n,
        isVoidOutcome: false,
        alreadyClaimed: false,
        payoutDisplay: "200 USDC",
      }),
    );
    expect(win.role).toBe("claimableWinner");
    expect(win.jumpTarget).toBe("claim");
    expect(win.tone).toBe("yes");
    expect(win.payoutDisplay).toBe("200 USDC");

    const refund = deriveMarketRole(
      baseInput({
        status: "resolved",
        claimablePayout: 100_000_000n,
        isVoidOutcome: true,
        alreadyClaimed: false,
        payoutDisplay: "100 USDC",
      }),
    );
    expect(refund.role).toBe("claimableRefund");
    expect(refund.jumpTarget).toBe("claim");
    expect(refund.tone).toBe("warn");

    const alreadyClaimed = deriveMarketRole(
      baseInput({
        status: "resolved",
        claimablePayout: 200_000_000n,
        alreadyClaimed: true,
      }),
    );
    expect(alreadyClaimed.role).toBe("spectator");
    expect(alreadyClaimed.jumpTarget).toBeNull();
  });

  it("prioritizes timeoutVoidable over locked/resolvable states", () => {
    const res = deriveMarketRole(
      baseInput({
        status: "locked",
        entryOpen: false,
        canTimeoutVoid: true,
        isParticipant: true,
      }),
    );
    expect(res.role).toBe("timeoutVoidable");
    expect(res.jumpTarget).toBe("timeout");
    expect(res.tone).toBe("warn");
  });

  it("distinguishes witnessDue from generic resolvableNow when resolution window is open", () => {
    const witness = deriveMarketRole(
      baseInput({
        status: "locked",
        entryOpen: false,
        canResolveNow: true,
        isWitnessOrArbiter: true,
      }),
    );
    expect(witness.role).toBe("witnessDue");
    expect(witness.jumpTarget).toBe("resolve");

    const anyone = deriveMarketRole(
      baseInput({
        status: "locked",
        entryOpen: false,
        canResolveNow: true,
        isWitnessOrArbiter: false,
      }),
    );
    expect(anyone.role).toBe("resolvableNow");
    expect(anyone.jumpTarget).toBe("resolve");
  });

  it("classifies open market roles accurately across core, pool, and order", () => {
    expect(
      deriveMarketRole(
        baseInput({
          kind: "core",
          isMaker: true,
        }),
      ),
    ).toMatchObject({ role: "makerWaiting", jumpTarget: "share" });

    expect(
      deriveMarketRole(
        baseInput({
          kind: "order",
          isMaker: true,
        }),
      ),
    ).toMatchObject({ role: "makerWaiting", jumpTarget: "share" });

    // Pool creators can still stake in their own pool while open.
    expect(
      deriveMarketRole(
        baseInput({
          kind: "pool",
          isMaker: true,
        }),
      ),
    ).toMatchObject({ role: "openChallenger", jumpTarget: "slip" });

    expect(
      deriveMarketRole(
        baseInput({
          kind: "core",
          isDesignatedTaker: true,
          stakeDisplay: "100 USDC",
          payoutDisplay: "200 USDC",
        }),
      ),
    ).toMatchObject({
      role: "invitedTaker",
      jumpTarget: "slip",
      stakeDisplay: "100 USDC",
      payoutDisplay: "200 USDC",
    });

    expect(
      deriveMarketRole(
        baseInput({
          kind: "pool",
          isInvitedBettor: true,
        }),
      ),
    ).toMatchObject({ role: "invitedTaker", jumpTarget: "slip" });

    expect(
      deriveMarketRole(
        baseInput({
          kind: "core",
          isDesignatedToOther: true,
        }),
      ),
    ).toMatchObject({ role: "spectator", jumpTarget: null });

    expect(
      deriveMarketRole(
        baseInput({
          kind: "core",
          connected: false,
        }),
      ),
    ).toMatchObject({ role: "openChallenger", jumpTarget: "slip" });
  });

  it("identifies lockedParticipant vs spectator while awaiting expiry", () => {
    expect(
      deriveMarketRole(
        baseInput({
          status: "locked",
          entryOpen: false,
          isParticipant: true,
        }),
      ),
    ).toMatchObject({ role: "lockedParticipant", jumpTarget: null });

    expect(
      deriveMarketRole(
        baseInput({
          status: "locked",
          entryOpen: false,
          isMaker: false,
          isParticipant: false,
        }),
      ),
    ).toMatchObject({ role: "spectator", jumpTarget: null });

    expect(
      deriveMarketRole(
        baseInput({
          status: "cancelled",
          entryOpen: false,
          isMaker: true,
        }),
      ),
    ).toMatchObject({ role: "spectator", jumpTarget: null });
  });
});

describe("isAddressInList", () => {
  it("supports case-insensitive EVM matching and case-sensitive Solana matching", () => {
    const evm = "0xAbCd000000000000000000000000000000000001";
    expect(isAddressInList(evm.toLowerCase(), [evm], false)).toBe(true);
    expect(isAddressInList(evm.toLowerCase(), [evm], true)).toBe(false);

    const sol = "GRdYT7N5ASgeXRXv46huhD7ssjuTxBMQnfRxbYGrrEmC";
    expect(isAddressInList(sol, [sol], true)).toBe(true);
    expect(isAddressInList(sol.toLowerCase(), [sol], true)).toBe(false);
    expect(isAddressInList(null, [sol], true)).toBe(false);
    expect(isAddressInList(sol, [], true)).toBe(false);
  });
});
