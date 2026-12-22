import { z } from "zod";

/**
 * Stellar limits a text memo to 28 bytes of UTF-8, not 28 characters. A
 * string of 15 two-byte characters is 15 long and 30 bytes, so a character
 * count lets it through and the SDK then refuses it while the transaction is
 * being built. Count the encoded bytes up front instead.
 *
 * Hash and return memos are fixed 32-byte values, written as 64 hex
 * characters, and id memos are unsigned 64-bit integers.
 */
export const MEMO_MAX_BYTES = {
  text: 28,
  hash: 32,
  return: 32,
} as const;

export type ByteMemoType = keyof typeof MEMO_MAX_BYTES;

export const MEMO_TYPES = ["text", "id", "hash", "return"] as const;
export type MemoType = (typeof MEMO_TYPES)[number];

export const MEMO_TYPE_LABELS: Record<MemoType, string> = {
  text: "Text",
  id: "ID",
  hash: "Hash",
  return: "Return hash",
};

export const MEMO_TYPE_HINTS: Record<MemoType, string> = {
  text: "Free-form text, up to 28 UTF-8 bytes.",
  id: "Unsigned 64-bit integer, up to 20 digits.",
  hash: "Exactly 64 hexadecimal characters (32 bytes).",
  return: "Exactly 64 hexadecimal characters (32 bytes).",
};

/** Stable machine-readable codes returned for invalid memos. */
export const MEMO_TOO_LONG_CODE = "memo_too_long";
export const MEMO_INVALID_ID_CODE = "memo_invalid_id";
export const MEMO_INVALID_HASH_CODE = "memo_invalid_hash";
export const MEMO_INVALID_TYPE_CODE = "memo_invalid_type";

export type MemoValidationCode =
  | typeof MEMO_TOO_LONG_CODE
  | typeof MEMO_INVALID_ID_CODE
  | typeof MEMO_INVALID_HASH_CODE
  | typeof MEMO_INVALID_TYPE_CODE;

/** Stable codes that carry none of the submitted memo value. */
export const MEMO_SAFE_CODES: readonly MemoValidationCode[] = [
  MEMO_TOO_LONG_CODE,
  MEMO_INVALID_ID_CODE,
  MEMO_INVALID_HASH_CODE,
  MEMO_INVALID_TYPE_CODE,
];

export const UINT64_MAX = 18446744073709551615n;
const HASH_MEMO_PATTERN = /^(?:0x)?[0-9a-fA-F]{64}$/u;
const ID_MEMO_PATTERN = /^\d+$/u;

const encoder = new TextEncoder();

export function isMemoType(value: unknown): value is MemoType {
  return typeof value === "string" && (MEMO_TYPES as readonly string[]).includes(value);
}

export function memoByteLength(memo: string): number {
  return encoder.encode(memo).length;
}

export function isMemoWithinByteLimit(memo: string, type: ByteMemoType = "text"): boolean {
  return memoByteLength(memo) <= MEMO_MAX_BYTES[type];
}

export type MemoValidationResult =
  | {
      ok: true;
      type: MemoType;
      /** Value as submitted (for text) or canonicalized (for id/hash/return). */
      value: string;
      canonicalValue: string;
      byteLength: number;
      maxBytes?: number;
    }
  | {
      ok: false;
      type: MemoType;
      code: MemoValidationCode;
      field: "memo";
      message: string;
      byteLength?: number;
      maxBytes?: number;
    };

function invalid(
  type: MemoType,
  code: MemoValidationCode,
  message: string,
  extra: { byteLength?: number; maxBytes?: number } = {},
): MemoValidationResult {
  return { ok: false, type, code, field: "memo", message, ...extra };
}

/**
 * Best-effort canonical form for a memo without rejecting it. Used when
 * comparing a request to a stored quote; strict validation is separate.
 */
export function canonicalizeMemoValue(type: MemoType, raw: string): string {
  if (type === "text") {
    return raw;
  }
  const trimmed = raw.trim();
  if (type === "id") {
    if (!ID_MEMO_PATTERN.test(trimmed)) {
      return trimmed;
    }
    const stripped = trimmed.replace(/^0+(?=\d)/u, "");
    try {
      return BigInt(stripped) <= UINT64_MAX ? stripped : trimmed;
    } catch {
      return trimmed;
    }
  }
  const withoutPrefix = trimmed.replace(/^0x/iu, "");
  return HASH_MEMO_PATTERN.test(trimmed) ? withoutPrefix.toLowerCase() : trimmed;
}

