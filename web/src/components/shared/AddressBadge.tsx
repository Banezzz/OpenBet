"use client";

import React, { useEffect, useState } from "react";

import {
  findAddressBookMatches,
  lookupAddressNickname,
  normalizeBookAddress,
  removeAddressBookEntry,
  upsertAddressBookEntry,
  useAddressBook,
  type AddressBookFamily,
} from "../../lib/address-book";
import {
  isEnsLikeName,
  isSnsName,
  resolveDisplayLabel,
  resolveEvmAddressToName,
  resolveInputToAddress,
  resolveSnsAddressToName,
} from "../../lib/name-resolution";
import { useI18n } from "../Providers";
import { INPUT_CLASS, SMALL_BUTTON_CLASS, Spinner } from "../ui";

const FOCUS_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]";

export interface AddressBadgeProps {
  family: AddressBookFamily;
  address: string;
  /** Shows the compact inline edit-nickname popover trigger. Defaults to true. */
  editable?: boolean;
  /** Opt-in background ENS/SNS reverse lookup when no local nickname exists. */
  enableRemoteLookup?: boolean;
  /** Show the shortened hex/Base58 alongside a friend or domain label. */
  showShortAddress?: boolean;
  className?: string;
}

/**
 * Displays a local friend nickname (priority 1), resolved `.eth` / `.sol`
 * name (priority 2), or shortened address fallback, with a full-address
 * tooltip and optional inline edit-nickname popover.
 */
export function AddressBadge({
  family,
  address,
  editable = true,
  enableRemoteLookup = false,
  showShortAddress = false,
  className = "",
}: AddressBadgeProps) {
  const { dict } = useI18n();
  const snapshot = useAddressBook();
  const [remoteName, setRemoteName] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const normalized = normalizeBookAddress(family, address);
  const resolved = resolveDisplayLabel({ family, address, snapshot });

  useEffect(() => {
    setRemoteName(null);
    if (!enableRemoteLookup || !normalized || resolved.source === "friend") return;
    let cancelled = false;
    const lookup =
      family === "evm"
        ? resolveEvmAddressToName(normalized.displayAddress)
        : resolveSnsAddressToName(normalized.displayAddress);
    void lookup.then((name) => {
      if (!cancelled && name) setRemoteName(name);
    });
    return () => {
      cancelled = true;
    };
  }, [enableRemoteLookup, family, normalized, resolved.source]);

  const displayLabel =
    resolved.source === "friend"
      ? resolved.label
      : remoteName ?? resolved.label;
  const isNamed = resolved.source !== "address" || remoteName !== null;

  const openEditor = () => {
    const existing = lookupAddressNickname(family, address, snapshot);
    setDraft(existing ?? "");
    setError(null);
    setEditing((current) => !current);
  };

  const handleSave = () => {
    const result = upsertAddressBookEntry(family, address, draft);
    if (!result.ok) {
      setError(
        result.error === "invalid-nickname"
          ? dict.addressBook.invalidNickname
          : dict.addressBook.invalidAddress,
      );
      return;
    }
    setError(null);
    setEditing(false);
  };

  const handleRemove = () => {
    removeAddressBookEntry(family, address);
    setError(null);
    setEditing(false);
  };

  const hasSavedNickname = resolved.source === "friend";

  return (
    <span className={`relative inline-flex max-w-full items-center gap-1.5 ${className}`}>
      <span
        title={resolved.fullAddress}
        className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs ${
          isNamed
            ? "border-[var(--border-strong)] bg-[var(--surface-elevated)] font-medium text-[var(--fg)]"
            : "border-[var(--border)] bg-[var(--surface)] font-mono-tabular text-[var(--fg)]"
        }`}
      >
        <span className="truncate">{displayLabel}</span>
        {showShortAddress && isNamed ? (
          <span className="shrink-0 font-mono-tabular text-[11px] text-[var(--muted)]">
            {resolved.shortAddress}
          </span>
        ) : null}
      </span>

      {editable && normalized ? (
        <button
          type="button"
          onClick={openEditor}
          aria-label={dict.addressBook.editAction}
          title={dict.addressBook.editAction}
          aria-expanded={editing}
          className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--fg)] ${FOCUS_CLASS}`}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-3 w-3"
          >
            <path d="M11.5 2.5 13.5 4.5 5.5 12.5 2.5 13.5 3.5 10.5Z" />
          </svg>
        </button>
      ) : null}

      {editing ? (
        <div
          role="dialog"
          aria-label={dict.addressBook.editAction}
          className="absolute left-0 top-full z-40 mt-1.5 w-64 max-w-[calc(100vw-2rem)] space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] p-3 shadow-[0_12px_32px_rgba(0,0,0,0.16)]"
        >
          <p className="truncate font-mono-tabular text-[11px] text-[var(--muted)]">
            {resolved.fullAddress}
          </p>
          <input
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={dict.addressBook.nicknamePlaceholder}
            maxLength={48}
            className={`${INPUT_CLASS} py-1.5 text-xs`}
          />
          {error ? <p className="text-[11px] font-medium text-[var(--no-fg)]">{error}</p> : null}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleSave}
              className="rounded-lg border border-[var(--accent)] bg-[var(--accent)] px-2.5 py-1 text-xs font-semibold text-[var(--accent-fg)] transition hover:opacity-90"
            >
              {dict.addressBook.saveAction}
            </button>
            {hasSavedNickname ? (
              <button type="button" onClick={handleRemove} className={SMALL_BUTTON_CLASS}>
                {dict.addressBook.removeAction}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setEditing(false)}
              className={SMALL_BUTTON_CLASS}
            >
              {dict.common.cancel}
            </button>
          </div>
        </div>
      ) : null}
    </span>
  );
}

