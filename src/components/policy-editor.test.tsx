import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock global.fetch — no browser wallet involved anywhere in this suite.
const fetchMock = vi.fn();
global.fetch = fetchMock;

// Mock heavy leaf dependencies (icons, UI kit, import/export panel).
vi.mock("lucide-react", () => ({ History: () => null }));

vi.mock("@/components/ui/alert", () => ({
  Alert: (props: Record<string, unknown>) => ({ type: "Alert", props }),
  AlertTitle: (props: Record<string, unknown>) => ({ type: "AlertTitle", props }),
  AlertDescription: (props: Record<string, unknown>) => ({ type: "AlertDescription", props }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: (props: Record<string, unknown>) => ({ type: "Button", props }),
}));

vi.mock("@/components/ui/card", () => ({
  Card: (props: Record<string, unknown>) => ({ type: "Card", props }),
  CardHeader: (props: Record<string, unknown>) => ({ type: "CardHeader", props }),
  CardTitle: (props: Record<string, unknown>) => ({ type: "CardTitle", props }),
  CardDescription: (props: Record<string, unknown>) => ({ type: "CardDescription", props }),
  CardContent: (props: Record<string, unknown>) => ({ type: "CardContent", props }),
}));

vi.mock("@/components/ui/input", () => ({
  Input: (props: Record<string, unknown>) => ({ type: "Input", props }),
}));

vi.mock("@/components/policy-import-export", () => ({
  PolicyImportExport: () => null,
}));

// Session stub: operator role, no wallet, no session loading.
const authMock = vi.hoisted(() => ({ isOperator: true }));
vi.mock("@/lib/auth/use-auth-session", () => ({
  useAuthSession: () => ({ loading: false, sessionLoading: false, isOperator: authMock.isOperator }),
}));

// Mock React state so the component can be driven without a DOM.
let hookIndex = 0;
const states: unknown[] = [];
const setters: Array<(value: unknown) => void> = [];
let mockEffectCb: (() => void) | null = null;

vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useState: (initialValue: unknown) => {
      const currentIndex = hookIndex;
      hookIndex++;
      if (states.length <= currentIndex) {
        const value =
          typeof initialValue === "function" ? (initialValue as () => unknown)() : initialValue;
        states.push(value);
        setters.push((newValue: unknown) => {
          if (typeof newValue === "function") {
            states[currentIndex] = (newValue as (prev: unknown) => unknown)(states[currentIndex]);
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
    useCallback: (fn: unknown) => fn,
  };
});

import { PolicyDiff, PolicyEditor } from "./policy-editor";
import type { PolicyValidationGate } from "@/lib/policy/activation";
import type { PolicyConfig } from "@/lib/types/domain";

const POLICY: PolicyConfig = {
  allowedDomains: ["api.example.com"],
  blockedDomains: ["malicious.com"],
  allowedTools: ["research-pro"],
  blockedTools: ["shadow-shell"],
  perTxCapXLM: 150,
  dailyCapXLM: 300,
  maxToolCallsPerDay: 10,
  riskThreshold: 80,
  allowedHours: { start: 6, end: 23 },
};

type MockResponse = { ok: boolean; status: number; body: unknown };
type FetchInit = { method?: string; body?: string };

function setupFetch(options: {
  validate?: MockResponse;
  policyPost?: MockResponse;
  policy?: PolicyConfig;
  history?: unknown[];
}) {
  fetchMock.mockImplementation(async (url: string, init?: FetchInit) => {
    const method = init?.method ?? "GET";

    if (url === "/api/policy/validate" && method === "POST") {
      const response = options.validate ?? { ok: false, status: 400, body: {} };
      return {
        ok: response.ok,
        status: response.status,
        json: async () => response.body,
      };
    }

    if (url === "/api/policy" && method === "POST") {
      const response = options.policyPost ?? { ok: false, status: 400, body: {} };
      return {
        ok: response.ok,
        status: response.status,
        json: async () => response.body,
      };
    }

    if (url === "/api/policy") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          policy: options.policy ?? POLICY,
          updatedAt: "2026-09-30T00:00:00.000Z",
          version: 1,
        }),
      };
    }

    if (url.startsWith("/api/policy/history")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ entries: options.history ?? [] }),
      };
    }

    if (url === "/api/stellar/network-config") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ valid: true, fingerprint: "testnet" }),
      };
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });
}

async function flush() {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

type Tree = { props?: Record<string, unknown> };

function renderEditor() {
  hookIndex = 0;
  return PolicyEditor({
    networkMatches: true,
    networkFingerprint: "testnet",
  }) as unknown as Tree;
}

function findByTestId(node: unknown, testId: string): Tree | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
    return undefined;
  }
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree;
    if (tree.props?.["data-testid"] === testId) return tree;
    return findByTestId(tree.props?.children, testId);
  }
  return undefined;
}

