import { evaluatePolicy, readAmountStroops } from "@/lib/policy/engine";
import { evaluateSecurity } from "@/lib/security/analyzer";
import { checkBlocklist } from "@/lib/security/blocklist";
import { isUserWalletRevoked } from "@/lib/storage/user-wallet-store";
import type { MemoType } from "@/lib/stellar/memo";
import type {
  AgentAction,
  DailyUsage,
  DecisionResult,
  PolicyConfig,
  PolicyTrigger,
} from "@/lib/types/domain";

const DESTINATION_PATTERN = /^G[A-Z2-7]{55}$/u;

export const UNSUPPORTED_ASSET_CODE = "UNSUPPORTED_ASSET";
export const PAYMENT_AMOUNT_MISMATCH_CODE = "PAYMENT_AMOUNT_MISMATCH";
export const INVALID_DESTINATION_CODE = "INVALID_DESTINATION";
export const MEMO_REQUIRED_MISSING_CODE = "MEMO_REQUIRED_MISSING";

export const MEMO_REQUIRED_MISSING_MESSAGE =
  "This destination requires a memo. A payment without a memo is blocked.";

/**
 * Payment fields compared against the action and policy by the shared
 * decision engine (used by /api/decision and policy simulation alike).
 */
export interface PaymentComparison {
  asset: string;
  amount: number | string;
  destination: string;
  memo?: string;
  memoType?: MemoType;
  network?: string;
}

export function normalizeStellarDestination(destination: string): string {
  return destination.trim().toUpperCase();
}

export function isValidDestinationFormat(destination: string): boolean {
  return DESTINATION_PATTERN.test(normalizeStellarDestination(destination));
}

export function isMemoRequiredDestination(
  policy: PolicyConfig,
  destination: string,
): boolean {
  const normalized = normalizeStellarDestination(destination);
  return (policy.memoRequiredDestinations ?? []).some(
    (candidate) => normalizeStellarDestination(candidate) === normalized,
  );
}

function evaluatePaymentComparison(
  action: AgentAction,
  policy: PolicyConfig,
  payment: PaymentComparison,
): { hardBlock: boolean; requireApproval: boolean; warning: boolean; triggers: PolicyTrigger[] } {
  const triggers: PolicyTrigger[] = [];
  let hardBlock = false;

  const add = (code: string, message: string) => {
    hardBlock = true;
    triggers.push({ code, message, severity: "high" });
  };

  if (payment.asset !== "native") {
    add(
      UNSUPPORTED_ASSET_CODE,
      "Only native XLM payments are supported by the current policy.",
    );
  }

  const actionStroops = readAmountStroops(action.amountXLM);
  const paymentStroops = readAmountStroops(payment.amount);
  if (
    actionStroops === null ||
    paymentStroops === null ||
    actionStroops !== paymentStroops
  ) {
    add(
      PAYMENT_AMOUNT_MISMATCH_CODE,
      "The payment amount does not match the authorized action amount.",
    );
  }

  const destination = normalizeStellarDestination(payment.destination ?? "");
  if (!DESTINATION_PATTERN.test(destination)) {
    add(
      INVALID_DESTINATION_CODE,
      "The payment destination is not a valid Stellar public key.",
    );
  }

  if (
    DESTINATION_PATTERN.test(destination) &&
    isMemoRequiredDestination(policy, destination) &&
    (payment.memo ?? "").trim().length === 0
  ) {
    add(MEMO_REQUIRED_MISSING_CODE, MEMO_REQUIRED_MISSING_MESSAGE);
  }

  return { hardBlock, requireApproval: false, warning: false, triggers };
}

/**
 * Builds the payment comparison consumed by the engine from a quote input.
 * The amount is taken from the action, not from an untrusted quote, so a
 * caller cannot lower the amount by changing the quote object.
 */
export function buildPaymentComparisonFromQuoteInput(input: {
  destination: string;
  amountXLM: number;
  asset?: string;
  memo?: string;
  memoType?: MemoType;
  network?: string;
}): PaymentComparison {
  return {
    asset: input.asset ?? "native",
    amount: input.amountXLM,
    destination: input.destination,
    ...(input.memo === undefined ? {} : { memo: input.memo }),
    ...(input.memoType === undefined ? {} : { memoType: input.memoType }),
    ...(input.network === undefined ? {} : { network: input.network }),
  };
}

export type MemoRuleExample = {
  destination: string;
  memoRequired: boolean;
  ruleCode: string | null;
  message: string;
};

/**
 * Explains what the memo rule would do for a destination without building or
 * sending a payment. Used by the policy editor preview.
 */