/** Validate a memo for its declared type. Messages never contain the memo value. */
export function validateMemoValue(type: MemoType, raw: string): MemoValidationResult {
  if (!isMemoType(type)) {
    return invalid("text", MEMO_INVALID_TYPE_CODE, "Memo type must be text, id, hash, or return.");
  }

  if (type === "text") {
    const byteLength = memoByteLength(raw);
    const maxBytes = MEMO_MAX_BYTES.text;
    if (byteLength > maxBytes) {
      return invalid(
        type,
        MEMO_TOO_LONG_CODE,
        `Memo is ${byteLength} bytes; the limit is ${maxBytes} bytes.`,
        { byteLength, maxBytes },
      );
    }
    return { ok: true, type, value: raw, canonicalValue: raw, byteLength, maxBytes };
  }

  if (type === "id") {
    const trimmed = raw.trim();
    if (!ID_MEMO_PATTERN.test(trimmed)) {
      return invalid(type, MEMO_INVALID_ID_CODE, "Memo id must be an unsigned 64-bit integer.");
    }
    const canonical = trimmed.replace(/^0+(?=\d)/u, "");
    if (canonical.length > 20) {
      return invalid(type, MEMO_INVALID_ID_CODE, "Memo id must be an unsigned 64-bit integer.");
    }
    try {
      if (BigInt(canonical) > UINT64_MAX) {
        return invalid(type, MEMO_INVALID_ID_CODE, "Memo id must be an unsigned 64-bit integer.");
      }
    } catch {
      return invalid(type, MEMO_INVALID_ID_CODE, "Memo id must be an unsigned 64-bit integer.");
    }
    return {
      ok: true,
      type,
      value: canonical,
      canonicalValue: canonical,
      byteLength: memoByteLength(canonical),
    };
  }

  const trimmed = raw.trim();
  const maxBytes = MEMO_MAX_BYTES[type];
  if (!HASH_MEMO_PATTERN.test(trimmed)) {
    return invalid(
      type,
      MEMO_INVALID_HASH_CODE,
      `${type === "hash" ? "Memo hash" : "Memo return hash"} must be 64 hexadecimal characters.`,
      { maxBytes },
    );
  }
  const canonical = trimmed.replace(/^0x/iu, "").toLowerCase();
  return {
    ok: true,
    type,
    value: canonical,
    canonicalValue: canonical,
    byteLength: maxBytes,
    maxBytes,
  };
}

export class MemoTooLongError extends Error {
  readonly code = MEMO_TOO_LONG_CODE;
  readonly maxBytes: number;
  readonly byteLength: number;

  // The memo text itself is free-form user content and is never put in the
  // message or the fields, so it cannot reach a log through this error.
  constructor(byteLength: number, maxBytes: number) {
    super(`Memo is ${byteLength} bytes; the limit is ${maxBytes} bytes.`);
    this.name = "MemoTooLongError";
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
  }
}

export class MemoValidationError extends Error {
  readonly code: MemoValidationCode;
  readonly field = "memo" as const;

  constructor(code: MemoValidationCode, message: string) {
    super(message);
    this.name = "MemoValidationError";
    this.code = code;
  }
}

/** Throws {@link MemoTooLongError} when the memo exceeds the byte limit for its type. */
export function assertMemoWithinByteLimit(memo: string, type: ByteMemoType = "text"): void {
  const byteLength = memoByteLength(memo);
  if (byteLength > MEMO_MAX_BYTES[type]) {
    throw new MemoTooLongError(byteLength, MEMO_MAX_BYTES[type]);
  }
}

/** Throws a validation error with a stable, content-free code when invalid. */
export function assertMemoValid(type: MemoType, memo: string): void {
  const result = validateMemoValue(type, memo);
  if (result.ok) {
    return;
  }
  if (result.code === MEMO_TOO_LONG_CODE) {
    throw new MemoTooLongError(result.byteLength ?? 0, result.maxBytes ?? MEMO_MAX_BYTES.text);
  }
  throw new MemoValidationError(result.code, result.message);
}

/**
 * Zod rule for a text memo. The issue message is the stable code, so every
 * route that validates with it reports the same value in its field errors.
 */
export function withMemoByteLimit<T extends z.ZodString>(schema: T) {
  return schema.refine((memo) => isMemoWithinByteLimit(memo), { message: MEMO_TOO_LONG_CODE });
}
