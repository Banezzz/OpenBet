import { describe, expect, it } from "vitest";

import { getDictionary } from "../i18n";
import {
  buildFundingTxSteps,
  formatShortfallReason,
} from "../components/shared/TxStepProgress";

const dict = getDictionary("en");

describe("buildFundingTxSteps", () => {
  it("returns 2-step approve -> confirm for EVM ERC-20 when allowance is insufficient without router", () => {
    const steps = buildFundingTxSteps({
      family: "evm",
      confirmActionLabel: "Accept bet",
      tokenSymbol: "USDC",
      requiredAmount: 100_000_000n,
      currentAllowance: 0n,
      useNativeWrap: false,
      nativeRouterVerified: false,
      dict,
    });
    expect(steps).toHaveLength(2);
    expect(steps[0].label).toContain("Approve USDC");
    expect(steps[1].label).toBe("Accept bet");
  });

  it("returns 2-step permit -> confirm for EVM ERC-20 when native router is verified and allowance is low", () => {
    const steps = buildFundingTxSteps({
      family: "evm",
      confirmActionLabel: "Place bet",
      tokenSymbol: "USDC",
      requiredAmount: 50_000_000n,
      currentAllowance: 10_000_000n,
      useNativeWrap: false,
      nativeRouterVerified: true,
      dict,
    });
    expect(steps).toHaveLength(2);
    expect(steps[0].label).toContain("Sign USDC permit");
    expect(steps[1].label).toBe("Place bet");
  });

  it("returns empty list when EVM allowance already covers required amount or native router handles ETH in 1 tx", () => {
    expect(
      buildFundingTxSteps({
        family: "evm",
        confirmActionLabel: "Accept bet",
        tokenSymbol: "USDC",
        requiredAmount: 100_000_000n,
        currentAllowance: 100_000_000n,
        useNativeWrap: false,
        dict,
      }),
    ).toEqual([]);

    expect(
      buildFundingTxSteps({
        family: "evm",
        confirmActionLabel: "Accept bet",
        tokenSymbol: "WETH9",
        requiredAmount: 1_000_000_000_000_000_000n,
        currentAllowance: 0n,
        currentWrappedBalance: 0n,
        useNativeWrap: true,
        nativeRouterVerified: true,
        dict,
      }),
    ).toEqual([]);
  });

  it("returns 2-step wrap -> confirm for EVM WETH9 without router and Solana wSOL wrap", () => {
    const evmWrap = buildFundingTxSteps({
      family: "evm",
      confirmActionLabel: "Accept bet",
      tokenSymbol: "WETH9",
      requiredAmount: 1_000_000_000_000_000_000n,
      currentAllowance: 0n,
      currentWrappedBalance: 0n,
      useNativeWrap: true,
      nativeRouterVerified: false,
      dict,
    });
    expect(evmWrap).toHaveLength(2);
    expect(evmWrap[0].label).toContain("Wrap native ETH");

    const solWrap = buildFundingTxSteps({
      family: "solana",
      confirmActionLabel: "Accept bet",
      tokenSymbol: "SOL",
      requiredAmount: 400_000_000n,
      useNativeWrap: true,
      dict,
    });
    expect(solWrap).toHaveLength(2);
    expect(solWrap[0].label).toContain("Wrap native SOL");
    expect(solWrap[1].label).toBe("Accept bet");

    expect(
      buildFundingTxSteps({
        family: "solana",
        confirmActionLabel: "Accept bet",
        tokenSymbol: "USDC",
        requiredAmount: 10_000_000n,
        useNativeWrap: false,
        dict,
      }),
    ).toEqual([]);
  });
});

describe("formatShortfallReason", () => {
  it("formats the exact missing balance amount", () => {
    const msg = formatShortfallReason({
      balance: 25_000_000n,
      needed: 100_000_000n,
      decimals: 6,
      symbol: "USDC",
      dict,
    });
    expect(msg).toContain("75 USDC");
  });
});
