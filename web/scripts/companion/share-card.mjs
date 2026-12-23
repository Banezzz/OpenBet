/**
 * Zero-dependency social preview card service for OpenBet companion markets.
 *
 * Renders:
 *   - 1200x630 monochrome PNG via pure-JS pixels + `node:zlib` + IEEE CRC32
 *   - SVG with strict CSP and XML-escaped UTF-8 titles
 *   - HTML share page with Open Graph / Twitter meta tags
 *
 * All market data is read strictly from SQLite (no upstream RPC calls).
 */

import zlib from "node:zlib";

/* -------------------------------------------------------------------------- */
/* CRC32 + PNG encoder                                                        */
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crcBuf]);
}

/**
 * Encodes an 8-bit grayscale pixel buffer as a PNG image.
 */
export function encodeGrayscalePng(width, height, pixels) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("Invalid PNG dimensions");
  }
  if (!(pixels instanceof Uint8Array) || pixels.length !== width * height) {
    throw new Error("Grayscale PIL raster size mismatch");
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter: None
    Buffer.from(pixels.buffer, pixels.byteOffset + y * width, width).copy(
      raw,
      y * stride + 1,
    );
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

/* -------------------------------------------------------------------------- */
/* Built-in 5x7 bitmap font                                                   */
/* -------------------------------------------------------------------------- */

const FONT_5X7 = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  0: ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
  6: ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  ".": ["00000", "00000", "00000", "00000", "00000", "00100", "00100"],
  ",": ["00000", "00000", "00000", "00000", "00100", "00100", "01000"],
  ":": ["00000", "00100", "00000", "00000", "00000", "00100", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
  "%": ["11001", "11010", "00010", "00100", "01000", "01011", "10011"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  "?": ["01110", "10001", "00001", "00010", "00100", "00000", "00100"],
  "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
  "'": ["00100", "00100", "01000", "00000", "00000", "00000", "00000"],
  "*": ["00000", "10101", "01110", "11111", "01110", "10101", "00000"],
  "$": ["00100", "01111", "10100", "01110", "00101", "11110", "00100"],
  "&": ["01100", "10010", "10100", "01000", "10101", "10010", "01101"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "[": ["01110", "01000", "01000", "01000", "01000", "01000", "01110"],
  "]": ["01110", "00010", "00010", "00010", "00010", "00010", "01110"],
  ";": ["00000", "00100", "00000", "00000", "00100", "00100", "01000"],
  "<": ["00010", "00100", "01000", "10000", "01000", "00100", "00010"],
  ">": ["01000", "00100", "00010", "00001", "00010", "00100", "01000"],
  "@": ["01110", "10001", "10111", "10101", "10111", "10000", "01110"],
  "^": ["00100", "01010", "10001", "00000", "00000", "00000", "00000"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  "~": ["00000", "00000", "01000", "10101", "00010", "00000", "00000"],
  "·": ["00000", "00000", "00100", "00000", "00000", "00000", "00000"],
};

function glyphForChar(char) {
  const upper = char.toUpperCase();
  return FONT_5X7[upper] ?? FONT_5X7["?"];
}

function toPngAscii(text) {
  const normalized = String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
  let out = "";
  for (const char of normalized) {
    const code = char.codePointAt(0);
    if (code >= 32 && code <= 126) out += char;
    else if (char === "\n" || char === "\r" || char === "\t") out += " ";
    else if (char === "·" || char === "•") out += "-";
    else if (char === "—" || char === "–") out += "-";
    else if (char === "’" || char === "‘") out += "'";
    else if (char === "“" || char === "”") out += '"';
    else if (code > 255) out += " ";
    else out += "?";
  }
  return out.replace(/\s+/g, " ").trim();
}

function wrapText(text, maxChars) {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          lines.push(word.slice(i, i + maxChars));
        }
      }
    } else if (`${current} ${word}`.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word.length <= maxChars ? word : word.slice(0, maxChars);
    }
  }
  if (current) lines.push(current);
  return lines;
}

function createCanvas(width, height, background = 244) {
  const pixels = new Uint8Array(width * height).fill(background);
  return {
    width,
    height,
    pixels,
    setPixel(x, y, shade) {
      if (x < 0 || y < 0 || x >= width || y >= height) return;
      pixels[y * width + x] = shade;
    },
    fillRect(x0, y0, w, h, shade) {
      const startX = Math.max(0, Math.floor(x0));
      const startY = Math.max(0, Math.floor(y0));
      const endX = Math.min(width, Math.floor(x0 + w));
      const endY = Math.min(height, Math.floor(y0 + h));
      for (let y = startY; y < endY; y += 1) {
        for (let x = startX; x < endX; x += 1) pixels[y * width + x] = shade;
      }
    },
    strokeRect(x, y, w, h, thickness, shade) {
      this.fillRect(x, y, w, thickness, shade);
      this.fillRect(x, y + h - thickness, w, thickness, shade);
      this.fillRect(x, y, thickness, h, shade);
      this.fillRect(x + w - thickness, y, thickness, h, shade);
    },
  };
}

