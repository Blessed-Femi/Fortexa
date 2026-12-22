import { describe, expect, it } from "vitest";

import { previewMemoRuleExample } from "@/lib/decision/engine";
import {
  isValidMemoDestination,
  normalizeMemoDestination,
  normalizeMemoDestinationList,
  parseMemoDestinationBatch,
  removeMemoDestination,
  splitMemoDestinationBatch,
} from "@/lib/policy/memo-destinations";
import { defaultPolicyConfig } from "@/lib/policy/engine";

const DEST_A = `G${"A".repeat(55)}`;
const DEST_B = `G${"B".repeat(55)}`;

describe("memo-required destinations", () => {
  it("canonicalizes Stellar accounts and rejects malformed values", () => {
    expect(normalizeMemoDestination(`  ${DEST_A.toLowerCase()}  `)).toBe(DEST_A);
    expect(isValidMemoDestination(DEST_A.toLowerCase())).toBe(true);
    expect(isValidMemoDestination("NOT_A_KEY")).toBe(false);
    expect(isValidMemoDestination(`S${"A".repeat(55)}`)).toBe(false);
    expect(splitMemoDestinationBatch(`${DEST_A}, ${DEST_B}\n${DEST_A}`)).toEqual([
      DEST_A,
      DEST_B,
      DEST_A,
    ]);
  });

  it("batch parses normalized duplicates, existing entries and invalid accounts inline", () => {
    const result = parseMemoDestinationBatch(
      [`  ${DEST_B.toLowerCase()}  `, DEST_A, "bad-account", DEST_B].join("\n"),
      [DEST_A.toLowerCase()],
    );

    expect(result.accepted).toEqual([DEST_B]);
    expect(result.errors).toEqual([
      {
        entry: DEST_A,
        normalized: DEST_A,
        reason: "duplicate",
        message: "This destination is already on the memo-required list.",
      },
      {
        entry: "bad-account",
        normalized: "BAD-ACCOUNT",
        reason: "invalid_account",
        message: "Enter a valid Stellar public key (G...).",
      },
      {
        entry: DEST_B,
        normalized: DEST_B,
        reason: "duplicate",
        message: "This destination is already on the memo-required list.",
      },
    ]);
  });

  it("normalizes lists and removes entries individually", () => {
    expect(normalizeMemoDestinationList([DEST_A.toLowerCase(), DEST_A, "", DEST_B])).toEqual([
      DEST_A,
      DEST_B,
    ]);
    expect(removeMemoDestination([DEST_A, DEST_B], DEST_A.toLowerCase())).toEqual([DEST_B]);
  });

  it("explains the memo rule for a destination without building a payment", () => {
    const policy = {
      ...defaultPolicyConfig,
      memoRequiredDestinations: [DEST_A],
    };
    const required = previewMemoRuleExample(policy, DEST_A.toLowerCase());
    expect(required).toMatchObject({
      destination: DEST_A,
      memoRequired: true,
      ruleCode: "MEMO_REQUIRED_MISSING",
    });
    expect(required.message).toContain("BLOCK");

    const notRequired = previewMemoRuleExample(policy, DEST_B);
    expect(notRequired).toMatchObject({
      destination: DEST_B,
      memoRequired: false,
      ruleCode: null,
    });
  });
});
