import { NextRequest } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logInfo, logWarn } from "@/lib/observability/logger";
import { getMigrationDiagnostics } from "@/lib/storage/db";

export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/ops/migrations");
  const auth = requireAuth(request, { allowedRoles: ["operator"] });

  if (!auth.ok) {
    logWarn("Migration diagnostics unauthorized", context);
    return auth.response;
  }

  try {
    const diagnostics = await getMigrationDiagnostics();

    logInfo("Migration diagnostics read", {
      ...context,
      userId: auth.session.userId,
      configured: diagnostics.configured,
      ready: diagnostics.ready,
      readFailed: diagnostics.readFailed,
      pendingCount: diagnostics.pending.length,
    });

    return jsonWithRequestContext(request, {
      route: "/api/ops/migrations",
      startedAtMs,
      noStore: true,
      status: 200,
      body: {
        ...diagnostics,
        checkedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    logError("Migration diagnostics internal error", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return jsonWithRequestContext(request, {
      route: "/api/ops/migrations",
      startedAtMs,
      noStore: true,
      status: 500,
      body: { error: "Failed to read migration diagnostics." },
    });
  }
}