function drawText(canvas, x, y, text, scale = 2, shade = 20) {
  const ascii = toPngAscii(text);
  const charWidth = 6 * scale;
  const glyphHeight = 7 * scale;
  let cursorX = x;
  for (const char of ascii) {
    const glyph = glyphForChar(char);
    for (let row = 0; row < 7; row += 1) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col += 1) {
        if (bits[col] === "1") {
          canvas.fillRect(
            cursorX + col * scale,
            y + row * scale,
            scale,
            scale,
            shade,
          );
        }
      }
    }
    cursorX += charWidth;
  }
  return { width: cursorX - x, height: glyphHeight };
}

function measureText(text, scale = 2) {
  const ascii = toPngAscii(text);
  return { width: ascii.length * 6 * scale, height: 7 * scale };
}

/* -------------------------------------------------------------------------- */
/* Card data resolution from SQLite                                           */
/* -------------------------------------------------------------------------- */

function readParam(params, names) {
  if (!params) return null;
  if (typeof params.get === "function") {
    for (const name of names) {
      const value = params.get(name);
      if (value !== null && value !== undefined && String(value).trim() !== "") {
        return String(value).trim();
      }
    }
    return null;
  }
  if (typeof params === "object") {
    for (const name of names) {
      const value = params[name];
      if (value !== null && value !== undefined && String(value).trim() !== "") {
        return String(value).trim();
      }
    }
  }
  return null;
}

const KIND_LABELS = {
  core: "1V1 CORE",
  pool: "PARI-MUTUEL POOL",
  order: "FIXED-ODDS ORDER",
};

const EVM_STATUS_NAMES = ["NONE", "OPEN", "LOCKED", "CANCELLED", "RESOLVED"];
const EVM_ORDER_STATUS_NAMES = ["NONE", "OPEN", "CANCELLED", "RESOLVED"];
const EVM_POOL_STATUS_NAMES = ["NONE", "OPEN", "RESOLVED"];

