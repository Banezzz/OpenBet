"use client";

import React, { useState } from "react";

import { formatTemplate } from "../i18n";
import {
  exportAddressBookJson,
  importAddressBookJson,
  listAddressBookEntries,
  removeAddressBookEntry,
  upsertAddressBookEntry,
  useAddressBook,
  type AddressBookEntry,
  type AddressBookFamily,
} from "../lib/address-book";
import {
  isEnsLikeName,
  isSnsName,
  resolveInputToAddress,
} from "../lib/name-resolution";
import { useI18n } from "./Providers";
import { AddressBadge } from "./shared/AddressBadge";
import {
  CopyButton,
  Field,
  InlineAlert,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
} from "./ui";

export function AddressBookSection({ family }: { family: AddressBookFamily }) {
  const { dict } = useI18n();
  const snapshot = useAddressBook();
  const copy = dict.addressBook;

  const [nickname, setNickname] = useState("");
  const [addressInput, setAddressInput] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importMessage, setImportMessage] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const entries = listAddressBookEntries(family, snapshot);
  const canResolveDomain =
    family === "evm" ? isEnsLikeName(addressInput) : isSnsName(addressInput);
  const exportPayload = exportAddressBookJson(snapshot);

  const handleSave = async () => {
    setFormError(null);
    let targetAddress = addressInput.trim();
    if (canResolveDomain) {
      setResolving(true);
      try {
        const resolved = await resolveInputToAddress({ family, query: targetAddress });
        if (!resolved) {
          setFormError(copy.nameNotFound);
          return;
        }
        targetAddress = resolved.address;
      } finally {
        setResolving(false);
      }
    }

    const result = upsertAddressBookEntry(family, targetAddress, nickname);
    if (!result.ok) {
      setFormError(
        result.error === "invalid-nickname" ? copy.invalidNickname : copy.invalidAddress,
      );
      return;
    }
    setNickname("");
    setAddressInput("");
    setFormError(null);
  };

  const handleEdit = (entry: AddressBookEntry) => {
    setNickname(entry.nickname);
    setAddressInput(entry.displayAddress);
    setFormError(null);
  };

  const handleImport = () => {
    setImportError(null);
    setImportMessage(null);
    const result = importAddressBookJson(importText, "merge");
    if (!result.ok) {
      setImportError(copy.invalidImport);
      return;
    }
    setImportMessage(formatTemplate(copy.importedCount, { count: result.imported }));
    setImportText("");
  };

  return (
    <section className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
      <div>
        <h3 className="text-sm font-semibold tracking-tight">{copy.title}</h3>
        <p className="mt-1 text-xs text-[var(--muted)]">{copy.description}</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={copy.nicknameLabel}>
          <input
            type="text"
            value={nickname}
            onChange={(event) => setNickname(event.target.value)}
            placeholder={copy.nicknamePlaceholder}
            maxLength={48}
            className={INPUT_CLASS}
          />
        </Field>
        <Field label={copy.addressLabel}>
          <input
            type="text"
            value={addressInput}
            onChange={(event) => setAddressInput(event.target.value)}
            placeholder={
              family === "evm" ? copy.evmAddressPlaceholder : copy.solanaAddressPlaceholder
            }
            spellCheck={false}
            autoComplete="off"
            className={`${INPUT_CLASS} font-mono-tabular`}
          />
        </Field>
      </div>

      {formError ? <InlineAlert tone="warn">{formError}</InlineAlert> : null}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={resolving}
          onClick={() => void handleSave()}
          className={PRIMARY_BUTTON_CLASS}
        >
          {resolving ? <Spinner /> : null}
          {resolving ? copy.resolvingName : copy.addAction}
        </button>
        <CopyButton
          value={exportPayload}
          label={copy.exportAction}
          className={SECONDARY_BUTTON_CLASS}
        />
        <button
          type="button"
          onClick={() => {
            setImportOpen((current) => !current);
            setImportError(null);
            setImportMessage(null);
          }}
          className={SECONDARY_BUTTON_CLASS}
        >
          {copy.importAction}
        </button>
      </div>

      {importOpen ? (
        <div className="space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5">
          <textarea
            value={importText}
            onChange={(event) => setImportText(event.target.value)}
            placeholder={copy.importPlaceholder}
            rows={4}
            spellCheck={false}
            className={`${INPUT_CLASS} font-mono-tabular text-xs`}
          />
          {importError ? <InlineAlert tone="warn">{importError}</InlineAlert> : null}
          {importMessage ? <InlineAlert tone="plain">{importMessage}</InlineAlert> : null}
          <button
            type="button"
            onClick={handleImport}
            disabled={importText.trim() === ""}
            className={SMALL_BUTTON_CLASS}
          >
            {copy.importAction}
          </button>
        </div>
      ) : null}

      {entries.length === 0 ? (
        <p className="text-xs text-[var(--muted)]">{copy.empty}</p>
      ) : (
        <ul className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border)] bg-[var(--surface)]">
          {entries.map((entry) => (
            <li
              key={entry.address}
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <AddressBadge
                  family={family}
                  address={entry.displayAddress}
                  editable={false}
                  showShortAddress
                />
                <p className="truncate font-mono-tabular text-[11px] text-[var(--muted)]">
                  {entry.displayAddress}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleEdit(entry)}
                  className={SMALL_BUTTON_CLASS}
                >
                  {copy.editAction}
                </button>
                <button
                  type="button"
                  onClick={() => removeAddressBookEntry(family, entry.displayAddress)}
                  className={SMALL_BUTTON_CLASS}
                >
                  {copy.removeAction}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
