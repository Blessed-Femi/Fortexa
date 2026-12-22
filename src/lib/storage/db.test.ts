import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock, endMock, releaseMock, poolCtorMock } = vi.hoisted(() => {
  const query = vi.fn();
  const end = vi.fn().mockResolvedValue(undefined);
  const release = vi.fn();
  const ctor = vi.fn(function MockPool() {
    return {
      query,
      end,
      connect: vi.fn(async () => ({ query, release })),
    };
  });

  return {
    queryMock: query,
    endMock: end,
    releaseMock: release,
    poolCtorMock: ctor,
  };
});

vi.mock("pg", () => ({
  Pool: poolCtorMock,
}));

import {
  __resetDatabaseForTests,
  DatabaseMigrationError,
  getDatabaseMigrationStatus,
  getMigrationDiagnostics,
  runWithDatabase,
} from "@/lib/storage/db";

describe("db storage helper", () => {
  beforeEach(async () => {
    queryMock.mockReset();
    endMock.mockClear();
    releaseMock.mockClear();
    poolCtorMock.mockClear();
    delete process.env.DATABASE_URL;
    await __resetDatabaseForTests();
  });

  it("returns unavailable when DATABASE_URL is absent", async () => {
    const result = await runWithDatabase("no-db", async () => "ok");
    expect(result.available).toBe(false);
    expect(poolCtorMock).not.toHaveBeenCalled();
  });

  it("runs migrations before action when DB is configured", async () => {
    process.env.DATABASE_URL = "postgres://fortexa:test@localhost:5432/fortexa";

    queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT id") && sql.includes("fortexa_schema_migrations")) {
        return { rows: [] };
      }

      return { rows: [] };
    });

    const result = await runWithDatabase("with-db", async () => 123);

    expect(result.available).toBe(true);
    if (result.available) {
      expect(result.value).toBe(123);
    }

    expect(
      queryMock.mock.calls.some(
        (call) => typeof call[0] === "string" && call[0].includes("fortexa_schema_migrations")
      )
    ).toBe(true);

    expect(
      queryMock.mock.calls.some(
        (call) => typeof call[0] === "string" && call[0].includes("CREATE TABLE IF NOT EXISTS fortexa_wallets")
      )
    ).toBe(true);
    expect(releaseMock).toHaveBeenCalledOnce();
  });

  it("rolls back a failed migration step and does not continue to later migrations", async () => {
    process.env.DATABASE_URL = "postgres://fortexa:test@localhost:5432/fortexa";
    queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT id") && sql.includes("fortexa_schema_migrations")) {
        return { rows: [] };
      }
      if (sql.includes("ALTER TABLE fortexa_audit_entries")) {
        throw new Error("migration failed");
      }
      return { rows: [] };
    });

    const action = vi.fn(async () => "should not run");
    await expect(runWithDatabase("failed-migration", action)).rejects.toBeInstanceOf(DatabaseMigrationError);

    expect(queryMock).toHaveBeenCalledWith("ROLLBACK");
    expect(queryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("fortexa_submit_idempotency"))).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it("reports migration diagnostics without running migrations", async () => {
    process.env.DATABASE_URL = "postgres://fortexa:test@localhost:5432/fortexa";
    queryMock.mockResolvedValue({
      rows: [
        { id: "001_initial_storage" },
        { id: "002_audit_hash_chain" },
        { id: "003_submit_idempotency" },
        { id: "004_wallet_expiration" },
        { id: "999_unknown_revision" },
      ],
    });

    const diagnostics = await getMigrationDiagnostics();

    expect(diagnostics).toMatchObject({
      configured: true,
      ready: false,
      readFailed: false,
      applied: [
        "001_initial_storage",
        "002_audit_hash_chain",
        "003_submit_idempotency",
        "004_wallet_expiration",
      ],
      pending: ["005_audit_chain_sequence"],
      unexpected: ["999_unknown_revision"],
      unreadable: [],
    });
    expect(queryMock).toHaveBeenCalledTimes(1);
    const [sql] = queryMock.mock.calls[0];
    expect(sql).toContain("SELECT id FROM fortexa_schema_migrations");
    expect(
      queryMock.mock.calls.some(
        ([callSql]) =>
          typeof callSql === "string" &&
          (callSql.includes("CREATE TABLE") || callSql.includes("INSERT INTO"))
      )
    ).toBe(false);
  });

  it("reports unreadable migration tables without leaking the failure", async () => {
    process.env.DATABASE_URL = "postgres://fortexa:test@localhost:5432/fortexa";
    queryMock.mockRejectedValue(new Error("relation does not exist at /secret/path"));

    const diagnostics = await getMigrationDiagnostics();

    expect(diagnostics).toMatchObject({
      configured: true,
      ready: false,
      readFailed: true,
      applied: [],
      pending: [],
      unexpected: [],
      unreadable: [],
    });
    expect(JSON.stringify(diagnostics)).not.toContain("secret");
  });

  it("reports file-storage mode as configured=false and ready", async () => {
    const diagnostics = await getMigrationDiagnostics();

    expect(diagnostics).toMatchObject({
      configured: false,
      ready: true,
      readFailed: false,
    });
    expect(poolCtorMock).not.toHaveBeenCalled();
  });

  it("reports not ready until every code migration is applied", async () => {
    process.env.DATABASE_URL = "postgres://fortexa:test@localhost:5432/fortexa";
    queryMock.mockResolvedValue({ rows: [] });

    const status = await getDatabaseMigrationStatus();

    expect(status).toMatchObject({ configured: true, ready: false, appliedId: null });
    expect(status.expectedId).toBe("005_audit_chain_sequence");
  });
});
