import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";

// Mock global.fetch
const fetchMock = vi.fn();
global.fetch = fetchMock;

// Mock window/global interval/clear
const mockIntervals: Array<{ fn: () => void; delay: number }> = [];
const mockClearInterval = vi.fn();
const mockSetInterval = vi.fn().mockImplementation((fn: () => void, delay: number) => {
  mockIntervals.push({ fn, delay });
  return mockIntervals.length;
});

vi.stubGlobal("setInterval", mockSetInterval);
vi.stubGlobal("clearInterval", mockClearInterval);
vi.stubGlobal("window", {
  setInterval: (fn: () => void, delay: number) => mockSetInterval(fn, delay),
  clearInterval: (id: number) => mockClearInterval(id),
});

// Mock lucide-react to avoid importing SVG logic
vi.mock("lucide-react", () => {
  return {
    AlertTriangle: () => null,
    CheckCircle2: () => null,
    Clock3: () => null,
    Database: () => null,
    HelpCircle: () => null,
    Shield: () => null,
    ShieldAlert: () => null,
    ShieldCheck: () => null,
    ShieldOff: () => null,
  };
});

// Mock recharts
vi.mock("recharts", () => {
  return {
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => children,
    LineChart: ({ children }: { children: React.ReactNode }) => children,
    Line: () => null,
    XAxis: () => null,
    YAxis: () => null,
    Tooltip: () => null,
  };
});

// Setup mock state storage
let hookIndex = 0;
const states: unknown[] = [];
const setters: Array<(val: unknown) => void> = [];
let mockEffectCb: (() => void) | null = null;

// Mock React
vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useState: (initialValue: unknown) => {
      const currentIndex = hookIndex;
      hookIndex++;
      if (states.length <= currentIndex) {
        const value = typeof initialValue === "function" ? (initialValue as () => unknown)() : initialValue;
        states.push(value);
        setters.push((newValue: unknown) => {
          if (typeof newValue === "function") {
            states[currentIndex] = newValue(states[currentIndex]);
          } else {
            states[currentIndex] = newValue;
          }
        });
      }
      return [states[currentIndex], setters[currentIndex]];
    },
    useEffect: (effect: () => void) => {
      mockEffectCb = effect;
    },
    useMemo: (factory: () => unknown) => {
      return factory();
    },
  };
});

// Import component AFTER mocking React and other dependencies
import { OpsDashboard } from "./ops-dashboard";

async function flushPromises() {
  await vi.advanceTimersByTimeAsync(50);
}

type HealthState = { ok: boolean; timestamp: string; env: Record<string, boolean>; blocklist: Record<string, unknown> } | null;
type MetricsState = { timestamp?: string | null; totals: { totalCount: number; errorCount: number; errorRate: number }; routes: unknown[] } | null;

