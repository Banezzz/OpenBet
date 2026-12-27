"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";

import {
  classifyPythFeed,
  verifySolanaProgram,
  type ResolvedSolanaDeployment,
} from "../../config/solana";
import { isSupportedSolanaMint } from "../../config/tokens";
import { formatTemplate, type TranslationDictionary } from "../../i18n";
import {
  buildSolanaMarketQuery,
  encodeCanonicalTermsBytes,
  encodeTermsPayload,
  sanitizeDisplayText,
  solanaMarketStorageKey,
  type SolanaMarketRef,
} from "../../lib/links";
import { formatTokenAmount, parseTokenAmount } from "../../lib/math";
import {
  cacheVerifiedTermsPayload,
  computeIpfsRawCidV1,
  publishTermsToCompanion,
} from "../../lib/terms-store";
import {
  buildCreationTemplateDraft,
  type CreationTemplateId,
} from "../../lib/creation-templates";
import {
  MAX_OUTCOMES,
  SYS_PROGRAM_ID,
  WSOL_MINT,
  SolanaBlockhashExpiredError,
  buildCreatePoolInstruction,
  decodeSolanaOpenBetError,
  derivePoolAuthPda,
  derivePoolPda,
  derivePoolVaultPda,
  parseSolanaPubkey,
} from "../../solana";
import { buildPostCreationSolanaKey, markMarketJustCreated } from "../../lib/post-creation";
import { recordCreationComplete } from "../../lib/ux-metrics";
import { DeskModeSwitcher } from "../CreateMarketHub";
import { useI18n } from "../Providers";
import {
  AdvancedSettingsDetails,
  CHECKBOX_CLASS,
  CompanionPublishRow,
  CreationReceipt,
  CreationTemplateBar,
  DeadlineTimeline,
  OutcomeBadges,
  ProvenanceDetails,
  StakeReadout,
  StudioGroup,
  StudioStep,
  TOGGLE_CLASS,
  buildCreationSteps,
} from "../ResolverConfigForm";
import { useRuntimeEndpoints } from "../runtime-settings";
import {
  CreationStepRail,
  CreationStudioShell,
  DeadlineScheduleBuilder,
  MarketSummaryCard,
} from "../shared";
import {
  parseDateTimeLocalToTimestamp,
  timestampToDateTimeLocal,
  validateMarketTimeline,
} from "../guards";
import {
  Card,
  DataRow,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  useNavigateQuery,
} from "../ui";
import {
  SolanaMintField,
  SolanaResolverForm,
  createInitialSolanaResolverFormState,
  describeSolanaResolverPreview,
  resolveSolanaResolverForm,
  solanaMintSymbol,
} from "./SolanaResolverForm";
import type { SolanaResolverFormState } from "./SolanaResolverForm";
import { useSolana } from "./SolanaProvider";
import {
  canWriteAgainstSolanaMarket,
  isLegacyMarketProgram,
  useSplMintState,
} from "./solana-view-helpers";

const MIN_OUTCOMES = 2;
const MAX_UINT64 = (1n << 64n) - 1n;

interface CreatedPool {
  ref: SolanaMarketRef;
  query: string;
  payload: string;
  termsHash: string;
  program: string;
  market: string;
}

function normalizeResolverKind(
  value: unknown,
): "inline" | "set" | "pyth" | "optimistic" | null {
  if (typeof value !== "string") return null;
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (
    compact === "inline" ||
    compact === "socialmultisiginline" ||
    compact === "socialmultisig" ||
    compact === "multisig" ||
    compact === "multisiginline"
  ) {
    return "inline";
  }
  if (
    compact === "set" ||
    compact === "witnessset" ||
    compact === "socialmultisigset" ||
    compact === "frozenset" ||
    compact === "frozenwitnessset"
  ) {
    return "set";
  }
  if (
    compact === "pyth" ||
    compact === "pythprice" ||
    compact === "pythoracle" ||
    compact === "chainlink" ||
    compact === "chainlinkprice" ||
    compact === "oracle"
  ) {
    return "pyth";
  }
  if (
    compact === "optimistic" ||
    compact === "optimisticbond" ||
    compact === "optimisticbondresolver" ||
    compact === "optimisticresolver" ||
    compact === "bond"
  ) {
    return "optimistic";
  }
  return null;
}

function isPriceModeValue(value: unknown): boolean {
  if (value === 0 || value === 0n || value === 1 || value === 1n || value === 2 || value === 2n || value === 3 || value === 3n) {
    return true;
  }
  if (value === "0" || value === "1" || value === "2" || value === "3") return true;
  if (typeof value !== "string") return false;
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    compact === "expirygte" ||
    compact === "expirylte" ||
    compact === "touchgte" ||
    compact === "touchlte" ||
    compact === "expirygreaterorequal" ||
    compact === "expirylessorequal" ||
    compact === "touchgreaterorequal" ||
    compact === "touchlessorequal"
  );
}