function sanitizeText(value, maxLength = 160) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 3)}...` : cleaned;
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlEscape(value) {
  return xmlEscape(value);
}

function normalizeBaseUrl(raw, fallback) {
  const candidate = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fallback;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return fallback;
  }
}

function parseMarketKey(marketKey) {
  if (typeof marketKey !== "string" || marketKey.length === 0) return {};
  if (marketKey.startsWith("evm:")) {
    const parts = marketKey.split(":");
    if (parts.length >= 4) {
      if (parts.length === 5) {
        return {
          family: "evm",
          chain: parts[1],
          kind: parts[2],
          contract: parts[3],
          id: parts[4],
        };
      }
      return { family: "evm", chain: parts[1], contract: parts[2], id: parts[3] };
    }
  }
  if (marketKey.startsWith("solana:")) {
    const parts = marketKey.split(":");
    if (parts.length === 4) {
      return {
        family: "solana",
        cluster: parts[1],
        program: parts[2],
        market: parts[3],
      };
    }
    if (parts.length === 3) {
      return { family: "solana", program: parts[1], market: parts[2] };
    }
  }
  return {};
}

function getTermsEnvelope(db, termsHash, cid) {
  try {
    if (termsHash && /^0x[0-9a-fA-F]{64}$/.test(termsHash)) {
      const row = db
        .prepare("SELECT raw_json FROM terms WHERE terms_hash = ?")
        .get(termsHash.toLowerCase());
      if (row?.raw_json) {
        try {
          return JSON.parse(row.raw_json);
        } catch {
          // Fall through.
        }
      }
    }
    if (cid) {
      const row = db.prepare("SELECT raw_json FROM terms WHERE cid_v1 = ?").get(cid);
      if (row?.raw_json) {
        try {
          return JSON.parse(row.raw_json);
        } catch {
          // Fall through.
        }
      }
    }
  } catch {
    // Terms table may be unavailable in minimal fixtures.
  }
  return null;
}

function formatTimestamp(value) {
  if (value === null || value === undefined || value === "") return "";
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return String(value);
  try {
    return new Date(numeric * 1000).toISOString().replace(".000Z", "Z");
  } catch {
    return String(value);
  }
}

const SHARE_EVM_TOKENS = new Map([
  // WETH9 / wrapped native ETH
  ["0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", { decimals: 18, symbol: "ETH" }],
  ["0x4200000000000000000000000000000000000006", { decimals: 18, symbol: "ETH" }],
  ["0x82af49447d8a07e3bd95bd0d56f35241523fbab1", { decimals: 18, symbol: "ETH" }],
  ["0xfff9976782d46cc05630d1f6ebab18b2324d6b14", { decimals: 18, symbol: "ETH" }],
  ["0x980b62da83eff3d4576c647993b0c1d7faf17c73", { decimals: 18, symbol: "ETH" }],
  ["0xa513e6e4b8f2a923d98304ec87f64353c4d5c853", { decimals: 18, symbol: "ETH" }],
  // USDC
  ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", { decimals: 6, symbol: "USDC" }],
  ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", { decimals: 6, symbol: "USDC" }],
  ["0xaf88d065e77c8cc2239327c5edb3a432268e5831", { decimals: 6, symbol: "USDC" }],
  ["0x0b2c639c533813f4aa9d7837caf62653d097ff85", { decimals: 6, symbol: "USDC" }],
  ["0x036cbd53842c5426634e7929541ec2318f3dcf7e", { decimals: 6, symbol: "USDC" }],
  ["0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d", { decimals: 6, symbol: "USDC" }],
  ["0x5fd84259d66cd46123540766be93dfe6d43130d7", { decimals: 6, symbol: "USDC" }],
  ["0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", { decimals: 6, symbol: "USDC" }],
  ["0x5fbdb2315678afecb367f032d93f642f64180aa3", { decimals: 6, symbol: "USDC" }],
  // USDT
  ["0xdac17f958d2ee523a2206206994597c13d831ec7", { decimals: 6, symbol: "USDT" }],
  ["0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", { decimals: 6, symbol: "USDT" }],
  ["0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", { decimals: 6, symbol: "USDT" }],
  ["0x94b008aa00579c1307b0ef2c499ad98a8ce58e58", { decimals: 6, symbol: "USDT" }],
  ["0xdc64a140aa3e981100a9beca4e685f962f0cf6c9", { decimals: 6, symbol: "USDT" }],
]);

const SHARE_SOLANA_TOKENS = new Map([
  ["So11111111111111111111111111111111111111112", { decimals: 9, symbol: "SOL" }],
  ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", { decimals: 6, symbol: "USDC" }],
  ["4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", { decimals: 6, symbol: "USDC" }],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", { decimals: 6, symbol: "USDT" }],
  ["EJwZgeZrdC8TXTQbQBoL6bfuAnFUUy1PVCMB4DYPzVaS", { decimals: 6, symbol: "USDT" }],
]);

const SHARE_SAMPLE_TOKEN_META = {
  weth: { decimals: 18, symbol: "ETH" },
  weth9: { decimals: 18, symbol: "ETH" },
  wsol: { decimals: 9, symbol: "SOL" },
  usdc: { decimals: 6, symbol: "USDC" },
  usdt: { decimals: 6, symbol: "USDT" },
};

function resolveShareTokenMeta({ chainId, tokenAddress, deployments }) {
  const rawAddress = typeof tokenAddress === "string" ? tokenAddress.trim() : "";
  if (!rawAddress) return null;
  const isEvmAddress = /^0x[0-9a-fA-F]{40}$/.test(rawAddress);
  const normalizedEvm = isEvmAddress ? rawAddress.toLowerCase() : null;

  if (deployments && typeof deployments === "object") {
    const entries = [];
    const chainKey = chainId !== null && chainId !== undefined ? String(chainId) : null;
    if (chainKey) {
      if (deployments[chainKey] && typeof deployments[chainKey] === "object") {
        entries.push(deployments[chainKey]);
      }
      if (
        deployments[chainId] &&
        typeof deployments[chainId] === "object" &&
        deployments[chainId] !== deployments[chainKey]
      ) {
        entries.push(deployments[chainId]);
      }
    } else {
      for (const entry of Object.values(deployments)) entries.push(entry);
    }
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      for (const source of [entry.tokens, entry.samples]) {
        if (!source || typeof source !== "object") continue;
        for (const [key, value] of Object.entries(source)) {
          if (value === null || value === undefined) continue;
          const valueAddress =
            typeof value === "string"
              ? value
              : typeof value === "object"
                ? value.address ?? value.mint ?? value.contractAddress ?? null
                : null;
          if (typeof valueAddress !== "string") continue;
          const matches = isEvmAddress
            ? /^0x[0-9a-fA-F]{40}$/.test(valueAddress) &&
              valueAddress.toLowerCase() === normalizedEvm
            : valueAddress === rawAddress;
          if (!matches) continue;
          const preset = SHARE_SAMPLE_TOKEN_META[key.toLowerCase()] ?? null;
          const objectDecimals =
            typeof value === "object" &&
            value.decimals !== null &&
            value.decimals !== undefined &&
            value.decimals !== "" &&
            Number.isInteger(Number(value.decimals))
              ? Number(value.decimals)
              : null;
          const objectSymbol =
            typeof value === "object" &&
            typeof value.symbol === "string" &&
            value.symbol.trim().length > 0
              ? value.symbol.trim()
              : null;
          const decimals = objectDecimals ?? preset?.decimals ?? null;
          const symbol = objectSymbol ?? preset?.symbol ?? null;
          if (decimals !== null && decimals >= 0 && symbol) return { decimals, symbol };
        }
      }
    }
  }

  if (normalizedEvm && SHARE_EVM_TOKENS.has(normalizedEvm)) {
    return SHARE_EVM_TOKENS.get(normalizedEvm);
  }
  if (!isEvmAddress && SHARE_SOLANA_TOKENS.has(rawAddress)) {
    return SHARE_SOLANA_TOKENS.get(rawAddress);
  }
  return null;
}

export function formatShareTokenAmount(
  rawAmount,
  {
    family = null,
    chainId = null,
    cluster = null,
    tokenAddress = null,
    deployments = null,
    tokenDecimals = null,
    tokenSymbol = null,
  } = {},
) {
  if (rawAmount === null || rawAmount === undefined || rawAmount === "") return "0";
  const rawText = String(rawAmount);
  if (!/^\d+$/.test(rawText)) return rawText;

  let decimals = null;
  if (tokenDecimals !== null && tokenDecimals !== undefined && tokenDecimals !== "") {
    const parsed = Number(tokenDecimals);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 36) decimals = parsed;
  }
  let symbol =
    typeof tokenSymbol === "string" && tokenSymbol.trim().length > 0
      ? tokenSymbol.trim()
      : null;
  if (decimals === null || symbol === null) {
    const known = resolveShareTokenMeta({ family, chainId, cluster, tokenAddress, deployments });
    if (known) {
      if (decimals === null) decimals = known.decimals;
      if (symbol === null) symbol = known.symbol;
    }
  }
  if (decimals === null || symbol === null) return rawText;

  const value = BigInt(rawText);
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = value % scale;
  let formatted = whole.toString();
  if (fraction !== 0n) {
    const fractionDigits = fraction.toString().padStart(decimals, "0").replace(/0+$/, "");
    formatted = `${formatted}.${fractionDigits}`;
  }
  return `${formatted} ${symbol}`;
}

export function resolveCardData({
  db,
  params,
  deployments = null,
  resolveNowSeconds = () => Math.floor(Date.now() / 1000),
}) {
  const marketKey = readParam(params, ["marketKey", "market_key"]);
  const fromMarketKey = parseMarketKey(marketKey);
  let family = (readParam(params, ["family"]) ?? fromMarketKey.family ?? "").toLowerCase();
  const chainRaw = readParam(params, ["chain", "chainId"]) ?? fromMarketKey.chain ?? null;
  const kindRaw = (readParam(params, ["kind"]) ?? fromMarketKey.kind ?? "").toLowerCase();
  const kind = ["core", "pool", "order"].includes(kindRaw) ? kindRaw : null;
  const contractRaw = readParam(params, ["contract"]) ?? fromMarketKey.contract ?? null;
  const idRaw = readParam(params, ["id", "marketId"]) ?? fromMarketKey.id ?? null;
  const cluster = readParam(params, ["cluster"]) ?? fromMarketKey.cluster ?? null;
  const program = readParam(params, ["program", "programId"]) ?? fromMarketKey.program ?? null;
  const marketAddress =
    readParam(params, ["market", "address", "marketAddress"]) ?? fromMarketKey.market ?? null;
  const explicitTermsHash = readParam(params, ["termsHash"]);
  const cid = readParam(params, ["cid"]);

  if (!family) {
    if (program || marketAddress) family = "solana";
    else if (contractRaw || idRaw) family = "evm";
  }

  let marketRow = null;
  let marketKind = kind;
  let termsHash = explicitTermsHash;
  const nowSec = resolveNowSeconds();

  if (family === "evm" && chainRaw && contractRaw && idRaw) {
    const chainId = Number(chainRaw);
    if (Number.isSafeInteger(chainId) && chainId > 0) {
      try {
        const rows = kind
          ? db
              .prepare(
                "SELECT * FROM evm_markets WHERE chain_id = ? AND kind = ? AND contract_address = ? AND market_id = ?",
              )
              .all(chainId, kind, contractRaw.toLowerCase(), String(idRaw))
          : db
              .prepare(
                "SELECT * FROM evm_markets WHERE chain_id = ? AND contract_address = ? AND market_id = ?",
              )
              .all(chainId, contractRaw.toLowerCase(), String(idRaw));
        marketRow = rows[0] ?? null;
      } catch {
        marketRow = null;
      }
      if (marketRow) {
        marketKind = marketRow.kind;
        termsHash = termsHash ?? marketRow.terms_hash ?? null;
      }
    }
  } else if (family === "solana" && program && marketAddress) {
    const tables = [
      { table: "solana_orders", kind: "order" },
      { table: "solana_bets", kind: "core" },
      { table: "solana_pools", kind: "pool" },
    ];
    const ordered = kind ? tables.filter((entry) => entry.kind === kind) : tables;
    for (const entry of ordered) {
      try {
        const rows = cluster
          ? db
              .prepare(
                `SELECT * FROM ${entry.table} WHERE cluster = ? AND program_id = ? AND address = ?`,
              )
              .all(cluster, program, marketAddress)
          : db
              .prepare(`SELECT * FROM ${entry.table} WHERE program_id = ? AND address = ?`)
              .all(program, marketAddress);
        if (rows[0]) {
          marketRow = rows[0];
          marketKind = entry.kind;
          termsHash = termsHash ?? rows[0].terms_hash ?? null;
          break;
        }
      } catch {
        // Table may not exist in a minimal DB.
      }
    }
    if (marketRow && !marketKind) marketKind = "core";
  }

  const termsEnvelope = getTermsEnvelope(db, termsHash, cid);
  const kindLabel = KIND_LABELS[marketKind ?? ""] ?? "OPENBET MARKET";

  let title = sanitizeText(termsEnvelope?.title, 120);
  let description = sanitizeText(termsEnvelope?.description, 240);
  const metrics = [];
  let badge = family === "solana" ? `SOLANA - ${(cluster || "SOLANA").toUpperCase()}` : "EVM";
  let statusLabel = "UNKNOWN";
  let expiryValue = "";
  let found = false;

  if (marketRow) {
    found = true;
    if (family === "evm") {
      badge = `EVM - CHAIN ${chainRaw ?? marketRow.chain_id}`;
      const kindName = marketRow.kind;
      const statusNumber = Number(marketRow.status);
      statusLabel =
        marketRow.status_name ||
        (kindName === "order"
          ? EVM_ORDER_STATUS_NAMES[statusNumber]
          : kindName === "pool"
            ? EVM_POOL_STATUS_NAMES[statusNumber]
            : EVM_STATUS_NAMES[statusNumber]) ||
        String(marketRow.status);
      expiryValue = formatTimestamp(marketRow.expiry);
      metrics.push({
        label: "MARKET",
        value: `#${marketRow.market_id} ${kindLabel}`,
      });
      const formatAmount = (value) =>
        formatShareTokenAmount(value, {
          family: "evm",
          chainId: chainRaw ?? marketRow.chain_id,
          cluster,
          tokenAddress: marketRow.token ?? marketRow.mint ?? null,
          deployments,
          tokenDecimals: marketRow.token_decimals ?? null,
          tokenSymbol: marketRow.token_symbol ?? null,
        });
      if (kindName === "order") {
        metrics.push({
          label: "MAKER STAKE",
          value: formatAmount(marketRow.maker_stake ?? "0"),
        });
        metrics.push({
          label: "TAKER STAKE",
          value: formatAmount(marketRow.taker_stake ?? "0"),
        });
        metrics.push({
          label: "FILLED",
          value: `${formatAmount(marketRow.filled_taker_stake ?? "0")} / ${formatAmount(marketRow.taker_stake ?? "0")}`,
        });
      } else if (kindName === "pool") {
        metrics.push({ label: "TOTAL POOL", value: formatAmount(marketRow.total_pool ?? "0") });
        metrics.push({
          label: "OUTCOMES",
          value: `${String(marketRow.active_outcomes_count ?? 0)} / ${String(marketRow.num_outcomes ?? 0)}`,
        });
      } else {
        metrics.push({ label: "MAKER STAKE", value: formatAmount(marketRow.maker_stake ?? "0") });
        metrics.push({ label: "TAKER STAKE", value: formatAmount(marketRow.taker_stake ?? "0") });
      }
    } else {
      badge = `SOLANA - ${(cluster || marketRow.cluster || "SOLANA").toUpperCase()}`;
      statusLabel = String(marketRow.status ?? "UNKNOWN");
      expiryValue = formatTimestamp(marketRow.expiry);
      metrics.push({
        label: "MARKET",
        value: `${marketAddress} (${kindLabel})`,
      });
      const formatAmount = (value) =>
        formatShareTokenAmount(value, {
          family: "solana",
          cluster: cluster ?? marketRow.cluster ?? null,
          tokenAddress: marketRow.mint ?? marketRow.token ?? marketRow.token_mint ?? null,
          deployments,
          tokenDecimals: marketRow.token_decimals ?? null,
          tokenSymbol: marketRow.token_symbol ?? null,
        });
      if (marketKind === "order") {
        metrics.push({ label: "MAKER STAKE", value: formatAmount(marketRow.total_maker_stake ?? "0") });
        metrics.push({ label: "TAKER STAKE", value: formatAmount(marketRow.total_taker_stake ?? "0") });
        metrics.push({
          label: "FILLED",
          value: `${formatAmount(marketRow.filled_taker_stake ?? "0")} / ${formatAmount(marketRow.total_taker_stake ?? "0")}`,
        });
      } else if (marketKind === "pool") {
        metrics.push({ label: "TOTAL POOL", value: formatAmount(marketRow.total_pool ?? "0") });
        metrics.push({
          label: "OUTCOMES",
          value: `${String(marketRow.active_outcomes_count ?? 0)} / ${String(marketRow.num_outcomes ?? 0)}`,
        });
      } else {
        metrics.push({ label: "MAKER STAKE", value: formatAmount(marketRow.maker_stake ?? "0") });
        metrics.push({ label: "TAKER STAKE", value: formatAmount(marketRow.taker_stake ?? "0") });
      }
    }
  } else {
    if (family === "solana" && cluster) badge = `SOLANA - ${cluster.toUpperCase()}`;
    if (family === "evm" && chainRaw) badge = `EVM - CHAIN ${chainRaw}`;
  }

  if (!title) {
    if (marketRow && family === "evm") {
      title = `${kindLabel} #${marketRow.market_id}`;
    } else if (marketRow && marketAddress) {
      title = `${kindLabel} ${String(marketAddress).slice(0, 8)}`;
    } else if (explicitTermsHash) {
      title = `OPENBET TERMS ${explicitTermsHash.slice(0, 10)}`;
    } else {
      title = "OPENBET MARKET";
    }
  }
  if (!description) {
    description = found
      ? `${kindLabel} - status ${statusLabel}${expiryValue ? ` - expiry ${expiryValue}` : ""}`
      : "Market preview not found in the local index.";
  }

  return {
    found,
    family: family || "evm",
    chainId: chainRaw ?? (marketRow?.chain_id ? String(marketRow.chain_id) : null),
    cluster: cluster ?? marketRow?.cluster ?? null,
    kind: marketKind,
    kindLabel,
    marketId: idRaw ?? marketAddress ?? marketRow?.market_id ?? marketRow?.address ?? null,
    contract: contractRaw ?? null,
    program: program ?? marketRow?.program_id ?? null,
    marketAddress: marketAddress ?? null,
    status: statusLabel,
    expiry: expiryValue,
    title: sanitizeText(title, 120),
    description: sanitizeText(description, 240),
    badge: sanitizeText(badge, 48),
    metrics,
    termsHash: termsHash ?? null,
    cid: cid ?? null,
    nowSec,
  };
}

