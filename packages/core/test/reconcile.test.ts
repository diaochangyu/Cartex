import { describe, expect, it } from "vitest";
import { reconcile, type IntentGraph, type Maturity, type RealityGraph } from "../src/index.ts";
import { loadFixture, withMaturity, withNode } from "./helpers.ts";

// 夹具中的意图依赖全部已落地的现实图
function baseline(): RealityGraph {
  const ev = (file: string) => [{ file, line: 1 }];
  return {
    dependencies: [
      { from: "app-a", to: "base-lib", evidence: ev("src/a/index.ts") },
      { from: "app-b", to: "base-lib", evidence: ev("src/b/index.ts") },
      { from: "app-b", to: "app-a", evidence: ev("src/b/plugin.ts") },
      { from: "app-a", to: "llm", evidence: [{ file: "src/a/llm.ts", specifier: "openai" }] },
    ],
    penetrations: [],
    unownedFiles: [],
    totalFiles: 10,
  };
}

const intent = loadFixture();
const at = (maturities: Record<string, Maturity>): IntentGraph => withMaturity(intent, maturities);

describe("[AC:core-5] reconcile (Q9 差异表)", () => {
  it("reports nothing when reality matches intent", () => {
    const r = reconcile(intent, baseline());
    expect(r.diffs).toEqual([]);
    expect(r.coverage).toEqual({ totalFiles: 10, unownedFiles: 0, ownedRatio: 1 });
    expect(r.observability).toEqual({ observable: 4, unobservable: 0, observableRatio: 1 });
  });

  describe("未声明依赖：代码里有，图上没有", () => {
    const reality = (): RealityGraph => ({
      ...baseline(),
      dependencies: [...baseline().dependencies, { from: "app-a", to: "app-b", evidence: [{ file: "src/a/x.ts", line: 3 }] }],
    });

    it("draft 使用方：提示，AI 可以提议补边", () => {
      const r = reconcile(at({ "app-a": "draft" }), reality());
      expect(r.diffs).toHaveLength(1);
      expect(r.diffs[0]).toMatchObject({
        kind: "undeclared-dependency",
        severity: "hint",
        consumer: "app-a",
        consumerMaturity: "draft",
        provider: "app-b",
        proposable: true,
        blocksVerified: false,
      });
      expect(r.diffs[0]!.message).toContain("app-a--depends--app-b");
      expect(r.blockedFromVerified).toEqual([]);
    });

    it("locked 使用方：违规，节点不能变绿", () => {
      const r = reconcile(at({ "app-a": "locked" }), reality());
      expect(r.diffs).toHaveLength(1);
      expect(r.diffs[0]).toMatchObject({ kind: "undeclared-dependency", severity: "violation", consumerMaturity: "locked", proposable: false, blocksVerified: true });
      expect(r.blockedFromVerified).toEqual(["app-a"]);
    });

    it("verified 使用方与 locked 相同", () => {
      const r = reconcile(at({ "app-a": "verified" }), reality());
      expect(r.diffs[0]).toMatchObject({ severity: "violation", blocksVerified: true });
    });

    it("识别对外部节点（通过 packages）的未声明依赖", () => {
      const reality2: RealityGraph = { ...baseline(), dependencies: [...baseline().dependencies, { from: "app-b", to: "llm", evidence: [{ file: "src/b/ai.ts", specifier: "openai" }] }] };
      const kinds = reconcile(at({ "app-b": "locked" }), reality2).diffs.map((d) => [d.kind, d.severity]);
      expect(kinds).toContainEqual(["undeclared-dependency", "violation"]);
    });
  });

  describe("未落地依赖：图上有，代码里没有", () => {
    const reality = (): RealityGraph => ({ ...baseline(), dependencies: baseline().dependencies.filter((d) => d.to !== "llm") });

    it("draft 使用方：正常，不阻止变绿", () => {
      const r = reconcile(at({ "app-a": "draft" }), reality());
      expect(r.diffs).toHaveLength(1);
      expect(r.diffs[0]).toMatchObject({ kind: "unrealized-dependency", severity: "info", consumer: "app-a", edge: "app-a--depends--llm", blocksVerified: false });
      expect(r.blockedFromVerified).toEqual([]);
    });

    it("locked 使用方：可以存在，但节点不能变绿", () => {
      const r = reconcile(at({ "app-a": "locked" }), reality());
      expect(r.diffs).toHaveLength(1);
      expect(r.diffs[0]).toMatchObject({ kind: "unrealized-dependency", severity: "info", consumerMaturity: "locked", blocksVerified: true });
      expect(r.counts.violation).toBe(0);
      expect(r.blockedFromVerified).toEqual(["app-a"]);
    });
  });

  describe("穿透：绕过提供方的公开入口", () => {
    const reality = (): RealityGraph => ({
      ...baseline(),
      penetrations: [{ from: "app-a", to: "base-lib", file: "src/a/index.ts", target: "src/base/internal/db.ts", line: 7 }],
    });

    it("draft 使用方：提示", () => {
      const r = reconcile(at({ "app-a": "draft" }), reality());
      expect(r.diffs).toHaveLength(1);
      expect(r.diffs[0]).toMatchObject({ kind: "penetration", severity: "hint", consumer: "app-a", provider: "base-lib", file: "src/a/index.ts", blocksVerified: false });
      expect(r.diffs[0]!.message).toContain("src/base/internal/db.ts");
    });

    it("locked 使用方：违规", () => {
      const r = reconcile(at({ "app-a": "locked" }), reality());
      expect(r.diffs[0]).toMatchObject({ kind: "penetration", severity: "violation", blocksVerified: true });
      expect(r.blockedFromVerified).toEqual(["app-a"]);
    });
  });

  describe("违反维度红线", () => {
    // base-lib（layer: base）在代码里依赖了 app-a（layer: app）
    const reality = (): RealityGraph => ({ ...baseline(), dependencies: [...baseline().dependencies, { from: "base-lib", to: "app-a", evidence: [{ file: "src/base/x.ts" }] }] });

    for (const m of ["draft", "locked"] as const) {
      it(`${m} 使用方：违规`, () => {
        const r = reconcile(at({ "base-lib": m }), reality());
        const rule = r.diffs.filter((d) => d.kind === "rule-violation");
        expect(rule).toHaveLength(1);
        expect(rule[0]).toMatchObject({ severity: "violation", consumer: "base-lib", consumerMaturity: m, ruleId: "base-is-bottom", blocksVerified: true });
        expect(r.blockedFromVerified).toContain("base-lib");
      });
    }

    for (const m of ["draft", "locked"] as const) {
      it(`${m} 使用方：only 规则同样是违规`, () => {
        const reality2: RealityGraph = { ...baseline(), dependencies: [...baseline().dependencies, { from: "app-b", to: "llm", evidence: [] }] };
        const rule = reconcile(at({ "app-b": m }), reality2).diffs.filter((d) => d.kind === "rule-violation");
        expect(rule).toHaveLength(1);
        expect(rule[0]).toMatchObject({ severity: "violation", ruleId: "llm-only-in-app-a" });
      });
    }
  });

  describe("未归属文件", () => {
    const reality = (): RealityGraph => ({ ...baseline(), unownedFiles: ["scripts/tool.ts", "src/misc.ts"], totalFiles: 8 });

    for (const m of ["draft", "locked"] as const) {
      it(`${m} 使用方：计入覆盖率，不影响任何节点变绿`, () => {
        const all = at({ "app-a": m, "app-b": m, "base-lib": m });
        const r = reconcile(all, reality());
        expect(r.diffs.map((d) => [d.kind, d.severity, d.file])).toEqual([
          ["unowned-file", "info", "scripts/tool.ts"],
          ["unowned-file", "info", "src/misc.ts"],
        ]);
        expect(r.coverage).toEqual({ totalFiles: 8, unownedFiles: 2, ownedRatio: 0.75 });
        expect(r.blockedFromVerified).toEqual([]);
      });
    }
  });

  describe("无法观测的依赖：import 扫描看不到", () => {
    const noLlm = (): RealityGraph => ({ ...baseline(), dependencies: baseline().dependencies.filter((d) => d.to !== "llm") });

    for (const m of ["draft", "locked"] as const) {
      it(`${m} 使用方：外部节点没有声明 packages 时不算未落地，也不阻止变绿`, () => {
        const g = withNode(at({ "app-a": m }), "llm", { packages: [] });
        const r = reconcile(g, noLlm());
        expect(r.diffs).toHaveLength(1);
        expect(r.diffs[0]).toMatchObject({ kind: "unobservable-dependency", severity: "info", consumer: "app-a", edge: "app-a--depends--llm", blocksVerified: false });
        expect(r.diffs[0]!.message).toContain("packages");
        expect(r.observability).toEqual({ observable: 3, unobservable: 1, observableRatio: 0.75 });
        expect(r.blockedFromVerified).toEqual([]);
      });

      it(`${m} 使用方：via: data 的依赖无法观测`, () => {
        const edges = new Map(intent.edges);
        const e = edges.get("app-b--depends--app-a")!;
        if (e.kind !== "depends") throw new Error("fixture");
        edges.set(e.id, { ...e, via: "data" });
        const reality: RealityGraph = { ...baseline(), dependencies: baseline().dependencies.filter((d) => !(d.from === "app-b" && d.to === "app-a")) };
        const r = reconcile({ ...at({ "app-b": m }), edges }, reality);
        expect(r.diffs.map((d) => [d.kind, d.blocksVerified])).toEqual([["unobservable-dependency", false]]);
      });
    }

    it("被观测到时不报告", () => {
      const g = withNode(intent, "llm", { packages: [] });
      expect(reconcile(g, baseline()).diffs).toEqual([]);
    });
  });

  describe("依赖已废弃的提供方", () => {
    for (const m of ["draft", "locked"] as const) {
      it(`${m} 使用方：代码中新出现的依赖一律是违规`, () => {
        const reality: RealityGraph = { ...baseline(), dependencies: [...baseline().dependencies, { from: "app-a", to: "app-b", evidence: [] }] };
        const r = reconcile(at({ "app-a": m, "app-b": "deprecated" }), reality);
        const d = r.diffs.find((x) => x.kind === "deprecated-provider");
        expect(d).toMatchObject({ severity: "violation", consumer: "app-a", provider: "app-b", blocksVerified: m === "locked" });
      });
    }

    it("意图图里已有的依赖不重复报告", () => {
      const r = reconcile(at({ "base-lib": "deprecated", "app-a": "locked" }), baseline());
      expect(r.diffs.filter((d) => d.kind === "deprecated-provider")).toEqual([]);
    });
  });

  describe("使用方成熟度的宽严（ADR-0010）", () => {
    const reality = (): RealityGraph => ({
      ...baseline(),
      dependencies: [...baseline().dependencies, { from: "app-a", to: "app-b", evidence: [] }],
      penetrations: [{ from: "app-a", to: "base-lib", file: "src/a/index.ts", target: "src/base/internal.ts" }],
    });

    it("stale 使用方按严格处理", () => {
      const r = reconcile(at({ "app-a": "stale" }), reality());
      expect(r.diffs.map((d) => [d.kind, d.severity, d.blocksVerified])).toEqual([
        ["undeclared-dependency", "violation", true],
        ["penetration", "violation", true],
      ]);
    });

    it("deprecated 使用方按宽松处理", () => {
      const r = reconcile(at({ "app-a": "deprecated" }), reality());
      expect(r.diffs.map((d) => [d.kind, d.severity, d.blocksVerified])).toEqual([
        ["undeclared-dependency", "hint", false],
        ["penetration", "hint", false],
      ]);
    });
  });
});
