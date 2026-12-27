import { describe, expect, it } from "vitest";

import {
  classifyAccountCode,
  isSmartWalletConnector,
} from "../components/shared/SmartWalletDeploymentAlert";
import { COINBASE_WALLET_CONNECTOR_ID, buildWagmiConnectors } from "../components/Providers";

describe("smart wallet deployment check", () => {
  it("treats empty eth_getCode results as an undeployed account", () => {
    expect(classifyAccountCode(undefined)).toBe("undeployed");
    expect(classifyAccountCode(null)).toBe("undeployed");
    expect(classifyAccountCode("0x")).toBe("undeployed");
    expect(classifyAccountCode("0x00")).toBe("undeployed");
    expect(classifyAccountCode("0x6080604052")).toBe("deployed");
    // EIP-7702 delegation designators are code too.
    expect(classifyAccountCode(`0xef0100${"11".repeat(20)}`)).toBe("deployed");
  });

  it("only flags connectors that can serve counterfactual smart accounts", () => {
    expect(isSmartWalletConnector({ type: "coinbaseWallet", id: COINBASE_WALLET_CONNECTOR_ID })).toBe(true);
    expect(isSmartWalletConnector({ type: "injected", id: "injected" })).toBe(false);
    expect(isSmartWalletConnector({ type: "walletConnect" })).toBe(false);
    expect(isSmartWalletConnector(undefined)).toBe(false);
  });

  it("exposes the Coinbase connector under the id the header hint matches", () => {
    const ids = buildWagmiConnectors({}).map(
      (factory) => (factory as unknown as (config: never) => { id: string })({} as never).id,
    );
    expect(ids).toContain(COINBASE_WALLET_CONNECTOR_ID);
  });
});
