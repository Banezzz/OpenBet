import { describe, expect, it } from "vitest";

import { isIosDevice, isIosSafari, serviceWorkerScope, serviceWorkerUrl } from "../lib/pwa";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.6312.52 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36";

describe("PWA platform helpers", () => {
  it("targets the Add to Home Screen hint at iOS Safari only", () => {
    expect(isIosSafari({ userAgent: IPHONE_SAFARI })).toBe(true);
    expect(isIosSafari({ userAgent: IPHONE_CHROME })).toBe(false);
    expect(isIosSafari({ userAgent: ANDROID_CHROME })).toBe(false);
    // iPadOS reports a desktop Mac UA but exposes multi-touch.
    expect(isIosDevice({ userAgent: IPAD_DESKTOP_UA, platform: "MacIntel", maxTouchPoints: 5 })).toBe(true);
    expect(isIosSafari({ userAgent: IPAD_DESKTOP_UA, platform: "MacIntel", maxTouchPoints: 5 })).toBe(true);
    expect(isIosSafari({ userAgent: IPAD_DESKTOP_UA, platform: "MacIntel", maxTouchPoints: 0 })).toBe(false);
  });

  it("registers the worker at the base path with a matching scope", () => {
    expect(serviceWorkerUrl("")).toBe("/sw.js");
    expect(serviceWorkerScope("")).toBe("/");
    expect(serviceWorkerUrl("/OpenBet")).toBe("/OpenBet/sw.js");
    expect(serviceWorkerScope("/OpenBet")).toBe("/OpenBet/");
  });
});
