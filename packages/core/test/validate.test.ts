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
    it(`[AC:core-1] rejects invalid fixture ${c.name} with a specific ${c.code} message`, () => {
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
    edges.set("app-a--depends--store-db", { id: "app-a--depends--store-db", kind: "depends", from: "app-a", to: "store-db", via: "call", uses: [], origin: "human", reviewed: true });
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

  it("accepts system-level notes with target { system: true }", () => {
    const g = loadFixture();
    const notes = new Map(g.notes);
    notes.set("n-sys", {
      id: "n-sys",
      target: { system: true },
      status: "open",
      author: "human",
      title: "全局批注",
      body: "系统级说明",
    });
    expect(validate({ ...g, notes })).toEqual([]);
  });

  it("[AC:core-1] allows archived (closed/wontfix) notes whose target was later removed while rejecting active dangling notes", () => {
    const g = loadFixture();
    const notes = new Map(g.notes);
    notes.set("n-archived-node", {
      id: "n-archived-node",
      target: { node: "removed-legacy" },
      status: "closed",
      author: "human",
      body: "历史归档批注",
    });
    notes.set("n-archived-edge", {
      id: "n-archived-edge",
      target: { edge: "removed-legacy--depends--core" },
      status: "wontfix",
      author: "human",
      body: "已放弃批注",
    });
    expect(validate({ ...g, notes })).toEqual([]);

    notes.set("n-active-dangling", {
      id: "n-active-dangling",
      target: { node: "removed-legacy" },
      status: "addressed",
      author: "human",
      body: "未关闭批注仍应拦截",
    });
    expect(validate({ ...g, notes }).map((i) => i.code)).toContain("note-target");
  });

  it("reserves kind as a built-in axis and accepts kind:<种类> selectors", () => {
    const g = loadFixture();
    const reserved = { ...g.system, axes: { ...g.system.axes, kind: { values: ["x"] } } };
    expect(validate({ ...g, system: reserved }).find((i) => i.code === "axis")?.message).toContain("内置维度");

    const rules = [{ id: "no-external-from-base", forbid: { from: "layer:base", to: "kind:external" } }];
    expect(validate({ ...g, system: { ...g.system, rules } })).toEqual([]);
    const edges = new Map(g.edges);
    edges.set("base-lib--depends--llm", { id: "base-lib--depends--llm", kind: "depends", from: "base-lib", to: "llm", via: "call", uses: ["complete"], origin: "human", reviewed: true, aligned: { complete: g.fingerprints.get("llm#complete")! } });
    const issues = validate({ ...g, edges, system: { ...g.system, rules } });
    expect(issues.find((i) => i.code === "rule-forbid")?.message).toContain("no-external-from-base");
    const bad = [{ id: "bad-kind", forbid: { from: "kind:service", to: "llm" } }];
    expect(validate({ ...g, system: { ...g.system, rules: bad } }).find((i) => i.code === "rule-selector")?.message).toContain("service");
  });

  it("warns about missing, extraneous and misaligned contract fingerprints", () => {
    const g = loadFixture();
    const edges = new Map(g.edges);
    const e = g.edges.get("app-b--depends--base-lib")!;
    if (e.kind !== "depends") throw new Error("fixture");
    edges.set(e.id, { ...e, uses: ["api"], aligned: { events: e.aligned!.events! } });
    const fingerprints = new Map(g.fingerprints);
    fingerprints.set("app-a#run", "000000000000"); // app-a 的 run 契约变了；使用方 app-b 是 locked
    const msgs = validate({ ...g, edges, fingerprints }).filter((i) => i.code === "alignment").map((i) => i.message);
    expect(msgs.find((m) => m.includes("已不再使用"))).toContain("events");
    expect(msgs.find((m) => m.includes("缺少"))).toContain("api");
    expect(msgs.find((m) => m.includes("未对齐"))).toContain("传播规则应将其置为 stale");
    expect(validate({ ...g, edges, fingerprints }).every((i) => i.severity === "warning")).toBe(true);
  });

  it("validates docs file paths and Markdown heading anchors when repoRoot is given", () => {
    const g = loadFixture();
    const nodes = new Map(g.nodes);
    const appA = nodes.get("app-a")!;
    if (appA.kind !== "module") throw new Error("fixture");
    nodes.set("app-a", {
      ...appA,
      docs: [
        { path: "GLOSSARY.md", anchor: "对账" },
        { path: "GLOSSARY.md", anchor: "不存在的章节" },
        { path: "docs/missing.md" },
        { path: "../escape.md" },
      ],
    });
    const repoRoot = new URL("../../../", import.meta.url).pathname;
    const issues = validate({ ...g, nodes }, { repoRoot }).filter((i) => i.code === "doc-link");
    expect(issues.map((i) => i.message)).toEqual([
      expect.stringContaining("不存在标题锚点 #不存在的章节"),
      expect.stringContaining("不存在的文档 docs/missing.md"),
      expect.stringContaining("必须是仓库内的相对路径"),
    ]);
  });
});
