import { encode } from "uqr";

/** Minimal slice of `Navigator` used by the Web Share API helpers. */
export interface ShareCapableNavigator {
  share?: (data: ShareData) => Promise<void>;
  canShare?: (data?: ShareData) => boolean;
}

export type NativeShareResult = "shared" | "aborted" | "unsupported" | "failed";

/** True when `navigator.share` exists and accepts `data` (when `canShare` is available). */
export function canUseNativeShare(
  nav: ShareCapableNavigator | null | undefined,
  data?: ShareData,
): boolean {
  if (!nav || typeof nav.share !== "function") return false;
  if (data && typeof nav.canShare === "function") {
    try {
      return nav.canShare(data);
    } catch {
      return false;
    }
  }
  return true;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

/**
 * Opens the OS share sheet. A dismissed sheet rejects with `AbortError`, which is
 * a user choice rather than a failure, so it is reported as `"aborted"`.
 */
export async function shareNatively(
  nav: ShareCapableNavigator | null | undefined,
  data: ShareData,
): Promise<NativeShareResult> {
  if (!canUseNativeShare(nav, data)) return "unsupported";
  try {
    await nav!.share!(data);
    return "shared";
  } catch (error) {
    return isAbortError(error) ? "aborted" : "failed";
  }
}

export interface QrSvgModel {
  /** Width and height in modules, quiet zone included. */
  readonly size: number;
  /** One path covering every dark module, for `fill="currentColor"`. */
  readonly path: string;
}

/**
 * Encodes `value` as a QR code and returns a single SVG path of its dark modules,
 * so the caller controls colors through CSS (`currentColor`) instead of the
 * hard-coded black and white of `renderSVG`. Returns `null` when `value` does not
 * fit in a QR code.
 */
export function buildQrSvgModel(value: string, border = 2): QrSvgModel | null {
  if (!value) return null;
  let result: ReturnType<typeof encode>;
  try {
    result = encode(value, { ecc: "M", border });
  } catch {
    return null;
  }
  const segments: string[] = [];
  result.data.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < row.length && row[x]) x += 1;
      segments.push(`M${start} ${y}h${x - start}v1h-${x - start}z`);
    }
  });
  return { size: result.size, path: segments.join("") };
}
