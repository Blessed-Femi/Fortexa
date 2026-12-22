const MEMO_DESTINATION_PATTERN = /^G[A-Z2-7]{55}$/u;

export type MemoDestinationIssueReason = "invalid_account" | "duplicate";

export type MemoDestinationIssue = {
  /** Trimmed input as pasted. */
  entry: string;
  /** Uppercased canonical form, when the input was syntactically valid. */
  normalized: string;
  reason: MemoDestinationIssueReason;
  message: string;
};

export const MEMO_DESTINATION_MESSAGES: Record<MemoDestinationIssueReason, string> = {
  invalid_account: "Enter a valid Stellar public key (G...).",
  duplicate: "This destination is already on the memo-required list.",
};

export function normalizeMemoDestination(value: string): string {
  return value.trim().toUpperCase();
}

export function isValidMemoDestination(value: string): boolean {
  return MEMO_DESTINATION_PATTERN.test(normalizeMemoDestination(value));
}

/** Canonicalize and de-duplicate an existing list without dropping invalid entries. */
export function normalizeMemoDestinationList(list: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of list ?? []) {
    const normalized = normalizeMemoDestination(String(raw));
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function splitMemoDestinationBatch(raw: string): string[] {
  return raw
    .split(/[\s,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Parse pasted destinations into canonical additions plus inline per-entry
 * errors. Existing entries and duplicates within the same paste are reported
 * as duplicates instead of silently accepted twice.
 */
export function parseMemoDestinationBatch(
  raw: string,
  existing: readonly string[],
): { accepted: string[]; errors: MemoDestinationIssue[] } {
  const existingSet = new Set(normalizeMemoDestinationList(existing));
  const seenBatch = new Set<string>();
  const accepted: string[] = [];
  const errors: MemoDestinationIssue[] = [];

  for (const entry of splitMemoDestinationBatch(raw)) {
    const normalized = normalizeMemoDestination(entry);
    if (!isValidMemoDestination(normalized)) {
      errors.push({
        entry,
        normalized,
        reason: "invalid_account",
        message: MEMO_DESTINATION_MESSAGES.invalid_account,
      });
      continue;
    }
    if (existingSet.has(normalized) || seenBatch.has(normalized)) {
      errors.push({
        entry,
        normalized,
        reason: "duplicate",
        message: MEMO_DESTINATION_MESSAGES.duplicate,
      });
      continue;
    }
    seenBatch.add(normalized);
    accepted.push(normalized);
  }

  return { accepted, errors };
}

export function removeMemoDestination(existing: readonly string[], value: string): string[] {
  const normalized = normalizeMemoDestination(value);
  return normalizeMemoDestinationList(existing).filter((entry) => entry !== normalized);
}
