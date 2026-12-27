/**
 * Detects "the user dismissed / rejected the request in their wallet" across
 * EVM (viem `UserRejectedRequestError`, EIP-1193 code 4001, ethers
 * `ACTION_REJECTED`) and Solana wallets (Phantom / Solflare / Wallet Standard
 * "User rejected the request" errors, code 4001).
 */

const MAX_DEPTH = 8;

const REJECTION_NAMES = new Set(["UserRejectedRequestError"]);

const REJECTION_MESSAGE_PATTERN =
  /\buser (?:rejected|denied|declined|cancell?ed|aborted)\b|\b(?:rejected|denied|cancell?ed|declined) by (?:the )?user\b|\buser rejected the request\b/i;

export function isUserRejectedError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): boolean => {
    if (value === null || value === undefined || depth > MAX_DEPTH) return false;
    if (typeof value === "string") return REJECTION_MESSAGE_PATTERN.test(value);
    if (typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);

    const record = value as Record<string, unknown>;
    if (record.code === 4001 || record.code === "4001" || record.code === "ACTION_REJECTED") {
      return true;
    }
    if (typeof record.name === "string" && REJECTION_NAMES.has(record.name)) return true;
    for (const key of ["shortMessage", "message", "details", "reason"] as const) {
      const text = record[key];
      if (typeof text === "string" && REJECTION_MESSAGE_PATTERN.test(text)) return true;
    }
    for (const key of ["cause", "error", "originalError", "data", "info"] as const) {
      const next = record[key];
      if (next && typeof next === "object" && visit(next, depth + 1)) return true;
    }
    return false;
  };
  return visit(error, 0);
}
