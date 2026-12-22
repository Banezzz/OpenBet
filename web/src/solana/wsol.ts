/**
 * Native SOL (`wSOL`) atomic wrap/unwrap builders and transaction planners.
 *
 * Wrapping native SOL is a three-instruction sequence:
 *   1. `CreateAssociatedTokenAccountIdempotent` for the owner's wSOL ATA,
 *   2. `SystemProgram::Transfer` of the lamports deficit into that ATA,
 *   3. Classic SPL Token `SyncNative` (tag 17) to credit the wrapped balance.
 *
 * Unwrapping appends Classic SPL Token `CloseAccount` (tag 9) after the main
 * claim/cancel instruction, returning the rented lamports plus any remaining
 * wrapped balance to the claimant.
 */

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ED25519_PROGRAM_ID,
  parseSolanaPubkey,
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
} from "./base58";
import { concatBytes, encodeU32LE, encodeU64LE } from "./bytes";
import { deriveAssociatedTokenAddress } from "./pda";
import {
  compileLegacyTransactionMessage,
  solanaAccount,
  SolanaCodecError,
  type SolanaInstruction,
} from "./tx";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const WSOL_DECIMALS = 9;
export const SYSTEM_ACCOUNT_RENT_EXEMPT_MINIMUM = 890_880n;
export const TOKEN_ACCOUNT_RENT_ESTIMATE = 2_039_280n;

const MAX_U64 = (1n << 64n) - 1n;

function requirePubkey(value: string | null | undefined, label: string): string {
  const parsed = parseSolanaPubkey(value, { allowDefault: true });
  if (parsed === null) {
    throw new SolanaCodecError(`${label} is not a valid 32-byte Base58 public key: ${String(value)}`);
  }
  return parsed;
}

function requireU64(value: bigint, label: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > MAX_U64) {
    throw new SolanaCodecError(`${label} must be a u64 bigint, got: ${String(value)}`);
  }
  return value;
}

/** True when `mint` is the canonical native SOL SPL Token mint. */
export function isNativeSolMint(mint: string | null | undefined): boolean {
  return typeof mint === "string" && mint.trim() === WSOL_MINT;
}

export function buildCreateAssociatedTokenAccountIdempotentInstruction(params: {
  payer: string;
  owner: string;
  mint: string;
  ata?: string;
}): SolanaInstruction {
  const payer = requirePubkey(params.payer, "payer");
  const owner = requirePubkey(params.owner, "owner");
  const mint = requirePubkey(params.mint, "mint");
  const ata =
    params.ata === undefined
      ? deriveAssociatedTokenAddress(owner, mint)
      : requirePubkey(params.ata, "ata");
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      solanaAccount(payer, { isSigner: true, isWritable: true }),
      solanaAccount(ata, { isWritable: true }),
      solanaAccount(owner),
      solanaAccount(mint),
      solanaAccount(SYS_PROGRAM_ID),
      solanaAccount(SPL_TOKEN_PROGRAM_ID),
    ],
    data: new Uint8Array([1]),
  };
}

export function buildSystemTransferInstruction(params: {
  from: string;
  to: string;
  lamports: bigint;
}): SolanaInstruction {
  const lamports = requireU64(params.lamports, "lamports");
  return {
    programId: SYS_PROGRAM_ID,
    keys: [
      solanaAccount(params.from, { isSigner: true, isWritable: true }),
      solanaAccount(params.to, { isWritable: true }),
    ],
    data: concatBytes([encodeU32LE(2), encodeU64LE(lamports)]),
  };
}

export function buildSplSyncNativeInstruction(tokenAccount: string): SolanaInstruction {
  return {
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [solanaAccount(tokenAccount, { isWritable: true })],
    data: new Uint8Array([17]),
  };
}

export function buildSplCloseAccountInstruction(params: {
  account: string;
  destination: string;
  authority: string;
}): SolanaInstruction {
  return {
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      solanaAccount(params.account, { isWritable: true }),
      solanaAccount(params.destination, { isWritable: true }),
      solanaAccount(params.authority, { isSigner: true }),
    ],
    data: new Uint8Array([9]),
  };
}

export interface WsolFundingPlanParams {
  readonly owner: string;
  readonly requiredAmount: bigint;
  readonly existingAtaBalance: bigint;
  readonly nativeLamportsBalance: bigint;
  readonly extraRentReserveLamports?: bigint;
  /** Defaults to `existingAtaBalance > 0n` when omitted. */
  readonly ataExists?: boolean;
}