export function previewMemoRuleExample(
  policy: PolicyConfig,
  destination: string,
): MemoRuleExample {
  const normalized = normalizeStellarDestination(destination);
  const memoRequired = isMemoRequiredDestination(policy, normalized);
  if (!memoRequired) {
    return {
      destination: normalized,
      memoRequired: false,
      ruleCode: null,
      message:
        "This destination is not on the memo-required list, so the memo rule would not block a payment without a memo.",
    };
  }
  return {
    destination: normalized,
    memoRequired: true,
    ruleCode: MEMO_REQUIRED_MISSING_CODE,
    message:
      "If a payment to this destination has no memo, the decision engine returns BLOCK with trigger MEMO_REQUIRED_MISSING. A payment that includes a memo is not blocked by this rule.",
  };
}

/** First policy trigger code, else the first risk finding code, else null. */
export function getPrimaryRuleId(result: DecisionResult): string | null {
  if (result.primaryRuleId !== undefined) {
    return result.primaryRuleId;
  }
  return result.triggeredPolicies[0]?.code ?? result.riskFindings[0]?.code ?? null;
}

function decideExplanation(result: DecisionResult): string {
  if (result.decision === "BLOCK") {
    return "Fortexa blocked this action because policy and security controls indicate a materially unsafe payment/tool operation.";
  }

  if (result.decision === "REQUIRE_APPROVAL") {
    return "Fortexa flagged this as high impact. Manual approval is required before economic execution.";
  }

  if (result.decision === "WARN") {
    return "Fortexa allows this action with caution. Risk signals were detected and logged for operator review.";
  }

  return "Fortexa approved this action. Policy checks and risk analysis are within trusted operating bounds.";
}

/** Payment amount stored on an allowing decision, as a stroop integer string. */
export function decisionAmountStroops(amountXLM: number): string | null {
  const stroops = readAmountStroops(amountXLM);
  return stroops === null ? null : stroops.toString();
}

export async function canPassDecisionGate(userId: string): Promise<boolean> {
  return !(await isUserWalletRevoked(userId));
}

export async function evaluateDecision(
  action: AgentAction,
  policy: PolicyConfig,
  usage: DailyUsage,
  payment?: PaymentComparison,
): Promise<DecisionResult> {
  const policyResult = evaluatePolicy(action, policy, usage);
  const paymentResult = payment
    ? evaluatePaymentComparison(action, policy, payment)
    : null;
  const triggeredPolicies = [
    ...policyResult.triggers,
    ...(paymentResult?.triggers ?? []),
  ];
  const hardBlock = policyResult.hardBlock || Boolean(paymentResult?.hardBlock);
  // The analyzer and the blocklist are independent checks: an allow is only
  // possible when both allow the destination. A deny from either blocks.
  const [security, blocklist] = await Promise.all([
    evaluateSecurity(action),
    checkBlocklist(action.domain),
  ]);

  const analyzerDeny = security.findings.find(
    (finding) => finding.severity === "high",
  );
  const denyReasonCode = analyzerDeny?.code ?? blocklist.reasonCode ?? undefined;
  const securityDeny = Boolean(analyzerDeny) || !blocklist.allow;
  const mediumSecurityFinding = security.findings.some(
    (finding) => finding.severity === "medium",
  );

  let decision: DecisionResult["decision"] = "APPROVE";

  if (hardBlock || securityDeny) {
    decision = "BLOCK";
  } else if (
    policyResult.requireApproval ||
    security.riskScore >= policy.riskThreshold
  ) {
    decision = "REQUIRE_APPROVAL";
  } else if (policyResult.warning || mediumSecurityFinding) {
    decision = "WARN";
  }

  // If analyzer is degraded (timeout or error), escalate decision conservatively:
  // - APPROVE -> WARN (alert operator to degraded state)
  // - WARN -> REQUIRE_APPROVAL (be more protective)
  // - REQUIRE_APPROVAL/BLOCK -> stay same (already conservative)
  if (security.analyzerStatus.isDegraded) {
    if (decision === "APPROVE") {
      decision = "WARN";
    } else if (decision === "WARN") {
      decision = "REQUIRE_APPROVAL";
    }
  }

  const result: DecisionResult = {
    decision,
    explanation: "",
    triggeredPolicies,
    riskScore: security.riskScore,
    riskFindings: security.findings,
    requiresManualApproval: decision === "REQUIRE_APPROVAL",
    analyzerStatus: security.analyzerStatus,
    primaryRuleId: triggeredPolicies[0]?.code ?? security.findings[0]?.code ?? null,
    ...(denyReasonCode ? { reasonCode: denyReasonCode } : {}),
  };

  result.explanation = decideExplanation(result);

  return result;
}
