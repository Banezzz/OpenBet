"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";

import {
  classifyPythFeed,
  resolveSolanaDeployment,
  verifySolanaProgram,
} from "../../config/solana";
import { isSupportedSolanaMint } from "../../config/tokens";
import { formatTemplate } from "../../i18n";
import {
  buildSolanaMarketQuery,
  encodeCanonicalTermsBytes,
  encodeTermsPayload,
  sanitizeDisplayText,
  solanaMarketStorageKey,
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
  SYS_PROGRAM_ID,
  WSOL_DECIMALS,
  WSOL_MINT,
  buildCreateBetInstruction,
  decodeSolanaOpenBetError,
  deriveAssociatedTokenAddress,
  deriveBetAuthPda,
  deriveBetPda,
  deriveBetVaultPda,
  isNativeSolMint,
  parseSolanaPubkey,
  planWsolFundingInstructions,
  type SolanaInstruction,
} from "../../solana/index";
import { buildPostCreationSolanaKey, markMarketJustCreated } from "../../lib/post-creation";
import { recordCreationComplete } from "../../lib/ux-metrics";
import {
  parseDateTimeLocalToTimestamp,
  timestampToDateTimeLocal,
  validateMarketTimeline,
} from "../guards";
import { DeskModeSwitcher } from "../CreateMarketHub";
import { useI18n } from "../Providers";
import {
  AdvancedSettingsDetails,
  CHECKBOX_CLASS,
  CompanionPublishRow,
  CreationReceipt,
  CreationTemplateBar,
  DeadlineTimeline,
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
  FriendAddressQuickPick,
  formatPotLabel,
  MarketSummaryCard,
} from "../shared";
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
  type SolanaResolverResolution,
} from "./SolanaResolverForm";
import { useSolana } from "./SolanaProvider";
import {
  canWriteAgainstSolanaMarket,
  isLegacyMarketProgram,
  readWsolFundingContext,
  selectSplFundingTokenAccount,
  useSplMintState,
} from "./solana-view-helpers";

const MAX_UINT64 = (1n << 64n) - 1n;
const DEFAULT_ACCEPT_OFFSET = 86_400n;
const DEFAULT_EXPIRY_OFFSET = 2n * 86_400n;
const DEFAULT_RESOLVE_OFFSET = 3n * 86_400n;

interface CreatedCoreBet {
  betPda: string;
  vaultPda: string;
  query: string;
  payload: string;
  termsHash: string;
}

function parseUint64Decimal(value: string): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const parsed = BigInt(trimmed);
    return parsed >= 0n && parsed <= MAX_UINT64 ? parsed : null;
  } catch {
    return null;
  }
}

/** Generates a full unsigned 64-bit decimal seed from two CSPRNG u32 words. */
function randomUint64Decimal(): string {
  try {
    const cryptoApi = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
      const words = new Uint32Array(2);
      cryptoApi.getRandomValues(words);
      const high = BigInt(words[0] ?? 0);
      const low = BigInt(words[1] ?? 0);
      return ((high << 32n) | low).toString();
    }
  } catch {
    // Fall through to the Math.random fallback below.
  }
  return BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)).toString();
}

