import { describe, expect, it } from "vitest";

import {
  POLICY_TRACE_FIXED_TIME_ISO,
  POLICY_TRACE_FIXED_USAGE,
  resolveSeededSample,
  tracePolicyVersions,
  type SavedPolicyVersion,
} from "@/lib/decision/version-trace";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import type { PolicyConfig } from "@/lib/types/domain";

const sample = resolveSeededSample("safe-research-payment")!;

// v1 approves the safe sample, v2 requires approval via the per-tx cap,
// v3 blocks the domain. That gives two consecutive decision changes.
const approvePolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  perTxCapXLM: 1000,
  dailyCapXLM: 10000,
};

const requireApprovalPolicy: PolicyConfig = {
  ...approvePolicy,
  perTxCapXLM: 10,
};

const blockPolicy: PolicyConfig = {
  ...approvePolicy,
  blockedDomains: [...defaultPolicyConfig.blockedDomains, "api.safe-research.ai"],
};

function saved(version: number, policy: PolicyConfig): SavedPolicyVersion {
  return {
    version,
    updatedAt: `2026-01-0${version}T00:00:00.000Z`,
    updatedBy: `operator-${version}`,
    policy,
  };
}

describe("tracePolicyVersions", () => {
  it("orders reordered versions ascending and keeps transitions in version order", async () => {
    const report = await tracePolicyVersions({
      sample,
      requestedVersions: [3, 1, 2],
      savedVersions: [
        saved(3, blockPolicy),
        saved(1, approvePolicy),
        saved(2, requireApprovalPolicy),
      ],
    });

    expect(report.requestedVersions).toEqual([1, 2, 3]);
    expect(report.points.map((point) => point.version)).toEqual([1, 2, 3]);
    expect(report.points.map((point) => point.decision)).toEqual([
      "APPROVE",
      "REQUIRE_APPROVAL",
      "BLOCK",
    ]);

    expect(report.transitions.map((t) => [t.fromVersion, t.toVersion])).toEqual([
      [1, 2],
      [2, 3],
    ]);
    expect(report.transitions.every((transition) => transition.gapVersions.length === 0)).toBe(true);
  });

  it("marks a missing version and reports it as a gap between evaluated versions", async () => {
    const report = await tracePolicyVersions({
      sample,
      requestedVersions: [1, 2, 3],
      savedVersions: [saved(1, approvePolicy), saved(3, requireApprovalPolicy)],
    });

    expect(report.points.map((point) => [point.version, point.status])).toEqual([
      [1, "evaluated"],
      [2, "missing"],
      [3, "evaluated"],
    ]);

    const missing = report.points[1];
    expect(missing.present).toBe(false);
    expect(missing.decision).toBeNull();
    expect(missing.triggeredCodes).toEqual([]);

    expect(report.transitions).toHaveLength(1);
    expect(report.transitions[0]).toMatchObject({
      fromVersion: 1,
      toVersion: 3,
      changed: true,
      gapVersions: [2],
    });
  });

  it("reports a decision that changes twice and the trigger codes added and removed", async () => {
    const report = await tracePolicyVersions({
      sample,
      requestedVersions: [1, 2, 3],
      savedVersions: [
        saved(1, approvePolicy),
        saved(2, requireApprovalPolicy),
        saved(3, blockPolicy),
      ],
    });

    const changedTransitions = report.transitions.filter((transition) => transition.changed);
    expect(changedTransitions).toHaveLength(2);

    expect(report.transitions[0]).toMatchObject({
      fromVersion: 1,
      toVersion: 2,
      fromDecision: "APPROVE",
      toDecision: "REQUIRE_APPROVAL",
      changed: true,
      addedTriggerCodes: ["PER_TX_CAP_EXCEEDED"],
      removedTriggerCodes: [],
    });

    expect(report.transitions[1]).toMatchObject({
      fromVersion: 2,
      toVersion: 3,
      fromDecision: "REQUIRE_APPROVAL",
      toDecision: "BLOCK",
      changed: true,
      addedTriggerCodes: ["BLOCKED_DOMAIN"],
      removedTriggerCodes: ["PER_TX_CAP_EXCEEDED"],
    });
  });

  it("uses fixed usage and fixed time for every evaluation", async () => {
    const report = await tracePolicyVersions({
      sample,
      requestedVersions: [1, 2],
      savedVersions: [saved(1, approvePolicy), saved(2, requireApprovalPolicy)],
    });

    expect(report.fixedUsage).toEqual(POLICY_TRACE_FIXED_USAGE);
    expect(report.fixedTime).toBe(POLICY_TRACE_FIXED_TIME_ISO);

    // The seeded usage has 2 tool calls; setting the policy limit to 2 must
    // always trip the tool-call trigger, independent of real usage state.
    const limitReport = await tracePolicyVersions({
      sample,
      requestedVersions: [1],
      savedVersions: [saved(1, { ...approvePolicy, maxToolCallsPerDay: 2 })],
    });
    expect(limitReport.points[0].triggeredCodes).toContain("TOOL_CALL_LIMIT_REACHED");
  });

  it("rejects more versions than the bound", async () => {
    const versions = Array.from({ length: 21 }, (_, index) => index + 1);
    await expect(
      tracePolicyVersions({
        sample,
        requestedVersions: versions,
        savedVersions: [],
      }),
    ).rejects.toThrow(/at most 20/);
  });

  it("returns null for an unknown seeded sample", () => {
    expect(resolveSeededSample("not-a-sample")).toBeNull();
    expect(resolveSeededSample("scenario:over-budget-transfer")?.id).toBe(
      "scenario:over-budget-transfer",
    );
  });
});
