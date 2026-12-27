import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  CLOSE_DEADLINE_PRESETS,
  DAY_SECONDS,
  DEFAULT_DISPUTE_BUFFER_SECONDS,
  DISPUTE_BUFFER_PRESETS,
  EXPIRY_DEADLINE_PRESETS,
  HOUR_SECONDS,
  MIN_DISPUTE_BUFFER_SECONDS,
  MIN_EXPIRY_GAP_SECONDS,
  applyClosePreset,
  applyDisputeBufferPreset,
  applyExpiryPreset,
  ceilToMinute,
  describeDeadlineTimeline,
  formatRelativeSpan,
  matchesPresetOffset,
  resolveAnchorNow,
} from "../lib/deadline-presets";
import { timestampToDateTimeLocal } from "../components/guards";
import { DeadlineScheduleBuilder } from "../components/shared/DeadlineScheduleBuilder";

(globalThis as unknown as { React: typeof React }).React = React;

vi.mock("../components/Providers", async () => {
  const i18n = await vi.importActual<typeof import("../i18n")>("../i18n");
  return {
    useI18n: () => ({
      locale: "en" as const,
      setLocale: () => {},
      dict: i18n.getDictionary("en"),
    }),
  };
});

describe("deadline-presets", () => {
  const CHAIN_NOW = 1_750_000_000n;

  it("anchors to chainNow when available and falls back cleanly when null or non-positive", () => {
    expect(resolveAnchorNow(CHAIN_NOW, 999_000)).toBe(CHAIN_NOW);
    expect(resolveAnchorNow(null, 1_700_000_500_000)).toBe(1_700_000_500n);
    expect(resolveAnchorNow(0n, 1_700_000_999_000)).toBe(1_700_000_999n);
    expect(resolveAnchorNow(-10n, 500)).toBe(1n);
  });

  it("maintains strict ordering anchorNow < close < expiry < resolve for every close preset", () => {
    for (const preset of CLOSE_DEADLINE_PRESETS) {
      const schedule = applyClosePreset({
        anchorNow: CHAIN_NOW,
        closeOffset: preset.offsetSeconds,
        currentExpiry: null,
        currentResolve: null,
      });
      expect(schedule.close).toBe(CHAIN_NOW + preset.offsetSeconds);
      expect(schedule.close).toBeGreaterThan(CHAIN_NOW);
      expect(schedule.expiry).toBeGreaterThanOrEqual(schedule.close + MIN_EXPIRY_GAP_SECONDS);
      expect(schedule.resolve).toBe(schedule.expiry + DEFAULT_DISPUTE_BUFFER_SECONDS);
    }
  });

  it("pushes downstream expiry and resolve forward when close overtakes them", () => {
    const schedule = applyClosePreset({
      anchorNow: CHAIN_NOW,
      closeOffset: 7n * DAY_SECONDS,
      currentExpiry: CHAIN_NOW + 2n * DAY_SECONDS,
      currentResolve: CHAIN_NOW + 3n * DAY_SECONDS,
    });
    expect(schedule.close).toBe(CHAIN_NOW + 7n * DAY_SECONDS);
    expect(schedule.expiry).toBe(CHAIN_NOW + 8n * DAY_SECONDS);
    expect(schedule.resolve).toBe(schedule.expiry + DEFAULT_DISPUTE_BUFFER_SECONDS);
  });

  it("preserves existing expiry and resolve when they already satisfy minimum buffers", () => {
    const farExpiry = CHAIN_NOW + 10n * DAY_SECONDS;
    const farResolve = farExpiry + 3n * DAY_SECONDS;
    const schedule = applyClosePreset({
      anchorNow: CHAIN_NOW,
      closeOffset: 6n * HOUR_SECONDS,
      currentExpiry: farExpiry,
      currentResolve: farResolve,
    });
    expect(schedule.close).toBe(CHAIN_NOW + 6n * HOUR_SECONDS);
    expect(schedule.expiry).toBe(farExpiry);
    expect(schedule.resolve).toBe(farResolve);
  });

  it("pulls close earlier when expiry preset is shorter than current close", () => {
    const schedule = applyExpiryPreset({
      anchorNow: CHAIN_NOW,
      expiryOffset: 2n * HOUR_SECONDS,
      currentClose: CHAIN_NOW + 24n * HOUR_SECONDS,
      currentResolve: CHAIN_NOW + 3n * DAY_SECONDS,
    });
    expect(schedule.expiry).toBe(CHAIN_NOW + 2n * HOUR_SECONDS);
    expect(schedule.close).toBe(CHAIN_NOW + 1n * HOUR_SECONDS);
    expect(schedule.close).toBeGreaterThan(CHAIN_NOW);
    expect(schedule.close).toBeLessThan(schedule.expiry);
    expect(schedule.resolve).toBeGreaterThanOrEqual(
      schedule.expiry + MIN_DISPUTE_BUFFER_SECONDS,
    );
  });

  it("maintains strict ordering for every expiry preset from any starting state", () => {
    for (const preset of EXPIRY_DEADLINE_PRESETS) {
      const fromEmpty = applyExpiryPreset({
        anchorNow: CHAIN_NOW,
        expiryOffset: preset.offsetSeconds,
        currentClose: null,
        currentResolve: null,
      });
      expect(fromEmpty.close).toBeGreaterThan(CHAIN_NOW);
      expect(fromEmpty.expiry).toBe(CHAIN_NOW + preset.offsetSeconds);
      expect(fromEmpty.expiry).toBeGreaterThan(fromEmpty.close);
      expect(fromEmpty.resolve).toBe(fromEmpty.expiry + DEFAULT_DISPUTE_BUFFER_SECONDS);
    }
  });

  it("applies dispute buffer presets (+24h / +48h) and bootstraps missing timestamps", () => {
    for (const preset of DISPUTE_BUFFER_PRESETS) {
      const bootstrapped = applyDisputeBufferPreset({
        anchorNow: CHAIN_NOW,
        bufferOffset: preset.offsetSeconds,
        currentClose: null,
        currentExpiry: null,
      });
      expect(bootstrapped.close).toBe(CHAIN_NOW + DAY_SECONDS);
      expect(bootstrapped.expiry).toBe(CHAIN_NOW + 2n * DAY_SECONDS);
      expect(bootstrapped.resolve - bootstrapped.expiry).toBe(preset.offsetSeconds);
    }
  });

  it("handles degenerate zero/negative offsets safely without violating ordering", () => {
    const badClose = applyClosePreset({
      anchorNow: CHAIN_NOW,
      closeOffset: 0n,
      currentExpiry: CHAIN_NOW - 100n,
      currentResolve: CHAIN_NOW - 50n,
    });
    expect(badClose.close).toBeGreaterThan(CHAIN_NOW);
    expect(badClose.expiry).toBeGreaterThan(badClose.close);
    expect(badClose.resolve).toBeGreaterThan(badClose.expiry);

    const badExpiry = applyExpiryPreset({
      anchorNow: CHAIN_NOW,
      expiryOffset: 0n,
      currentClose: CHAIN_NOW + 999_999n,
      currentResolve: null,
    });
    expect(badExpiry.close).toBeGreaterThan(CHAIN_NOW);
    expect(badExpiry.expiry).toBeGreaterThan(badExpiry.close);
    expect(badExpiry.resolve).toBeGreaterThan(badExpiry.expiry);
  });

  it("formats relative spans and describes timeline validity accurately", () => {
    expect(formatRelativeSpan(0n)).toBe("0m");
    expect(formatRelativeSpan(90n)).toBe("2m");
    expect(formatRelativeSpan(6n * HOUR_SECONDS)).toBe("6h");
    expect(formatRelativeSpan(90n * 60n)).toBe("1h 30m");
    expect(formatRelativeSpan(3n * DAY_SECONDS)).toBe("3d");
    expect(formatRelativeSpan(36n * HOUR_SECONDS)).toBe("1d 12h");

    const valid = describeDeadlineTimeline({
      anchorNow: CHAIN_NOW,
      close: CHAIN_NOW + 6n * HOUR_SECONDS,
      expiry: CHAIN_NOW + 3n * DAY_SECONDS,
      resolve: CHAIN_NOW + 5n * DAY_SECONDS,
    });
    expect(valid.valid).toBe(true);
    expect(valid.closeInLabel).toBe("6h");
    expect(valid.expiryInLabel).toBe("3d");
    expect(valid.disputeBufferLabel).toBe("2d");

    const invalid = describeDeadlineTimeline({
      anchorNow: CHAIN_NOW,
      close: CHAIN_NOW + 3n * DAY_SECONDS,
      expiry: CHAIN_NOW + 2n * DAY_SECONDS,
      resolve: CHAIN_NOW + 4n * DAY_SECONDS,
    });
    expect(invalid.valid).toBe(false);

    expect(matchesPresetOffset(3_620n, HOUR_SECONDS)).toBe(true);
    expect(matchesPresetOffset(3_700n, HOUR_SECONDS)).toBe(false);
    expect(matchesPresetOffset(null, HOUR_SECONDS)).toBe(false);
  });

  it("renders quick-pick presets and 3-node timeline without <label> tags", () => {
    const alignedNow = ceilToMinute(CHAIN_NOW);
    expect(alignedNow % 60n).toBe(0n);
    const html = renderToStaticMarkup(
      React.createElement(DeadlineScheduleBuilder, {
        now: alignedNow,
        closeValue: timestampToDateTimeLocal(alignedNow + 6n * HOUR_SECONDS),
        expiryValue: timestampToDateTimeLocal(alignedNow + 3n * DAY_SECONDS),
        resolveValue: timestampToDateTimeLocal(alignedNow + 5n * DAY_SECONDS),
        closeLabel: "Accept deadline",
        expiryLabel: "Expiry",
        resolveLabel: "Resolve deadline",
        onApply: () => {},
      }),
    );
    expect(html).toContain("+1h");
    expect(html).toContain("+6h");
    expect(html).toContain("+24h");
    expect(html).toContain("+3d");
    expect(html).toContain("+7d");
    expect(html).toContain("+30d");
    expect(html).toContain("Closes in 6h");
    expect(html).toContain("Expires in 3d");
    expect(html).toContain("Dispute buffer 2d");
    // Must not render <label> elements that could hijack Playwright fieldControl lookups.
    expect(html).not.toContain("<label");
  });
});
