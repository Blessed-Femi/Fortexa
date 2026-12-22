import { describe, expect, it, vi } from "vitest";

import { MemoEditor } from "./memo-editor";

type Node = { props?: Record<string, unknown>; type?: unknown };

function walk(node: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!node || typeof node !== "object") return;
  const current = node as Node;
  visit(current);
  const children = current.props?.children;
  if (children !== undefined) walk(children, visit);
}

function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (node && typeof node === "object" && "props" in (node as Node)) {
    return text((node as Node).props?.children);
  }
  return "";
}

function render(props: Parameters<typeof MemoEditor>[0]) {
  return MemoEditor(props) as unknown as Node;
}

function findByTestId(node: unknown, id: string): Node | undefined {
  let found: Node | undefined;
  walk(node, (current) => {
    if (current.props?.["data-testid"] === id) found = current;
  });
  return found;
}

function findInput(node: unknown): Node | undefined {
  let found: Node | undefined;
  walk(node, (current) => {
    if (current.type === "input") found = current;
  });
  return found;
}

describe("MemoEditor", () => {
  it("accounts for multibyte text memos in bytes and rejects over the limit", () => {
    const exact = render({
      type: "text",
      value: "é".repeat(14),
      onTypeChange: vi.fn(),
      onValueChange: vi.fn(),
    });
    expect(text(findByTestId(exact, "memo-byte-counter"))).toBe("28 / 28 bytes");
    expect(findInput(exact)?.props?.["aria-invalid"]).toBeUndefined();

    const over = render({
      type: "text",
      value: `${"a".repeat(27)}é`,
      onTypeChange: vi.fn(),
      onValueChange: vi.fn(),
    });
    expect(text(findByTestId(over, "memo-byte-counter"))).toBe("29 / 28 bytes");
    expect(findInput(over)?.props?.["aria-invalid"]).toBe(true);
    expect(text(over)).toContain("29 bytes");
    expect(text(over)).not.toContain(`${"a".repeat(27)}é`);
  });

  it("shows per-type hints and emits raw type and value changes", () => {
    const onTypeChange = vi.fn();
    const onValueChange = vi.fn();
    const tree = render({
      type: "hash",
      value: "abcd",
      onTypeChange,
      onValueChange,
    });
    expect(text(tree)).toContain("64 hexadecimal characters");

    let select: Node | undefined;
    walk(tree, (node) => {
      if (node.type === "select") select = node;
    });
    (select!.props!.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "return" },
    });
    expect(onTypeChange).toHaveBeenCalledWith("return");

    (findInput(tree)!.props!.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "AB".repeat(32) },
    });
    expect(onValueChange).toHaveBeenCalledWith("AB".repeat(32));
  });

  it("disables editing in viewer mode", () => {
    const tree = render({
      type: "text",
      value: "hello",
      disabled: true,
      onTypeChange: vi.fn(),
      onValueChange: vi.fn(),
    });
    expect(findInput(tree)?.props?.disabled).toBe(true);
    let select: Node | undefined;
    walk(tree, (node) => {
      if (node.type === "select") select = node;
    });
    expect(select?.props?.disabled).toBe(true);
  });
});