/* -------------------------------------------------------------------------- */
/* PNG renderer                                                               */
/* -------------------------------------------------------------------------- */

export function renderOgPngBuffer(card) {
  const width = 1200;
  const height = 630;
  const canvas = createCanvas(width, height, 244);
  const ink = 18;
  const mid = 96;
  const light = 180;

  // Outer geometric borders.
  canvas.strokeRect(20, 20, width - 40, height - 40, 4, ink);
  canvas.strokeRect(30, 30, width - 60, height - 60, 1, mid);

  // Header brand and badge.
  drawText(canvas, 52, 52, "OPENBET", 4, ink);
  const badgeText = toPngAscii(card.badge || "OPENBET");
  const badgeWidth = measureText(badgeText, 2).width + 28;
  const badgeX = width - 52 - badgeWidth;
  canvas.fillRect(badgeX, 54, badgeWidth, 30, ink);
  drawText(canvas, badgeX + 14, 62, badgeText, 2, 244);

  // Divider.
  canvas.fillRect(52, 118, width - 104, 3, ink);

  // Market kind.
  drawText(canvas, 52, 146, card.kindLabel || "OPENBET MARKET", 3, mid);

  // Title (wrapped).
  const titleLines = wrapText(toPngAscii(card.title).slice(0, 120), 42).slice(0, 3);
  let titleY = 210;
  for (const line of titleLines) {
    drawText(canvas, 52, titleY, line, 3, ink);
    titleY += 46;
  }

  // Metrics block.
  const metricLines = [];
  for (const metric of card.metrics ?? []) {
    metricLines.push(`${metric.label}: ${metric.value}`);
    if (metricLines.length >= 6) break;
  }
  let metricY = Math.max(titleY + 18, 380);
  for (const line of metricLines) {
    drawText(canvas, 52, metricY, line, 2, ink);
    metricY += 28;
  }

  // Status / expiry bar.
  const statusLine = `STATUS: ${card.status || "UNKNOWN"}${
    card.expiry ? `   EXPIRY: ${card.expiry}` : ""
  }`;
  canvas.fillRect(52, 536, width - 104, 2, light);
  drawText(canvas, 52, 552, statusLine, 2, ink);

  // Footer.
  const footer = card.termsHash
    ? `TERMS ${String(card.termsHash).slice(0, 18)}`
    : "OPENBET.ONCHAIN";
  drawText(canvas, 52, 590, footer, 1, mid);
  const brandRight = "VERIFIED ON-CHAIN MARKETS";
  const rightWidth = measureText(brandRight, 1).width;
  drawText(canvas, width - 52 - rightWidth, 590, brandRight, 1, mid);

  return encodeGrayscalePng(width, height, canvas.pixels);
}

