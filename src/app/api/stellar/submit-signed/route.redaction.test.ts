import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const submitMocks = vi.hoisted(() => ({
  submit: vi.fn(),
  auditEntry: null as unknown,
}));

import { POST } from "./route";

// Route-level regression for #205: a Horizon/submit failure whose error
// message carries the signed XDR envelope, the destination address, a memo
// value, and an API key must be redacted before it reaches the log line,
// while the stable horizon_failure counter still increments.
const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: vi.fn(),
}));

vi.mock("@/lib/security/rate-limit", () => ({
  consumeRateLimit: vi.fn(async () => ({ ok: true })),
  rateLimitHeaders: vi.fn(() => ({})),
}));

vi.mock("@/lib/readiness/production", () => ({
  getProtectedPaymentFlowReadinessReport: vi.fn(() => null),
}));

vi.mock("@/lib/http/read-json-body", () => ({
  readJsonBody: vi.fn(async () => ({
    ok: true as const,
    data: {
      signedXdr: "A".repeat(40),
      decisionId: "00000000-0000-4000-8000-000000000001",
      quoteExpiresAt: QUOTE_EXPIRES_AT,
      buildAuthorization: "test-authorization",
    },
  })),
}));

vi.mock("@/lib/storage/submit-idempotency-store", () => ({
  getIdempotencyRecord: vi.fn(),
  hashSignedXdr: vi.fn(() => "hash"),
  maybeRunCleanup: vi.fn(),
  putIdempotencyRecord: vi.fn(),
}));

vi.mock("@/lib/storage/user-wallet-store", () => ({
  getUserWallet: vi.fn(async () => ({
    userId: "submit-redaction-user",
    publicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    source: "external",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })),
}));

vi.mock("@/lib/storage/audit-store", () => ({
  getAuditEntryById: vi.fn(async () => submitMocks.auditEntry),
}));

vi.mock("@/lib/stellar/client", () => ({
  decodeSignedXdrSourceAccount: vi.fn(() => ({
    ok: true,
    sourceAccount: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    isFeeBump: false,
    payment: {
      destination: "GA7QYNF7SOWQ3GLR2ZGMGIRKJ7F6NCWKUX6PS7LJVCUJUJQG2U5F6Z7P",
      amountXLM: "1",
      asset: "native",
      memo: "wire-8817",
    },
  })),
  verifySignedXdrSigner: vi.fn(() => true),
  submitSignedTransactionXdr: submitMocks.submit,
}));

vi.mock("@/lib/stellar/network-config", () => ({
  assertStellarNetworkConfig: () => ({
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: "https://horizon-testnet.stellar.org",
  }),
}));

vi.mock("@/lib/stellar/payment-build-authorization", () => ({
  getTransactionHash: vi.fn(() => "a".repeat(64)),
  verifyBuildAuthorization: vi.fn(() => true),
}));

vi.mock("@/lib/stellar/verify-payment-quote", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("@/lib/stellar/verify-payment-quote");
  return {
    ...actual,
    getQuoteExpiresAt: (entry: { paymentQuote?: { expiresAt?: string } }) =>
      entry.paymentQuote?.expiresAt ?? "",
    isPaymentDecisionCurrent: vi.fn(() => true),
    verifyPaymentAgainstQuote: vi.fn(() => ({
      ok: true,
      quote: {
        destination: "GA7QYNF7SOWQ3GLR2ZGMGIRKJ7F6NCWKUX6PS7LJVCUJUJQG2U5F6Z7P",
        amountXLM: "1",
        asset: "native",
        memo: "wire-8817",
        network: "testnet",
      },
    })),
  };
});

import { requireAuth } from "@/lib/auth/require-auth";
import { getStellarSubmitResultCounts, resetMetrics } from "@/lib/observability/metrics";

const TEST_DESTINATION = "GA7QYNF7SOWQ3GLR2ZGMGIRKJ7F6NCWKUX6PS7LJVCUJUJQG2U5F6Z7P";
const SIGNED_XDR_BLOB =
  "AAAAAgAAAABb9mDlFqQbGUnkl4S5jgY6b0jI9kUhF1cVzYfVJB1XgAAAGQAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAABjX2WdAAAAAAAAAAEAAAAAAAAAAAAAAABjX2WdAAAAAQAAAA==";
const QUOTE_EXPIRES_AT = new Date(Date.now() + 300_000).toISOString();

function submitRequest() {
  return new NextRequest("http://localhost/api/stellar/submit-signed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      signedXdr: "A".repeat(40),
      decisionId: "00000000-0000-4000-8000-000000000001",
      quoteExpiresAt: QUOTE_EXPIRES_AT,
      buildAuthorization: "test-authorization",
    }),
  });
}

describe("/api/stellar/submit-signed observability redaction", () => {
  beforeEach(() => {
    consoleErrorSpy.mockClear();
    vi.mocked(requireAuth).mockReturnValue({
      ok: true,
      session: {
        userId: "submit-redaction-user",
        publicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      },
    } as ReturnType<typeof requireAuth>);
    submitMocks.auditEntry = {
      id: "00000000-0000-4000-8000-000000000001",
      timestamp: new Date().toISOString(),
      decision: "APPROVE",
      paymentQuote: {
        destination: TEST_DESTINATION,
        amountXLM: "1",
        asset: "native",
        memo: "wire-8817",
        network: "testnet",
        expiresAt: QUOTE_EXPIRES_AT,
      },
    };
    submitMocks.submit.mockReset();
    resetMetrics();
  });

  it("redacts signed XDR, destination, memo, and api_key from submit failure logs", async () => {
    submitMocks.submit.mockRejectedValueOnce(
      new Error(`horizon rejected envelope ${SIGNED_XDR_BLOB} for ${TEST_DESTINATION} (memo=wire-8817, api_key=sk-live-abc123)`),
    );

    const response = await POST(submitRequest());
    expect(response.status).toBe(500);

    const serialized = consoleErrorSpy.mock.calls.flat().map(String).join("\n");
    expect(serialized).toContain("Submit signed Horizon failure");
    expect(serialized).not.toContain(SIGNED_XDR_BLOB);
    expect(serialized).not.toContain(TEST_DESTINATION);
    expect(serialized).not.toContain("wire-8817");
    expect(serialized).not.toContain("sk-live-abc123");
    expect(serialized).toContain("api_key=[REDACTED]");
    expect(serialized).toContain("memo=[REDACTED]");
  });

  it("still increments the horizon_failure counter when the error is fully redacted", async () => {
    const fullyRedactable = `submit failed: ${SIGNED_XDR_BLOB}`;

    submitMocks.submit.mockRejectedValueOnce(new Error(fullyRedactable));

    const response = await POST(submitRequest());
    expect(response.status).toBe(500);

    const counts = getStellarSubmitResultCounts();
    expect(counts.get("horizon_failure")).toBe(1);
  });

  it("does not echo secret-bearing detail into non-error log levels", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    submitMocks.submit.mockRejectedValueOnce(
      new Error(`payment to ${TEST_DESTINATION} failed (memo=invoice-42)`),
    );

    await POST(submitRequest());

    for (const line of [
      ...consoleWarnSpy.mock.calls.flat().map(String),
      ...consoleInfoSpy.mock.calls.flat().map(String),
    ]) {
      expect(line).not.toContain(TEST_DESTINATION);
      expect(line).not.toContain("invoice-42");
    }

    consoleWarnSpy.mockRestore();
    consoleInfoSpy.mockRestore();
  });
});