function countByRole(node: unknown, role: string): number {
  if (Array.isArray(node)) return node.reduce((count, child) => count + countByRole(child, role), 0);
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree;
    return Number(tree.props?.role === role) + countByRole(tree.props?.children, role);
  }
  return 0;
}

function click(tree: Tree | undefined) {
  expect(tree).toBeDefined();
  const onClick = tree!.props!.onClick as () => void;
  onClick();
}

function treeText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(treeText).join("");
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    return treeText((node as Tree).props?.children);
  }
  return "";
}

function policyPostCalls(): Array<{ url: string; init: FetchInit }> {
  return fetchMock.mock.calls
    .filter(
      ([url, init]) =>
        url === "/api/policy" && (init as FetchInit | undefined)?.method === "POST",
    )
    .map(([url, init]) => ({ url: url as string, init: init as FetchInit }));
}

// State slot indices for PolicyEditor's useState sequence (documented order).
const STATUS_INDEX = 8;
const VALIDATION_GATE_INDEX = 21;
const MEMO_DESTINATIONS_INDEX = 23;
const MEMO_BATCH_INPUT_INDEX = 24;
const MEMO_INPUT_ERRORS_INDEX = 25;
const MEMO_SELECTED_INDEX = 26;

const getStatus = () => states[STATUS_INDEX] as string;
const getGate = () => states[VALIDATION_GATE_INDEX] as PolicyValidationGate;

