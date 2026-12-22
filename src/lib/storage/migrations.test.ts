import { describe, expect, it } from "vitest";

import { STORAGE_MIGRATIONS, summarizeMigrationRevisions } from "@/lib/storage/migrations";

describe("summarizeMigrationRevisions", () => {
  const registry = STORAGE_MIGRATIONS;

  it("reports applied and pending revisions in registry order", () => {
    const summary = summarizeMigrationRevisions(
      [registry[1].id, registry[0].id],
      registry
    );

    expect(summary.applied).toEqual([registry[0].id, registry[1].id]);
    expect(summary.pending).toEqual(registry.slice(2).map((m) => m.id));
    expect(summary.unexpected).toEqual([]);
    expect(summary.unreadable).toEqual([]);
    expect(summary.truncated).toBe(false);
    expect(summary.expectedCount).toBe(registry.length);
    expect(summary.recordedCount).toBe(2);
  });

  it("separates unexpected, duplicate and unreadable rows", () => {
    const summary = summarizeMigrationRevisions(
      [
        registry[0].id,
        registry[0].id,
        "999_future_revision",
        "999_future_revision",
        null,
        "   ",
        42,
      ],
      registry
    );

    expect(summary.unexpected).toEqual(["999_future_revision"]);
    expect(summary.unreadable).toEqual(["row_5", "row_6", "row_7"]);
    expect(summary.recordedCount).toBe(7);
  });

  it("bounds every list and marks the summary truncated", () => {
    const customRegistry = ["a", "b", "c", "d"].map((id) => ({ id }));
    const summary = summarizeMigrationRevisions(
      ["a", "b", "e", "f", "g", "h", null, undefined],
      customRegistry,
      { limit: 2 }
    );

    expect(summary.applied).toHaveLength(2);
    expect(summary.pending).toHaveLength(2);
    expect(summary.unexpected).toEqual(["e", "f"]);
    expect(summary.unreadable).toEqual(["row_7", "row_8"]);
    expect(summary.truncated).toBe(true);
    expect(summary.expectedCount).toBe(customRegistry.length);
  });
});
