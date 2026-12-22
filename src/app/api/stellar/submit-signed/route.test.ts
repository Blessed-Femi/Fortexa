declare global {
  var MOCK_SESSION_PUBLIC_KEY: string | undefined;
}

import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routeMocks = vi.hoisted(() => ({
  auditEntry: null as unknown,
  submitSignedTransactionXdr: vi.fn(),
}));

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: vi.fn(),
}));

vi.mock("@/lib/observability/http", () => ({
  jsonWithRequestContext: vi.fn(
    (
      _request: unknown,
      opts: { status: number; body: unknown; headers?: Record<string, string> },
    ) =>
      new Response(JSON.stringify(opts.body), {
        status: opts.status,
        headers: {
          "Content-Type": "application/json",
          ...(opts.headers ?? {}),
        },
      }),
  ),
}));

vi.mock("@/lib/observability/logger", () => ({
  getRequestLogContext: vi.fn(() => ({})),
  logError: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@/lib/observability/metrics", () => ({
  recordStellarSubmitResult: vi.fn(),
}));

vi.mock("@/lib/security/rate-limit", () => ({
  consumeRateLimit: vi.fn(async () => ({ ok: true })),
  rateLimitHeaders: vi.fn(() => ({})),
}));

vi.mock("@/lib/storage/submit-idempotency-store", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/storage/submit-idempotency-store");
  return { ...actual, maybeRunCleanup: vi.fn() };
});

vi.mock("@/lib/storage/user-wallet-store", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/storage/user-wallet-store");
  return { ...actual, getUserWallet: vi.fn() };
});

vi.mock("@/lib/storage/audit-store", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/storage/audit-store");
  return {
    ...actual,
    getAuditEntryById: vi.fn(async () => routeMocks.auditEntry),
  };
});

vi.mock("@/lib/stellar/verify-payment-quote", async (importOriginal) => ({
  ...(await importOriginal()) as typeof import("@/lib/stellar/verify-payment-quote"),
  isPaymentDecisionCurrent: vi.fn(() => true),
}));

vi.mock("@/lib/stellar/network-config", () => ({
  assertStellarNetworkConfig: () => ({
    networkPassphrase: Networks.TESTNET,
    horizonUrl: "https://horizon-testnet.stellar.org",
  }),
  getStellarHorizonUrl: () => "https://horizon-testnet.stellar.org",
}));

vi.mock("@/lib/stellar/client", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/stellar/client");
  return {
    ...actual,
    submitSignedTransactionXdr: routeMocks.submitSignedTransactionXdr,
  };
});

import { POST } from "./route";
import { requireAuth } from "@/lib/auth/require-auth";
import { getAuditEntryById } from "@/lib/storage/audit-store";
import { getUserWallet } from "@/lib/storage/user-wallet-store";
import { isPaymentDecisionCurrent, buildDecisionReceipt } from "@/lib/stellar/verify-payment-quote";
import {
  createBuildAuthorization,
  getTransactionHash,
} from "@/lib/stellar/payment-build-authorization";
import { decodeSignedXdrSourceAccount } from "@/lib/stellar/client";
import type { AuditEntry } from "@/lib/types/domain";

const USER_ID = "user-1";

function buildSignedXdr(
  signer: Keypair,
  destination = Keypair.random().publicKey(),
  amount = "1",
  memo = "approved-memo",
) {
  const transaction = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination,
        asset: Asset.native(),
        amount,
      }),
    )
    .addMemo(Memo.text(memo))
    .setTimeout(180)
    .build();
  transaction.sign(signer);
  return transaction.toXDR();
}

function makeAuthorizedRequest(
  signedXdr: string,
  quoteOverrides: { destination?: string; amountXLM?: string } = {},
) {
  const decoded = decodeSignedXdrSourceAccount(signedXdr);
  const payment = decoded.ok ? decoded.payment : null;
  const quote = buildDecisionReceipt({
    destination:
      quoteOverrides.destination ??
      payment?.destination ?? Keypair.random().publicKey(),
    amountXLM:
      quoteOverrides.amountXLM ??
      payment?.amountXLM ?? "1",
    asset: "native",
    memo: payment?.memo ?? "approved-memo",
    network: "testnet",
    nowMs: Date.now(),
  });
  const decisionId = "00000000-0000-4000-8000-000000000001";
  const auditEntry = {
    id: decisionId,
    timestamp: new Date().toISOString(),
    decision: "APPROVE",
    paymentQuote: quote,
  } as AuditEntry;
  routeMocks.auditEntry = auditEntry;
  vi.mocked(getAuditEntryById).mockResolvedValue(auditEntry);
  const quoteExpiresAt = quote.expiresAt!;
  let buildAuthorization = "invalid";
  if (decoded.ok && decoded.payment) {
    buildAuthorization = createBuildAuthorization({
      userId: USER_ID,
      decisionId,
      quoteExpiresAt,
      transactionHash: getTransactionHash(signedXdr, Networks.TESTNET),
    });
  }
  return new NextRequest("http://localhost/api/stellar/submit-signed", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      signedXdr,
      decisionId,
      quoteExpiresAt,
      buildAuthorization,
    }),
  });
}

