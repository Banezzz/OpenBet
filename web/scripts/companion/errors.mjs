/**
 * Shared HTTP error type used by the companion server and its feature modules.
 */
export class CompanionHttpError extends Error {
  constructor(status, code, message = code, extra = undefined) {
    super(message);
    this.name = "CompanionHttpError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringifyJson(value) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}
