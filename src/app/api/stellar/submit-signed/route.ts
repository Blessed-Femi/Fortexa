import { NextRequest } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import { readJsonBody } from "@/lib/http/read-json-body";
import { requireJsonContentType } from "@/lib/http/require-json-content-type";
import { jsonWithRequestContext } from "@/lib/observability/http";
import {
  getRequestLogContext,
  logError,
  logInfo,
  logWarn,
} from "@/lib/observability/logger";
import { recordStellarSubmitResult } from "@/lib/observability/metrics";
import { getProtectedPaymentFlowReadinessReport } from "@/lib/readiness/production";
import { rateLimitHeaders } from "@/lib/security/rate-limit";
import { enforceRequestGate } from "@/lib/security/enforcement-gate";
import { isLoginAuthorizationPayload } from "@/lib/auth/wallet-challenge";
import {
  decodeSignedXdrSourceAccount,
  submitSignedTransactionXdr,
  verifySignedXdrSigner,
} from "@/lib/stellar/client";
import { getStellarExplorerTransactionUrl } from "@/lib/stellar/network";
import { assertStellarNetworkConfig } from "@/lib/stellar/network-config";
import {
  getQuoteExpiresAt,
  isPaymentDecisionCurrent,
  verifyPaymentAgainstQuote,
} from "@/lib/stellar/verify-payment-quote";
import {
  getTransactionHash,
  verifyBuildAuthorization,
} from "@/lib/stellar/payment-build-authorization";
import {
  abortIdempotentSubmit,
  beginIdempotentSubmit,
  completeIdempotentSubmit,
  getIdempotencyInFlightWaitMs,
  hashCanonicalPaymentBody,
  maybeRunCleanup,
} from "@/lib/storage/submit-idempotency-store";
import { getUserWallet } from "@/lib/storage/user-wallet-store";
import { getAuditEntryById } from "@/lib/storage/audit-store";
import {
  stellarSubmitSignedRequestSchema,
  validateIdempotencyKey,
} from "@/lib/validation/schemas";
import {
  logValidationFailure,
  toPublicValidationDetails,
} from "@/lib/validation/errors";
import { normalizeHorizonError } from "@/lib/utils/horizonErrors";
import { redactSensitiveFields } from "@/lib/observability/redact";

type HorizonErrorContext = {
  explanation: string;
  nextStep: string;
};

type SignedXdrDestinationResult =
  | { ok: true; destination: string }
  | { ok: false; reason: "malformed" };

