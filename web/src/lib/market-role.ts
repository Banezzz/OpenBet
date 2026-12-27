export type MarketViewerRole =
  | "claimableWinner"
  | "claimableRefund"
  | "witnessDue"
  | "invitedTaker"
  | "openChallenger"
  | "makerWaiting"
  | "lockedParticipant"
  | "resolvableNow"
  | "timeoutVoidable"
  | "spectator";

export type MarketRoleJumpTarget =
  | "slip"
  | "claim"
  | "resolve"
  | "share"
  | "timeout"
  | null;

export type MarketRoleTone = "yes" | "warn" | "accent" | "neutral";

export interface MarketRoleInput {
  kind: "core" | "pool" | "order";
  /** Normalized market status across EVM and Solana detail views. */
  status: "open" | "locked" | "resolved" | "cancelled";
  /** Whether the viewer currently has a wallet connected. */
  connected: boolean;
  /** Viewer is the market creator / maker. */
  isMaker: boolean;
  /** Viewer already holds a taker / bettor / filler stake in this market. */
  isParticipant: boolean;
  /** Core only: viewer matches the on-chain designated taker address. */
  isDesignatedTaker?: boolean;
  /** Core only: a different designated taker is set, blocking other wallets from accepting. */
  isDesignatedToOther?: boolean;
  /** Pool / Order: viewer was invited (valid invite or invite URL targeting them) on a gated market. */
  isInvitedBettor?: boolean;
  /** Viewer is an authorized witness or arbiter for this market's resolver. */
  isWitnessOrArbiter?: boolean;
  /** Market resolved as VOID (refund) rather than a winning side. */
  isVoidOutcome?: boolean;
  /** Viewer has already claimed their payout. */
  alreadyClaimed?: boolean;
  /** Claimable payout in base units for the connected viewer (null if unknown). */
  claimablePayout?: bigint | null;
  /** Accepting / staking / filling is currently open (before deadline / close time, and capacity remains). */
  entryOpen: boolean;
  /** Resolution window is currently open (proof / votes / proposal can be submitted now). */
  canResolveNow: boolean;
  /** Resolve deadline has passed and timeout void can be triggered now. */
  canTimeoutVoid: boolean;
  /** Optional formatted stake string (e.g. "100 USDC") for contextual copy. */
  stakeDisplay?: string | null;
  /** Optional formatted total payout / claimable amount string (e.g. "200 USDC"). */
  payoutDisplay?: string | null;
}

export interface MarketRoleResult {
  role: MarketViewerRole;
  jumpTarget: MarketRoleJumpTarget;
  tone: MarketRoleTone;
  stakeDisplay: string | null;
  payoutDisplay: string | null;
}

/**
 * Pure check for whether `connected` belongs to a witness or arbiter list.
 * EVM addresses match case-insensitively; Solana Base58 pubkeys match exactly.
 */
export function isAddressInList(
  connected: string | null | undefined,
  addresses: readonly string[] | null | undefined,
  caseSensitive = false,
): boolean {
  if (!connected || !addresses || addresses.length === 0) return false;
  if (caseSensitive) {
    return addresses.includes(connected);
  }
  const needle = connected.toLowerCase();
  return addresses.some((entry) => entry.toLowerCase() === needle);
}

/**
 * Derive the current viewer's exact role and primary next action for EVM and
 * Solana Core, Pool, and Order markets.
 */
export function deriveMarketRole(input: MarketRoleInput): MarketRoleResult {
  const stakeDisplay = input.stakeDisplay?.trim() || null;
  const payoutDisplay = input.payoutDisplay?.trim() || null;

  if (input.status === "resolved") {
    if (
      input.connected &&
      !input.alreadyClaimed &&
      input.claimablePayout !== null &&
      input.claimablePayout !== undefined &&
      input.claimablePayout > 0n
    ) {
      return {
        role: input.isVoidOutcome ? "claimableRefund" : "claimableWinner",
        jumpTarget: "claim",
        tone: input.isVoidOutcome ? "warn" : "yes",
        stakeDisplay,
        payoutDisplay,
      };
    }
    return {
      role: "spectator",
      jumpTarget: null,
      tone: "neutral",
      stakeDisplay,
      payoutDisplay,
    };
  }

  if (input.status === "cancelled") {
    return {
      role: "spectator",
      jumpTarget: null,
      tone: "neutral",
      stakeDisplay,
      payoutDisplay,
    };
  }

  if (input.canTimeoutVoid) {
    return {
      role: "timeoutVoidable",
      jumpTarget: "timeout",
      tone: "warn",
      stakeDisplay,
      payoutDisplay,
    };
  }

  if (input.canResolveNow) {
    if (input.connected && input.isWitnessOrArbiter) {
      return {
        role: "witnessDue",
        jumpTarget: "resolve",
        tone: "accent",
        stakeDisplay,
        payoutDisplay,
      };
    }
    return {
      role: "resolvableNow",
      jumpTarget: "resolve",
      tone: "accent",
      stakeDisplay,
      payoutDisplay,
    };
  }

  if (input.status === "open" && input.entryOpen) {
    if (input.connected && input.isMaker && input.kind !== "pool") {
      return {
        role: "makerWaiting",
        jumpTarget: "share",
        tone: "neutral",
        stakeDisplay,
        payoutDisplay,
      };
    }

    if (input.connected && (input.isDesignatedTaker || input.isInvitedBettor)) {
      return {
        role: "invitedTaker",
        jumpTarget: "slip",
        tone: "accent",
        stakeDisplay,
        payoutDisplay,
      };
    }

    if (input.isDesignatedToOther) {
      return {
        role: "spectator",
        jumpTarget: null,
        tone: "neutral",
        stakeDisplay,
        payoutDisplay,
      };
    }

    return {
      role: "openChallenger",
      jumpTarget: "slip",
      tone: "yes",
      stakeDisplay,
      payoutDisplay,
    };
  }

  // Market is locked or entry window has closed while waiting for expiry/resolution.
  if (input.connected && (input.isMaker || input.isParticipant)) {
    return {
      role: "lockedParticipant",
      jumpTarget: null,
      tone: "neutral",
      stakeDisplay,
      payoutDisplay,
    };
  }

  return {
    role: "spectator",
    jumpTarget: null,
    tone: "neutral",
    stakeDisplay,
    payoutDisplay,
  };
}