describe("OpsDashboard metrics collection time", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockIntervals.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
    mockSetInterval.mockClear();
    mockClearInterval.mockClear();

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-29T23:56:21.000Z"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const getHealth = () => states[0] as HealthState;
  const getMetrics = () => states[1] as MetricsState;
  const getTxCount = () => states[3] as number | null;
  const getError = () => states[5] as string | null;
  const getLoading = () => states[6] as boolean;
  const getTxLoading = () => states[7] as boolean;
  const getMigrationDiagnostics = () => states[9] as { configured: boolean; ready: boolean; pending: string[]; applied: string[] } | null;
  const getMigrationLoading = () => states[10] as boolean;
  const getMigrationError = () => states[11] as string | null;

  function setupSuccessfulFetch() {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/health")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              ok: true,
              service: "fortexa",
              timestamp: "2026-06-29T23:56:21Z",
              env: { hasGroqKey: true, hasAuthSecret: true, hasHorizonUrl: true },
              blocklist: { configured: true, lastRefreshAt: "2026-06-29T23:00:00Z", domainCount: 42, lastError: null },
            }),
        });
      }
      if (url.includes("/api/metrics")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              service: "fortexa",
              timestamp: "2026-06-29T23:56:21Z",
              totals: { totalCount: 10, errorCount: 0, errorRate: 0 },
              routes: [],
            }),
        });
      }
      if (url.includes("/api/ops/migrations")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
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
              checkedAt: "2026-06-29T23:56:21Z",
            }),
        });
      }
      if (url.includes("/api/audit/export")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              scope: "all",
              exportedBy: "admin",
              entriesByUser: {
                user1: [{ stellarTxHash: "tx1" }],
              },
            }),
        });
      }
      return Promise.reject(new Error("Not found"));
    });
  }

  function setupFailedFetch() {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/health") || url.includes("/api/metrics")) {
        return Promise.resolve({
          ok: false,
          status: 500,
        });
      }
      return Promise.reject(new Error("Internal Server Error"));
    });
  }

  it("should start without a collection timestamp before the first refresh", () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(getMetrics()).toBeNull();
  });

  it("should use the timestamp provided by the metrics response", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    // Trigger the effect callback
    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();

    // Wait for the async loadCore to complete
    await flushPromises();

    expect(getLoading()).toBe(false);
    expect(getError()).toBeNull();
    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");
    expect(getHealth()).not.toBeNull();
    expect(getHealth()!.ok).toBe(true);
    expect(getMetrics()).not.toBeNull();
    expect(getMetrics()!.totals.totalCount).toBe(10);
  });

  it("should retain the server collection time across successful refreshes", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();

    await flushPromises();
    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");

    // Advance time and trigger interval refresh
    vi.setSystemTime(new Date("2026-06-29T23:56:30.000Z"));
    expect(mockIntervals.length).toBe(1);

    // Call the interval refresh callback
    mockIntervals[0].fn();

    await flushPromises();

    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");
    expect(getError()).toBeNull();
  });

  it("should preserve the previous collection time if a refresh fails", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();

    await flushPromises();
    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");

    // Setup failed fetch for next refresh
    setupFailedFetch();

    // Advance time and trigger interval refresh
    vi.setSystemTime(new Date("2026-06-29T23:56:45.000Z"));
    expect(mockIntervals.length).toBe(1);
    mockIntervals[0].fn();

    await flushPromises();

    // Timestamp should remain unchanged
    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");
    expect(getError()).toBe("Failed to fetch ops telemetry.");
  });

  it("should load read-only migration diagnostics", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});
    mockEffectCb!();
    await flushPromises();

    expect(getMigrationDiagnostics()).toMatchObject({
      configured: true,
      ready: false,
      pending: ["005_audit_chain_sequence"],
    });
    expect(getMigrationLoading()).toBe(false);
    expect(getMigrationError()).toBeNull();
  });

  it("should keep the last migration diagnostics and show a safe error when refresh fails", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});
    mockEffectCb!();
    await flushPromises();
    const initial = getMigrationDiagnostics();
    expect(initial).not.toBeNull();

    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/ops/migrations")) {
        return Promise.reject(new Error("connection refused postgres://user:secret@host"));
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            timestamp: "2026-06-29T23:56:21Z",
            blocklist: { configured: true, lastRefreshAt: null, domainCount: 0, lastError: null },
            totals: { totalCount: 10, errorCount: 0, errorRate: 0 },
            routes: [],
          }),
      });
    });

    mockIntervals[0].fn();
    await flushPromises();

    expect(getMigrationDiagnostics()).toEqual(initial);
    expect(getMigrationError()).toBe("Migration diagnostics are unavailable right now.");
    expect(JSON.stringify(getMigrationError())).not.toContain("secret");
  });

  it("should ignore a stale migration refresh that resolves after a newer one", async () => {
    let resolveFirst: ((value: unknown) => void) | null = null;
    let migrationCall = 0;

    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/ops/migrations")) {
        migrationCall++;
        if (migrationCall === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              configured: true,
              ready: true,
              readFailed: false,
              applied: ["001_initial_storage", "005_audit_chain_sequence"],
              pending: ["newer"],
              unexpected: [],
              unreadable: [],
              truncated: false,
              expectedCount: 6,
              recordedCount: 2,
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            timestamp: "2026-06-29T23:56:21Z",
            blocklist: { configured: true, lastRefreshAt: null, domainCount: 0, lastError: null },
            totals: { totalCount: 0, errorCount: 0, errorRate: 0 },
            routes: [],
          }),
      });
    });

    hookIndex = 0;
    OpsDashboard({});
    mockEffectCb!();

    mockIntervals[0].fn();
    await flushPromises();
    expect(getMigrationDiagnostics()?.pending).toEqual(["newer"]);

    resolveFirst!({
      ok: true,
      json: () =>
        Promise.resolve({
          configured: true,
          ready: false,
          readFailed: false,
          applied: [],
          pending: ["stale"],
          unexpected: [],
          unreadable: [],
          truncated: false,
          expectedCount: 6,
          recordedCount: 0,
        }),
    });
    await flushPromises();

    expect(getMigrationDiagnostics()?.pending).toEqual(["newer"]);
  });

  it("should keep existing dashboard behavior unchanged", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();

    await flushPromises();

    expect(getHealth()).not.toBeNull();
    expect(getHealth()!.ok).toBe(true);
    expect(getMetrics()).not.toBeNull();
    expect(getMetrics()!.totals.totalCount).toBe(10);
    expect(getTxCount()).toBe(1);
    expect(getTxLoading()).toBe(false);
  });
});
