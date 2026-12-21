import en from "./en";
import ja from "./ja";
import ko from "./ko";
import type { Locale, TemplateVariables, TranslationDictionary } from "./types";
import zhCN from "./zh-CN";
import zhTW from "./zh-TW";

export * from "./types";
export { en, ja, ko, zhCN, zhTW };

const DICTIONARIES: Record<Locale, TranslationDictionary> = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  en,
  ja,
  ko,
};

export const DEFAULT_LOCALE: Locale = "en";
export const dictionaries = DICTIONARIES;

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DICTIONARIES, value);
}

/**
 * Maps a BCP 47 / browser locale string to one of the five supported locales.
 * Traditional Chinese variants (TW/HK/MO/Hant*) map to zh-TW, other Chinese
 * variants map to zh-CN, and everything unknown falls back to English.
 */
export function normalizeLocale(input: string | null | undefined): Locale {
  if (!input) return DEFAULT_LOCALE;
  const normalized = input.trim().toLowerCase().replace(/_/g, "-");
  if (!normalized) return DEFAULT_LOCALE;

  if (
    /^zh-(tw|hk|mo)(?:-|$)/.test(normalized) ||
    normalized.startsWith("zh-hant")
  ) {
    return "zh-TW";
  }
  if (normalized.startsWith("zh")) return "zh-CN";
  if (normalized.startsWith("ja")) return "ja";
  if (normalized.startsWith("ko")) return "ko";
  return DEFAULT_LOCALE;
}

export function getDictionary(locale: Locale | string | null | undefined): TranslationDictionary {
  if (isLocale(locale)) return DICTIONARIES[locale];
  return DICTIONARIES[normalizeLocale(locale)];
}

const PLACEHOLDER_PATTERN = /\{([A-Za-z0-9_]+)\}/g;

/** Interpolates `{name}` placeholders; unknown placeholders are left untouched. */
export function formatTemplate(template: string, vars: TemplateVariables = {}): string {
  return template.replace(PLACEHOLDER_PATTERN, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      return String(vars[key]);
    }
    return match;
  });
}
