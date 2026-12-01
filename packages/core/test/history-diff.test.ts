import { describe, expect, it } from "vitest";
import {
  computeFingerprints,
  computeUnifiedTextDiff,
  diffIntentGraphs,
  edgeId,
  fingerprintKey,
  fingerprintOf,
  formatArchitectureChangelog,
  type CartexEdge,
  type CartexNode,
  type IntentGraph,
  type System,
} from "../src/index.ts";

function makeSystem(overrides: Partial<System> = {}): System {
  return {
    schema: "cartex/v0",
    name: "Test",
    summary: "Test system",
    axes: {},
    rules: [],
    docs: [],
    principles: [],
    ...overrides,
  };
}

function makeModule(id: string, overrides: Partial<Extract<CartexNode, { kind: "module" }>> = {}): Extract<CartexNode, { kind: "module" }> {
  return {
    id,
    kind: "module",
    name: id,
    summary: `${id} summary`,
    maturity: "draft",
    origin: "human",
    axes: {},
    paths: [`packages/${id}/src/**`],
    public: [],
    interfaces: [],
    criteria: [],
    docs: [],
    reviewed: false,
    ...overrides,
  };
}

function makeGraph(
  nodes: CartexNode[],
  edges: CartexEdge[],
  contracts: Record<string, string> = {},
  system: System = makeSystem(),
): IntentGraph {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const edgeMap = new Map(edges.map((e) => [e.id, e]));
  const fingerprints = computeFingerprints(nodes, undefined, (rel) => contracts[rel]);
  return {
    system,
    nodes: nodeMap,
    edges: edgeMap,
    milestones: new Map(),
    notes: new Map(),
    fingerprints,
  };
}

describe("computeFingerprints with in-memory readContract", () => {
  it("computes identical fingerprints from memory callback and rejects traversal paths", () => {
    const mod = makeModule("core", {
      interfaces: [
        { id: "api", level: "L2", summary: "API", contract: "contracts/core/api.ts" },
        { id: "bad", level: "L2", summary: "Bad", contract: "../secrets.txt" },
        { id: "l0", level: "L0", summary: "Summary only" },
      ],
    });
    const fps = computeFingerprints([mod], undefined, (rel) =>
      rel === "contracts/core/api.ts" ? "export interface Api { v: 1 }\n" : undefined,
    );
    expect(fps.get(fingerprintKey("core", "api"))).toBe(fingerprintOf("contract:export interface Api { v: 1 }\n"));
    expect(fps.get(fingerprintKey("core", "bad"))).toBe(fingerprintOf("missing:../secrets.txt"));
    expect(fps.get(fingerprintKey("core", "l0"))).toBe(fingerprintOf("summary:Summary only"));
  });
});