function extractSignedXdrDestination(
  signedXdr: string | undefined,
): SignedXdrDestinationResult {
  if (!signedXdr) {
    return { ok: false, reason: "malformed" };
  }

  try {
    const decoded = decodeSignedXdrSourceAccount(signedXdr);
    return decoded.ok && decoded.payment
      ? { ok: true, destination: decoded.payment.destination }
      : { ok: false, reason: "malformed" };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}

const HORIZON_TX_ERRORS: Record<string, HorizonErrorContext> = {
  tx_bad_seq: {
    explanation: "The transaction sequence number is incorrect.",
    nextStep:
      "Refresh your wallet or account data to synchronize the sequence number and try again.",
  },
  tx_insufficient_fee: {
    explanation: "The network fee provided is too low.",
    nextStep: "Increase the transaction fee.",
  },
  tx_failed: {
    explanation: "The transaction failed during operation execution.",
    nextStep: "Check the operation error codes for more details.",
  },
};

const HORIZON_OP_ERRORS: Record<string, HorizonErrorContext> = {
  op_no_destination: {
    explanation: "The destination account does not exist on the network.",
    nextStep: "Verify the destination address or ensure the account is funded.",
    // #205: op_no_destination can echo back the user-supplied destination
    // address in Horizon error detail. Keep the operator-facing text, but the
    // log path passes raw error.message through redactSensitiveFields so the
    // address itself never reaches logs.
  },
  op_underfunded: {
    explanation:
      "The source account lacks sufficient funds for this operation.",
    nextStep:
      "Fund the source account with enough XLM to cover the payment and reserves.",
  },
};

export function formatSubmitError(error: unknown) {
  if (!(error instanceof Error)) {
    return { message: "Failed to submit signed transaction." };
  }

  const withResponse = error as Error & {
    response?: {
      data?: {
        extras?: {
          result_codes?: {
            transaction?: string;
            operations?: string[];
          };
        };
      };
    };
  };

  const txCode = withResponse.response?.data?.extras?.result_codes?.transaction;
  const opCodes = withResponse.response?.data?.extras?.result_codes?.operations;

  if (!txCode) {
    return { message: error.message };
  }

  let explanation: string | undefined;
  let nextStep: string | undefined;

  if (opCodes && opCodes.length > 0) {
    const firstOpError = opCodes.find((code) => HORIZON_OP_ERRORS[code]);
    if (firstOpError) {
      explanation = HORIZON_OP_ERRORS[firstOpError].explanation;
      nextStep = HORIZON_OP_ERRORS[firstOpError].nextStep;
    } else if (HORIZON_TX_ERRORS[txCode]) {
      explanation = HORIZON_TX_ERRORS[txCode].explanation;
      nextStep = HORIZON_TX_ERRORS[txCode].nextStep;
    }
  } else if (HORIZON_TX_ERRORS[txCode]) {
    explanation = HORIZON_TX_ERRORS[txCode].explanation;
    nextStep = HORIZON_TX_ERRORS[txCode].nextStep;
  }

  return {
    message: `${error.message} (tx: ${txCode}${opCodes?.length ? `, ops: ${opCodes.join(",")}` : ""})`,
    txCode,
    opCodes,
    explanation,
    nextStep,
  };
}

export async function POST(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/stellar/submit-signed");
  let requestBody: unknown;
  let requestBodyTooLarge = false;
  const respond: typeof jsonWithRequestContext = (incoming, input) =>
    jsonWithRequestContext(incoming, {
      ...input,
      logExchange: true,
      requestBody,
      requestBodyTooLarge,
    });

  // Enforce JSON content type before doing any other work so unsupported
  // payloads get a stable 415 instead of a generic parse failure.
  const contentTypeCheck = requireJsonContentType(request);
  if (!contentTypeCheck.ok) {
    logWarn("Submit signed unsupported content type", context);
    return respond(request, {
      route: "/api/stellar/submit-signed",
      startedAtMs,
      status: 415,
      body: { error: contentTypeCheck.error, code: "UNSUPPORTED_MEDIA_TYPE" },
    });
  }

  // Read the body before the gate so the signed transaction's destination
  // operations can be blocklist-checked in the same atomic enforcement step
  // as the rate-limit consumption (issue #202).
  const bodyResult = await readJsonBody(request);

  let gateDestination: string | undefined;
  if (bodyResult.ok) {
    const destinationPreview = extractSignedXdrDestination(
      typeof (bodyResult.data as { signedXdr?: unknown })?.signedXdr === "string"
        ? ((bodyResult.data as { signedXdr: string }).signedXdr)
        : undefined,
    );
    gateDestination = destinationPreview.ok ? destinationPreview.destination : undefined;
  }

  const gate = await enforceRequestGate(request, {
    rateLimitKey: "stellar-submit-signed",
    limit: 30,
    windowMs: 60_000,
    destination: gateDestination,
  });

  if (!gate.ok) {
    logWarn("Submit signed route rate limited", context);
    return respond(request, {
      route: "/api/stellar/submit-signed",
      startedAtMs,
      status: gate.status,
      body: {
        error: gate.error,
        code: gate.code,
      },
      headers: gate.rate ? rateLimitHeaders(gate.rate) : undefined,
    });
  }

  const rate = gate.rate;

  maybeRunCleanup();

  try {
    if (bodyResult.ok && isLoginAuthorizationPayload(bodyResult.data)) {
      logWarn("Submit signed rejected login authorization payload", context);
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 400,
        body: { error: "Login signatures cannot authorize a signed payment." },
        headers: rateLimitHeaders(rate),
      });
    }

    const auth = requireAuth(request, { allowedRoles: ["signer"] });

    if (!auth.ok) {
      logWarn("Submit signed route unauthorized", context);
      return auth.response;
    }

    const readinessReport = getProtectedPaymentFlowReadinessReport();
    if (readinessReport) {
      logWarn("Submit signed blocked by production readiness check", context);
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 503,
        body: {
          error:
            "Protected payment flows are disabled until Fortexa passes the production readiness check.",
          issues: readinessReport.issues,
          command: "npm run check:production-readiness",
        },
        headers: rateLimitHeaders(rate),
      });
    }

    const userId = auth.session.userId;

    if (bodyResult.ok) {
      requestBody = bodyResult.data;
    }

    if (!bodyResult.ok) {
      requestBodyTooLarge = true;
      logWarn("Submit signed payload too large", { ...context, userId });
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 413,
        body: { error: bodyResult.error },
        headers: rateLimitHeaders(rate),
      });
    }

    const parsedPayload = stellarSubmitSignedRequestSchema.safeParse(
      bodyResult.data,
    );

    if (!parsedPayload.success) {
      logValidationFailure(
        "Submit signed validation failed",
        { ...context, userId },
        parsedPayload.error,
        bodyResult.data,
      );
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 400,
        body: {
          error: "Invalid signed transaction submission.",
          details: toPublicValidationDetails(parsedPayload.error),
        },
        headers: rateLimitHeaders(rate),
      });
    }

    const payload = parsedPayload.data;
    if (!payload.decisionId || !payload.quoteExpiresAt || !payload.buildAuthorization) {
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 400,
        body: {
          error: "Invalid signed transaction submission.",
          details: {
            formErrors: [],
            fieldErrors: {
              decisionId: ["Required"],
              quoteExpiresAt: ["Required"],
              buildAuthorization: ["Required"],
            },
          },
        },
        headers: rateLimitHeaders(rate),
      });
    }
    const payloadModern = payload as {
      signedXdr: string;
      decisionId: string;
      quoteExpiresAt: string;
      buildAuthorization: string;
      idempotencyKey?: string;
    };
    const headerKey = request.headers.get("Idempotency-Key")?.trim();
    if (
      headerKey &&
      payloadModern.idempotencyKey &&
      headerKey !== payloadModern.idempotencyKey.trim()
    ) {
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 400,
        body: { error: "Header and body idempotency keys must match." },
        headers: rateLimitHeaders(rate),
      });
    }

    const requestedKey = headerKey || payloadModern.idempotencyKey;
    const keyResult = requestedKey
      ? validateIdempotencyKey(requestedKey)
      : null;
    if (keyResult && !keyResult.ok) {
      recordStellarSubmitResult("validation_failure");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 400,
        body: { error: keyResult.error },
        headers: rateLimitHeaders(rate),
      });
    }
    const idempotencyKey = keyResult?.ok ? keyResult.key : undefined;

    const wallet = await getUserWallet(userId);
    if (!wallet || "expired" in wallet) {
      recordStellarSubmitResult("source_wallet_mismatch");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 401,
        body: { error: "No active session wallet mapping was found." },
        headers: rateLimitHeaders(rate),
      });
    }
    if (
      wallet.source !== "external" ||
      (auth.session.publicKey &&
        wallet.publicKey.trim().toUpperCase() !==
          auth.session.publicKey.trim().toUpperCase())
    ) {
      recordStellarSubmitResult("source_wallet_mismatch");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 403,
        body: { error: "Session wallet mapping does not match the linked wallet." },
        headers: rateLimitHeaders(rate),
      });
    }

    const decoded = decodeSignedXdrSourceAccount(payloadModern.signedXdr);
    if (!decoded.ok || !decoded.payment) {
      recordStellarSubmitResult("validation_failure");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 400,
        body: {
          error: "Signed transaction could not be decoded as a single native payment.",
        },
        headers: rateLimitHeaders(rate),
      });
    }
    if (
      decoded.sourceAccount.trim().toUpperCase() !==
      wallet.publicKey.trim().toUpperCase()
    ) {
      recordStellarSubmitResult("source_wallet_mismatch");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 403,
        body: { error: "Signed transaction source does not match the session wallet." },
        headers: rateLimitHeaders(rate),
      });
    }
    if (!verifySignedXdrSigner(payloadModern.signedXdr, wallet.publicKey)) {
      recordStellarSubmitResult("signer_wallet_mismatch");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 403,
        body: { error: "Signed transaction was not signed by the session wallet." },
        headers: rateLimitHeaders(rate),
      });
    }

    const auditEntry = await getAuditEntryById(userId, payloadModern.decisionId);
    const decisionIsCurrent = isPaymentDecisionCurrent(
      auditEntry,
      payloadModern.decisionId,
      payloadModern.quoteExpiresAt,
    );
    if (!decisionIsCurrent || !auditEntry) {
      recordStellarSubmitResult("validation_failure");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 403,
        body: { error: "Payment decision is missing, expired, or no longer executable." },
        headers: rateLimitHeaders(rate),
      });
    }

    const { networkPassphrase } = assertStellarNetworkConfig();
    const quoteVerification = verifyPaymentAgainstQuote(auditEntry, {
      destination: decoded.payment.destination,
      amountXLM: decoded.payment.amountXLM,
      asset: decoded.payment.asset,
      memo: decoded.payment.memo ?? "",
      memoType: decoded.payment.memoType,
      network: "testnet",
    });
    if (!quoteVerification.ok) {
      recordStellarSubmitResult("validation_failure");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: quoteVerification.status,
        body: { error: quoteVerification.error, field: quoteVerification.field },
        headers: rateLimitHeaders(rate),
      });
    }

    const expectedExpiry = getQuoteExpiresAt(auditEntry);
    const transactionHash = getTransactionHash(
      payloadModern.signedXdr,
      networkPassphrase,
    );
    if (
      payloadModern.quoteExpiresAt !== expectedExpiry ||
      !verifyBuildAuthorization(payloadModern.buildAuthorization, {
        userId,
        decisionId: payloadModern.decisionId,
        quoteExpiresAt: payloadModern.quoteExpiresAt,
        transactionHash,
      })
    ) {
      recordStellarSubmitResult("validation_failure");
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 403,
        body: { error: "Signed transaction does not match the authorized payment build." },
        headers: rateLimitHeaders(rate),
      });
    }

    const requestHash = idempotencyKey
      ? hashCanonicalPaymentBody(idempotencyKey, {
          signedXdr: payloadModern.signedXdr,
          decisionId: payloadModern.decisionId,
          quoteExpiresAt: payloadModern.quoteExpiresAt,
          buildAuthorization: payloadModern.buildAuthorization,
        })
      : null;

    if (idempotencyKey && requestHash) {
      const resolution = await beginIdempotentSubmit(
        userId,
        idempotencyKey,
        requestHash,
        { inFlightWaitMs: getIdempotencyInFlightWaitMs() },
      );
      if (resolution.outcome === "conflict") {
        recordStellarSubmitResult("idempotency_conflict");
        return respond(request, {
          route: "/api/stellar/submit-signed",
          startedAtMs,
          status: 409,
          body: {
            error: "Idempotency-Key was already used with a different signed transaction.",
          },
          headers: {
            ...rateLimitHeaders(rate),
            "Idempotency-Replayed": "false",
          },
        });
      }
      if (resolution.outcome === "in_flight") {
        const headers: Record<string, string> = rateLimitHeaders(rate);
        headers["Retry-After"] = "1";
        headers["Idempotency-Replayed"] = "false";
        const response = respond(request, {
          route: "/api/stellar/submit-signed",
          startedAtMs,
          status: 409,
          body: { error: "An identical payment submission is still in progress.", code: "idempotency_in_flight" },
          headers,
        });
        response.headers.set("Retry-After", "1");
        return response;
      }
      if (resolution.outcome === "replay") {
        recordStellarSubmitResult("idempotency_replay");
        return respond(request, {
          route: "/api/stellar/submit-signed",
          startedAtMs,
          status: resolution.record.statusCode ?? 200,
          body: resolution.record.result,
          headers: {
            ...rateLimitHeaders(rate),
            "Idempotency-Replayed": "true",
          },
        });
      }
    }

    try {
      const submitted = await submitSignedTransactionXdr(payloadModern.signedXdr);
      const result = {
        ok: true,
        transactionHash: submitted.hash,
        payment: {
          hash: submitted.hash,
          status: submitted.status,
          ledger: submitted.ledger,
        },
        explorerUrl: getStellarExplorerTransactionUrl(
          submitted.hash,
          networkPassphrase,
        ),
      };
      recordStellarSubmitResult("success");
      if (idempotencyKey && requestHash) {
        try {
          await completeIdempotentSubmit(userId, idempotencyKey, requestHash, {
            statusCode: 200,
            transactionId: submitted.hash,
            result,
          });
        } catch {
          logWarn("Accepted submit could not be recorded for idempotency replay", {
            ...context,
            userId,
          });
        }
      }
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 200,
        body: result,
        headers: {
          ...rateLimitHeaders(rate),
          ...(idempotencyKey ? { "Idempotency-Replayed": "false" } : {}),
        },
      });
    } catch (error) {
      recordStellarSubmitResult("horizon_failure");
      if (idempotencyKey && requestHash) {
        try {
          await abortIdempotentSubmit(userId, idempotencyKey, requestHash);
        } catch {
          logWarn("Failed to release idempotency claim after payment submission failure", {
            ...context,
            userId,
          });
        }
      }
      const formatted = formatSubmitError(error);
      const resultCode = normalizeHorizonError(formatted.txCode);
      logError("Submit signed Horizon failure", {
        ...context,
        userId,
        resultCode,
        detail: redactSensitiveFields(formatted.message),
      });
      return respond(request, {
        route: "/api/stellar/submit-signed",
        startedAtMs,
        status: 500,
        body: {
          error: redactSensitiveFields(formatted.message),
          ...(formatted.explanation ? { explanation: formatted.explanation } : {}),
          ...(formatted.nextStep ? { nextStep: formatted.nextStep } : {}),
          ...(formatted.txCode ? { resultCode: formatted.txCode } : {}),
          ...(formatted.opCodes ? { operationCodes: formatted.opCodes } : {}),
        },
        headers: rateLimitHeaders(rate),
      });
    }
  } catch (error) {
    const detail =
      error instanceof Error ? redactSensitiveFields(error.message) : "unknown";
    logError("Submit signed route internal error", {
      ...context,
      detail,
    });
    return respond(request, {
      route: "/api/stellar/submit-signed",
      startedAtMs,
      status: 500,
      body: { error: "Failed to submit signed transaction." },
      headers: rateLimitHeaders(rate),
    });
  }
}