describe("PolicyEditor activation gate", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockEffectCb = null;
    authMock.isOperator = true;
    fetchMock.mockReset();
  });

  it("keeps activate disabled until the validate route accepts the draft", async () => {
    const apiMessage = "Too small: expected number to be >0";
    setupFetch({
      validate: {
        ok: false,
        status: 400,
        body: {
          valid: false,
          errors: [`perTxCapXLM: ${apiMessage}`],
          fieldErrors: { perTxCapXLM: [apiMessage] },
        },
      },
    });

    renderEditor();
    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flush();
    expect(getStatus()).toBe("Policy loaded.");

    // Gate is closed before any successful validation.
    let activateButton = findByTestId(renderEditor(), "activate-policy-button");
    expect(activateButton?.props?.disabled).toBe(true);

    // Run validation — it fails with the API's field errors.
    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();

    expect(getGate().status).toBe("invalid");
    expect(getGate().fieldErrors).toEqual({ perTxCapXLM: [apiMessage] });

    activateButton = findByTestId(renderEditor(), "activate-policy-button");
    expect(activateButton?.props?.disabled).toBe(true);

    // The editor shows the API error for that rule, verbatim.
    const alert = findByTestId(renderEditor(), "policy-validation-status");
    expect(alert).toBeDefined();
    expect(treeText(alert)).toContain(`perTxCapXLM: ${apiMessage}`);
  });

  it("does not activate an invalid document, even if activate is triggered directly", async () => {
    setupFetch({
      validate: {
        ok: false,
        status: 422,
        body: {
          valid: false,
          errors: ['Duplicate rule identifier "dup.example.com" found in allowedDomains.'],
          code: "DUPLICATE_RULE_IDENTIFIER",
        },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    // Bypass attempt: invoke the handler even though the button is disabled.
    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();

    expect(policyPostCalls()).toHaveLength(0);
    expect(getGate().status).toBe("invalid");
    expect(getStatus()).toContain("Activation blocked");

    // The duplicate-rule API error is shown unmodified.
    expect(treeText(findByTestId(renderEditor(), "policy-validation-status"))).toContain(
      'Duplicate rule identifier "dup.example.com" found in allowedDomains.',
    );
  });

  it("activates a valid document exactly once", async () => {
    setupFetch({
      validate: { ok: true, status: 200, body: { valid: true, data: POLICY } },
      policyPost: {
        ok: true,
        status: 200,
        body: { policy: POLICY, updatedAt: "2026-09-30T01:00:00.000Z", version: 2 },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();
    expect(getStatus()).toBe("Policy loaded.");

    // Validate the draft first.
    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    expect(getGate().status).toBe("valid");

    const activateButton = findByTestId(renderEditor(), "activate-policy-button");
    expect(activateButton?.props?.disabled).toBe(false);

    click(activateButton);
    await flush();

    expect(getStatus()).toBe("Policy activated successfully.");
    const tree = renderEditor();
    const statusRegion = findByTestId(tree, "policy-status");
    expect(statusRegion?.props?.role).toBe("status");
    expect(treeText(statusRegion)).toContain("Policy activated successfully.");
    expect(countByRole(tree, "status")).toBe(1);
    expect(policyPostCalls()).toHaveLength(1);
    expect(policyPostCalls()[0].init.body).toContain('"expectedVersion":1');
  });

  it("announces save conflicts and reload outcomes in the existing status region", async () => {
    setupFetch({
      validate: { ok: true, status: 200, body: { valid: true, data: POLICY } },
      policyPost: {
        ok: false,
        status: 409,
        body: {
          error: "Policy was changed by another operator.",
          expectedVersion: 1,
          currentVersion: 2,
        },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();

    expect(getStatus()).toBe("Conflict: server is at v2, your edit was based on v1.");
    let statusRegion = findByTestId(renderEditor(), "policy-status");
    expect(statusRegion?.props?.role).toBe("status");
    expect(treeText(statusRegion)).toContain("Conflict: server is at v2, your edit was based on v1.");
    expect(treeText(renderEditor())).toContain("Save conflict — another operator edited this policy");

    click(findByTestId(renderEditor(), "reload-latest-policy-button"));
    await flush();

    expect(getStatus()).toBe(
      "Reloaded latest policy from server. Local edits discarded — please re-enter your changes.",
    );
    statusRegion = findByTestId(renderEditor(), "policy-status");
    expect(statusRegion?.props?.role).toBe("status");
    expect(treeText(statusRegion)).toContain(
      "Reloaded latest policy from server. Local edits discarded — please re-enter your changes.",
    );
  });
});

const MEMO_DEST_A = `G${"A".repeat(55)}`;
const MEMO_DEST_B = `G${"B".repeat(55)}`;

function findByAriaLabel(node: unknown, label: string): Tree | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByAriaLabel(child, label);
      if (hit) return hit;
    }
    return undefined;
  }
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree;
    if (tree.props?.["aria-label"] === label) return tree;
    return findByAriaLabel(tree.props?.children, label);
  }
  return undefined;
}

describe("PolicyEditor memo-required destinations", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockEffectCb = null;
    authMock.isOperator = true;
    fetchMock.mockReset();
  });

  it("batch adds canonicalized destinations, rejects invalid accounts and flags duplicates inline", async () => {
    setupFetch({ policy: { ...POLICY, memoRequiredDestinations: [MEMO_DEST_A] } });

    renderEditor();
    mockEffectCb!();
    await flush();

    expect(states[MEMO_DESTINATIONS_INDEX]).toEqual([MEMO_DEST_A]);
    expect(states[MEMO_SELECTED_INDEX]).toBe(MEMO_DEST_A);

    states[MEMO_BATCH_INPUT_INDEX] = [
      MEMO_DEST_B.toLowerCase(),
      MEMO_DEST_A,
      "NOT_A_KEY",
      MEMO_DEST_B,
    ].join("\n");
    click(findByTestId(renderEditor(), "memo-add-button"));

    expect(states[MEMO_DESTINATIONS_INDEX]).toEqual([MEMO_DEST_A, MEMO_DEST_B]);
    const errors = states[MEMO_INPUT_ERRORS_INDEX] as Array<{ reason: string; normalized: string; entry: string }>;
    expect(errors).toHaveLength(3);
    expect(errors.filter((issue) => issue.reason === "duplicate")).toHaveLength(2);
    expect(errors.filter((issue) => issue.reason === "invalid_account")).toHaveLength(1);
    expect(errors.find((issue) => issue.reason === "invalid_account")?.entry).toBe("NOT_A_KEY");
    expect(states[MEMO_BATCH_INPUT_INDEX]).toBe("");

    const tree = renderEditor();
    expect(treeText(findByTestId(tree, "memo-destination-errors"))).toContain("Duplicate");
    expect(treeText(findByTestId(tree, "memo-destination-errors"))).toContain("NOT_A_KEY");
    expect(treeText(findByTestId(tree, "memo-rule-example"))).toContain("MEMO_REQUIRED_MISSING");
    expect(treeText(findByTestId(tree, "memo-rule-example"))).toContain(MEMO_DEST_A);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("build-payment"))).toBe(false);
  });

  it("removes a destination individually and keeps the rest", async () => {
    setupFetch({
      policy: { ...POLICY, memoRequiredDestinations: [MEMO_DEST_A, MEMO_DEST_B] },
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    click(findByTestId(renderEditor(), "memo-destination-remove-0"));
    expect(states[MEMO_DESTINATIONS_INDEX]).toEqual([MEMO_DEST_B]);
    expect(states[MEMO_SELECTED_INDEX]).toBe(MEMO_DEST_B);

    const tree = renderEditor();
    expect(treeText(findByTestId(tree, "memo-destination-list"))).toContain(MEMO_DEST_B);
    expect(treeText(findByTestId(tree, "memo-destination-list"))).not.toContain(MEMO_DEST_A);
  });

  it("keeps the draft list through validation and save, then reloads it", async () => {
    const savedPolicy: PolicyConfig = {
      ...POLICY,
      memoRequiredDestinations: [MEMO_DEST_A, MEMO_DEST_B],
    };
    setupFetch({
      policy: { ...POLICY, memoRequiredDestinations: [MEMO_DEST_A] },
      validate: { ok: true, status: 200, body: { valid: true, data: savedPolicy } },
      policyPost: {
        ok: true,
        status: 200,
        body: { policy: savedPolicy, updatedAt: "2026-09-30T02:00:00.000Z", version: 2 },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    states[MEMO_BATCH_INPUT_INDEX] = MEMO_DEST_B.toLowerCase();
    click(findByTestId(renderEditor(), "memo-add-button"));
    expect(states[MEMO_DESTINATIONS_INDEX]).toEqual([MEMO_DEST_A, MEMO_DEST_B]);

    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    const validateCall = fetchMock.mock.calls.find(([url]) => url === "/api/policy/validate");
    const validateBody = JSON.parse((validateCall![1] as FetchInit).body!) as {
      policy: PolicyConfig;
    };
    expect(validateBody.policy.memoRequiredDestinations).toEqual([MEMO_DEST_A, MEMO_DEST_B]);
    expect(states[MEMO_DESTINATIONS_INDEX]).toEqual([MEMO_DEST_A, MEMO_DEST_B]);

    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();

    const postBody = JSON.parse(policyPostCalls()[0]!.init.body!) as PolicyConfig;
    expect(postBody.memoRequiredDestinations).toEqual([MEMO_DEST_A, MEMO_DEST_B]);
    expect(states[MEMO_DESTINATIONS_INDEX]).toEqual([MEMO_DEST_A, MEMO_DEST_B]);
    expect(states[MEMO_SELECTED_INDEX]).toBe(MEMO_DEST_A);
    const tree = renderEditor();
    expect(treeText(findByTestId(tree, "memo-destination-list"))).toContain(MEMO_DEST_B);
  });

  it("shows additions and removals when only the memo list changed in version comparison", async () => {
    const policyV1: PolicyConfig = {
      ...POLICY,
      memoRequiredDestinations: [MEMO_DEST_A],
    };
    const policyV2: PolicyConfig = {
      ...POLICY,
      memoRequiredDestinations: [MEMO_DEST_B],
    };
    setupFetch({
      policy: policyV1,
      history: [
        { version: 2, updatedAt: "2026-09-30T02:00:00.000Z", policy: policyV2 },
        { version: 1, updatedAt: "2026-09-30T01:00:00.000Z", policy: policyV1 },
      ],
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    click(findByAriaLabel(renderEditor(), "Select version 1 as diff baseline (A)"));
    click(findByAriaLabel(renderEditor(), "Select version 2 as diff comparison (B)"));
    expect(states[10]).toBe(1);
    expect(states[11]).toBe(2);
    expect(states[7]).toHaveLength(2);

    function renderedText(node: unknown): string {
      if (node === null || node === undefined || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(renderedText).join("");
      if (node && typeof node === "object" && "props" in node) {
        const element = node as { type?: unknown; props?: Record<string, unknown> };
        if (typeof element.type === "function") {
          return renderedText((element.type as (props: Record<string, unknown>) => unknown)(element.props ?? {}));
        }
        return renderedText(element.props?.children);
      }
      return "";
    }

    const diffTree = PolicyDiff({
      entryA: { version: 1, updatedAt: "2026-09-30T01:00:00.000Z", policy: policyV1 },
      entryB: { version: 2, updatedAt: "2026-09-30T02:00:00.000Z", policy: policyV2 },
    }) as unknown as Tree;
    const rendered = renderedText(diffTree);
    expect(rendered).toContain("Memo-required destinations");
    expect(rendered).toContain(`− ${MEMO_DEST_A}`);
    expect(rendered).toContain(`+ ${MEMO_DEST_B}`);
    expect(rendered).not.toContain(`+ ${MEMO_DEST_A}`);
  });

  it("keeps memo destination controls read-only in viewer mode", async () => {
    authMock.isOperator = false;
    setupFetch({ policy: { ...POLICY, memoRequiredDestinations: [MEMO_DEST_A] } });

    renderEditor();
    mockEffectCb!();
    await flush();

    const tree = renderEditor();
    expect(findByTestId(tree, "memo-destination-input")?.props?.disabled).toBe(true);
    expect(findByTestId(tree, "memo-add-button")?.props?.disabled).toBe(true);
    expect(findByTestId(tree, "memo-destination-remove-0")?.props?.disabled).toBe(true);
    expect(treeText(findByTestId(tree, "memo-rule-example"))).toContain("MEMO_REQUIRED_MISSING");
  });
});