export interface WsolFundingPlanSuccess {
  readonly ok: true;
  readonly ata: string;
  readonly deficit: bigint;
  readonly ataRentLamports: bigint;
  readonly requiredLamports: bigint;
  readonly instructions: readonly SolanaInstruction[];
}

export interface WsolFundingPlanFailure {
  readonly ok: false;
  readonly reason: "insufficient-sol";
  readonly neededLamports: bigint;
  readonly shortfallLamports: bigint;
  readonly ata: string;
  readonly deficit: bigint;
  readonly ataRentLamports: bigint;
  readonly instructions: readonly SolanaInstruction[];
}

export type WsolFundingPlan = WsolFundingPlanSuccess | WsolFundingPlanFailure;

/**
 * Plans the atomic wSOL funding prefix for `PlaceBet` / `ProposeOptimisticOutcome`:
 * `CreateAssociatedTokenAccountIdempotent` followed by, when needed,
 * `SystemTransfer(deficit)` + `SyncNative`.
 */
export function planWsolFundingInstructions(params: WsolFundingPlanParams): WsolFundingPlan {
  const owner = requirePubkey(params.owner, "owner");
  const requiredAmount = requireU64(params.requiredAmount, "requiredAmount");
  const existingAtaBalance = requireU64(params.existingAtaBalance, "existingAtaBalance");
  const nativeLamportsBalance = requireU64(params.nativeLamportsBalance, "nativeLamportsBalance");
  const extraRentReserveLamports = requireU64(
    params.extraRentReserveLamports ?? 0n,
    "extraRentReserveLamports",
  );
  const ata = deriveAssociatedTokenAddress(owner, WSOL_MINT);
  const deficit = requiredAmount > existingAtaBalance ? requiredAmount - existingAtaBalance : 0n;
  const ataExists = params.ataExists ?? existingAtaBalance > 0n;
  const ataRentLamports = ataExists ? 0n : TOKEN_ACCOUNT_RENT_ESTIMATE;
  const requiredLamports =
    deficit + ataRentLamports + extraRentReserveLamports + SYSTEM_ACCOUNT_RENT_EXEMPT_MINIMUM;

  if (nativeLamportsBalance < requiredLamports) {
    return {
      ok: false,
      reason: "insufficient-sol",
      neededLamports: requiredLamports,
      shortfallLamports: requiredLamports - nativeLamportsBalance,
      ata,
      deficit,
      ataRentLamports,
      instructions: [],
    };
  }

  const instructions: SolanaInstruction[] = [
    buildCreateAssociatedTokenAccountIdempotentInstruction({
      payer: owner,
      owner,
      mint: WSOL_MINT,
      ata,
    }),
  ];
  if (deficit > 0n) {
    instructions.push(
      buildSystemTransferInstruction({ from: owner, to: ata, lamports: deficit }),
      buildSplSyncNativeInstruction(ata),
    );
  }
  return {
    ok: true,
    ata,
    deficit,
    ataRentLamports,
    requiredLamports,
    instructions,
  };
}

export interface AssembleTransactionWithOptionalEd25519Params {
  readonly ed25519Instruction?: SolanaInstruction | null;
  readonly prefixInstructions?: readonly SolanaInstruction[];
  readonly mainInstructions: readonly SolanaInstruction[];
  readonly feePayer?: string;
  readonly recentBlockhash?: string;
}

export interface AssembledSolanaInstructions {
  readonly instructions: readonly SolanaInstruction[];
  /** Always `0` when an `Ed25519SigVerify` instruction is present, else `null`. */
  readonly ed25519IxIndex: number | null;
  readonly estimatedPacketBytes: number;
  readonly requiredSignatures: number;
}

/**
 * Assembles an optional `Ed25519SigVerify` prefix followed by wSOL prefix
 * instructions and main instructions. The Ed25519 precompile is ALWAYS placed
 * at instruction index `0` so `ed25519_ix_index == 0` survives wSOL wrapping,
 * and the resulting legacy packet is compiled to enforce the `1232`-byte bound.
 */
