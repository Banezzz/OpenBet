import { describe, expect, it } from "vitest";
import { BaseError, UserRejectedRequestError } from "viem";

import { en } from "../i18n/en";
import { ja } from "../i18n/ja";
import { decodeOpenBetError } from "../lib/errors";
import { isUserRejectedError } from "../lib/wallet-rejection";
import { decodeSolanaOpenBetError } from "../solana/errors";

describe("wallet rejection detection", () => {
  it("recognises viem, EIP-1193 and ethers rejections", () => {
    const viemRejection = new BaseError("Contract write failed", {
      cause: new UserRejectedRequestError(new Error("MetaMask Tx Signature: User denied transaction signature.")),
    });
    expect(isUserRejectedError(viemRejection)).toBe(true);
    expect(isUserRejectedError({ code: 4001, message: "Request rejected" })).toBe(true);
    expect(isUserRejectedError({ error: { code: 4001 } })).toBe(true);
    expect(isUserRejectedError({ code: "ACTION_REJECTED", message: "user rejected action" })).toBe(true);
  });

  it("recognises Solana wallet rejections", () => {
    expect(isUserRejectedError(new Error("User rejected the request."))).toBe(true);
    expect(
      isUserRejectedError({ name: "WalletSignTransactionError", message: "User rejected the request" }),
    ).toBe(true);
    expect(isUserRejectedError(new Error("Transaction cancelled by user"))).toBe(true);
    expect(isUserRejectedError("User declined to sign")).toBe(true);
  });

  it("does not misclassify reverts or transport failures", () => {
    expect(isUserRejectedError(new Error("Transaction reverted"))).toBe(false);
    expect(isUserRejectedError({ code: -32000, message: "insufficient funds for gas" })).toBe(false);
    expect(isUserRejectedError(new Error("custom program error: 0x3"))).toBe(false);
    expect(isUserRejectedError(null)).toBe(false);
  });
});

describe("localized rejection messages", () => {
  it("maps EVM rejections to the short localized message", () => {
    const err = new BaseError("Contract write failed", {
      cause: new UserRejectedRequestError(new Error("User rejected the request.")),
    });
    expect(decodeOpenBetError(err, "core", en)).toBe(en.txToast.userRejected);
    expect(decodeOpenBetError({ code: 4001 }, "pool", ja)).toBe(ja.txToast.userRejected);
  });

  it("maps Solana wallet rejections to the short localized message", () => {
    expect(decodeSolanaOpenBetError(new Error("User rejected the request."), en)).toBe(
      en.txToast.userRejected,
    );
    expect(decodeSolanaOpenBetError({ code: 4001, message: "User rejected" }, ja)).toBe(
      ja.txToast.userRejected,
    );
  });

  it("still decodes non-rejection failures as before", () => {
    expect(decodeOpenBetError(new Error("boom"), "core", en)).toBe(
      en.errors.UnknownErrorWithDetail.replace("{message}", "boom"),
    );
  });
});