export function SolanaCoreDesk() {
  const { dict } = useI18n();
  const navigateQuery = useNavigateQuery();
  const {
    activeCluster,
    rpc,
    resolvedSolanaDeployment,
    solanaClockNow,
    solanaWallet,
    programImmutability,
    submitInstructions,
  } = useSolana();
  const { companionUrl, autoPublishTerms } = useRuntimeEndpoints();

  const clockNow = solanaClockNow ?? null;
  const marketDeployment =
    resolvedSolanaDeployment ?? resolveSolanaDeployment(activeCluster);
  const programId = marketDeployment.programId;
  const solanaPublicKey = solanaWallet?.publicKey ?? null;
  const makerPubkey = solanaPublicKey ? parseSolanaPubkey(solanaPublicKey) : null;
  const programImmutabilityStatus = programImmutability ?? null;

  const [mintInput, setMintInput] = useState("");
  const [betSeedInput, setBetSeedInput] = useState("0");
  const [designatedTakerInput, setDesignatedTakerInput] = useState("");
  const [makerStakeInput, setMakerStakeInput] = useState("");
  const [takerStakeInput, setTakerStakeInput] = useState("");
  const [acceptDeadline, setAcceptDeadline] = useState("");
  const [expiry, setExpiry] = useState("");
  const [resolveDeadline, setResolveDeadline] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [outcome1, setOutcome1] = useState("");
  const [outcome2, setOutcome2] = useState("");
  const [resolverState, setResolverState] = useState(() =>
    createInitialSolanaResolverFormState(),
  );
  const [, setResolverResolutionFromForm] =
    useState<SolanaResolverResolution | null>(null);
  const [upgradeableProgramAck, setUpgradeableProgramAck] = useState(false);
  const [unverifiedPythAck, setUnverifiedPythAck] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedCoreBet | null>(null);
  const [useNativeSol, setUseNativeSol] = useState(true);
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

  const mintState = useSplMintState(mintInput, solanaPublicKey);

  useEffect(() => {
    setBetSeedInput((previous) =>
      previous === "0" ? randomUint64Decimal() : previous,
    );
  }, []);

  useEffect(() => {
    if (deadlinesInitialized.current || clockNow === null) return;
    deadlinesInitialized.current = true;
    const acceptDefault = timestampToDateTimeLocal(clockNow + DEFAULT_ACCEPT_OFFSET);
    const expiryDefault = timestampToDateTimeLocal(clockNow + DEFAULT_EXPIRY_OFFSET);
    const resolveDefault = timestampToDateTimeLocal(clockNow + DEFAULT_RESOLVE_OFFSET);
    setAcceptDeadline((previous) => (previous === "" ? acceptDefault : previous));
    setExpiry((previous) => (previous === "" ? expiryDefault : previous));
    setResolveDeadline((previous) => (previous === "" ? resolveDefault : previous));
  }, [clockNow]);

  useEffect(() => {
    setUpgradeableProgramAck(false);
  }, [activeCluster, programId]);

  useEffect(() => {
    setUnverifiedPythAck(false);
  }, [resolverState.feedId]);

  const parsedMint = mintState.parsedMint ?? parseSolanaPubkey(mintInput);
  const mintSupported = parsedMint ? isSupportedSolanaMint(activeCluster, parsedMint) : true;
  const nativeSolSelected = isNativeSolMint(parsedMint);
  const useNativeSolForFunding = nativeSolSelected && useNativeSol;
  const liveDecimals =
    !mintState.isLoading &&
    typeof mintState.decimals === "number" &&
    Number.isInteger(mintState.decimals) &&
    mintState.decimals >= 0 &&
    mintState.decimals <= 255
      ? mintState.decimals
      : null;
  const mintMatchesInput =
    mintState.mint === null ||
    mintState.mint === undefined ||
    (parsedMint !== null && mintState.mint === parsedMint);

  const makerStake =
    liveDecimals !== null && makerStakeInput.trim() !== ""
      ? parseTokenAmount(makerStakeInput, liveDecimals)
      : null;
  const takerStake =
    liveDecimals !== null && takerStakeInput.trim() !== ""
      ? parseTokenAmount(takerStakeInput, liveDecimals)
      : null;
  const makerStakeValid =
    makerStake !== null && makerStake > 0n && makerStake <= MAX_UINT64;
  const takerStakeValid =
    takerStake !== null && takerStake > 0n && takerStake <= MAX_UINT64;

  const stakeError = (input: string, parsed: bigint | null): string | null => {
    if (input.trim() === "") return null;
    if (liveDecimals === null) {
      return mintState.isLoading ? null : dict.solana.tx.invalidAmount;
    }
    if (parsed === null) return dict.solana.tx.invalidAmount;
    if (parsed === 0n) return dict.errors.solana.ZeroAmount;
    if (parsed > MAX_UINT64) return dict.errors.solana.AmountOverflow;
    return null;
  };
  const makerStakeError = stakeError(makerStakeInput, makerStake);
  const takerStakeError = stakeError(takerStakeInput, takerStake);

  const parsedSeed = parseUint64Decimal(betSeedInput);

  const combinedStakeOverflow =
    makerStake !== null &&
    takerStake !== null &&
    makerStake > 0n &&
    takerStake > 0n &&
    makerStake <= MAX_UINT64 &&
    takerStake <= MAX_UINT64 &&
    makerStake + takerStake > MAX_UINT64;

  const derivedMakerAta = useMemo(() => {
    if (makerPubkey === null || parsedMint === null) return null;
    try {
      return deriveAssociatedTokenAddress(makerPubkey, parsedMint);
    } catch {
      return null;
    }
  }, [makerPubkey, parsedMint]);

  const makerFundingAccount =
    makerStake !== null && makerStake > 0n && makerStake <= MAX_UINT64
      ? selectSplFundingTokenAccount(mintState.accounts, derivedMakerAta, makerStake)
      : null;
  const makerFundingInsufficient =
    !useNativeSolForFunding &&
    liveDecimals !== null &&
    makerStake !== null &&
    makerStake > 0n &&
    makerStake <= MAX_UINT64 &&
    mintState.totalAmount !== null &&
    makerFundingAccount === null;

  const designatedTakerTrimmed = designatedTakerInput.trim();
  const designatedTakerParsed =
    designatedTakerTrimmed === "" ? null : parseSolanaPubkey(designatedTakerTrimmed);
  const designatedTakerAddress =
    designatedTakerTrimmed === "" ? SYS_PROGRAM_ID : designatedTakerParsed;
  const designatedTakerError =
    designatedTakerTrimmed === ""
      ? null
      : designatedTakerParsed === null
        ? dict.solana.tx.invalidPubkey
        : makerPubkey !== null && designatedTakerParsed === makerPubkey
          ? dict.errors.solana.SelfBetForbidden
          : null;

  const acceptDeadlineTs = parseDateTimeLocalToTimestamp(acceptDeadline);
  const expiryTs = parseDateTimeLocalToTimestamp(expiry);
  const resolveDeadlineTs = parseDateTimeLocalToTimestamp(resolveDeadline);
  const timeline = validateMarketTimeline(
    clockNow,
    acceptDeadlineTs,
    expiryTs,
    resolveDeadlineTs,
  );
  const deadlineTouched =
    acceptDeadline !== "" || expiry !== "" || resolveDeadline !== "";
  const timelineError = deadlineTouched
    ? !acceptDeadlineTs || !expiryTs || !resolveDeadlineTs
      ? dict.common.invalidInput
      : timeline.error === "InvalidDeadlines"
        ? dict.solana.desks.common.timelineInvalid
        : null
    : null;

  const computedResolverResolution = useMemo(
    () =>
      resolveSolanaResolverForm(resolverState, {
        numOutcomes: 2,
        expiry: expiryTs,
        resolveDeadline: resolveDeadlineTs,
        mintDecimals: liveDecimals,
      }),
    [resolverState, expiryTs, resolveDeadlineTs, liveDecimals],
  );
  const resolverResolution = computedResolverResolution;
  const pythResolverConfig =
    resolverResolution.ok && resolverResolution.resolver?.kind === "PythPrice"
      ? resolverResolution.resolver.config
      : null;
  const isPythResolver = pythResolverConfig !== null;
  const pythFeedVerified =
    pythResolverConfig === null ? true : classifyPythFeed(pythResolverConfig.feedId).verified;

  const programVerification = verifySolanaProgram(
    activeCluster,
    programId,
    marketDeployment,
  );
  const legacyProgram =
    isLegacyMarketProgram(programId, marketDeployment) ||
    (programId !== null &&
      (marketDeployment.legacyProgramIds ?? []).includes(programId));
  const writeAllowed = canWriteAgainstSolanaMarket({
    cluster: activeCluster,
    programVerification,
    unverifiedProgramAck: false,
    programImmutability: programImmutabilityStatus,
    upgradeableProgramAck,
    isPythResolver,
    pythFeedVerified,
    unverifiedPythAck,
  });
  const showUpgradeableProgramGate =
    activeCluster === "mainnet-beta" &&
    programImmutabilityStatus !== null &&
    programImmutabilityStatus.upgradeAuthority !== null;
  const showUnverifiedPythGate = isPythResolver && !pythFeedVerified;

  const termsPayload = useMemo(() => {
    if (title.trim() === "") return null;
    const trimmedOutcomes = [outcome1.trim(), outcome2.trim()];
    const hasOutcomes = trimmedOutcomes.some((item) => item.length > 0);
    try {
      const encoded = encodeTermsPayload({
        v: 1,
        title,
        ...(description.trim() ? { description } : {}),
        ...(hasOutcomes ? { outcomes: trimmedOutcomes } : {}),
      });
      return {
        ...encoded,
        cid: computeIpfsRawCidV1(encodeCanonicalTermsBytes(encoded.envelope)),
      };
    } catch {
      return null;
    }
  }, [title, description, outcome1, outcome2]);

  const pdaPreview = useMemo(() => {
    if (programId === null || makerPubkey === null || parsedSeed === null) return null;
    try {
      const betPda = deriveBetPda(programId, makerPubkey, parsedSeed);
      const vaultPda = deriveBetVaultPda(programId, betPda);
      return { betPda, vaultPda };
    } catch {
      return null;
    }
  }, [programId, makerPubkey, parsedSeed]);

  const formattedBalance = useMemo(() => {
    if (liveDecimals === null) return null;
    const accounts = Array.isArray(mintState.accounts) ? mintState.accounts : [];
    const total =
      typeof mintState.totalAmount === "bigint"
        ? mintState.totalAmount
        : accounts.length > 0
          ? accounts.reduce((sum, account) => sum + (account?.amount ?? 0n), 0n)
          : null;
    if (total === null) return null;
    try {
      return formatTokenAmount(total, liveDecimals);
    } catch {
      return total.toString();
    }
  }, [liveDecimals, mintState.accounts, mintState.totalAmount]);

  const canSubmit = Boolean(
    programId &&
      makerPubkey &&
      parsedMint &&
      mintSupported &&
      !mintState.isLoading &&
      liveDecimals !== null &&
      mintMatchesInput &&
      !mintState.error &&
      parsedSeed !== null &&
      designatedTakerError === null &&
      designatedTakerAddress !== null &&
      makerStakeValid &&
      takerStakeValid &&
      !combinedStakeOverflow &&
      (useNativeSolForFunding ||
        mintState.totalAmount === null ||
        makerFundingAccount !== null) &&
      timeline.valid &&
      termsPayload &&
      resolverResolution.ok &&
      resolverResolution.resolver &&
      !(resolverResolution.resolver.kind === "OptimisticBond" && legacyProgram) &&
      writeAllowed &&
      !pending,
  );

  const handleApplyTemplate = (id: CreationTemplateId) => {
    const draft = buildCreationTemplateDraft({
      id,
      desk: "core",
      family: "solana",
      nowSec: clockNow,
      dict,
    });
    deadlinesInitialized.current = true;
    setTitle(draft.title);
    setDescription(draft.description);
    setOutcome1(draft.outcomes[0] ?? "");
    setOutcome2(draft.outcomes[1] ?? "");
    setAcceptDeadline(timestampToDateTimeLocal(draft.deadlines.close));
    setExpiry(timestampToDateTimeLocal(draft.deadlines.expiry));
    setResolveDeadline(timestampToDateTimeLocal(draft.deadlines.resolve));
    setResolverState((previous) => ({ ...previous, ...draft.solanaResolverPatch }));
  };

  const handleRandomSeed = () => {
    setBetSeedInput(randomUint64Decimal());
  };

  const handleSubmit = async () => {
    setError(null);
    setCreated(null);
    if (
      !canSubmit ||
      !writeAllowed ||
      combinedStakeOverflow ||
      programId === null ||
      makerPubkey === null ||
      parsedMint === null ||
      liveDecimals === null ||
      parsedSeed === null ||
      designatedTakerAddress === null ||
      makerStake === null ||
      takerStake === null ||
      (!useNativeSolForFunding &&
        mintState.totalAmount !== null &&
        makerFundingAccount === null) ||
      acceptDeadlineTs === null ||
      expiryTs === null ||
      resolveDeadlineTs === null ||
      termsPayload === null ||
      !resolverResolution.ok ||
      resolverResolution.resolver === null
    ) {
      return;
    }

    setPending(true);
    try {
      let makerTokenAccount: string | null = null;
      let prefixInstructions: SolanaInstruction[] = [];
      if (useNativeSolForFunding) {
        const context = await readWsolFundingContext(rpc, makerPubkey, {
          existingAccounts: mintState.accounts,
        });
        if (context === null) {
          setError(dict.common.rpcError);
          return;
        }
        const plan = planWsolFundingInstructions({
          owner: makerPubkey,
          requiredAmount: makerStake,
          existingAtaBalance: context.existingAtaBalance,
          nativeLamportsBalance: context.nativeLamportsBalance,
          ataExists: context.ataExists,
        });
        if (!plan.ok) {
          setError(
            formatTemplate(dict.errors.ERC20InsufficientBalance, {
              sender: makerPubkey,
              balance: formatTokenAmount(
                context.nativeLamportsBalance,
                WSOL_DECIMALS,
              ),
              needed: formatTokenAmount(plan.neededLamports, WSOL_DECIMALS),
            }),
          );
          return;
        }
        makerTokenAccount = plan.ata;
        prefixInstructions = [...plan.instructions];
      } else {
        makerTokenAccount =
          mintState.totalAmount !== null
            ? makerFundingAccount
            : makerFundingAccount ?? derivedMakerAta;
        if (makerTokenAccount === null) return;
      }
      const betPda = deriveBetPda(programId, makerPubkey, parsedSeed);
      const vaultAuthPda = deriveBetAuthPda(programId, betPda);
      const vaultPda = deriveBetVaultPda(programId, betPda);
      const instruction = buildCreateBetInstruction({
        programId,
        maker: makerPubkey,
        betPda,
        vaultAuthPda,
        vaultPda,
        mint: parsedMint,
        makerTokenAccount,
        ...(resolverResolution.witnessSetAccount
          ? { witnessSetAccount: resolverResolution.witnessSetAccount }
          : {}),
        ...(resolverResolution.pythPriceAccount
          ? { pythPriceAccount: resolverResolution.pythPriceAccount }
          : {}),
        args: {
          betSeed: parsedSeed,
          designatedTaker: designatedTakerAddress,
          makerStake,
          takerStake,
          acceptDeadline: acceptDeadlineTs,
          expiry: expiryTs,
          resolveDeadline: resolveDeadlineTs,
          termsHash: termsPayload.termsHash,
          resolver: resolverResolution.resolver,
        },
      });
      await submitInstructions([...prefixInstructions, instruction]);
      const storageRef = {
        family: "solana" as const,
        cluster: activeCluster,
        kind: "core" as const,
        program: programId,
        market: betPda,
      };
      cacheVerifiedTermsPayload(
        termsPayload.payload,
        termsPayload.termsHash,
        solanaMarketStorageKey(storageRef),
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
        kind: "core",
        program: programId,
        market: betPda,
        payload: termsPayload.payload,
        cid: termsPayload.cid,
      });
      markMarketJustCreated(buildPostCreationSolanaKey(activeCluster, "core", programId, betPda));
      recordCreationComplete("core");
      setCreated({
        betPda,
        vaultPda,
        query,
        payload: termsPayload.payload,
        termsHash: termsPayload.termsHash,
      });
      setBetSeedInput(randomUint64Decimal());
    } catch (err) {
      setError(decodeSolanaOpenBetError(err, dict, programId ?? undefined));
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

  const symbol = solanaMintSymbol(parsedMint, activeCluster);
  const resolverPreview = describeSolanaResolverPreview(resolverState, resolverResolution, dict);
  const hasOutcomeText = outcome1.trim() !== "" || outcome2.trim() !== "";
  const [side1Label, side2Label] =
    resolverPreview.outcomeLabels ??
    (hasOutcomeText
      ? [outcome1, outcome2].map(
          (label, index) =>
            sanitizeDisplayText(label).trim() ||
            formatTemplate(dict.pool.outcomeLabel, { index: index + 1 }),
        )
      : [dict.solana.coreDetail.makerLabel, dict.solana.coreDetail.takerLabel]);
  const stakesReady =
    makerStake !== null && takerStake !== null && makerStakeValid && takerStakeValid;
  const formatStakeLabel = (amount: bigint | null): string =>
    amount !== null && liveDecimals !== null
      ? `${formatTokenAmount(amount, liveDecimals)} ${symbol}`.trim()
      : "—";
  const steps = buildCreationSteps(dict, [
    termsPayload !== null && designatedTakerError === null,
    parsedMint !== null &&
      mintSupported &&
      mintMatchesInput &&
      !mintState.error &&
      stakesReady &&
      !combinedStakeOverflow &&
      timeline.valid,
    resolverResolution.ok && parsedSeed !== null,
  ]);

  const preview = (
    <>
      {created ? (
        <CreationReceipt
          title={dict.solana.desks.common.createdSuccess}
          rows={[
            { label: dict.solana.desks.core.derivedBetPdaLabel, value: created.betPda },
            { label: dict.solana.desks.core.derivedVaultPdaLabel, value: created.vaultPda },
            { label: dict.solana.desks.common.termsHashLabel, value: created.termsHash },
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
        kindLabel={dict.solana.program.kindCore}
        statusLabel={dict.solana.coreDetail.status.Open}
        statusTone="yes"
        title={sanitizeDisplayText(title).trim() || dict.terms.titlePlaceholder}
        marketLabel={dict.solana.clusters[activeCluster]}
        oracleCondition={resolverPreview.condition}
        badges={resolverPreview.badge ? [resolverPreview.badge] : []}
        closeTime={acceptDeadlineTs}
        expiry={expiryTs}
        nowSec={clockNow !== null ? Number(clockNow) : null}
        odds={{
          sideAStake: stakesReady ? makerStake : 0n,
          sideBStake: stakesReady ? takerStake : 0n,
          sideALabel: side1Label,
          sideBLabel: side2Label,
        }}
        potLabel={
          stakesReady && liveDecimals !== null
            ? formatPotLabel(makerStake + takerStake, liveDecimals, symbol)
            : null
        }
        primaryLabel={dict.solana.coreDetail.makerLabel}
        primaryAddress={makerPubkey}
      />
      <StakeReadout
        rows={[
          {
            label: `${dict.uiV2.escrowedLiquidityLabel} · ${dict.solana.desks.core.makerStakeLabel}`,
            value: formatStakeLabel(makerStake),
            strong: true,
          },
          {
            label: dict.solana.desks.core.takerStakeLabel,
            value: formatStakeLabel(takerStake),
          },
          {
            label: `${dict.uiV2.totalPotLabel} · ${dict.solana.coreDetail.status.Locked}`,
            value: formatStakeLabel(stakesReady ? makerStake + takerStake : null),
          },
        ]}
      />
    </>
  );

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <DeskModeSwitcher family="solana" active="core" />
        <h1 className="text-3xl font-semibold tracking-tight">
          {dict.solana.desks.core.createTitle}
        </h1>
        <p className="max-w-2xl text-base leading-relaxed text-[var(--muted)]">
          {dict.solana.desks.core.createDescription}
        </p>
        {makerPubkey ? (
          <StatusPill>
            <span className="break-all font-mono-tabular">
              {formatTemplate(dict.solana.desks.common.connectedAs, { address: makerPubkey })}
            </span>
          </StatusPill>
        ) : null}
      </div>

      {programId === null ? (
        <InlineAlert tone="plain">{dict.solana.explorer.noProgram}</InlineAlert>
      ) : null}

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
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={dict.solana.coreDetail.outcome1Label}>
              <input
                type="text"
                value={outcome1}
                onChange={(event) => setOutcome1(event.target.value)}
                placeholder={dict.terms.outcomePlaceholder}
                maxLength={120}
                className={INPUT_CLASS}
              />
            </Field>
            <Field label={dict.solana.coreDetail.outcome2Label}>
              <input
                type="text"
                value={outcome2}
                onChange={(event) => setOutcome2(event.target.value)}
                placeholder={dict.terms.outcomePlaceholder}
                maxLength={120}
                className={INPUT_CLASS}
              />
            </Field>
          </div>

          <StudioGroup>
            <Field
              label={dict.solana.desks.core.designatedTakerLabel}
              hint={dict.solana.desks.core.designatedTakerHint}
              error={designatedTakerError ?? undefined}
            >
              <input
                type="text"
                value={designatedTakerInput}
                onChange={(event) => setDesignatedTakerInput(event.target.value)}
                placeholder={SYS_PROGRAM_ID}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
              <FriendAddressQuickPick
                family="solana"
                value={designatedTakerInput}
                onSelect={setDesignatedTakerInput}
              />
            </Field>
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
            onSelectNativeSol={() => setUseNativeSol(true)}
            parsedMint={parsedMint}
            cluster={activeCluster}
            error={
              mintInput.trim() === ""
                ? undefined
                : parsedMint === null
                  ? dict.solana.tx.invalidPubkey
                  : !mintSupported
                    ? dict.errors.solana.UnsupportedMint
                    : undefined
            }
            isLoading={mintState.isLoading}
            decimals={liveDecimals}
            balance={formattedBalance ?? dict.common.none}
            loadError={mintState.error}
          />
          {nativeSolSelected ? (
            <label className={TOGGLE_CLASS}>
              <input
                type="checkbox"
                checked={useNativeSol}
                onChange={(event) => setUseNativeSol(event.target.checked)}
                className={CHECKBOX_CLASS}
              />
              <span>{dict.v11.useNativeSolLabel}</span>
            </label>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={dict.solana.desks.core.makerStakeLabel}
              hint={symbol}
              error={makerStakeError}
            >
              <input
                type="text"
                inputMode="decimal"
                value={makerStakeInput}
                onChange={(event) => setMakerStakeInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
            <Field
              label={dict.solana.desks.core.takerStakeLabel}
              hint={symbol}
              error={takerStakeError}
            >
              <input
                type="text"
                inputMode="decimal"
                value={takerStakeInput}
                onChange={(event) => setTakerStakeInput(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={`${INPUT_CLASS} font-mono-tabular`}
              />
            </Field>
          </div>

          {combinedStakeOverflow ? (
            <InlineAlert tone="warn">{dict.errors.solana.AmountOverflow}</InlineAlert>
          ) : null}
          {makerFundingInsufficient &&
          makerPubkey !== null &&
          liveDecimals !== null &&
          makerStake !== null &&
          mintState.totalAmount !== null ? (
            <InlineAlert tone="warn">
              {formatTemplate(dict.errors.ERC20InsufficientBalance, {
                sender: makerPubkey,
                balance: formatTokenAmount(mintState.totalAmount, liveDecimals),
                needed: formatTokenAmount(makerStake, liveDecimals),
              })}
            </InlineAlert>
          ) : null}

          <StudioGroup title={dict.common.deadline}>
            <DeadlineScheduleBuilder
              now={clockNow}
              closeValue={acceptDeadline}
              expiryValue={expiry}
              resolveValue={resolveDeadline}
              closeLabel={dict.solana.desks.core.acceptDeadlineLabel}
              expiryLabel={dict.solana.desks.core.expiryLabel}
              resolveLabel={dict.solana.desks.core.resolveDeadlineLabel}
              onApply={(next) => {
                deadlinesInitialized.current = true;
                setAcceptDeadline(next.close);
                setExpiry(next.expiry);
                setResolveDeadline(next.resolve);
              }}
            />
            <DeadlineTimeline
              now={clockNow}
              deadlines={[
                {
                  label: dict.solana.desks.core.acceptDeadlineLabel,
                  value: acceptDeadline,
                  onChange: setAcceptDeadline,
                },
                {
                  label: dict.solana.desks.core.expiryLabel,
                  value: expiry,
                  onChange: setExpiry,
                },
                {
                  label: dict.solana.desks.core.resolveDeadlineLabel,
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
            numOutcomes={2}
            expiry={expiryTs}
            resolveDeadline={resolveDeadlineTs}
            writeAllowed={writeAllowed}
            mintDecimals={liveDecimals}
            onResolutionChange={setResolverResolutionFromForm}
          />
          {showUpgradeableProgramGate && programImmutabilityStatus ? (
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
                      {programImmutabilityStatus.upgradeAuthority}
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

          {showUnverifiedPythGate && pythResolverConfig ? (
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
                      {pythResolverConfig.feedId}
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
              autoOpen={parsedSeed === null}
            >
              <Field
                label={dict.solana.desks.common.seedLabel}
                hint={dict.solana.desks.common.seedHint}
                error={parsedSeed === null ? dict.solana.tx.invalidSeed : undefined}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={betSeedInput}
                    onChange={(event) => setBetSeedInput(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} min-w-0 flex-1 font-mono-tabular`}
                  />
                  <button type="button" onClick={handleRandomSeed} className={SECONDARY_BUTTON_CLASS}>
                    {dict.solana.desks.common.randomSeed}
                  </button>
                </div>
              </Field>
              <dl className="divide-y divide-[var(--border)] border-t border-[var(--border)] text-xs">
                <DataRow label={dict.solana.desks.core.derivedBetPdaLabel}>
                  <span className="break-all font-mono-tabular">
                    {pdaPreview?.betPda ?? dict.common.none}
                  </span>
                </DataRow>
                <DataRow label={dict.solana.desks.core.derivedVaultPdaLabel}>
                  <span className="break-all font-mono-tabular">
                    {pdaPreview?.vaultPda ?? dict.common.none}
                  </span>
                </DataRow>
              </dl>
            </AdvancedSettingsDetails>
          </StudioGroup>

          <StudioGroup>
            {!makerPubkey ? (
              <p className="text-sm text-[var(--muted)]">{dict.solana.tx.notConnected}</p>
            ) : null}
            {mintInput.trim() === "" ? (
              <p className="text-sm text-[var(--muted)]">
                {dict.solana.desks.common.mintRequired}
              </p>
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