function setWallet(wallet: Keypair | null) {
  vi.mocked(getUserWallet).mockResolvedValue(
    wallet
      ? {
          userId: USER_ID,
          publicKey: wallet.publicKey(),
          source: "external",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
      : null,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.FORTEXA_AUTH_SECRET = "signed-submit-test-auth-secret";
  globalThis.MOCK_SESSION_PUBLIC_KEY = undefined;
  routeMocks.auditEntry = null;
  routeMocks.submitSignedTransactionXdr.mockResolvedValue({
    hash: "deadbeef",
    status: "submitted",
    ledger: 1,
    resultXdr: "",
  });
  vi.mocked(requireAuth).mockImplementation(() => ({
    ok: true,
    session: {
      userId: USER_ID,
      publicKey: globalThis.MOCK_SESSION_PUBLIC_KEY,
    },
  } as ReturnType<typeof requireAuth>));
});

describe("POST /api/stellar/submit-signed", () => {
  it("submits a signed payment that matches its current decision and wallet", async () => {
    const wallet = Keypair.random();
    globalThis.MOCK_SESSION_PUBLIC_KEY = wallet.publicKey();
    setWallet(wallet);
    const request = makeAuthorizedRequest(buildSignedXdr(wallet));

    const response = await POST(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      payment: { hash: "deadbeef" },
    });
    expect(routeMocks.submitSignedTransactionXdr).toHaveBeenCalledTimes(1);
  });

  it("rejects a signed payment that differs from its approved quote", async () => {
    const wallet = Keypair.random();
    setWallet(wallet);
    const signedXdr = buildSignedXdr(wallet);
    const request = makeAuthorizedRequest(signedXdr, {
      destination: Keypair.random().publicKey(),
    });

    const response = await POST(request);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/destination does not match/i),
    });
    expect(routeMocks.submitSignedTransactionXdr).not.toHaveBeenCalled();
  });

  it("rejects a signed transaction whose source differs from the linked wallet", async () => {
    const wallet = Keypair.random();
    setWallet(wallet);
    const request = makeAuthorizedRequest(buildSignedXdr(Keypair.random()));

    const response = await POST(request);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/source does not match/i),
    });
  });

  it("rejects expired or non-executable decisions", async () => {
    const wallet = Keypair.random();
    setWallet(wallet);
    const request = makeAuthorizedRequest(buildSignedXdr(wallet));
    vi.mocked(isPaymentDecisionCurrent).mockReturnValueOnce(false);

    const response = await POST(request);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/decision is missing, expired/i),
    });
  });

  it("rejects malformed signed XDR", async () => {
    const wallet = Keypair.random();
    setWallet(wallet);
    const response = await POST(
      makeAuthorizedRequest("not-a-valid-signed-transaction-xdr"),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/could not be decoded/i),
    });
  });

  it("returns 401 when no active wallet mapping exists", async () => {
    setWallet(null);
    const response = await POST(
      new NextRequest("http://localhost/api/stellar/submit-signed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          signedXdr: "not-a-valid-signed-transaction-xdr",
          decisionId: "00000000-0000-4000-8000-000000000001",
          quoteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          buildAuthorization: "not-used",
        }),
      }),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/no active session wallet mapping/i),
    });
  });

  it("returns the auth response when the user is not authorized", async () => {
    vi.mocked(requireAuth).mockReturnValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "Authentication required." }), {
        status: 401,
      }),
    } as ReturnType<typeof requireAuth>);
    const response = await POST(
      new NextRequest("http://localhost/api/stellar/submit-signed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signedXdr: "AAAA" }),
      }),
    );
    expect(response.status).toBe(401);
  });
});
