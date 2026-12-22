import { createHash } from "node:crypto";

import type { AuditEntry } from "@/lib/types/domain";

export const GENESIS_HASH = "0".repeat(64);
export const DEFAULT_MAX_CHAIN_ROWS = 10_000;

export type ChainBoundaries = {
  firstEntryHash: string;
  lastEntryHash: string;
};

export type ChainVerificationResult =
  | {
      valid: true;
      checkedCount: number;
      legacyCount: number;
    }
  | {
      valid: false;
      reason: string;
      entryId?: string;
      index?: number;
      checkedCount: number;
      legacyCount: number;
    };

export type VerifiedChain = {
  result: ChainVerificationResult;
  boundaries: ChainBoundaries | null;
};

export class AuditChainError extends Error {
  constructor(
    public readonly code: "audit_chain_row_cap_exceeded" | "audit_chain_verification_failed",
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AuditChainError";
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]),
    );
  }
  return value ?? null;
}

export function computeEntryHash(
  entry: Omit<AuditEntry, "entryHash"> & { previousHash: string },
): string {
  const input = {
    id: entry.id,
    timestamp: entry.timestamp,
    action: entry.action,
    decision: entry.decision,
    explanation: entry.explanation,
    triggeredPolicies: entry.triggeredPolicies,
    riskFindings: entry.riskFindings,
    stellarTxHash: entry.stellarTxHash ?? null,
    previousHash: entry.previousHash,
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(input)), "utf8")
    .digest("hex");
}

export function getChainBoundaries(entries: AuditEntry[]): ChainBoundaries | null {
  const hashed = entries
    .filter((entry) => entry.entryHash && entry.previousHash)
    .slice()
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  if (hashed.length === 0) return null;
  return {
    firstEntryHash: hashed[0]!.entryHash!,
    lastEntryHash: hashed[hashed.length - 1]!.entryHash!,
  };
}

export function verifyHashChain(
  entries: AuditEntry[],
  boundaries?: ChainBoundaries | null,
): ChainVerificationResult {
  let legacyCount = 0;
  const hashed = entries
    .map((entry, originalIndex) => ({ entry, originalIndex }))
    .filter(({ entry }) => {
      if (entry.entryHash || entry.previousHash) return true;
      legacyCount += 1;
      return false;
    })
    .sort((a, b) => a.entry.timestamp.localeCompare(b.entry.timestamp));

  if (hashed.length === 0) {
    return { valid: true, checkedCount: 0, legacyCount };
  }

  if (
    boundaries &&
    (boundaries.firstEntryHash !== hashed[0]!.entry.entryHash ||
      boundaries.lastEntryHash !== hashed[hashed.length - 1]!.entry.entryHash)
  ) {
    return {
      valid: false,
      reason: "chain boundary mismatch",
      entryId: hashed[0]!.entry.id,
      index: hashed[0]!.originalIndex,
      checkedCount: 0,
      legacyCount,
    };
  }

  let previousHash = GENESIS_HASH;
  for (let index = 0; index < hashed.length; index += 1) {
    const { entry, originalIndex } = hashed[index]!;
    if (entry.previousHash !== previousHash) {
      return {
        valid: false,
        reason: "previousHash mismatch",
        entryId: entry.id,
        index: originalIndex,
        checkedCount: index,
        legacyCount,
      };
    }
    const expectedHash = computeEntryHash({ ...entry, previousHash });
    if (entry.entryHash !== expectedHash) {
      return {
        valid: false,
        reason: "entryHash mismatch",
        entryId: entry.id,
        index: originalIndex,
        checkedCount: index,
        legacyCount,
      };
    }
    previousHash = entry.entryHash!;
  }

  return { valid: true, checkedCount: hashed.length, legacyCount };
}

export function verifyAuditChain(
  entries: AuditEntry[],
  options: { boundaries?: ChainBoundaries; maxRows?: number } = {},
): VerifiedChain {
  const maxRows = options.maxRows ?? DEFAULT_MAX_CHAIN_ROWS;
  if (entries.length > maxRows) {
    throw new AuditChainError(
      "audit_chain_row_cap_exceeded",
      `Audit chain exceeds the maximum of ${maxRows} rows.`,
      { maxRows, rowCount: entries.length },
    );
  }
  const result = verifyHashChain(entries, options.boundaries);
  return { result, boundaries: getChainBoundaries(entries) };
}
