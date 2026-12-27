import type { TranslationDictionary } from "../../i18n";

/*
 * Localized labels for portfolio duty rows. Pure functions so the portfolio
 * dashboards and the header action center describe a row the same way.
 */

interface EvmActionRow {
  readonly kind: "core" | "pool" | "order";
  readonly action: string;
}

interface SolanaActionRow {
  readonly kind: "core" | "pool" | "order" | null;
  readonly action: string;
  readonly accountType: string;
}

export function evmPortfolioActionLabel(item: EvmActionRow, dict: TranslationDictionary): string {
  const action = item.action;
  if (!action) return "";
  if (
    action === "triggerTimeoutVoid" ||
    action === "TriggerTimeoutVoidBet" ||
    action === "TriggerTimeoutVoidPool"
  ) {
    return item.kind === "core"
      ? dict.core.timeoutVoid.action
      : item.kind === "pool"
        ? dict.pool.timeoutVoid.action
        : dict.order.timeoutVoidAction;
  }
  if (action === "voidUnmatchedPool" || action === "VoidUnmatchedPool") {
    return dict.pool.voidUnmatched.action;
  }
  if (action === "voidUnmatchedOrder" || action === "VoidUnmatchedOrder") {
    return dict.order.voidUnmatchedAction;
  }
  if (action === "withdrawUnmatched") {
    return dict.order.withdrawUnmatchedAction;
  }
  if (action === "cancelOrder") {
    return dict.order.cancelAction;
  }
  if (action === "resolve" || action === "ResolveBet" || action === "ResolvePool") {
    return item.kind === "core"
      ? dict.core.resolve.action
      : item.kind === "pool"
        ? dict.pool.resolve.action
        : dict.order.resolveAction;
  }
  if (action === "acceptBet" || action === "AcceptBet") {
    return dict.core.accept.action;
  }
  if (action === "claimBond") return dict.resolvers.optimisticBond.claimBondAction;
  if (
    action === "claim" ||
    action === "Claim" ||
    action === "ClaimBet" ||
    action === "ClaimPool"
  ) {
    return item.kind === "core"
      ? dict.core.claim.action
      : item.kind === "pool"
        ? dict.pool.claim.action
        : dict.order.claimAction;
  }
  return action;
}

/** Companion reports main markets as `bet` / `pool` / `order`. */
export function normalizeSolanaAccountType(accountType: string): string {
  if (accountType === "bet") return "bet_main";
  if (accountType === "pool") return "pool_main";
  if (accountType === "order") return "order_main";
  return accountType;
}

export function solanaAccountTypeLabel(rawAccountType: string, dict: TranslationDictionary): string {
  const accountType = normalizeSolanaAccountType(rawAccountType);
  if (accountType === "bet_main") return dict.rentReclaim.closeBet;
  if (accountType === "pool_main") return dict.rentReclaim.closePool;
  if (accountType === "order_main") return dict.rentReclaim.closeOrder;
  if (accountType === "order_fill") return dict.rentReclaim.closeOrderFill;
  if (accountType === "pool_position") return dict.solana.poolDetail.closePositionAction;
  if (accountType === "vote_tally") return dict.solana.witness.closeTallyAction;
  if (accountType === "optimistic_state") {
    return dict.rentReclaim.closeOptimisticState;
  }
  if (accountType === "optimistic_tally") return dict.solana.rent.closeTallyAction;
  return accountType;
}

export function solanaPortfolioActionLabel(
  item: SolanaActionRow,
  dict: TranslationDictionary,
): string {
  const action = item.action;
  if (!action) {
    return item.accountType ? solanaAccountTypeLabel(item.accountType, dict) : "";
  }
  if (action === "TriggerTimeoutVoidBet" || action === "triggerTimeoutVoid") {
    return item.kind === "pool"
      ? dict.solana.poolDetail.timeoutVoidAction
      : dict.solana.coreDetail.timeoutVoidAction;
  }
  if (action === "TriggerTimeoutVoidPool") return dict.solana.poolDetail.timeoutVoidAction;
  if (action === "TriggerTimeoutVoidOrder") return dict.order.timeoutVoidAction;
  if (action === "VoidUnmatchedPool" || action === "voidUnmatchedPool") {
    return dict.solana.poolDetail.voidUnmatchedAction;
  }
  if (action === "VoidUnmatchedOrder") return dict.order.voidUnmatchedAction;
  if (action === "CancelOrder") return dict.order.cancelAction;
  if (action === "WithdrawUnmatchedOrder") {
    return dict.order.withdrawUnmatchedAction;
  }
  if (action === "FillOrder" || action === "fillOrder") {
    return dict.order.fillAction;
  }
  if (action === "ResolveBet") return dict.solana.coreDetail.resolveTitle;
  if (action === "ResolvePool" || action === "resolve") {
    return item.kind === "pool"
      ? dict.solana.poolDetail.resolveTitle
      : dict.solana.coreDetail.resolveTitle;
  }
  if (action === "ResolveOrder") return dict.order.resolveTitle;
  if (action === "ClaimBet" || action === "ClaimPool" || action === "claim") {
    return item.kind === "pool"
      ? dict.solana.poolDetail.claimAction
      : dict.solana.coreDetail.claimAction;
  }
  if (action === "ClaimOrder") return dict.order.claimAction;
  if (action === "AcceptBet" || action === "acceptBet") {
    return dict.solana.coreDetail.acceptAction;
  }
  if (action === "ClaimOptimisticBond" || action === "claimBond") {
    return dict.resolvers.optimisticBond.claimBondAction;
  }
  if (action === "closeAccount") return solanaAccountTypeLabel(item.accountType, dict);
  return action;
}