/* -------------------------------------------------------------------------- */
/* SVG + HTML renderers                                                       */
/* -------------------------------------------------------------------------- */

export function renderOgSvg(card) {
  const width = 1200;
  const height = 630;
  const title = sanitizeText(card.title, 140);
  const badge = sanitizeText(card.badge, 48);
  const kindLabel = sanitizeText(card.kindLabel, 48);
  const description = sanitizeText(card.description, 220);
  const metrics = (card.metrics ?? []).slice(0, 6);
  const metricMarkup = metrics
    .map((metric, index) => {
      const y = 392 + index * 30;
      return `<text x="56" y="${y}" font-size="20" fill="#111">${xmlEscape(
        `${metric.label}: ${metric.value}`,
      )}</text>`;
    })
    .join("\n    ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${xmlEscape(title)}">
  <title>${xmlEscape(title)}</title>
  <desc>${xmlEscape(description)}</desc>
  <rect width="${width}" height="${height}" fill="#f4f4f4"/>
  <rect x="20" y="20" width="${width - 40}" height="${height - 40}" fill="none" stroke="#111" stroke-width="4"/>
  <rect x="30" y="30" width="${width - 60}" height="${height - 60}" fill="none" stroke="#666" stroke-width="1"/>
  <text x="52" y="86" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="44" font-weight="700" fill="#111">OPENBET</text>
  <rect x="760" y="50" width="388" height="38" fill="#111"/>
  <text x="778" y="77" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="20" fill="#f4f4f4">${xmlEscape(badge)}</text>
  <rect x="52" y="118" width="${width - 104}" height="3" fill="#111"/>
  <text x="52" y="166" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="24" fill="#555">${xmlEscape(kindLabel)}</text>
  <text x="52" y="236" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="46" font-weight="700" fill="#111">${xmlEscape(title)}</text>
  <text x="52" y="292" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="22" fill="#444">${xmlEscape(description)}</text>
  <g font-family="ui-monospace, Menlo, Consolas, monospace">
    ${metricMarkup}
  </g>
  <rect x="52" y="536" width="${width - 104}" height="2" fill="#b4b4b4"/>
  <text x="52" y="574" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="20" fill="#111">${xmlEscape(
    `STATUS: ${card.status || "UNKNOWN"}${card.expiry ? `   EXPIRY: ${card.expiry}` : ""}`,
  )}</text>
  <text x="52" y="604" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="14" fill="#666">${
    card.termsHash ? xmlEscape(`TERMS ${card.termsHash}`) : "VERIFIED ON-CHAIN MARKETS"
  }</text>
</svg>
`;
}

export function buildCanonicalShareQuery(params) {
  const marketKey = readParam(params, ["marketKey", "market_key"]);
  const fromMarketKey = parseMarketKey(marketKey);
  const familyRaw = (readParam(params, ["family"]) ?? fromMarketKey.family ?? "").toLowerCase();
  const chainRaw = readParam(params, ["chain", "chainId"]) ?? fromMarketKey.chain ?? null;
  const kindRaw = (readParam(params, ["kind"]) ?? fromMarketKey.kind ?? "").toLowerCase();
  const contractRaw = readParam(params, ["contract"]) ?? fromMarketKey.contract ?? null;
  const idRaw = readParam(params, ["id", "marketId"]) ?? fromMarketKey.id ?? null;
  const clusterRaw = readParam(params, ["cluster"]) ?? fromMarketKey.cluster ?? null;
  const programRaw = readParam(params, ["program", "programId"]) ?? fromMarketKey.program ?? null;
  const marketRaw =
    readParam(params, ["market", "address", "marketAddress"]) ?? fromMarketKey.market ?? null;
  const cidRaw = readParam(params, ["cid"]);

  const out = new URLSearchParams();
  const isSolana =
    familyRaw === "solana" || Boolean(programRaw) || Boolean(marketRaw) || Boolean(clusterRaw);
  if (isSolana) {
    out.set("family", "solana");
    if (clusterRaw && /^[a-z0-9-]{1,32}$/i.test(clusterRaw)) out.set("cluster", clusterRaw);
    if (kindRaw && ["core", "pool", "order"].includes(kindRaw)) out.set("kind", kindRaw);
    if (programRaw && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(programRaw)) out.set("program", programRaw);
    if (marketRaw && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(marketRaw)) out.set("market", marketRaw);
  } else {
    if (chainRaw && /^\d{1,16}$/.test(chainRaw)) out.set("chain", chainRaw);
    if (kindRaw && ["core", "pool", "order"].includes(kindRaw)) out.set("kind", kindRaw);
    if (contractRaw && /^0x[0-9a-fA-F]{40}$/.test(contractRaw)) {
      out.set("contract", contractRaw.toLowerCase());
    }
    if (idRaw && /^\d{1,78}$/.test(idRaw)) out.set("id", idRaw);
  }
  if (cidRaw && /^[A-Za-z0-9._-]{1,128}$/.test(cidRaw)) out.set("cid", cidRaw);
  return out.toString();
}

export function renderShareHtml(card, query, { publicUrl, webUrl }) {
  const canonicalQuery = typeof query === "string" ? query : buildCanonicalShareQuery(query);
  const basePublic = normalizeBaseUrl(publicUrl, "http://127.0.0.1:8787");
  const baseWeb = normalizeBaseUrl(webUrl, "http://127.0.0.1:3000");
  const imageUrl = `${basePublic}/v1/og.png${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  const targetUrl = `${baseWeb}/${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  const title = `${sanitizeText(card.title, 120) || "OpenBet Market"} | OpenBet`;
  const description = sanitizeText(card.description, 240) || "Verified on-chain markets on OpenBet";
  const svgUrl = `${basePublic}/v1/og.svg${canonicalQuery ? `?${canonicalQuery}` : ""}`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${htmlEscape(title)}</title>
  <meta name="description" content="${htmlEscape(description)}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${htmlEscape(title)}">
  <meta property="og:description" content="${htmlEscape(description)}">
  <meta property="og:image" content="${htmlEscape(imageUrl)}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:url" content="${htmlEscape(targetUrl)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${htmlEscape(title)}">
  <meta name="twitter:description" content="${htmlEscape(description)}">
  <meta name="twitter:image" content="${htmlEscape(imageUrl)}">
  <link rel="canonical" href="${htmlEscape(targetUrl)}">
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: #f4f4f4; color: #111; }
    main { max-width: 720px; margin: 48px auto; padding: 24px; border: 2px solid #111; background: #fff; }
    .badge { display: inline-block; padding: 4px 10px; background: #111; color: #fff; font-size: 12px; letter-spacing: 0.08em; }
    h1 { font-size: 28px; margin: 16px 0 8px; }
    p { line-height: 1.5; color: #333; }
    a.cta { display: inline-block; margin-top: 20px; padding: 12px 18px; background: #111; color: #fff; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <span class="badge">${htmlEscape(sanitizeText(card.badge, 48) || "OPENBET")}</span>
    <h1>${htmlEscape(sanitizeText(card.title, 120) || "OpenBet Market")}</h1>
    <p>${htmlEscape(description)}</p>
    <p>Status: ${htmlEscape(card.status || "UNKNOWN")}${
      card.expiry ? ` &middot; Expiry: ${htmlEscape(card.expiry)}` : ""
    }</p>
    <img src="${htmlEscape(svgUrl)}" alt="" width="1200" height="630" style="display:none">
    <a class="cta" href="${htmlEscape(targetUrl)}">Open on OpenBet</a>
  </main>
</body>
</html>
`;
}

/* -------------------------------------------------------------------------- */
/* Service factory with per-IP rate limiting                                  */
/* -------------------------------------------------------------------------- */

export function createShareCardService({
  db,
  deployments = null,
  publicUrl = "http://127.0.0.1:8787",
  webUrl = "http://127.0.0.1:3000",
  maxRequestsPerMinute = 120,
  resolveNowSeconds = () => Math.floor(Date.now() / 1000),
} = {}) {
  const normalizedPublicUrl = normalizeBaseUrl(publicUrl, "http://127.0.0.1:8787");
  const normalizedWebUrl = normalizeBaseUrl(webUrl, "http://127.0.0.1:3000");
  const capacity = Math.max(1, Number(maxRequestsPerMinute) || 120);
  const buckets = new Map();

  function checkRateLimit(ip) {
    const key = String(ip ?? "unknown");
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tokens: capacity, updatedAt: now };
      buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.updatedAt);
      const refill = (elapsed / 60_000) * capacity;
      bucket.tokens = Math.min(capacity, bucket.tokens + refill);
      bucket.updatedAt = now;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  function resolve(params) {
    return resolveCardData({ db, params, deployments, resolveNowSeconds });
  }

  function renderPng(params) {
    const card = resolve(params);
    return { card, buffer: renderOgPngBuffer(card) };
  }

  function renderSvg(params) {
    const card = resolve(params);
    return { card, svg: renderOgSvg(card) };
  }

  function renderShare(params) {
    const card = resolve(params);
    const query = buildCanonicalShareQuery(params);
    const html = renderShareHtml(card, query, {
      publicUrl: normalizedPublicUrl,
      webUrl: normalizedWebUrl,
    });
    return { card, query, html };
  }

  return {
    checkRateLimit,
    resolve,
    renderPng,
    renderSvg,
    renderShare,
    publicUrl: normalizedPublicUrl,
    webUrl: normalizedWebUrl,
    maxRequestsPerMinute: capacity,
  };
}
