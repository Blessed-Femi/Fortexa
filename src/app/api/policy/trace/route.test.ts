import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/storage/paths", () => {
  const dir = `/tmp/fortexa-trace-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return {
    getFortexaStoreDir: () => dir,
    getFortexaStorePath: (fileName: string) => path.join(dir, fileName),
  };
});

import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";
import { GET } from "@/app/api/policy/trace/route";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import {
  appendAuditEntry,
  consumeUsage,
  getDailyUsage,
  listAuditEntries,
} from "@/lib/storage/audit-store";
import { getPolicyConfig, updatePolicyConfig } from "@/lib/storage/policy-store";
import { getFortexaStorePath } from "@/lib/storage/paths";
import type { PolicyVersionTraceReport } from "@/lib/decision/version-trace";

const USER_ID = "trace-route-operator";

function cookieFor(role: "operator" | "viewer") {
  process.env.FORTEXA_AUTH_SECRET = "integration-test-secret";
  const token = createSessionToken({
    email: `${role}@fortexa.local`,
    role,
    userId: USER_ID,
    expiresInSeconds: 120,
  });

  return `${AUTH_COOKIE_KEY}=${token}`;
}

function traceRequest(query: string, cookie?: string) {
  return new NextRequest(`http://localhost/api/policy/trace${query}`, {
    method: "GET",
    headers: cookie ? { cookie } : undefined,
  });
}

describe("/api/policy/trace route", () => {
  it("returns 401 when unauthenticated", async () => {
    const response = await GET(traceRequest("?sample=safe-research-payment"));
    expect(response.status).toBe(401);
  });

  it("returns 403 for viewer (operator-only)", async () => {
    const response = await GET(traceRequest("?sample=safe-research-payment", cookieFor("viewer")));
    expect(response.status).toBe(403);
  });

  it("returns 400 for an unknown sample or too many versions", async () => {
    const cookie = cookieFor("operator");

    const unknown = await GET(traceRequest("?sample=does-not-exist", cookie));
    expect(unknown.status).toBe(400);

    const tooMany = await GET(
      traceRequest(
        `?sample=safe-research-payment&versions=${Array.from({ length: 21 }, (_, i) => i + 1).join(",")}`,
        cookie,
      ),
    );
    expect(tooMany.status).toBe(400);
  });

  it("traces reordered and missing versions without writing audit, usage, or policy state", async () => {
    const cookie = cookieFor("operator");
    const current = await getPolicyConfig();
    const baseVersion = current.version;

    // Seed saved versions: approve, then a placeholder that we remove from
    // history to create a real hole, then require-approval, then block.
    const approve = await updatePolicyConfig(
      {
        ...defaultPolicyConfig,
        allowedDomains: [...defaultPolicyConfig.allowedDomains],
        perTxCapXLM: 1000,
        dailyCapXLM: 10000,
      },
      USER_ID,
    );
    const placeholder = await updatePolicyConfig(
      { ...approve.policy, riskThreshold: 50 },
      USER_ID,
    );
    const requireApproval = await updatePolicyConfig(
      { ...approve.policy, perTxCapXLM: 10 },
      USER_ID,
    );
    const block = await updatePolicyConfig(
      {
        ...approve.policy,
        blockedDomains: [...approve.policy.blockedDomains, "api.safe-research.ai"],
      },
      USER_ID,
    );

    // Remove the placeholder entry from saved history so the requested
    // version list contains a missing version between evaluated versions.
    const historyFile = getFortexaStorePath("policy-history.json");
    const historyRaw = await fs.readFile(historyFile, "utf8");
    const historyData = JSON.parse(historyRaw) as {
      entries: Array<{ version: number }>;
    };
    historyData.entries = historyData.entries.filter(
      (entry) => entry.version !== placeholder.version,
    );
    await fs.writeFile(historyFile, JSON.stringify(historyData, null, 2), "utf8");

    await consumeUsage(USER_ID, 25);
    await appendAuditEntry(USER_ID, {
      id: "trace-audit-seed",
      timestamp: new Date().toISOString(),
      action: {
        id: "trace-audit-action",
        name: "Seed audit payment",
        kind: "api_payment",
        target: "research-pro:query",
        domain: "api.safe-research.ai",
        amountXLM: 12,
        tool: "research-pro",
      },
      decision: "APPROVE",
      explanation: "seed",
      triggeredPolicies: [],
      riskFindings: [],
    });

    const policyBefore = await getPolicyConfig();
    const usageBefore = await getDailyUsage(USER_ID);
    const auditBefore = await listAuditEntries(USER_ID);

    // Reordered versions with the missing placeholder between evaluated ones.
    const missingVersion = placeholder.version;
    const versions = [
      block.version,
      requireApproval.version,
      approve.version,
      missingVersion,
    ].join(",");

    const response = await GET(
      traceRequest(`?sample=safe-research-payment&versions=${versions}`, cookie),
    );
    expect(response.status).toBe(200);

    const payload = (await response.json()) as { report: PolicyVersionTraceReport };
    const report = payload.report;

    expect(report.requestedVersions).toEqual([
      approve.version,
      missingVersion,
      requireApproval.version,
      block.version,
    ]);
    expect(report.points.map((point) => [point.version, point.status])).toEqual([
      [approve.version, "evaluated"],
      [missingVersion, "missing"],
      [requireApproval.version, "evaluated"],
      [block.version, "evaluated"],
    ]);
    expect(report.points[0].decision).toBe("APPROVE");
    expect(report.points[1].decision).toBeNull();
    expect(report.points[2].decision).toBe("REQUIRE_APPROVAL");
    expect(report.points[3].decision).toBe("BLOCK");

    expect(report.transitions).toHaveLength(2);
    expect(report.transitions[0]).toMatchObject({
      fromVersion: approve.version,
      toVersion: requireApproval.version,
      changed: true,
      addedTriggerCodes: ["PER_TX_CAP_EXCEEDED"],
      removedTriggerCodes: [],
      gapVersions: [missingVersion],
    });
    expect(report.transitions[1]).toMatchObject({
      fromVersion: requireApproval.version,
      toVersion: block.version,
      changed: true,
      addedTriggerCodes: ["BLOCKED_DOMAIN"],
      removedTriggerCodes: ["PER_TX_CAP_EXCEEDED"],
      gapVersions: [],
    });

    // Read-only guarantee: no audit, usage, or policy writes.
    const policyAfter = await getPolicyConfig();
    const usageAfter = await getDailyUsage(USER_ID);
    const auditAfter = await listAuditEntries(USER_ID);

    expect(policyAfter.version).toBe(policyBefore.version);
    expect(policyAfter.policy.perTxCapXLM).toBe(policyBefore.policy.perTxCapXLM);
    expect(policyAfter.version).toBeGreaterThanOrEqual(baseVersion);
    expect(usageAfter).toEqual(usageBefore);
    expect(auditAfter).toEqual(auditBefore);
  });
});
