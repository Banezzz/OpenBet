"use client";

import React, { useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";

import type { SolanaCluster } from "../../config/solana";
import { buildSolanaMarketQuery } from "../../lib/links";
import { formatTokenAmount } from "../../lib/math";
import { parseSolanaPubkey } from "../../solana/base58";
import {
  buildCloseClaimedPositionInstruction,
  buildCloseOptimisticStateInstruction,
  buildCloseOptimisticTallyInstruction,
  buildCloseOrderFillInstruction,
  buildCloseVoteTallyInstruction,
  buildCreateAssociatedTokenAccountIdempotentInstruction,
  decodeSolanaOpenBetError,
  deriveAssociatedTokenAddress,
  deriveOptimisticAuthPda,
  deriveOptimisticVaultPda,
  type SolanaInstruction,
} from "../../solana";
import { CLOSED_MARKET_TOMBSTONE_LEN } from "../../solana/codecs";
import { deriveOptimisticStatePda } from "../../solana/pda";
import { useI18n, useSolana } from "../Providers";
import { shortenAddress } from "../guards";
import { solanaAccountTypeLabel, solanaPortfolioActionLabel } from "../portfolio/action-labels";
import { FilterPills } from "../shared/MarketSummaryCard";
import { UxDiagnosticsCard } from "../UxDiagnosticsCard";
import {
  Card,
  InlineAlert,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
  useNavigateQuery,
  type StatusPillTone,
} from "../ui";
import { rentExemptLamports, resolveSolanaCollateral } from "./SolanaCoreBetDetail";
import {
  normalizeCompanionAccountType,
  portfolioKindToMarketKind,
  readBigInt,
  recoverMainMarketMintAndOptimisticFlag,
  recoverOptimisticStateProposer,
  recoverOptimisticTallyArgs,
  useSolanaPortfolioSnapshot,
  type SolanaPortfolioItem,
  type SolanaPortfolioKind,
} from "./solana-portfolio-data";
import { buildMainMarketCloseInstructions, requiresUpgradeableProgramAck } from "./solana-view-helpers";

// Re-exported for existing importers of the dashboard module.
export {
  backfillSolanaPortfolioMints,
  normalizeCompanionSolanaItem,
  parseCompanionSolanaSnapshot,
  type SolanaPortfolioItem,
  type SolanaPortfolioSnapshot,
} from "./solana-portfolio-data";

const LAMPORT_DECIMALS = 9;

function formatLamports(lamports: bigint): string {
  return `${formatTokenAmount(lamports, LAMPORT_DECIMALS, 6)} SOL`;
}

/** `null` without known decimals: raw base units would read as token amounts. */
function formatPortfolioAmount(
  amount: bigint,
  mint: string | undefined,
  cluster: SolanaCluster,
): string | null {
  const collateral = resolveSolanaCollateral(mint, cluster);
  return collateral
    ? `${formatTokenAmount(amount, collateral.decimals)} ${collateral.symbol}`
    : null;
}

interface PortfolioMintTotals {
  readonly byMint: ReadonlyMap<string, bigint>;
  /** Rows with an amount whose mint, and so its decimals, is not known. */
  readonly unknownCount: number;
}

/** Never adds amounts across mints: their decimals and value differ. */
function sumAmountsByMint(
  items: readonly SolanaPortfolioItem[],
  cluster: SolanaCluster,
): PortfolioMintTotals {
  const byMint = new Map<string, bigint>();
  let unknownCount = 0;
  for (const item of items) {
    const amount = readBigInt(item.amount);
    if (amount <= 0n) continue;
    if (item.mint && resolveSolanaCollateral(item.mint, cluster)) {
      byMint.set(item.mint, (byMint.get(item.mint) ?? 0n) + amount);
    } else {
      unknownCount += 1;
    }
  }
  return { byMint, unknownCount };
}

/**
 * Lamports `item` releases: a closed main market keeps the rent of its 9-byte
 * tombstone. SPL vault rent is not reported per row, so it is not included.
 */
function reclaimableLamports(item: SolanaPortfolioItem): bigint {
  const lamports = readBigInt(item.lamports);
  const isMainMarket =
    item.accountType === "bet_main" ||
    item.accountType === "pool_main" ||
    item.accountType === "order_main";
  if (!isMainMarket) return lamports;
  const retained = rentExemptLamports(CLOSED_MARKET_TOMBSTONE_LEN);
  return lamports > retained ? lamports - retained : 0n;
}

const PORTFOLIO_STATUS_TONES: Readonly<Record<string, StatusPillTone>> = {
  OPEN: "yes",
  LOCKED: "warn",
  PROPOSED: "warn",
  CHALLENGED: "no",
  CANCELLED: "no",
};

function PortfolioKpiCard({
  label,
  value,
  details = [],
  tone,
}: {
  label: string;
  value: string;
  details?: readonly string[];
  tone: "yes" | "warn" | "neutral";
}) {
  return (
    <div
      className={`flex min-w-0 flex-col justify-between gap-4 rounded-2xl border p-4 shadow-[0_1px_3px_rgba(0,0,0,0.04)] sm:p-5 ${
        tone === "yes"
          ? "border-[var(--yes-border)] bg-[var(--yes-soft)]"
          : tone === "warn"
            ? "border-[var(--warn-border)] bg-[var(--warn-soft)]"
            : "border-[var(--border)] bg-[var(--surface-elevated)]"
      }`}
    >
      <dt className="text-sm font-medium text-[var(--muted)]">{label}</dt>
      <dd className="min-w-0">
        <span
          className={`block break-words font-mono-tabular text-3xl font-semibold tracking-tight ${
            tone === "yes"
              ? "text-[var(--yes-fg)]"
              : tone === "warn"
                ? "text-[var(--warn-fg)]"
                : ""
          }`}
        >
          {value}
        </span>
        {details.map((detail) => (
          <span
            key={detail}
            className="mt-1 block break-words font-mono-tabular text-xs text-[var(--muted)]"
          >
            {detail}
          </span>
        ))}
      </dd>
    </div>
  );
}

export function SolanaPortfolioDashboard() {
  const { dict } = useI18n();
  const {
    activeCluster,
    resolvedSolanaDeployment,
    rpc,
    programImmutability,
    submitInstructions,
    refreshSolanaClock,
  } = useSolana();
  const navigateQuery = useNavigateQuery();
  const { source, snapshot, isLoading, loadError, walletPublicKey, programId, refresh } =
    useSolanaPortfolioSnapshot();
  const [reclaimingKey, setReclaimingKey] = useState<string | null>(null);
  const [reclaimError, setReclaimError] = useState<string | null>(null);
  const [reclaimNotice, setReclaimNotice] = useState<string | null>(null);

  const legacyProgramIds = resolvedSolanaDeployment?.legacyProgramIds ?? [];
  const trustedPrograms = new Set(programId ? [programId, ...legacyProgramIds] : legacyProgramIds);

  // SSR tests feed the hooks above through a positional queue: append only.
  const [kindFilter, setKindFilter] = useState<"all" | SolanaPortfolioKind>("all");

  const openMarket = (item: SolanaPortfolioItem) => {
    const kind = item.kind;
    const program = item.program ?? programId;
    if (!kind || !program) return;
    try {
      navigateQuery(
        buildSolanaMarketQuery({
          cluster: activeCluster,
          kind,
          program,
          market: item.market,
        }),
      );
    } catch {
      // Ignore malformed market references.
    }
  };

  const canOpenMarket = (item: SolanaPortfolioItem): boolean => {
    const kind = item.kind;
    const program = item.program ?? programId;
    if (!kind || !program) return false;
    return parseSolanaPubkey(program) !== null && parseSolanaPubkey(item.market) !== null;
  };

  /**
   * Rows may come from an untrusted Companion, so an inline write needs a program
   * of the resolved deployment. Mainnet also needs proof that the active program
   * is immutable. Anything else has to go through the detail view, which renders
   * the rogue-program and upgrade-authority gates.
   */
  const allowsInlineWrite = (item: SolanaPortfolioItem): boolean => {
    if (item.program === null || !trustedPrograms.has(item.program)) return false;
    if (activeCluster !== "mainnet-beta") return true;
    return (
      item.program === programId &&
      programImmutability?.programId === programId &&
      !requiresUpgradeableProgramAck(activeCluster, programImmutability)
    );
  };

  const handleReclaimRent = async (item: SolanaPortfolioItem) => {
    if (!allowsInlineWrite(item)) return;
    setReclaimError(null);
    setReclaimNotice(null);
    if (
      !item.executable ||
      !item.kind ||
      !item.program ||
      !item.account ||
      !item.accountType ||
      !walletPublicKey
    ) {
      return;
    }
    if (typeof submitInstructions !== "function") {
      setReclaimError(dict.solana.tx.notConnected);
      return;
    }
    const wallet = parseSolanaPubkey(walletPublicKey);
    if (wallet === null) {
      setReclaimError(dict.solana.tx.invalidPubkey);
      return;
    }
    setReclaimingKey(item.key);
    try {
      const kind = item.kind;
      const program = item.program;
      const market = item.market;
      const account = item.account;
      const accountType = normalizeCompanionAccountType(item.accountType);
      let instructions: SolanaInstruction[] = [];
      if (
        accountType === "bet_main" ||
        accountType === "pool_main" ||
        accountType === "order_main"
      ) {
        const closeKind: "core" | "pool" | "order" =
          accountType === "bet_main"
            ? "core"
            : accountType === "pool_main"
              ? "pool"
              : "order";
        let mint = item.mint;
        let optimisticRequired = item.optimisticRequired;
        if (!mint || optimisticRequired === undefined) {
          const recovered = await recoverMainMarketMintAndOptimisticFlag(
            rpc,
            closeKind,
            market,
          );
          if (recovered) {
            if (!mint) mint = recovered.mint;
            if (optimisticRequired === undefined) {
              optimisticRequired = recovered.optimisticRequired;
            }
          }
        }
        if (!mint) {
          throw new Error(dict.solana.tx.invalidAmount);
        }
        instructions = await buildMainMarketCloseInstructions({
          rpc,
          programId: program,
          kind: closeKind,
          marketPda: market,
          mint,
          signer: wallet,
          destinationLamports: wallet,
          optimisticStatePda: optimisticRequired
            ? deriveOptimisticStatePda(program, market)
            : undefined,
        });
      } else if (accountType === "pool_position") {
        instructions = [
          buildCloseClaimedPositionInstruction({
            programId: program,
            bettor: wallet,
            poolPda: market,
            positionPda: account,
            destinationLamports: wallet,
          }),
        ];
      } else if (accountType === "order_fill") {
        instructions = [
          buildCloseOrderFillInstruction({
            programId: program,
            filler: wallet,
            orderPda: market,
            orderFillPda: account,
            destinationLamports: wallet,
          }),
        ];
      } else if (accountType === "vote_tally") {
        instructions = [
          buildCloseVoteTallyInstruction({
            programId: program,
            payer: wallet,
            marketPda: market,
            tallyPda: account,
            destinationLamports: wallet,
          }),
        ];
      } else if (accountType === "optimistic_tally") {
        let rulingOutcome = item.rulingOutcome;
        let refundBothBonds = item.refundBothBonds;
        if (rulingOutcome === undefined || refundBothBonds === undefined) {
          const recovered = await recoverOptimisticTallyArgs(rpc, account);
          if (recovered) {
            if (rulingOutcome === undefined) rulingOutcome = recovered.rulingOutcome;
            if (refundBothBonds === undefined) refundBothBonds = recovered.refundBothBonds;
          }
        }
        instructions = [
          buildCloseOptimisticTallyInstruction({
            programId: program,
            payer: wallet,
            marketPda: market,
            optimisticTallyPda: account,
            optimisticStatePda: deriveOptimisticStatePda(program, market),
            destinationLamports: wallet,
            args: {
              marketKind: portfolioKindToMarketKind(kind),
              rulingOutcome: rulingOutcome ?? 0,
              refundBothBonds: refundBothBonds ?? false,
            },
          }),
        ];
      } else if (accountType === "optimistic_state") {
        let mint = item.mint;
        let proposer = item.optimisticStateProposer;
        if (!mint || !proposer) {
          if (!proposer) {
            const recoveredProposer = await recoverOptimisticStateProposer(rpc, account);
            if (recoveredProposer) proposer = recoveredProposer;
          }
          if (!mint) {
            const recoveredMarket = await recoverMainMarketMintAndOptimisticFlag(
              rpc,
              kind,
              market,
            );
            if (recoveredMarket) mint = recoveredMarket.mint;
          }
        }
        if (!mint || !proposer) {
          throw new Error(dict.solana.tx.invalidInput);
        }
        const destination = wallet === proposer ? wallet : proposer;
        const dustAta = deriveAssociatedTokenAddress(wallet, mint);
        instructions = [
          buildCreateAssociatedTokenAccountIdempotentInstruction({
            payer: wallet,
            owner: wallet,
            mint,
            ata: dustAta,
          }),
          buildCloseOptimisticStateInstruction({
            programId: program,
            caller: wallet,
            proposer,
            marketPda: market,
            optimisticStatePda: account,
            optimisticAuthPda: deriveOptimisticAuthPda(program, market),
            optimisticVaultPda: deriveOptimisticVaultPda(program, market),
            mint,
            dustRecipientTokenAccount: dustAta,
            destinationLamports: destination,
            args: { marketKind: portfolioKindToMarketKind(kind) },
          }),
        ];
      } else {
        setReclaimError(dict.common.invalidInput);
        return;
      }
      await submitInstructions(instructions, { cluster: activeCluster });
      setReclaimNotice(dict.rentReclaim.success);
      refresh();
      if (typeof refreshSolanaClock === "function") {
        void refreshSolanaClock();
      }
    } catch (error) {
      setReclaimError(
        decodeSolanaOpenBetError(error, dict, item.program ?? undefined),
      );
    } finally {
      setReclaimingKey(null);
    }
  };

  const statusLabel = (item: SolanaPortfolioItem): string => {
    const raw = item.status.trim();
    if (!raw) return "";
    if (raw === "Tombstoned") return dict.rentReclaim.tombstonedBadge;
    const upper = raw.toUpperCase();
    const capitalized = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
    const proposalStatuses = dict.resolvers.optimisticBond.status as Record<string, string>;
    if (proposalStatuses[upper]) return proposalStatuses[upper];
    const coreStatuses = dict.solana.coreDetail.status as Record<string, string>;
    const poolStatuses = dict.solana.poolDetail.status as Record<string, string>;
    const orderStatuses = dict.order.status as Record<string, string>;
    if (item.kind === "order" && orderStatuses[upper]) return orderStatuses[upper];
    if (item.kind === "pool" && poolStatuses[capitalized]) return poolStatuses[capitalized];
    if (item.kind === "core" && coreStatuses[capitalized]) return coreStatuses[capitalized];
    if (poolStatuses[capitalized]) return poolStatuses[capitalized];
    if (coreStatuses[capitalized]) return coreStatuses[capitalized];
    return raw;
  };

  const accountTypeLabel = (rawAccountType: string): string =>
    solanaAccountTypeLabel(rawAccountType, dict);

  const actionLabel = (item: SolanaPortfolioItem): string =>
    solanaPortfolioActionLabel(item, dict);

  const describeTotals = (items: readonly SolanaPortfolioItem[]): string[] => {
    const { byMint, unknownCount } = sumAmountsByMint(items, activeCluster);
    const lines = Array.from(byMint, ([mint, amount]) =>
      formatPortfolioAmount(amount, mint, activeCluster),
    ).filter((line) => line !== null);
    if (unknownCount > 0) lines.push(`${dict.common.unknown}: ${unknownCount}`);
    return lines;
  };
  // Closing someone else's optimistic state refunds its proposer, not the caller.
  const ownRentItems = snapshot.reclaimableRent.filter(
    (item) =>
      item.optimisticStateProposer === undefined ||
      item.optimisticStateProposer === walletPublicKey,
  );
  const totalReclaimable = ownRentItems.reduce(
    (sum, item) => sum + reclaimableLamports(item),
    0n,
  );

  const renderItem = (
    item: SolanaPortfolioItem,
    index: number,
    allowReclaim: boolean,
  ) => {
    const status = statusLabel(item);
    const action = actionLabel(item);
    const kindLabel =
      item.kind === "core"
        ? dict.solana.program.kindCore
        : item.kind === "pool"
          ? dict.solana.program.kindPool
          : item.kind === "order"
            ? dict.nav.orderDesk
            : "";
    const openable = canOpenMarket(item);
    const canReclaim =
      allowReclaim &&
      item.executable === true &&
      item.accountType !== "" &&
      walletPublicKey !== null &&
      allowsInlineWrite(item);
    const amount = readBigInt(item.amount);
    const lamports = reclaimableLamports(item);
    const headline =
      lamports > 0n
        ? formatLamports(lamports)
        : amount > 0n
          ? formatPortfolioAmount(amount, item.mint, activeCluster)
          : null;
    const content = (
      <>
        <span className="flex w-full flex-wrap items-center gap-2">
          {kindLabel ? (
            <span className="text-xs font-semibold text-[var(--muted)]">{kindLabel}</span>
          ) : null}
          {status ? (
            <StatusPill tone={PORTFOLIO_STATUS_TONES[item.status.trim().toUpperCase()]}>
              {status}
            </StatusPill>
          ) : null}
          {openable ? (
            <ArrowRight
              aria-hidden
              className="ml-auto h-4 w-4 shrink-0 text-[var(--muted)] transition-transform group-hover:translate-x-0.5"
            />
          ) : null}
        </span>
        <span className="block w-full min-w-0">
          {headline ? (
            <span
              title={lamports > 0n ? `${item.lamports} lamports` : item.amount}
              className={`block break-all font-mono-tabular text-xl font-semibold tracking-tight ${
                allowReclaim ? "text-[var(--yes-fg)]" : ""
              }`}
            >
              {headline}
            </span>
          ) : null}
          {action ? <span className="mt-1 block text-sm font-medium">{action}</span> : null}
        </span>
        <span className="flex w-full flex-wrap gap-x-4 gap-y-1 font-mono-tabular text-xs text-[var(--muted)]">
          <span title={item.market}>{shortenAddress(item.market)}</span>
          {item.account && item.account !== item.market ? (
            <span title={item.account}>{shortenAddress(item.account)}</span>
          ) : null}
          {item.program ? (
            <span title={item.program}>{shortenAddress(item.program)}</span>
          ) : null}
        </span>
      </>
    );
    const bodyClass = "flex w-full flex-1 flex-col items-start gap-3 p-4 text-left";
    return (
      <li
        key={`${item.key}:${index}`}
        className={`group flex min-w-0 flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)] transition ${
          openable
            ? "focus-within:border-[var(--border-strong)] hover:border-[var(--border-strong)] hover:shadow-[0_8px_24px_rgba(0,0,0,0.08)]"
            : ""
        }`}
      >
        {openable ? (
          <button
            type="button"
            onClick={() => openMarket(item)}
            className={`${bodyClass} rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]`}
          >
            {content}
          </button>
        ) : (
          <div className={bodyClass}>{content}</div>
        )}
        {canReclaim ? (
          <div className="border-t border-[var(--border)] p-3">
            <button
              type="button"
              onClick={() => void handleReclaimRent(item)}
              disabled={reclaimingKey !== null}
              className={`${SECONDARY_BUTTON_CLASS} w-full`}
            >
              {reclaimingKey === item.key ? <Spinner /> : null}
              {dict.rentReclaim.action}
            </button>
          </div>
        ) : null}
      </li>
    );
  };

  // KPI cards stay account-wide; the kind filter only narrows the lists.
  const renderSection = (
    title: string,
    sectionItems: readonly SolanaPortfolioItem[],
    allowReclaim = false,
  ) => {
    const items = sectionItems.filter(
      (item) => kindFilter === "all" || item.kind === kindFilter,
    );
    return (
      <Card title={title} badge={<StatusPill>{items.length.toString()}</StatusPill>}>
        {items.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--border)] px-4 py-8 text-center text-sm text-[var(--muted)]">
            {dict.portfolio.emptySection}
          </p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {items.map((item, index) => renderItem(item, index, allowReclaim))}
          </ul>
        )}
      </Card>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-2xl">
          <h1 className="text-3xl font-semibold tracking-tight">{dict.portfolio.title}</h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">
            {dict.portfolio.subtitle}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={source === "indexer" ? "yes" : "neutral"}>
            {source === "indexer"
              ? dict.portfolio.sourceIndexer
              : dict.portfolio.sourceDirectRpc}
          </StatusPill>
          <button
            type="button"
            onClick={refresh}
            className={SMALL_BUTTON_CLASS}
          >
            <RefreshCw
              aria-hidden
              className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`}
            />
            {dict.portfolio.refreshAction}
          </button>
        </div>
      </div>

      {!walletPublicKey ? (
        <InlineAlert tone="plain">{dict.solana.wallet.connect}</InlineAlert>
      ) : null}
      {loadError ? <InlineAlert tone="strong">{dict.common.rpcError}</InlineAlert> : null}
      {reclaimError ? <InlineAlert tone="strong">{reclaimError}</InlineAlert> : null}
      {reclaimNotice ? <InlineAlert tone="success">{reclaimNotice}</InlineAlert> : null}

      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <PortfolioKpiCard
          label={dict.uiV2.kpiActiveCount}
          value={snapshot.activePositions.length.toString()}
          details={describeTotals(snapshot.activePositions)}
          tone="neutral"
        />
        <PortfolioKpiCard
          label={dict.uiV2.kpiPendingCount}
          value={snapshot.pendingActions.length.toString()}
          tone={snapshot.pendingActions.length > 0 ? "warn" : "neutral"}
        />
        <PortfolioKpiCard
          label={dict.uiV2.kpiClaimableCount}
          value={snapshot.claimablePayouts.length.toString()}
          details={describeTotals(snapshot.claimablePayouts)}
          tone={snapshot.claimablePayouts.length > 0 ? "yes" : "neutral"}
        />
        <PortfolioKpiCard
          label={dict.uiV2.kpiRentReclaimable}
          value={formatLamports(totalReclaimable)}
          tone={totalReclaimable > 0n ? "yes" : "neutral"}
        />
      </dl>

      {isLoading ? (
        <div
          role="status"
          className="flex items-center gap-2 text-sm text-[var(--muted)]"
        >
          <Spinner />
          {dict.common.loading}
        </div>
      ) : null}

      <FilterPills
        label={dict.solana.program.marketKindLabel}
        filter={kindFilter}
        filters={[
          { value: "all", label: dict.uiV2.allMarketsTab },
          { value: "core", label: dict.nav.core },
          { value: "pool", label: dict.nav.pool },
          { value: "order", label: dict.order.title },
        ]}
        onFilterChange={setKindFilter}
      />

      <div className="grid items-start gap-6 lg:grid-cols-2">
        {renderSection(dict.portfolio.activePositions, snapshot.activePositions)}
        {renderSection(dict.portfolio.pendingActions, snapshot.pendingActions)}
        {renderSection(dict.portfolio.claimablePayouts, snapshot.claimablePayouts)}
        {renderSection(dict.portfolio.reclaimableRent, snapshot.reclaimableRent, true)}
      </div>

      <UxDiagnosticsCard />
    </div>
  );
}
