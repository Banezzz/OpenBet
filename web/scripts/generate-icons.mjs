#!/usr/bin/env node
/**
 * Rasterises the monochrome OpenBet mark into the PWA / favicon PNG set with
 * Playwright Chromium (already a devDependency), so no native image tooling is
 * required. Re-run after editing the artwork and commit the outputs:
 *
 *   node web/scripts/generate-icons.mjs
 *
 * Outputs (relative to web/public):
 *   icon.svg                     source artwork (rounded, transparent corners)
 *   icons/icon-192.png           "any" purpose launcher icon
 *   icons/icon-512.png           "any" purpose launcher icon
 *   icons/icon-maskable-512.png  full-bleed, mark inside the 80% safe zone
 *   icons/apple-touch-icon.png   180x180 opaque (iOS applies its own mask)
 *   icons/badge-96.png           white silhouette for Android notification badges
 *   icons/favicon-32.png         32x32 favicon
 *   favicon.ico                  PNG-in-ICO wrapper of the 32x32 favicon
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");
const ICONS_DIR = path.join(PUBLIC_DIR, "icons");

const INK = "#09090b";
const PAPER = "#fafafa";

/** Ring + filled left half: an "O" split into two sides of a bet. */
function markPaths(color) {
  return [
    `<circle cx="256" cy="256" r="136" fill="none" stroke="${color}" stroke-width="40"/>`,
    `<path d="M256 164a92 92 0 0 0 0 184z" fill="${color}"/>`,
  ].join("");
}

export function roundedIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="${INK}"/>${markPaths(PAPER)}</svg>`;
}

/**
 * Full-bleed square. The mark's outer radius (156px) stays inside the maskable
 * safe-zone circle (radius 0.4 * 512 = 204.8px), so any platform mask keeps it.
 */
export function fullBleedIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="${INK}"/>${markPaths(PAPER)}</svg>`;
}

/** Transparent background, white mark: Android uses only the alpha channel. */
export function badgeSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="64 64 384 384">${markPaths("#ffffff")}</svg>`;
}

/** Wraps a PNG in a single-image ICO container (PNG payloads are valid since Vista). */
export function pngToIco(png, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0);
  entry.writeUInt8(size >= 256 ? 0 : size, 1);
  entry.writeUInt8(0, 2);
  entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(header.length + entry.length, 12);
  return Buffer.concat([header, entry, png]);
}

async function rasterise(page, svg, size) {
  await page.setViewportSize({ width: size, height: size });
  const sized = svg.replace("<svg ", `<svg width="${size}" height="${size}" `);
  await page.setContent(
    `<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent}svg{display:block}</style></head><body>${sized}</body></html>`,
  );
  return page.screenshot({
    type: "png",
    omitBackground: true,
    clip: { x: 0, y: 0, width: size, height: size },
  });
}

async function main() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(PUBLIC_DIR, "icon.svg"),
    [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="OpenBet">',
      `  <rect width="512" height="512" rx="112" fill="${INK}"/>`,
      `  <circle cx="256" cy="256" r="136" fill="none" stroke="${PAPER}" stroke-width="40"/>`,
      `  <path d="M256 164a92 92 0 0 0 0 184z" fill="${PAPER}"/>`,
      "</svg>",
      "",
    ].join("\n"),
  );

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    const outputs = [
      ["icons/icon-192.png", roundedIconSvg(), 192],
      ["icons/icon-512.png", roundedIconSvg(), 512],
      ["icons/icon-maskable-512.png", fullBleedIconSvg(), 512],
      ["icons/apple-touch-icon.png", fullBleedIconSvg(), 180],
      ["icons/badge-96.png", badgeSvg(), 96],
      ["icons/favicon-32.png", roundedIconSvg(), 32],
    ];
    for (const [relative, svg, size] of outputs) {
      const png = await rasterise(page, svg, size);
      fs.writeFileSync(path.join(PUBLIC_DIR, relative), png);
      if (relative === "icons/favicon-32.png") {
        fs.writeFileSync(path.join(PUBLIC_DIR, "favicon.ico"), pngToIco(png, size));
      }
      console.log(`wrote public/${relative} (${size}x${size}, ${png.length} bytes)`);
    }
  } finally {
    await browser.close();
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`generate-icons failed: ${error.message}`);
    process.exitCode = 1;
  });
}