/** Mirrors SolanaResolverForm's resolver kind precedence so the desk stays in sync with the form. */
function resolverFormKind(
  state: SolanaResolverFormState,
): "inline" | "set" | "pyth" | "optimistic" {
  let kind = normalizeResolverKind(state.resolverKind);
  if (kind === null) {
    const modeAsKind = isPriceModeValue(state.mode) ? null : normalizeResolverKind(state.mode);
    kind = modeAsKind ?? normalizeResolverKind(state.kind);
  }
  if (kind === null) kind = normalizeResolverKind(state.kind);
  return kind ?? "inline";
}

function parseUint64Decimal(input: string): bigint | null {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const value = BigInt(trimmed);
    return value >= 0n && value <= MAX_UINT64 ? value : null;
  } catch {
    return null;
  }
}

function randomUint64(): bigint {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
    return value;
  }
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value = (value << 8n) | BigInt(Math.floor(Math.random() * 256));
  }
  return value;
}

function describeError(
  error: unknown,
  dict: TranslationDictionary,
  programId?: string | null,
): string {
  if (error instanceof SolanaBlockhashExpiredError) return dict.solana.tx.blockhashExpired;
  return decodeSolanaOpenBetError(error, dict, programId ?? undefined);
}

export function SolanaPoolDesk() {
  const { dict } = useI18n();
  const { companionUrl, autoPublishTerms } = useRuntimeEndpoints();
  const solana = useSolana();
  const navigateQuery = useNavigateQuery();

  const [mintInput, setMintInput] = useState("");
  const [poolSeedInput, setPoolSeedInput] = useState("0");
  const [numOutcomesInput, setNumOutcomesInput] = useState("2");
  const [outcomeLabels, setOutcomeLabels] = useState<string[]>(["", ""]);
  const [maxStakeInput, setMaxStakeInput] = useState("0");
  const [gateSignerInput, setGateSignerInput] = useState("");
  const [bettingCloseTime, setBettingCloseTime] = useState("");
  const [expiry, setExpiry] = useState("");
  const [resolveDeadline, setResolveDeadline] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [resolverState, setResolverState] = useState<SolanaResolverFormState>(() =>
    createInitialSolanaResolverFormState(),
  );
  const [unverifiedProgramAck, setUnverifiedProgramAck] = useState(false);
  const [upgradeableProgramAck, setUpgradeableProgramAck] = useState(false);
  const [unverifiedPythAck, setUnverifiedPythAck] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedPool | null>(null);
  const [publishingTerms, setPublishingTerms] = useState(false);
  const [termsPublishNotice, setTermsPublishNotice] = useState<string | null>(
    null,
  );
  const deadlinesInitialized = useRef(false);
  /**
   * Terms hash `termsPublishNotice` is about; edits to the draft change its hash.
   * The notice also carries failures, so every outcome records its hash.
   */
  const publishedTermsHashRef = useRef<string | null>(null);
  const showTermsPublishNotice = (termsHash: string, notice: string) => {
    publishedTermsHashRef.current = termsHash;
    setTermsPublishNotice(notice);
  };

  const activeCluster = solana.activeCluster;
  const solanaClockNow = solana.solanaClockNow ?? null;
  const solanaWallet = solana.solanaWallet;
  const walletPublicKey =
    typeof solanaWallet?.publicKey === "string" ? solanaWallet.publicKey : null;
  const connected = parseSolanaPubkey(walletPublicKey);

  const mintState = useSplMintState(mintInput, walletPublicKey);

  useEffect(() => {
    setPoolSeedInput((previous) =>
      previous === "0" ? randomUint64().toString() : previous,
    );
  }, []);

  const resolvedDeployment: ResolvedSolanaDeployment =
    (typeof solana.resolveDeploymentForCluster === "function"
      ? solana.resolveDeploymentForCluster(activeCluster)
      : null) ??
    solana.resolvedSolanaDeployment ?? {
      cluster: activeCluster,
      programId: null,
      upgradeAuthority: null,
      source: "unconfigured",
      isCustomOverride: false,
    };
  const programId = resolvedDeployment.programId;
  const programVerification = verifySolanaProgram(activeCluster, programId, resolvedDeployment);
  const legacyProgram =
    isLegacyMarketProgram(programId, resolvedDeployment) ||
    (programId !== null &&
      (resolvedDeployment.legacyProgramIds ?? []).includes(programId));

  const solanaWithImmutabilityKey = solana as typeof solana & {
    programImmutabilityKey?: (cluster: string, programId: string) => string;
  };
  const immutabilityKey =
    typeof solanaWithImmutabilityKey.programImmutabilityKey === "function" &&
    programId !== null
      ? solanaWithImmutabilityKey.programImmutabilityKey(activeCluster, programId)
      : `${activeCluster}:${programId ?? ""}`;
  const immutability =
    (programId !== null ? solana.programImmutabilityByKey?.[immutabilityKey] : undefined) ??
    (solana.programImmutability &&
    (!solana.activeCluster || solana.activeCluster === activeCluster) &&
    (solana.programImmutability.programId === programId || !solana.programImmutability.programId)
      ? solana.programImmutability
      : null);

  const resolverKind = resolverFormKind(resolverState);
  const isPythSelected = resolverKind === "pyth";

  useEffect(() => {
    if (deadlinesInitialized.current || solanaClockNow === null) return;
    deadlinesInitialized.current = true;
    const closeDefault = timestampToDateTimeLocal(solanaClockNow + 86_400n);
    const expiryDefault = timestampToDateTimeLocal(solanaClockNow + 2n * 86_400n);
    const resolveDefault = timestampToDateTimeLocal(solanaClockNow + 3n * 86_400n);
    setBettingCloseTime((previous) => (previous === "" ? closeDefault : previous));
    setExpiry((previous) => (previous === "" ? expiryDefault : previous));
    setResolveDeadline((previous) => (previous === "" ? resolveDefault : previous));
  }, [solanaClockNow]);

  useEffect(() => {
    if (isPythSelected && numOutcomesInput !== "2") setNumOutcomesInput("2");
  }, [isPythSelected, numOutcomesInput]);

  useEffect(() => {
    setUpgradeableProgramAck(false);
  }, [activeCluster, programId]);

  useEffect(() => {
    setUnverifiedPythAck(false);
  }, [resolverState.feedId]);

  const poolSeed = parseUint64Decimal(poolSeedInput);
  const poolPda = useMemo(() => {
    if (programId === null || connected === null || poolSeed === null) return null;
    try {
      return derivePoolPda(programId, connected, poolSeed);
    } catch {
      return null;
    }
  }, [programId, connected, poolSeed]);
  const vaultPda = useMemo(() => {
    if (programId === null || poolPda === null) return null;
    try {
      return derivePoolVaultPda(programId, poolPda);
    } catch {
      return null;
    }
  }, [programId, poolPda]);

  const parsedNumOutcomes = useMemo(() => {
    const trimmed = numOutcomesInput.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < MIN_OUTCOMES || value > MAX_OUTCOMES) return null;
    return value;
  }, [numOutcomesInput]);
  const numOutcomes = isPythSelected ? MIN_OUTCOMES : (parsedNumOutcomes ?? MIN_OUTCOMES);
  const effectiveOutcomeLabels = useMemo(
    () => Array.from({ length: numOutcomes }, (_, index) => outcomeLabels[index] ?? ""),
    [outcomeLabels, numOutcomes],
  );

  const parsedMint = parseSolanaPubkey(mintInput);
  const mintSupported = parsedMint ? isSupportedSolanaMint(activeCluster, parsedMint) : true;
  const decimals =
    typeof mintState.decimals === "number" &&
    Number.isInteger(mintState.decimals) &&
    mintState.decimals >= 0 &&
    mintState.decimals <= 255
      ? mintState.decimals
      : null;
  const mintMatchesInput = parsedMint !== null && mintState.mint === parsedMint;
  const mintReady =
    mintMatchesInput &&
    !mintState.isLoading &&
    mintState.error === null &&
    decimals !== null;
  const mintDecimals = mintReady ? decimals : null;
  const mintPubkey = mintReady ? parsedMint : null;
  const maxStakeTrimmed = maxStakeInput.trim();
  const maxStakePerUser: bigint | null = useMemo(() => {
    if (maxStakeTrimmed === "") return 0n;
    if (mintDecimals === null) return maxStakeTrimmed === "0" ? 0n : null;
    const parsed = parseTokenAmount(maxStakeTrimmed, mintDecimals);
    if (parsed === null || parsed > MAX_UINT64) return null;
    return parsed;
  }, [maxStakeTrimmed, mintDecimals]);

  const gateSignerTrimmed = gateSignerInput.trim();
  const gateSigner =
    gateSignerTrimmed === ""
      ? SYS_PROGRAM_ID
      : parseSolanaPubkey(gateSignerTrimmed, { allowDefault: true });

  const bettingCloseTs = parseDateTimeLocalToTimestamp(bettingCloseTime);
  const expiryTs = parseDateTimeLocalToTimestamp(expiry);
  const resolveDeadlineTs = parseDateTimeLocalToTimestamp(resolveDeadline);
  const timeline = validateMarketTimeline(
    solanaClockNow,
    bettingCloseTs,
    expiryTs,
    resolveDeadlineTs,
  );

  const termsPayload = useMemo(() => {
    if (title.trim().length === 0) return null;
    try {
      const encoded = encodeTermsPayload({
        v: 1,
        title,
        ...(description.trim().length > 0 ? { description } : {}),
        outcomes: effectiveOutcomeLabels.map((label) => label.trim()),
      });
      return {
        ...encoded,
        cid: computeIpfsRawCidV1(encodeCanonicalTermsBytes(encoded.envelope)),
      };
    } catch {
      return null;
    }
  }, [title, description, effectiveOutcomeLabels]);

  const resolverResolution = useMemo(
    () =>
      resolveSolanaResolverForm(resolverState, {
        numOutcomes,
        expiry: expiryTs,
        resolveDeadline: resolveDeadlineTs,
        mintDecimals,
      }),
    [resolverState, numOutcomes, expiryTs, resolveDeadlineTs, mintDecimals],
  );
  const isPythResolver =
    isPythSelected || resolverResolution.resolver?.kind === "PythPrice";
  const pythFeedIdForGate =
    resolverResolution.resolver?.kind === "PythPrice"
      ? resolverResolution.resolver.config.feedId
      : resolverState.feedId.trim();
  const pythFeedVerified = isPythResolver
    ? classifyPythFeed(pythFeedIdForGate).verified
    : true;

  const canWrite = canWriteAgainstSolanaMarket({
    cluster: activeCluster,
    programVerification,
    unverifiedProgramAck,
    programImmutability: immutability,
    upgradeableProgramAck,
    isPythResolver,
    pythFeedVerified,
    unverifiedPythAck,
  });

  const mintError =
    mintInput.trim() === ""
      ? null
      : parsedMint === null
        ? dict.solana.tx.invalidPubkey
        : !mintSupported
          ? dict.errors.solana.UnsupportedMint
          : null;
  const seedError =
    poolSeedInput.trim() !== "" && poolSeed === null ? dict.solana.tx.invalidSeed : null;
  const numOutcomesError =
    !isPythSelected && parsedNumOutcomes === null
      ? dict.errors.solana.InvalidNumOutcomes
      : null;
  const maxStakeError =
    maxStakeTrimmed !== "" && maxStakePerUser === null ? dict.common.invalidInput : null;
  const gateSignerError =
    gateSignerTrimmed !== "" && gateSigner === null ? dict.solana.tx.invalidPubkey : null;
  const timelineError =
    bettingCloseTime !== "" || expiry !== "" || resolveDeadline !== ""
      ? !bettingCloseTs || !expiryTs || !resolveDeadlineTs
        ? dict.common.invalidInput
        : timeline.error === "InvalidDeadlines"
          ? dict.solana.desks.common.timelineInvalid
          : timeline.error === "InvalidInput"
            ? dict.common.invalidInput
            : null
      : null;

  const canSubmit = Boolean(
    programId !== null &&
      connected !== null &&
      poolSeed !== null &&
      poolPda !== null &&
      vaultPda !== null &&
      mintSupported &&
      mintReady &&
      mintPubkey !== null &&
      mintDecimals !== null &&
      maxStakePerUser !== null &&
      gateSigner !== null &&
      (isPythSelected || parsedNumOutcomes !== null) &&
      timeline.valid &&
      termsPayload !== null &&
      resolverResolution.ok &&
      resolverResolution.resolver !== null &&
      !(resolverResolution.resolver.kind === "OptimisticBond" && legacyProgram) &&
      canWrite &&
      !pending,
  );

  const handleApplyTemplate = (id: CreationTemplateId) => {
    const draft = buildCreationTemplateDraft({
      id,
      desk: "pool",
      family: "solana",
      nowSec: solanaClockNow,
      dict,
    });
    deadlinesInitialized.current = true;
    setTitle(draft.title);
    setDescription(draft.description);
    setNumOutcomesInput(String(draft.outcomes.length));
    setOutcomeLabels(draft.outcomes);
    setBettingCloseTime(timestampToDateTimeLocal(draft.deadlines.close));
    setExpiry(timestampToDateTimeLocal(draft.deadlines.expiry));
    setResolveDeadline(timestampToDateTimeLocal(draft.deadlines.resolve));
    setResolverState((previous) => ({ ...previous, ...draft.solanaResolverPatch }));
  };

  const updateOutcome = (index: number, value: string) => {
    setOutcomeLabels((previous) => {
      const next = previous.slice();
      while (next.length <= index) next.push("");
      next[index] = value;
      return next;
    });
  };

  const handleSubmit = async () => {
    setError(null);
    setCreated(null);
    if (
      !canSubmit ||
      programId === null ||
      connected === null ||
      poolSeed === null ||
      poolPda === null ||
      vaultPda === null ||
      !mintReady ||
      mintPubkey === null ||
      mintDecimals === null ||
      maxStakePerUser === null ||
      gateSigner === null ||
      bettingCloseTs === null ||
      expiryTs === null ||
      resolveDeadlineTs === null ||
      timeline.valid !== true ||
      termsPayload === null ||
      !resolverResolution.ok ||
      resolverResolution.resolver === null
    ) {
      return;
    }

    setPending(true);
    try {
      const vaultAuthPda = derivePoolAuthPda(programId, poolPda);
      const instruction = buildCreatePoolInstruction({
        programId,
        creator: connected,
        poolPda,
        vaultAuthPda,
        vaultPda,
        mint: mintPubkey,
        ...(resolverResolution.witnessSetAccount !== undefined
          ? { witnessSetAccount: resolverResolution.witnessSetAccount }
          : {}),
        ...(resolverResolution.pythPriceAccount !== undefined
          ? { pythPriceAccount: resolverResolution.pythPriceAccount }
          : {}),
        args: {
          poolSeed,
          gateSigner,
          bettingCloseTime: bettingCloseTs,
          expiry: expiryTs,
          resolveDeadline: resolveDeadlineTs,
          numOutcomes,
          maxStakePerUser,
          termsHash: termsPayload.termsHash,
          resolver: resolverResolution.resolver,
        },
      });
      if (typeof solana.submitInstructions !== "function") {
        throw new Error(dict.solana.tx.notConnected);
      }
      const ref: SolanaMarketRef = {
        family: "solana",
        cluster: activeCluster,
        kind: "pool",
        program: programId,
        market: poolPda,
      };
      await solana.submitInstructions([instruction]);
      cacheVerifiedTermsPayload(
        termsPayload.payload,
        termsPayload.termsHash,
        solanaMarketStorageKey(ref),
      );
      if (companionUrl && autoPublishTerms) {
        // Drop another draft's notice so that an equal one re-renders for this hash.
        if (publishedTermsHashRef.current !== termsPayload.termsHash) setTermsPublishNotice(null);
        void publishTermsToCompanion({
          companionUrl,
          payload: termsPayload.payload,
          termsHash: termsPayload.termsHash,
        })
          .then((ok) => {
            if (ok) showTermsPublishNotice(termsPayload.termsHash, dict.solana.tx.success);
          })
          .catch(() => {});
      }
      const query = buildSolanaMarketQuery({
        cluster: activeCluster,
        kind: "pool",
        program: programId,
        market: poolPda,
        payload: termsPayload.payload,
        cid: termsPayload.cid,
      });
      markMarketJustCreated(buildPostCreationSolanaKey(activeCluster, "pool", programId, poolPda));
      recordCreationComplete("pool");
      setCreated({
        ref,
        query,
        payload: termsPayload.payload,
        termsHash: termsPayload.termsHash,
        program: programId,
        market: poolPda,
      });
      setPoolSeedInput(randomUint64().toString());
    } catch (err) {
      setError(describeError(err, dict, programId));
    } finally {
      setPending(false);
    }
  };

  const handlePublishTerms = async (payload: string, termsHash: string) => {
    if (!companionUrl) return;
    setPublishingTerms(true);
    setTermsPublishNotice(null);
    try {
      const ok = await publishTermsToCompanion({
        companionUrl,
        payload,
        termsHash,
      });
      showTermsPublishNotice(termsHash, ok ? dict.solana.tx.success : dict.common.rpcError);
    } catch (error) {
      showTermsPublishNotice(
        termsHash,
        error instanceof Error ? error.message : dict.common.rpcError,
      );
    } finally {
      setPublishingTerms(false);
    }
  };

  const showUnverifiedProgramWarning = programVerification === "unverified-program";
  const showUpgradeableProgramWarning =
    activeCluster === "mainnet-beta" &&
    immutability !== null &&
    immutability.upgradeAuthority !== null;
  const showMissingProgramWarning =
    immutability !== null &&
    !immutability.checking &&
    immutability.rpcError === null &&
    (!immutability.exists || !immutability.executable);
  const showUnverifiedPythWarning = isPythResolver && !pythFeedVerified;

  const symbol = solanaMintSymbol(parsedMint, activeCluster);
  const resolverPreview = describeSolanaResolverPreview(
    resolverState,
    resolverResolution,
    dict,
    effectiveOutcomeLabels.length,
  );
  const previewOutcomes =
    resolverPreview.outcomeLabels ??
    effectiveOutcomeLabels.map(
      (label, index) =>
        sanitizeDisplayText(label).trim() ||
        formatTemplate(dict.solana.poolDetail.outcomeLabel, { index: index + 1 }),
    );
  const steps = buildCreationSteps(dict, [
    termsPayload !== null && numOutcomesError === null && gateSigner !== null,
    mintReady && mintSupported && maxStakePerUser !== null && timeline.valid,
    resolverResolution.ok && poolSeed !== null,
  ]);

  const preview = (
    <>
      {created ? (
        <CreationReceipt
          title={dict.solana.desks.common.createdSuccess}
          rows={[
            { label: dict.solana.desks.pool.derivedPoolPdaLabel, value: created.market },
            { label: dict.terms.hashLabel, value: created.termsHash },
          ]}
          query={created.query}
          payload={created.payload}
          companionUrl={companionUrl}
          publish={{
            onPublish: () => void handlePublishTerms(created.payload, created.termsHash),
            publishing: publishingTerms,
            message:
              publishedTermsHashRef.current === created.termsHash ? termsPublishNotice : null,
          }}
          actions={
            <button
              type="button"
              onClick={() => navigateQuery(created.query)}
              className={SMALL_BUTTON_CLASS}
            >
              {dict.solana.desks.common.openDetailAction}
            </button>
          }
        />
      ) : null}
      <MarketSummaryCard
        kindLabel={dict.solana.program.kindPool}
        statusLabel={dict.solana.poolDetail.status.Open}
        statusTone="yes"
        title={sanitizeDisplayText(title).trim() || dict.terms.titlePlaceholder}
        marketLabel={dict.solana.clusters[activeCluster]}
        oracleCondition={resolverPreview.condition}
        badges={resolverPreview.badge ? [resolverPreview.badge] : []}
        closeTime={bettingCloseTs}
        expiry={expiryTs}
        nowSec={solanaClockNow !== null ? Number(solanaClockNow) : null}
        odds={{ numOutcomes: previewOutcomes.length, totalPoolLabel: dict.uiV2.noStakesYet }}
        potLabel={symbol ? `0 ${symbol}` : null}
        primaryLabel={dict.solana.poolDetail.creatorLabel}
        primaryAddress={connected}
      />
      <StakeReadout
        rows={[
          {
            label: dict.uiV2.escrowedLiquidityLabel,
            value: `0 ${symbol}`.trim(),
            strong: true,
          },
          {
            label: dict.solana.desks.pool.maxStakePerUserLabel,
            value:
              maxStakePerUser === 0n
                ? "∞"
                : maxStakePerUser === null || mintDecimals === null
                  ? "—"
                  : `${formatTokenAmount(maxStakePerUser, mintDecimals)} ${symbol}`.trim(),
          },
        ]}
      >
        <OutcomeBadges labels={previewOutcomes} />
      </StakeReadout>
    </>
  );

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <DeskModeSwitcher family="solana" active="pool" />
        <h1 className="text-3xl font-semibold tracking-tight">
          {dict.solana.desks.pool.createTitle}
        </h1>
        <p className="max-w-2xl text-base leading-relaxed text-[var(--muted)]">
          {dict.solana.desks.pool.createDescription}
        </p>
        {connected ? (
          <StatusPill>
            <span className="break-all font-mono-tabular">
              {formatTemplate(dict.solana.desks.common.connectedAs, { address: connected })}
            </span>
          </StatusPill>
        ) : null}
      </div>

      <CreationStudioShell rail={<CreationStepRail steps={steps} />} preview={preview}>
        <StudioStep step={steps[0]}>
          <CreationTemplateBar onSelect={handleApplyTemplate} />
          <Field
            label={dict.solana.desks.common.termsTitleLabel}
            error={title.trim() === "" ? dict.common.invalidInput : undefined}
          >
            <input
              type="text"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={dict.solana.desks.common.termsTitlePlaceholder}
              maxLength={200}
              className={INPUT_CLASS}
            />
          </Field>
          <Field label={dict.solana.desks.common.termsDescriptionLabel}>
            <textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={dict.solana.desks.common.termsDescriptionPlaceholder}
              rows={3}
              maxLength={2000}
              className={INPUT_CLASS}
            />
          </Field>
          <StudioGroup title={dict.solana.desks.pool.outcomesLabel}>
            <Field
              label={dict.solana.desks.pool.numOutcomesLabel}
              hint={
                isPythSelected
                  ? dict.errors.solana.UnsupportedOutcomeCount
                  : dict.solana.desks.pool.numOutcomesHint
              }
              error={numOutcomesError}
            >
              <input
                type="number"
                min={MIN_OUTCOMES}
                max={MAX_OUTCOMES}
                step={1}
                value={isPythSelected ? MIN_OUTCOMES : numOutcomesInput}
                disabled={isPythSelected}
                onChange={(event) => setNumOutcomesInput(event.target.value)}
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              {effectiveOutcomeLabels.map((label, index) => (
                <Field
                  key={index}
                  label={formatTemplate(dict.solana.poolDetail.outcomeLabel, {
                    index: index + 1,
                  })}
                >
                  <input
                    type="text"
                    value={label}
                    onChange={(event) => updateOutcome(index, event.target.value)}
                    placeholder={dict.solana.desks.pool.outcomePlaceholder}
                    maxLength={120}
                    className={INPUT_CLASS}
                  />
                </Field>
              ))}
            </div>
          </StudioGroup>

          <StudioGroup>
            <AdvancedSettingsDetails
              hint={dict.creationTemplates.advancedAccessHint}
              autoOpen={gateSignerInput.trim() !== "" || gateSignerError !== null}
            >
              <Field
                label={dict.solana.desks.pool.gateSignerLabel}
                hint={dict.solana.desks.pool.gateSignerHint}
                error={gateSignerError}
              >
                <input
                  type="text"
                  value={gateSignerInput}
                  onChange={(event) => setGateSignerInput(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
                {connected ? (
                  <button
                    type="button"
                    onClick={() => setGateSignerInput(connected)}
                    className={`${SMALL_BUTTON_CLASS} mt-1 max-w-full`}
                  >
                    <span className="truncate">
                      {`${dict.solana.wallet.account}: ${connected}`}
                    </span>
                  </button>
                ) : null}
              </Field>
            </AdvancedSettingsDetails>
          </StudioGroup>

          {termsPayload ? (
            <StudioGroup>
              <ProvenanceDetails
                entries={[
                  {
                    label: dict.solana.desks.common.termsHashLabel,
                    value: termsPayload.termsHash,
                    copyLabel: dict.terms.copyHash,
                  },
                  {
                    label: dict.solana.desks.common.termsPayloadLabel,
                    value: termsPayload.payload,
                    copyLabel: dict.terms.copyPayload,
                  },
                  {
                    label: dict.v11.cidLabel,
                    value: termsPayload.cid,
                    copyLabel: dict.common.copy,
                  },
                ]}
              />
              {companionUrl ? (
                <CompanionPublishRow
                  onPublish={() =>
                    void handlePublishTerms(termsPayload.payload, termsPayload.termsHash)
                  }
                  publishing={publishingTerms}
                  message={
                    publishedTermsHashRef.current === termsPayload.termsHash
                      ? termsPublishNotice
                      : null
                  }
                />
              ) : null}
            </StudioGroup>
          ) : null}
        </StudioStep>

        <StudioStep step={steps[1]}>
          <SolanaMintField
            value={mintInput}
            onChange={setMintInput}
            parsedMint={parsedMint}
            cluster={activeCluster}
            error={mintError}
            isLoading={mintState.isLoading}
            decimals={mintDecimals}
            balance={
              walletPublicKey !== null &&
              mintDecimals !== null &&
              typeof mintState.totalAmount === "bigint"
                ? formatTokenAmount(mintState.totalAmount, mintDecimals)
                : null
            }
            loadError={mintState.isLoading || mintReady ? null : mintState.error}
          />
          <Field
            label={dict.solana.desks.pool.maxStakePerUserLabel}
            hint={dict.solana.desks.pool.maxStakePerUserHint}
            error={maxStakeError}
          >
            <input
              type="text"
              inputMode="decimal"
              value={maxStakeInput}
              onChange={(event) => setMaxStakeInput(event.target.value)}
              className={`${INPUT_CLASS} font-mono-tabular`}
            />
          </Field>

          <StudioGroup title={dict.common.deadline}>
            <DeadlineScheduleBuilder
              now={solanaClockNow}
              closeValue={bettingCloseTime}
              expiryValue={expiry}
              resolveValue={resolveDeadline}
              closeLabel={dict.solana.desks.pool.bettingCloseTimeLabel}
              expiryLabel={dict.solana.desks.pool.expiryLabel}
              resolveLabel={dict.solana.desks.pool.resolveDeadlineLabel}
              onApply={(next) => {
                deadlinesInitialized.current = true;
                setBettingCloseTime(next.close);
                setExpiry(next.expiry);
                setResolveDeadline(next.resolve);
              }}
            />
            <DeadlineTimeline
              now={solanaClockNow}
              deadlines={[
                {
                  label: dict.solana.desks.pool.bettingCloseTimeLabel,
                  value: bettingCloseTime,
                  onChange: setBettingCloseTime,
                },
                {
                  label: dict.solana.desks.pool.expiryLabel,
                  value: expiry,
                  onChange: setExpiry,
                },
                {
                  label: dict.solana.desks.pool.resolveDeadlineLabel,
                  value: resolveDeadline,
                  onChange: setResolveDeadline,
                },
              ]}
              error={timelineError}
            />
          </StudioGroup>
        </StudioStep>

        <StudioStep step={steps[2]}>
          <SolanaResolverForm
            value={resolverState}
            onChange={setResolverState}
            numOutcomes={numOutcomes}
            expiry={expiryTs}
            resolveDeadline={resolveDeadlineTs}
            writeAllowed={canWrite}
            mintDecimals={mintDecimals}
          />
          {showUnverifiedProgramWarning ? (
            <Card
              className="border-2 border-[var(--warn-border)]"
              title={
                <span className="inline-flex items-center gap-2">
                  <AlertTriangle aria-hidden className="h-4 w-4 text-[var(--warn-fg)]" />
                  {dict.solana.warnings.unverifiedProgramTitle}
                </span>
              }
            >
              <div className="space-y-3 text-sm">
                <p>{dict.solana.warnings.unverifiedProgramDescription}</p>
                <dl>
                  <DataRow label={dict.solana.program.programIdLabel}>
                    <span className="break-all font-mono-tabular">
                      {programId ?? dict.common.none}
                    </span>
                  </DataRow>
                  <DataRow label={dict.solana.warnings.unverifiedProgramCanonicalLabel}>
                    {resolvedDeployment.programId ?? dict.solana.warnings.unverifiedProgramNoCanonical}
                  </DataRow>
                </dl>
                <label className={TOGGLE_CLASS}>
                  <input
                    type="checkbox"
                    checked={unverifiedProgramAck}
                    onChange={(event) => setUnverifiedProgramAck(event.target.checked)}
                    className={CHECKBOX_CLASS}
                  />
                  <span>{dict.solana.warnings.unverifiedProgramCheckbox}</span>
                </label>
              </div>
            </Card>
          ) : null}

          {showMissingProgramWarning && immutability ? (
            <Card
              className="border-2 border-[var(--warn-border)]"
              title={
                <span className="inline-flex items-center gap-2">
                  <AlertTriangle aria-hidden className="h-4 w-4 text-[var(--warn-fg)]" />
                  {immutability.exists
                    ? dict.solana.warnings.programNonExecutableTitle
                    : dict.solana.warnings.programMissingTitle}
                </span>
              }
            >
              <p className="text-sm">
                {immutability.exists
                  ? dict.solana.warnings.programNonExecutableDescription
                  : dict.solana.warnings.programMissingDescription}
              </p>
            </Card>
          ) : null}

          {showUpgradeableProgramWarning && immutability ? (
            <Card
              className="border-2 border-[var(--warn-border)]"
              title={
                <span className="inline-flex items-center gap-2">
                  <AlertTriangle aria-hidden className="h-4 w-4 text-[var(--warn-fg)]" />
                  {dict.solana.warnings.upgradeableProgramTitle}
                </span>
              }
            >
              <div className="space-y-3 text-sm">
                <p>{dict.solana.warnings.upgradeableProgramDescription}</p>
                <dl>
                  <DataRow label={dict.solana.warnings.upgradeableProgramAuthorityLabel}>
                    <span className="break-all font-mono-tabular">
                      {immutability.upgradeAuthority}
                    </span>
                  </DataRow>
                  <DataRow label={dict.solana.program.programIdLabel}>
                    <span className="break-all font-mono-tabular">
                      {programId ?? dict.common.none}
                    </span>
                  </DataRow>
                </dl>
                <label className={TOGGLE_CLASS}>
                  <input
                    type="checkbox"
                    checked={upgradeableProgramAck}
                    onChange={(event) => setUpgradeableProgramAck(event.target.checked)}
                    className={CHECKBOX_CLASS}
                  />
                  <span>{dict.solana.warnings.upgradeableProgramCheckbox}</span>
                </label>
              </div>
            </Card>
          ) : null}

          {activeCluster === "mainnet-beta" &&
          (immutability === null || immutability.checking || immutability.rpcError !== null) ? (
            <InlineAlert tone="plain">
              {immutability?.checking ? dict.common.loading : dict.solana.program.notChecked}
            </InlineAlert>
          ) : null}

          {showUnverifiedPythWarning ? (
            <Card
              className="border-2 border-[var(--warn-border)]"
              title={
                <span className="inline-flex items-center gap-2">
                  <AlertTriangle aria-hidden className="h-4 w-4 text-[var(--warn-fg)]" />
                  {dict.solana.warnings.unverifiedPythTitle}
                </span>
              }
            >
              <div className="space-y-3 text-sm">
                <p>{dict.solana.warnings.unverifiedPythDescription}</p>
                <dl>
                  <DataRow label={dict.solana.warnings.unverifiedPythFeedIdLabel}>
                    <span className="break-all font-mono-tabular">
                      {pythFeedIdForGate || dict.common.none}
                    </span>
                  </DataRow>
                </dl>
                <label className={TOGGLE_CLASS}>
                  <input
                    type="checkbox"
                    checked={unverifiedPythAck}
                    onChange={(event) => setUnverifiedPythAck(event.target.checked)}
                    className={CHECKBOX_CLASS}
                  />
                  <span>{dict.solana.warnings.unverifiedPythCheckbox}</span>
                </label>
              </div>
            </Card>
          ) : null}
          <StudioGroup>
            <AdvancedSettingsDetails
              hint={dict.creationTemplates.advancedSeedHint}
              autoOpen={seedError !== null || poolSeed === null}
            >
              <Field
                label={dict.solana.desks.common.seedLabel}
                hint={dict.solana.desks.common.seedHint}
                error={seedError}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={poolSeedInput}
                    onChange={(event) => setPoolSeedInput(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                  />
                  <button type="button" onClick={() => setPoolSeedInput(randomUint64().toString())} className={SECONDARY_BUTTON_CLASS}>
                    {dict.solana.desks.common.randomSeed}
                  </button>
                </div>
              </Field>
              <dl className="divide-y divide-[var(--border)] border-t border-[var(--border)] text-xs">
                <DataRow label={dict.solana.desks.pool.derivedPoolPdaLabel}>
                  <span className="break-all font-mono-tabular">
                    {poolPda ?? dict.common.none}
                  </span>
                </DataRow>
                <DataRow label={dict.solana.desks.pool.derivedVaultPdaLabel}>
                  <span className="break-all font-mono-tabular">
                    {vaultPda ?? dict.common.none}
                  </span>
                </DataRow>
              </dl>
            </AdvancedSettingsDetails>
          </StudioGroup>

          <StudioGroup>
            {!connected ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
            ) : null}
            {!mintReady && mintInput.trim() !== "" && !mintState.isLoading ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.desks.common.mintRequired}</p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
              className={`${PRIMARY_BUTTON_CLASS} w-full py-3 text-base`}
            >
              {pending ? <Spinner /> : null}
              {pending ? dict.common.loading : dict.solana.desks.common.createAction}
            </button>
            {error ? <InlineAlert tone="strong">{error}</InlineAlert> : null}
          </StudioGroup>
        </StudioStep>
      </CreationStudioShell>
    </div>
  );
}
