/*
 * Action center: which portfolio rows need the connected account to act.
 * Family-agnostic and pure; the EVM and Solana snapshots both feed it.
 */

export type ActionCenterCategory = "claim" | "invite" | "vote" | "resolve" | "timeoutVoid";

/** Display and priority order: money first, then things others wait on. */
export const ACTION_CENTER_CATEGORIES: readonly ActionCenterCategory[] = [
  "claim",
  "invite",
  "vote",
  "resolve",
  "timeoutVoid",
];

/**
 * Companion (camelCase and PascalCase) and direct-RPC action names. Optional
 * moves (cancel, challenge, rent reclaim) are left out on purpose: the badge
 * counts only what someone is waiting on or what pays the account.
 */
const CATEGORY_BY_ACTION: Readonly<Record<string, ActionCenterCategory>> = {
  claim: "claim",
  Claim: "claim",
  ClaimBet: "claim",
  ClaimPool: "claim",
  ClaimOrder: "claim",
  claimBond: "claim",
  ClaimOptimisticBond: "claim",
  withdrawUnmatched: "claim",
  WithdrawUnmatchedOrder: "claim",
  acceptBet: "invite",
  AcceptBet: "invite",
  fillOrder: "invite",
  FillOrder: "invite",
  signWitnessVote: "vote",
  RecordWitnessVotes: "vote",
  arbitrateDispute: "vote",
  RecordArbitrateVotes: "vote",
  resolve: "resolve",
  ResolveBet: "resolve",
  ResolvePool: "resolve",
  ResolveOrder: "resolve",
  proposeOutcome: "resolve",
  ProposeOptimisticOutcome: "resolve",
  triggerTimeoutVoid: "timeoutVoid",
  TriggerTimeoutVoidBet: "timeoutVoid",
  TriggerTimeoutVoidPool: "timeoutVoid",
  TriggerTimeoutVoidOrder: "timeoutVoid",
  voidUnmatchedPool: "timeoutVoid",
  VoidUnmatchedPool: "timeoutVoid",
  voidUnmatchedOrder: "timeoutVoid",
  VoidUnmatchedOrder: "timeoutVoid",
};

export function classifyPortfolioAction(action: string): ActionCenterCategory | null {
  return Object.prototype.hasOwnProperty.call(CATEGORY_BY_ACTION, action)
    ? CATEGORY_BY_ACTION[action]
    : null;
}

export interface ActionCenterRow {
  readonly action: string;
}

export interface ActionCenterSnapshot<T extends ActionCenterRow> {
  readonly pendingActions: readonly T[];
  readonly claimablePayouts: readonly T[];
}

export interface ActionCenterEntry<T extends ActionCenterRow> {
  /** Stable per market and category. */
  readonly id: string;
  readonly category: ActionCenterCategory;
  readonly item: T;
}

/**
 * Turns a portfolio snapshot into the action list. A claimable payout without
 * an explicit action is a claim. One entry per market and category, so a claim
 * reported both as a pending action and as a payout counts once.
 */
export function deriveActionCenterEntries<T extends ActionCenterRow>(
  snapshot: ActionCenterSnapshot<T>,
  marketKey: (item: T) => string,
): ActionCenterEntry<T>[] {
  const byId = new Map<string, ActionCenterEntry<T>>();
  const add = (item: T, category: ActionCenterCategory | null) => {
    if (category === null) return;
    const id = `${category}:${marketKey(item)}`;
    if (!byId.has(id)) byId.set(id, { id, category, item });
  };
  for (const item of snapshot.claimablePayouts) {
    add(item, item.action ? classifyPortfolioAction(item.action) : "claim");
  }
  for (const item of snapshot.pendingActions) {
    add(item, classifyPortfolioAction(item.action));
  }
  const rank = (category: ActionCenterCategory) => ACTION_CENTER_CATEGORIES.indexOf(category);
  return Array.from(byId.values()).sort((a, b) => rank(a.category) - rank(b.category));
}

export function countActionCenterEntriesByCategory<T extends ActionCenterRow>(
  entries: readonly ActionCenterEntry<T>[],
): Record<ActionCenterCategory, number> {
  const counts: Record<ActionCenterCategory, number> = {
    claim: 0,
    invite: 0,
    vote: 0,
    resolve: 0,
    timeoutVoid: 0,
  };
  for (const entry of entries) counts[entry.category] += 1;
  return counts;
}
