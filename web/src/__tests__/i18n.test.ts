import { describe, expect, it } from "vitest";

import { ChainlinkPriceResolverABI } from "../abi/ChainlinkPriceResolver";
import { IERC20ErrorsABI } from "../abi/IERC20Errors";
import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetNativeRouterABI } from "../abi/OpenBetNativeRouter";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { OpenBetPoolABI } from "../abi/OpenBetPool";
import { OptimisticBondResolverABI } from "../abi/OptimisticBondResolver";
import { SocialMultisigResolverABI } from "../abi/SocialMultisigResolver";
import {
  LOCALES,
  dictionaries,
  formatTemplate,
  getDictionary,
  normalizeLocale,
  type Locale,
  type TranslationDictionary,
} from "../i18n";
import { en } from "../i18n/en";
import { ja } from "../i18n/ja";
import { ko } from "../i18n/ko";
import { zhCN } from "../i18n/zh-CN";
import { zhTW } from "../i18n/zh-TW";
import { OPENBET_SOLANA_ERROR_NAMES, decodeSolanaOpenBetError } from "../solana/index";
import { decodeSolanaOpenBetError as decodeSolanaErrorDirect } from "../solana/errors";

function collectLeaves(value: unknown, prefix = ""): Map<string, string> {
  const leaves = new Map<string, string>();
  if (typeof value === "string") {
    leaves.set(prefix, value);
    return leaves;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected string or object at ${prefix || "<root>"}`);
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    for (const [leafPath, leafValue] of collectLeaves(child, path)) {
      leaves.set(leafPath, leafValue);
    }
  }
  return leaves;
}

function placeholders(template: string): string[] {
  return Array.from(template.matchAll(/\{([A-Za-z0-9_]+)\}/g), (match) => match[1]).sort();
}

const ALL_DICTIONARIES: Array<[Locale, TranslationDictionary]> = [
  ["zh-CN", zhCN],
  ["zh-TW", zhTW],
  ["en", en],
  ["ja", ja],
  ["ko", ko],
];

describe("i18n dictionaries", () => {
  it("exposes all five locales with native labels", () => {
    expect(LOCALES).toEqual([
      { code: "zh-CN", nativeLabel: "简体中文" },
      { code: "zh-TW", nativeLabel: "繁體中文" },
      { code: "en", nativeLabel: "English" },
      { code: "ja", nativeLabel: "日本語" },
      { code: "ko", nativeLabel: "한국어" },
    ]);
    for (const locale of LOCALES) {
      expect(getDictionary(locale.code).meta.localeName).toBe(locale.nativeLabel);
      expect(dictionaries[locale.code]).toBe(getDictionary(locale.code));
    }
  });

  it("keeps identical deep key trees across all five languages", () => {
    const reference = collectLeaves(en);
    const referenceKeys = Array.from(reference.keys()).sort();

    for (const [locale, dict] of ALL_DICTIONARIES) {
      const leaves = collectLeaves(dict);
      expect(Array.from(leaves.keys()).sort(), `key tree mismatch for ${locale}`).toEqual(referenceKeys);
    }
  });

  it("contains no empty strings and preserves placeholder parity", () => {
    const reference = collectLeaves(en);
    for (const [locale, dict] of ALL_DICTIONARIES) {
      const leaves = collectLeaves(dict);
      for (const [path, value] of leaves) {
        expect(value.trim().length, `${locale}:${path} must not be empty`).toBeGreaterThan(0);
        expect(
          placeholders(value),
          `${locale}:${path} placeholders differ from English`,
        ).toEqual(placeholders(reference.get(path) ?? ""));
      }
    }
  });

  it("localizes every custom error declared in the contract ABIs", () => {
    const abis = [
      OpenBetCoreABI,
      OpenBetPoolABI,
      OpenBetOrderABI,
      OpenBetNativeRouterABI,
      SocialMultisigResolverABI,
      ChainlinkPriceResolverABI,
      OptimisticBondResolverABI,
      IERC20ErrorsABI,
    ];
    const errorNames = new Set<string>();
    for (const abi of abis) {
      for (const item of abi) {
        if (item.type === "error") errorNames.add(item.name);
      }
    }
    for (const [locale, dict] of ALL_DICTIONARIES) {
      const errors = dict.errors as unknown as Record<string, string>;
      for (const name of errorNames) {
        expect(typeof errors[name], `${locale} missing error translation for ${name}`).toBe("string");
        expect(errors[name].trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("localizes every OpenBetSolanaError variant across all five languages", () => {
    expect(OPENBET_SOLANA_ERROR_NAMES).toHaveLength(54);
    for (const [locale, dict] of ALL_DICTIONARIES) {
      for (const name of OPENBET_SOLANA_ERROR_NAMES) {
        const message = dict.errors.solana[name];
        expect(typeof message, `${locale} missing Solana error translation for ${name}`).toBe("string");
        expect(message.trim().length, `${locale}:solana.${name} must not be empty`).toBeGreaterThan(0);
      }
    }
  });

  it("localizes v1.2 order/router errors and Solana codes 47..53 across all five languages", () => {
    const v12Errors = [
      "InvalidFillLimits",
      "FillingClosed",
      "FillingNotClosed",
      "OrderCapacityExceeded",
      "BelowMinFill",
      "FillTooSmall",
      "OrderAlreadyFilled",
      "OrderNotUnmatched",
      "OrderNotPartiallyFilled",
      "OrderUnmatched",
      "InvalidMarketStatus",
      "RouterMismatch",
      "InvalidPermitAmount",
      "InvalidMsgValue",
      "DirectEthTransferForbidden",
      "EthTransferFailed",
    ] as const;
    const solanaErrors = [
      "MarketPayoutsUnclaimed",
      "InvalidFillLimits",
      "OrderCapacityExceeded",
      "BelowMinFill",
      "FillTooSmall",
      "OrderAlreadyFilled",
      "OrderUnmatched",
    ] as const;
    for (const [locale, dict] of ALL_DICTIONARIES) {
      for (const name of v12Errors) {
        expect(dict.errors[name].trim().length, `${locale}:errors.${name}`).toBeGreaterThan(0);
      }
      for (const name of solanaErrors) {
        expect(dict.errors.solana[name].trim().length, `${locale}:errors.solana.${name}`).toBeGreaterThan(0);
      }
    }
  });

  it("exposes v1.2 order, router, rent, live sync, challenge, share, and mobile wallet sections in all locales", () => {
    for (const [locale, dict] of ALL_DICTIONARIES) {
      expect(dict.nav.orderDesk.trim().length, `${locale}:nav.orderDesk`).toBeGreaterThan(0);
      for (const key of ["NONE", "OPEN", "CANCELLED", "RESOLVED"] as const) {
        expect(dict.order.status[key].trim().length, `${locale}:order.status.${key}`).toBeGreaterThan(0);
      }
      for (const key of [
        "totalMakerStake",
        "totalTakerStake",
        "minFillAmount",
        "maxFillPerUser",
        "fillCloseTime",
        "filledProgress",
        "matchedMakerStake",
        "unmatchedMakerStake",
        "impliedOdds",
        "fillAction",
        "cancelAction",
        "voidUnmatchedAction",
        "withdrawUnmatchedAction",
        "claimAction",
        "inviteTitle",
        "zeroDustNote",
      ] as const) {
        expect(dict.order[key].trim().length, `${locale}:order.${key}`).toBeGreaterThan(0);
      }
      expect(dict.liveSync.live.trim().length).toBeGreaterThan(0);
      expect(dict.liveSync.reconnecting.trim().length).toBeGreaterThan(0);
      expect(dict.liveSync.polling.trim().length).toBeGreaterThan(0);
      expect(dict.rentReclaim.tombstonedBadge).toContain("OBCLOSED");
      expect(dict.rentReclaim.closeBet.trim().length).toBeGreaterThan(0);
      expect(dict.rentReclaim.closePool.trim().length).toBeGreaterThan(0);
      expect(dict.rentReclaim.closeOrder.trim().length).toBeGreaterThan(0);
      expect(dict.rentReclaim.closeOrderFill.trim().length).toBeGreaterThan(0);
      expect(dict.rentReclaim.closeOptimisticState.trim().length).toBeGreaterThan(0);
      expect(dict.challengeAlert.optimisticDescription).toContain("{remaining}");
      expect(dict.challengeAlert.touchDescription).toContain("{remaining}");
      expect(dict.socialShare.privacyNote.trim().length).toBeGreaterThan(0);
      expect(dict.mobileWallets.openInMetaMask.trim().length).toBeGreaterThan(0);
      expect(dict.mobileWallets.openInPhantom.trim().length).toBeGreaterThan(0);
      expect(dict.nativeRouter.permitFallbackNote.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("decodeSolanaOpenBetError", () => {
  const dict = en;

  it("decodes JSON-RPC InstructionError Custom payloads", () => {
    const error = {
      data: { err: { InstructionError: [0, { Custom: 29 }] } },
    };
    expect(decodeSolanaOpenBetError(error, dict)).toBe(dict.errors.solana.InsufficientSignatures);
  });

  it("decodes custom program error hex logs", () => {
    const message = "Transaction simulation failed: Error processing Instruction 1: custom program error: 0x1d";
    expect(decodeSolanaErrorDirect(new Error(message), dict)).toBe(
      dict.errors.solana.InsufficientSignatures,
    );
    expect(decodeSolanaOpenBetError(message, dict)).toBe(
      dict.errors.solana.InsufficientSignatures,
    );
  });

  it("decodes InstructionError payloads inside SolanaTransactionError messages", () => {
    const error = new Error(
      'Solana transaction abc failed: {"InstructionError":[0,{"Custom":14}]}',
    );
    expect(decodeSolanaOpenBetError(error, dict)).toBe(dict.errors.solana.CasStakeMismatch);
  });

  it("decodes nested cause chains and falls back for unknown errors", () => {
    const nested = new Error("outer", {
      cause: new Error("Program failed: custom program error: 0x23"),
    });
    expect(decodeSolanaOpenBetError(nested, dict)).toBe(dict.errors.solana.InvalidPythAccount);

    expect(decodeSolanaOpenBetError(new Error("boom"), dict)).toBe(
      formatTemplate(dict.errors.UnknownErrorWithDetail, { message: "boom" }),
    );
    expect(decodeSolanaOpenBetError(null, dict)).toBe(dict.errors.UnknownError);
  });
});

describe("normalizeLocale", () => {
  it.each([
    ["zh-TW", "zh-TW"],
    ["zh-HK", "zh-TW"],
    ["zh-MO", "zh-TW"],
    ["zh-Hant", "zh-TW"],
    ["zh-Hant-TW", "zh-TW"],
    ["zh-Hant-HK", "zh-TW"],
    ["zh_TW", "zh-TW"],
    [" zh-hk ", "zh-TW"],
    ["zh-CN", "zh-CN"],
    ["zh", "zh-CN"],
    ["zh-Hans", "zh-CN"],
    ["zh-SG", "zh-CN"],
    ["ja", "ja"],
    ["ja-JP", "ja"],
    ["ko", "ko"],
    ["ko-KR", "ko"],
    ["en", "en"],
    ["en-US", "en"],
    ["fr-FR", "en"],
    ["de-DE", "en"],
    ["", "en"],
    ["   ", "en"],
    [null, "en"],
    [undefined, "en"],
  ] as const)("maps %s to %s", (input, expected) => {
    expect(normalizeLocale(input)).toBe(expected);
  });

  it("returns a usable dictionary for any input", () => {
    expect(getDictionary("zh-HK").meta.localeName).toBe("繁體中文");
    expect(getDictionary("ja-JP").meta.localeName).toBe("日本語");
    expect(getDictionary("fr-FR").meta.localeName).toBe("English");
    expect(getDictionary(undefined).meta.localeName).toBe("English");
  });
});

describe("formatTemplate", () => {
  it("interpolates string, number, and bigint values", () => {
    expect(
      formatTemplate("Round #{roundId}: {answer} at {updatedAt}", {
        roundId: 42n,
        answer: 123,
        updatedAt: "now",
      }),
    ).toBe("Round #42: 123 at now");
  });

  it("leaves unknown placeholders untouched and supports repeated placeholders", () => {
    expect(formatTemplate("{a}-{a}-{missing}", { a: "x" })).toBe("x-x-{missing}");
    expect(formatTemplate("no placeholders", { a: 1 })).toBe("no placeholders");
  });
});