export function assembleTransactionWithOptionalEd25519(
  params: AssembleTransactionWithOptionalEd25519Params,
): AssembledSolanaInstructions {
  const prefix = params.prefixInstructions ?? [];
  const main = params.mainInstructions ?? [];
  if (!Array.isArray(prefix) || !Array.isArray(main)) {
    throw new SolanaCodecError("prefixInstructions and mainInstructions must be arrays");
  }

  const instructions: SolanaInstruction[] = [];
  let ed25519IxIndex: number | null = null;
  if (params.ed25519Instruction !== undefined && params.ed25519Instruction !== null) {
    if (params.ed25519Instruction.programId !== ED25519_PROGRAM_ID) {
      throw new SolanaCodecError(
        `ed25519Instruction must target ${ED25519_PROGRAM_ID}, got ${params.ed25519Instruction.programId}`,
      );
    }
    ed25519IxIndex = 0;
    instructions.push(params.ed25519Instruction);
  }
  instructions.push(...prefix, ...main);
  if (instructions.length === 0) {
    throw new SolanaCodecError("Assembled transaction requires at least one instruction");
  }

  let feePayer = params.feePayer;
  if (feePayer === undefined) {
    feePayer = SYS_PROGRAM_ID;
    outer: for (const instruction of instructions) {
      for (const key of instruction.keys) {
        if (key.isSigner) {
          feePayer = key.pubkey;
          break outer;
        }
      }
    }
  }
  const compiled = compileLegacyTransactionMessage({
    feePayer,
    recentBlockhash: params.recentBlockhash ?? SYS_PROGRAM_ID,
    instructions,
  });
  return {
    instructions,
    ed25519IxIndex,
    estimatedPacketBytes: compiled.estimatedPacketBytes,
    requiredSignatures: compiled.requiredSignatures,
  };
}

export interface WsolClaimPlanParams {
  readonly claimant: string;
  readonly recipientTokenAccount: string;
  readonly unwrapToNativeSol: boolean;
  readonly existingAtaHasDelegate?: boolean;
  readonly mainInstructions?: readonly SolanaInstruction[];
  readonly claimInstructions?: readonly SolanaInstruction[];
  readonly claimInstruction?: SolanaInstruction;
}

export interface WsolClaimPlan {
  readonly ok: true;
  readonly ata: string;
  readonly recipientIsClaimantWsolAta: boolean;
  readonly unwrapToNativeSol: boolean;
  readonly createAtaInstruction: SolanaInstruction | null;
  readonly closeAccountInstruction: SolanaInstruction | null;
  readonly prefixInstructions: readonly SolanaInstruction[];
  readonly suffixInstructions: readonly SolanaInstruction[];
  readonly instructions: readonly SolanaInstruction[];
}

/**
 * Plans claim/cancel recipient instructions for wSOL payouts:
 * - when the recipient is the claimant's own wSOL ATA, an idempotent ATA
 *   creation is prepended so a previously closed 0-byte account is recreated;
 * - when unwrapping to native SOL, the recipient must be that own ATA without
 *   an active delegate, and `CloseAccount` is appended after the main claim.
 */
export function planWsolClaimInstructions(params: WsolClaimPlanParams): WsolClaimPlan {
  const claimant = requirePubkey(params.claimant, "claimant");
  const recipient = requirePubkey(params.recipientTokenAccount, "recipientTokenAccount");
  const ata = deriveAssociatedTokenAddress(claimant, WSOL_MINT);
  const recipientIsClaimantWsolAta = recipient === ata;
  const unwrapToNativeSol = params.unwrapToNativeSol === true;

  if (unwrapToNativeSol) {
    if (!recipientIsClaimantWsolAta) {
      throw new SolanaCodecError(
        "unwrapToNativeSol requires recipientTokenAccount to be the claimant's wSOL ATA",
      );
    }
    if (params.existingAtaHasDelegate === true) {
      throw new SolanaCodecError(
        "Cannot unwrap wSOL to native SOL when the claimant's wSOL ATA has an active delegate",
      );
    }
  }

  const prefixInstructions: SolanaInstruction[] = [];
  if (recipientIsClaimantWsolAta) {
    prefixInstructions.push(
      buildCreateAssociatedTokenAccountIdempotentInstruction({
        payer: claimant,
        owner: claimant,
        mint: WSOL_MINT,
        ata,
      }),
    );
  }

  const suffixInstructions: SolanaInstruction[] = [];
  if (unwrapToNativeSol) {
    suffixInstructions.push(
      buildSplCloseAccountInstruction({
        account: recipient,
        destination: claimant,
        authority: claimant,
      }),
    );
  }

  const mainInstructions = [
    ...(params.mainInstructions ?? []),
    ...(params.claimInstructions ?? []),
    ...(params.claimInstruction !== undefined ? [params.claimInstruction] : []),
  ];
  return {
    ok: true,
    ata,
    recipientIsClaimantWsolAta,
    unwrapToNativeSol,
    createAtaInstruction: prefixInstructions[0] ?? null,
    closeAccountInstruction: suffixInstructions[0] ?? null,
    prefixInstructions,
    suffixInstructions,
    instructions: [...prefixInstructions, ...mainInstructions, ...suffixInstructions],
  };
}
