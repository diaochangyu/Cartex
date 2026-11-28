import { describe, expect, it } from "vitest";
import { formatIssue, validate, validateDir, type IssueCode } from "../src/index.ts";
import { REPO_CARTEX, fixture, loadFixture } from "./helpers.ts";

describe("validate", () => {
  it("accepts the valid fixture", () => {
    const r = validateDir(fixture("valid"));
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("accepts this repository's own .cartex", () => {
    const r = validateDir(REPO_CARTEX);
    expect(r.issues.filter((i) => i.severity === "error").map(formatIssue)).toEqual([]);
    expect(r.ok).toBe(true);
  });

  // 每类错误一个无效夹具：validate 必须失败，并给出指向具体实体的可读信息
  const cases: { name: string; code: IssueCode; mentions: string[] }[] = [
    { name: "dangling-edge", code: "dangling-edge", mentions: ["app-a--depends--ghost", "ghost", "不存在"] },
    { name: "unknown-interface", code: "unknown-interface", mentions: ["app-a--depends--base-lib", "teleport", "api、events"] },
    { name: "wrong-direction", code: "relation-kind", mentions: ["app-a--informs--probe-x", "方向写反", "probe-x--informs--app-a"] },
    { name: "forbid-violation", code: "rule-forbid", mentions: ["base-lib--depends--app-a", "base-is-bottom", "禁止 layer:base 依赖 layer:app"] },
    { name: "only-violation", code: "rule-only", mentions: ["app-b--depends--llm", "llm-only-in-app-a", "只允许 app-a 依赖 llm"] },
    { name: "data-no-owner", code: "data-owner", mentions: ["store-db", "没有属主"] },
    { name: "milestone-missing-ref", code: "milestone-ref", mentions: ["m1", "app-z", "不存在"] },
    { name: "modified-id", code: "immutable-id", mentions: ["app-b", "app-beta", "不可修改"] },
  ];

  for (const c of cases) {
    it(`rejects invalid fixture ${c.name} with a specific ${c.code} message`, () => {
      const r = validateDir(fixture(`invalid/${c.name}`));
      expect(r.ok).toBe(false);
      const errors = r.issues.filter((i) => i.severity === "error");
      expect(errors.map((e) => e.code)).toEqual([c.code]);
      for (const m of c.mentions) expect(errors[0]!.message).toContain(m);
      expect(errors[0]!.file).toBeTruthy();
    });
  }

  it("rejects relation kinds that do not match node kinds", () => {
    const g = loadFixture();
    const edges = new Map(g.edges);
    edges.set("app-a--depends--store-db", { id: "app-a--depends--store-db", kind: "depends", from: "app-a", to: "store-db", via: "call", uses: [], maturity: "draft", origin: "human", reviewed: true });
    edges.set("store-db--accesses--base-lib", { id: "store-db--accesses--base-lib", kind: "accesses", from: "store-db", to: "base-lib", mode: "read", uses: [], origin: "human", reviewed: true });
    const issues = validate({ ...g, edges }).filter((i) => i.code === "relation-kind");
    expect(issues.map((i) => i.entity).sort()).toEqual(["app-a--depends--store-db", "store-db--accesses--base-lib"]);
    expect(issues.find((i) => i.entity === "app-a--depends--store-db")?.message).toContain("app-a--accesses--store-db");
    expect(issues.find((i) => i.entity === "store-db--accesses--base-lib")?.message).toContain("base-lib--accesses--store-db");
  });

  it("rejects a data node whose owner does not exist or is not a module", () => {
    const g = loadFixture();
    const nodes = new Map(g.nodes);
    const db = nodes.get("store-db")!;
    nodes.set("store-db", { ...db, owner: "nobody" } as typeof db);
    expect(validate({ ...g, nodes }).find((i) => i.code === "data-owner")?.message).toContain("nobody");
    nodes.set("store-db", { ...db, owner: "llm" } as typeof db);
    expect(validate({ ...g, nodes }).find((i) => i.code === "data-owner")?.message).toContain("必须是模块");
  });

  it("rejects rule selectors that reference unknown nodes or axis values", () => {
    const g = loadFixture();
    const system = { ...g.system, rules: [{ id: "bad", forbid: { from: "layer:middle", to: "ghost" } }] };
    const msgs = validate({ ...g, system }).filter((i) => i.code === "rule-selector").map((i) => i.message);
    expect(msgs).toHaveLength(2);
    expect(msgs.join("\n")).toContain("middle");
    expect(msgs.join("\n")).toContain("ghost");
  });

  it("rejects undeclared axes, notes on missing targets and non-leaf modules that claim files", () => {
    const g = loadFixture();
    const nodes = new Map(g.nodes);
    const appA = nodes.get("app-a")!;
    const appB = nodes.get("app-b")!;
    if (appA.kind !== "module" || appB.kind !== "module") throw new Error("fixture");
    nodes.set("app-a", { ...appA, axes: { tier: "x" } });
    nodes.set("app-b", { ...appB, parent: "app-a" }); // app-a 有子模块却仍认领 paths
    const notes = new Map(g.notes);
    notes.set("n-9", { id: "n-9", target: { node: "app-a", criterion: "nope" }, status: "open", author: "ai", body: "" });
    const codes = validate({ ...g, nodes, notes }).map((i) => i.code);
    expect(codes).toContain("axis");
    expect(codes).toContain("note-target");
    expect(codes).toContain("hierarchy");
  });
});
