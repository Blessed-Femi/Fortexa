"use client";

import type { RefObject } from "react";

import {
  MEMO_MAX_BYTES,
  MEMO_TYPES,
  MEMO_TYPE_HINTS,
  MEMO_TYPE_LABELS,
  memoByteLength,
  validateMemoValue,
  type MemoType,
} from "@/lib/stellar/memo";
import { cn } from "@/lib/utils/cn";

export type MemoEditorProps = {
  type: MemoType;
  value: string;
  onTypeChange: (type: MemoType) => void;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  error?: string | null;
  inputRef?: RefObject<HTMLInputElement | null>;
  id?: string;
};

function counterText(type: MemoType, value: string): string {
  if (type === "text") {
    return `${memoByteLength(value)} / ${MEMO_MAX_BYTES.text} bytes`;
  }
  if (type === "id") {
    return `${value.trim().length} / 20 digits`;
  }
  return `${value.trim().replace(/^0x/iu, "").length} / 64 hex characters`;
}

/**
 * Reusable typed Stellar memo editor. It reports the type and raw value up to
 * the parent, and validates and accounts for bytes without storing or logging
 * the memo content.
 */
export function MemoEditor({
  type,
  value,
  onTypeChange,
  onValueChange,
  disabled = false,
  error = null,
  inputRef,
  id = "stellar-memo",
}: MemoEditorProps) {
  const validation = validateMemoValue(type, value);
  const showValidationError =
    !validation.ok && (value.length > 0 || type !== "text");
  const displayedError = error ?? (showValidationError ? validation.message : null);
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = [hintId, displayedError ? errorId : null].filter(Boolean).join(" ");
  const overByteLimit = type === "text" && memoByteLength(value) > MEMO_MAX_BYTES.text;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <label
          htmlFor={`${id}-type`}
          className="text-xs font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]"
        >
          Memo type
        </label>
        <span
          data-testid="memo-byte-counter"
          className={cn(
            "font-mono text-[11px]",
            overByteLimit ? "text-rose-300" : "text-[hsl(var(--muted-foreground))]",
          )}
        >
          {counterText(type, value)}
        </span>
      </div>

      <select
        id={`${id}-type`}
        aria-label="Memo type"
        value={type}
        disabled={disabled}
        onChange={(event) => onTypeChange(event.target.value as MemoType)}
        className="flex h-10 w-full rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.5)] px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring)/0.5)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {MEMO_TYPES.map((memoType) => (
          <option key={memoType} value={memoType}>
            {MEMO_TYPE_LABELS[memoType]}
          </option>
        ))}
      </select>

      <label
        htmlFor={`${id}-value`}
        className="text-xs font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]"
      >
        Memo value
      </label>
      <input
        id={`${id}-value`}
        ref={inputRef}
        type="text"
        aria-label="Memo value"
        aria-invalid={displayedError ? true : undefined}
        aria-describedby={describedBy}
        value={value}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onValueChange(event.target.value)}
        placeholder={
          type === "text"
            ? "fortexa:payment"
            : type === "id"
              ? "123456789"
              : "64 hexadecimal characters"
        }
        className={cn(
          "flex h-10 w-full rounded-xl border bg-[hsl(var(--muted)/0.5)] px-3 py-2 font-mono text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring)/0.5)] disabled:cursor-not-allowed disabled:opacity-50",
          displayedError
            ? "border-rose-500/50 focus-visible:border-rose-400"
            : "border-[hsl(var(--border))] focus-visible:border-[hsl(var(--accent)/0.4)]",
        )}
      />
      <p id={hintId} className="text-xs text-[hsl(var(--muted-foreground))]">
        {MEMO_TYPE_HINTS[type]}
      </p>
      {displayedError ? (
        <p id={errorId} role="alert" className="text-xs text-rose-300">
          {displayedError}
        </p>
      ) : null}
    </div>
  );
}