describe("diffIntentGraphs", () => {
  it("marks all nodes and edges as added when prev is null (initial commit)", () => {
    const a = makeModule("a", { maturity: "draft" });
    const b = makeModule("b", { maturity: "locked" });
    const e: CartexEdge = {
      id: edgeId("a", "depends", "b"),
      from: "a",
      to: "b",
      kind: "depends",
      via: "call",
      uses: [],
      origin: "human",
      reviewed: false,
    };
    const next = makeGraph([a, b], [e]);
    const diff = diffIntentGraphs(null, next, null, "abc1234");
    expect(diff.fromSha).toBeNull();
    expect(diff.toSha).toBe("abc1234");
    expect(diff.summary.addedNodes).toBe(2);
    expect(diff.summary.addedEdges).toBe(1);
    expect(diff.nodes.find((n) => n.id === "b")?.nextMaturity).toBe("locked");
  });

  it("detects maturity transitions, contract fingerprint changes, edge diffs, rules changes, and renames", () => {
    const prev = makeGraph(
      [
        makeModule("core", {
          maturity: "draft",
          interfaces: [{ id: "api", level: "L2", summary: "API", contract: "contracts/core/api.ts" }],
        }),
        makeModule("legacy", {
          summary: "handles user auth and session tokens",
          paths: ["packages/auth/src/**"],
          interfaces: [{ id: "auth", level: "L0", summary: "login and verify" }],
          criteria: [{ id: "a1", text: "must verify JWT", confirmed: false }],
        }),
      ],
      [
        {
          id: edgeId("legacy", "depends", "core"),
          from: "legacy",
          to: "core",
          kind: "depends",
          via: "call",
          uses: ["api"],
          origin: "human",
          reviewed: false,
        },
      ],
      { "contracts/core/api.ts": "export type V = 1;" },
      makeSystem({ rules: [] }),
    );

    const next = makeGraph(
      [
        makeModule("core", {
          maturity: "locked",
          interfaces: [{ id: "api", level: "L2", summary: "API", contract: "contracts/core/api.ts" }],
        }),
        makeModule("auth", {
          summary: "handles user auth and session tokens",
          paths: ["packages/auth/src/**"],
          interfaces: [{ id: "auth", level: "L0", summary: "login and verify" }],
          criteria: [{ id: "a1", text: "must verify JWT", confirmed: false }],
        }),
      ],
      [
        {
          id: edgeId("auth", "depends", "core"),
          from: "auth",
          to: "core",
          kind: "depends",
          via: "call",
          uses: ["api"],
          origin: "human",
          reviewed: false,
        },
      ],
      { "contracts/core/api.ts": "export type V = 2;" },
      makeSystem({ rules: [{ id: "r1", forbid: { from: "core", to: "auth" }, summary: "no cycle" }] }),
    );

    const diff = diffIntentGraphs(prev, next, "sha1", "sha2");
    expect(diff.rulesChanged).toBe(true);
    expect(diff.summary).toEqual({
      addedNodes: 1,
      removedNodes: 1,
      modifiedNodes: 1,
      addedEdges: 1,
      removedEdges: 1,
      modifiedEdges: 0,
    });
    const coreDiff = diff.nodes.find((n) => n.id === "core");
    expect(coreDiff?.kind).toBe("modified");
    expect(coreDiff?.previousMaturity).toBe("draft");
    expect(coreDiff?.nextMaturity).toBe("locked");
    expect(coreDiff?.changedFields).toContain("maturity");
    expect(coreDiff?.changedFields).toContain("contract");
    expect(diff.renames).toHaveLength(1);
    expect(diff.renames[0]?.from).toBe("legacy");
    expect(diff.renames[0]?.to).toBe("auth");

    const changelog = formatArchitectureChangelog(diff, {
      fromLabel: "v0.1.0",
      toLabel: "HEAD",
      subject: "refactor legacy to auth",
      touchedAdrs: ["docs/adr/0020-host-adapter-spi.md"],
    });
    expect(changelog).toContain("`v0.1.0` → `HEAD`");
    expect(changelog).toContain("draft → locked");
    expect(changelog).toContain("legacy");
    expect(changelog).toContain("docs/adr/0020-host-adapter-spi.md");
  });

  it("computes unified text diffs with context hunks and maxLines truncation", () => {
    const prev = ["export interface A {", "  x: number;", "  y: string;", "}", ""].join("\n");
    const next = ["export interface A {", "  x: number;", "  y: number;", "  z: boolean;", "}", ""].join("\n");
    const res = computeUnifiedTextDiff(prev, next, "contracts/core/api.ts", 120);
    expect(res.addedLines).toBe(2);
    expect(res.removedLines).toBe(1);
    expect(res.truncated).toBe(false);
    expect(res.unifiedDiff).toContain("-  y: string;");
    expect(res.unifiedDiff).toContain("+  y: number;");
    expect(res.unifiedDiff).toContain("+  z: boolean;");

    // 无变更时返回空 diff
    const same = computeUnifiedTextDiff(prev, prev, "contracts/core/api.ts");
    expect(same.unifiedDiff).toBe("");
    expect(same.addedLines).toBe(0);

    // 超过 maxLines 时截断
    const bigA = Array.from({ length: 80 }, (_, i) => `line-${i}`).join("\n");
    const bigB = Array.from({ length: 80 }, (_, i) => `changed-${i}`).join("\n");
    const trunc = computeUnifiedTextDiff(bigA, bigB, "contracts/big.ts", 15);
    expect(trunc.truncated).toBe(true);
    expect(trunc.unifiedDiff).toContain("已截断");
  });
});
