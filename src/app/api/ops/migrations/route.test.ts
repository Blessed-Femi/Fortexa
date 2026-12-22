import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getMigrationDiagnosticsMock } = vi.hoisted(() => ({
  getMigrationDiagnosticsMock: vi.fn(),
}));

vi.mock("@/lib/storage/db", () => ({
  getMigrationDiagnostics: getMigrationDiagnosticsMock,
}));

import { GET } from "@/app/api/ops/migrations/route";
import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";

const SECRET = "ops-migrations-route-test-secret";

function cookieFor(role: "operator" | "viewer") {
  process.env.FORTEXA_AUTH_SECRET = SECRET;
  const token = createSessionToken({
    email: `${role}@fortexa.local`,
    role,
    userId: `${role}-user`,
    expiresInSeconds: 120,
  });
  return `${AUTH_COOKIE_KEY}=${token}`;
}

function request(cookie?: string) {
  return new NextRequest("http://localhost/api/ops/migrations", {
    method: "GET",
    headers: cookie ? { cookie } : undefined,
  });
}

const DIAGNOSTICS = {
  configured: true,
  ready: false,
  readFailed: false,
  applied: ["001_initial_storage"],
  pending: ["005_audit_chain_sequence"],
  unexpected: [],
  unreadable: [],
  truncated: false,
  expectedCount: 5,
  recordedCount: 1,
};

describe("GET /api/ops/migrations", () => {
  beforeEach(() => {
    getMigrationDiagnosticsMock.mockReset();
    getMigrationDiagnosticsMock.mockResolvedValue(DIAGNOSTICS);
  });

  it("returns 401 for unauthenticated callers", async () => {
    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(getMigrationDiagnosticsMock).not.toHaveBeenCalled();
  });

  it("returns 403 for viewers", async () => {
    const response = await GET(request(cookieFor("viewer")));

    expect(response.status).toBe(403);
    expect(getMigrationDiagnosticsMock).not.toHaveBeenCalled();
  });

  it("returns bounded diagnostics for operators with no-store", async () => {
    const response = await GET(request(cookieFor("operator")));
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(body).toMatchObject(DIAGNOSTICS);
    expect(typeof body.checkedAt).toBe("string");
  });

  it("returns a safe error when diagnostics throw", async () => {
    getMigrationDiagnosticsMock.mockRejectedValue(new Error("postgres://user:secret@host/db"));
    const response = await GET(request(cookieFor("operator")));
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(500);
    expect(body.error).toBe("Failed to read migration diagnostics.");
    expect(JSON.stringify(body)).not.toContain("secret");
  });
});
