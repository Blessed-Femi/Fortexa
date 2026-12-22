import { NextRequest } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import {
  DEFAULT_TRACE_VERSIONS,
  listSeededTraceSamples,
  traceSampleAcrossSavedVersions,
} from "@/lib/decision/version-trace";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logInfo, logWarn } from "@/lib/observability/logger";
import { consumeRateLimit, rateLimitHeaders } from "@/lib/security/rate-limit";
import { getPolicyHistory } from "@/lib/storage/policy-store";
import { policyVersionTraceQuerySchema } from "@/lib/validation/schemas";
import { logValidationFailure, toPublicValidationDetails } from "@/lib/validation/errors";

function parseVersionsParam(raw: string): number[] | { error: string } {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    return { error: "Provide at least one policy version number." };
  }

  const versions: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return { error: `Invalid policy version "${part}". Use positive whole numbers.` };
    }

    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < 1) {
      return { error: `Invalid policy version "${part}". Use positive whole numbers.` };
    }

    versions.push(value);
  }

  return versions;
}

/**
 * Operator-only read path: evaluates one seeded sample action against a
 * bounded set of saved policy versions with fixed usage and fixed time.
 * Read-only: it never changes the active policy and never writes audit or
 * usage records.
 */
export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/policy/trace");
  const auth = requireAuth(request, { allowedRoles: ["operator"] });

  if (!auth.ok) {
    logWarn("Policy version trace unauthorized", context);
    return auth.response;
  }

  const rate = await consumeRateLimit(request, {
    key: "policy-trace",
    limit: 20,
    windowMs: 60_000,
  });

  if (!rate.ok) {
    logWarn("Policy version trace rate limited", { ...context, userId: auth.session.userId });
    return jsonWithRequestContext(request, {
      route: "/api/policy/trace",
      startedAtMs,
      status: 429,
      body: { error: "Rate limit exceeded for policy version trace endpoint." },
      headers: rateLimitHeaders(rate),
    });
  }

  try {
    const userId = auth.session.userId;
    const searchParams = request.nextUrl.searchParams;
    const sampleParam = searchParams.get("sample") ?? "";
    const versionsParam = searchParams.get("versions");

    let versions: number[] | undefined;
    if (versionsParam !== null) {
      const parsedVersions = parseVersionsParam(versionsParam);
      if (!Array.isArray(parsedVersions)) {
        logWarn("Policy version trace invalid versions query", { ...context, userId });
        return jsonWithRequestContext(request, {
          route: "/api/policy/trace",
          startedAtMs,
          status: 400,
          body: { error: parsedVersions.error },
          headers: rateLimitHeaders(rate),
        });
      }
      versions = parsedVersions;
    }

    const parsed = policyVersionTraceQuerySchema.safeParse({
      sample: sampleParam,
      versions: versions === undefined ? undefined : Array.from(new Set(versions)),
    });

    if (!parsed.success) {
      logValidationFailure(
        "Policy version trace validation failed",
        { ...context, userId },
        parsed.error,
        { sample: sampleParam, versions },
      );
      return jsonWithRequestContext(request, {
        route: "/api/policy/trace",
        startedAtMs,
        status: 400,
        body: {
          error: "Invalid version trace query.",
          details: toPublicValidationDetails(parsed.error),
        },
        headers: rateLimitHeaders(rate),
      });
    }

    let requestedVersions = parsed.data.versions;
    if (!requestedVersions || requestedVersions.length === 0) {
      const history = await getPolicyHistory(DEFAULT_TRACE_VERSIONS);
      requestedVersions = history.map((entry) => entry.version);
    }

    const report = await traceSampleAcrossSavedVersions({
      sampleId: parsed.data.sample,
      versions: requestedVersions,
    });

    if (!report) {
      logWarn("Policy version trace unknown sample", { ...context, userId });
      return jsonWithRequestContext(request, {
        route: "/api/policy/trace",
        startedAtMs,
        status: 400,
        body: {
          error: `Unknown sample "${parsed.data.sample}".`,
          availableSamples: listSeededTraceSamples().map((sample) => sample.id),
        },
        headers: rateLimitHeaders(rate),
      });
    }

    logInfo("Policy version trace evaluated", {
      ...context,
      userId,
      sample: report.sample.id,
      versions: report.requestedVersions.length,
      transitions: report.transitions.length,
    });

    return jsonWithRequestContext(request, {
      route: "/api/policy/trace",
      startedAtMs,
      status: 200,
      body: { report },
      headers: rateLimitHeaders(rate),
    });
  } catch (error) {
    logError("Policy version trace internal error", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return jsonWithRequestContext(request, {
      route: "/api/policy/trace",
      startedAtMs,
      status: 500,
      body: {
        error: error instanceof Error ? error.message : "Failed to trace policy versions.",
      },
      headers: rateLimitHeaders(rate),
    });
  }
}