/**
 * Mounted ONLY when the user types an `.eth` / `.base.eth` / `.sol` name,
 * keeping normal renders completely free of `useState` hooks.
 */
function NameLookupChip({
  family,
  query,
  onResolved,
}: {
  family: AddressBookFamily;
  query: string;
  onResolved: (address: string) => void;
}) {
  const { dict } = useI18n();
  const [resolving, setResolving] = useState(false);
  const [notFound, setNotFound] = useState(false);

  const handleResolve = async () => {
    setResolving(true);
    setNotFound(false);
    try {
      const result = await resolveInputToAddress({ family, query });
      if (result) {
        onResolved(result.address);
      } else {
        setNotFound(true);
      }
    } finally {
      setResolving(false);
    }
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        disabled={resolving}
        onClick={() => void handleResolve()}
        className={`inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--fg)] transition hover:bg-[var(--surface)] disabled:opacity-50 ${FOCUS_CLASS}`}
      >
        {resolving ? <Spinner className="h-3 w-3" /> : null}
        <span>
          {resolving
            ? dict.addressBook.resolvingName
            : `${dict.addressBook.resolveNameAction}: ${query.trim()}`}
        </span>
      </button>
      {notFound ? (
        <span className="text-[11px] font-medium text-[var(--muted)]">
          {dict.addressBook.nameNotFound}
        </span>
      ) : null}
    </span>
  );
}

export interface FriendAddressQuickPickProps {
  family: AddressBookFamily;
  value: string;
  onSelect: (address: string) => void;
}

/**
 * Quick-pick chip strip next to opponent / witness / arbiter address inputs.
 *
 * Uses `useSyncExternalStore` (zero `useState` during normal/SSR renders) so
 * positional `useState` test queues in desks remain untouched. Renders `null`
 * when no saved friends exist and the input is not a domain name.
 */
export function FriendAddressQuickPick({
  family,
  value,
  onSelect,
}: FriendAddressQuickPickProps) {
  const { dict } = useI18n();
  const snapshot = useAddressBook();
  const trimmed = value.trim();

  const matchedNickname = lookupAddressNickname(family, trimmed, snapshot);
  const suggestions = findAddressBookMatches(family, trimmed, snapshot).slice(0, 6);
  const canResolveDomain =
    family === "evm" ? isEnsLikeName(trimmed) : isSnsName(trimmed);

  if (!matchedNickname && suggestions.length === 0 && !canResolveDomain) {
    return null;
  }

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {matchedNickname ? (
        <span
          title={trimmed}
          className="inline-flex items-center rounded-full border border-[var(--yes-border)] bg-[var(--yes-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--yes-fg)]"
        >
          {matchedNickname}
        </span>
      ) : null}

      {!matchedNickname && suggestions.length > 0 ? (
        <>
          <span className="text-[11px] text-[var(--muted)]">
            {dict.addressBook.savedFriendsLabel}:
          </span>
          {suggestions.map((entry) => (
            <button
              key={entry.address}
              type="button"
              title={entry.displayAddress}
              onClick={() => onSelect(entry.displayAddress)}
              className={`inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-0.5 text-xs font-medium text-[var(--fg)] transition hover:border-[var(--border-strong)] hover:bg-[var(--surface-elevated)] ${FOCUS_CLASS}`}
            >
              <span className="truncate">{entry.nickname}</span>
              <span className="font-mono-tabular text-[10px] text-[var(--muted)]">
                {family === "evm"
                  ? `${entry.displayAddress.slice(0, 6)}…${entry.displayAddress.slice(-4)}`
                  : `${entry.displayAddress.slice(0, 4)}…${entry.displayAddress.slice(-4)}`}
              </span>
            </button>
          ))}
        </>
      ) : null}

      {canResolveDomain ? (
        <NameLookupChip family={family} query={trimmed} onResolved={onSelect} />
      ) : null}
    </div>
  );
}
