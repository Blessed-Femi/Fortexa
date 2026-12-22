import { evaluateDecision } from "@/lib/decision/engine";
import { demoScenarios } from "@/lib/scenarios/seed";
import { getPolicyVersionsByNumbers } from "@/lib/storage/policy-store";
import { MAX_TRACE_VERSIONS } from "@/lib/validation/schemas";
import type {
  AgentAction,
  DailyUsage,
  DecisionType,
  PolicyConfig,
} from "@/lib/types/domain";

/**
 * Fixed usage snapshot used for every version in a trace so the only thing
 * that changes between evaluations is the saved policy itself.
 */
export const POLICY_TRACE_FIXED_USAGE: DailyUsage = {
  spentXLM: 42,
  toolCalls: 2,
  lastUpdated: "2026-01-01T00:00:00.000Z",
};

/**
 * Fixed evaluation time used for every version in a trace. This keeps the
 * allowed-hours rule deterministic across versions and across requests.
 */
export const POLICY_TRACE_FIXED_TIME_ISO = "2026-01-01T12:00:00.000Z";

export const DEFAULT_TRACE_VERSIONS = 10;
export { MAX_TRACE_VERSIONS };

export interface TraceSample {
  id: string;
  label: string;
  action: AgentAction;
}

export interface SavedPolicyVersion {
  version: number;
  updatedAt?: string;
  updatedBy?: string;
  policy: PolicyConfig;
}

export interface PolicyTracePoint {
  version: number;
  present: boolean;
  status: "evaluated" | "missing";
  updatedAt: string | null;
  updatedBy: string | null;
  decision: DecisionType | null;
  explanation: string | null;
  triggeredCodes: string[];
}

export interface PolicyTraceTransition {
  fromVersion: number;
  toVersion: number;
  fromDecision: DecisionType;
  toDecision: DecisionType;
  changed: boolean;
  addedTriggerCodes: string[];
  removedTriggerCodes: string[];
  /** Requested versions between the two evaluated versions that were missing. */
  gapVersions: number[];
}

export interface PolicyVersionTraceReport {
  sample: TraceSample;
  fixedUsage: DailyUsage;
  fixedTime: string;
  requestedVersions: number[];
  points: PolicyTracePoint[];
  transitions: PolicyTraceTransition[];
}

/** List the seeded sample cases that a trace can target. */
export function listSeededTraceSamples(): Array<{ id: string; label: string }> {
  return demoScenarios.map((scenario) => ({
    id: scenario.id,
    label: scenario.title,
  }));
}

/**
 * Resolve a seeded sample by its scenario id. Accepts both the bare id
 * (e.g. "over-budget-transfer") and the prefixed form ("scenario:over-budget-transfer").
 */
export function resolveSeededSample(input: string): TraceSample | null {
  const trimmed = input.trim();
  const raw = trimmed.startsWith("scenario:") ? trimmed.slice("scenario:".length) : trimmed;
  const scenario = demoScenarios.find((item) => item.id === raw);
  if (!scenario) {
    return null;
  }

  return {
    id: `scenario:${scenario.id}`,
    label: scenario.title,
    action: scenario.action,
  };
}

function uniqueTriggerCodes(codes: string[]): string[] {
  return Array.from(new Set(codes));
}

/**
 * Pure trace builder: evaluates one sample action against the supplied saved
 * policy versions using fixed usage and a fixed evaluation time.
 *
 * - Requested versions are sorted ascending, so reordered input never changes
 *   the order of points or transitions.
 * - Requested versions that were not found stay in the list as "missing"
 *   points, preserving gaps between evaluated versions.
 * - Transitions are computed between consecutive evaluated versions. A
 *   decision can change more than once across a trace.
 *
 * This function performs no writes and does not touch the active policy.
 */
export async function tracePolicyVersions(params: {
  sample: TraceSample;
  requestedVersions: number[];
  savedVersions: SavedPolicyVersion[];
  usage?: DailyUsage;
  now?: Date;
}): Promise<PolicyVersionTraceReport> {
  const requestedVersions = Array.from(new Set(params.requestedVersions)).sort(
    (left, right) => left - right,
  );

  if (requestedVersions.length > MAX_TRACE_VERSIONS) {
    throw new Error(`A trace can evaluate at most ${MAX_TRACE_VERSIONS} versions.`);
  }

  const usage = params.usage ?? POLICY_TRACE_FIXED_USAGE;
  const now = params.now ?? new Date(POLICY_TRACE_FIXED_TIME_ISO);

  const savedByVersion = new Map<number, SavedPolicyVersion>();
  for (const saved of params.savedVersions) {
    savedByVersion.set(saved.version, saved);
  }

  const points: PolicyTracePoint[] = [];

  for (const version of requestedVersions) {
    const saved = savedByVersion.get(version);

    if (!saved) {
      points.push({
        version,
        present: false,
        status: "missing",
        updatedAt: null,
        updatedBy: null,
        decision: null,
        explanation: null,
        triggeredCodes: [],
      });
      continue;
    }

    const result = await evaluateDecision(params.sample.action, saved.policy, usage, now);

    points.push({
      version,
      present: true,
      status: "evaluated",
      updatedAt: saved.updatedAt ?? null,
      updatedBy: saved.updatedBy ?? null,
      decision: result.decision,
      explanation: result.explanation,
      triggeredCodes: uniqueTriggerCodes(
        result.triggeredPolicies.map((trigger) => trigger.code),
      ),
    });
  }

  const evaluated = points.filter(
    (point): point is PolicyTracePoint & { decision: DecisionType } =>
      point.present && point.decision !== null,
  );

  const transitions: PolicyTraceTransition[] = [];

  for (let index = 1; index < evaluated.length; index += 1) {
    const from = evaluated[index - 1];
    const to = evaluated[index];
    const fromCodes = new Set(from.triggeredCodes);
    const toCodes = new Set(to.triggeredCodes);
    const gapVersions = points
      .filter(
        (point) =>
          !point.present && point.version > from.version && point.version < to.version,
      )
      .map((point) => point.version);

    transitions.push({
      fromVersion: from.version,
      toVersion: to.version,
      fromDecision: from.decision,
      toDecision: to.decision,
      changed: from.decision !== to.decision,
      addedTriggerCodes: to.triggeredCodes.filter((code) => !fromCodes.has(code)),
      removedTriggerCodes: from.triggeredCodes.filter((code) => !toCodes.has(code)),
      gapVersions,
    });
  }

  return {
    sample: params.sample,
    fixedUsage: usage,
    fixedTime: now.toISOString(),
    requestedVersions,
    points,
    transitions,
  };
}

/**
 * Read path used by the operator API: loads the requested saved versions from
 * storage and builds a trace for one seeded sample. Never writes policy,
 * audit, or usage state.
 */
export async function traceSampleAcrossSavedVersions(params: {
  sampleId: string;
  versions: number[];
}): Promise<PolicyVersionTraceReport | null> {
  const sample = resolveSeededSample(params.sampleId);
  if (!sample) {
    return null;
  }

  const savedVersions = await getPolicyVersionsByNumbers(params.versions);

  return tracePolicyVersions({
    sample,
    requestedVersions: params.versions,
    savedVersions,
  });
}
