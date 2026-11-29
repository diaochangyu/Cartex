import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { reconcile, validateDir, type InferRefinement, type LlmCompleter } from "@cartex/core";
import { scan } from "@cartex/probes";
import { applyInferRefinement, inferRepo, prepareInferTask } from "../src/index.ts";

const CARTEX_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-infer-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const SAMPLE_REPO: Record<string, string> = {
  "README.md": "# Acme Platform\n\nAcme 是一个多包订单处理系统。\n\n## 架构分层\n\n底层 shared，上层 billing 与 api。\n",
  "docs/architecture.md": "# 架构说明\n\n## 计费模块\n\nbilling 调用 stripe SDK。\n",
  "packages/shared/package.json": JSON.stringify({ name: "@acme/shared", main: "src/index.ts", description: "跨包共享工具与模型" }),
  "packages/shared/src/index.ts": "export interface Order { id: string }\nexport const formatOrder = (o: Order) => o.id;\n",
  "packages/billing/package.json": JSON.stringify({ name: "@acme/billing", main: "src/index.ts", description: "订单扣款服务" }),
  "packages/billing/src/charge/index.ts": 'import Stripe from "stripe";\nimport type { Order } from "@acme/shared";\nexport const charge = (o: Order) => [Stripe, o];\n',
  "packages/billing/src/refund/index.ts": 'import type { Order } from "@acme/shared";\nexport const refund = (o: Order) => o.id;\n',
  "packages/billing/src/index.ts": 'export { charge } from "./charge/index.ts";\nexport { refund } from "./refund/index.ts";\n',
  "packages/api/package.json": JSON.stringify({ name: "@acme/api", main: "src/index.ts", description: "HTTP 接口层" }),
  "packages/api/src/index.ts": 'import { charge } from "@acme/billing";\nimport { formatOrder } from "@acme/shared";\nexport const handle = () => [charge, formatOrder];\n',
};

describe("packages/infer", () => {
  it("[AC:infer-1] prepares a deterministic skeleton with non-overlapping units, exported symbols, unit edges and doc anchors", () => {
    const repo = makeRepo(SAMPLE_REPO);
    const task = prepareInferTask(repo);
    expect(task.kind).toBe("cartex-infer-task/v0");
    expect(task.units.map((u) => u.suggestedId)).toEqual(["api", "billing", "shared"]);
    expect(task.units.find((u) => u.suggestedId === "shared")?.exportedSymbols).toEqual(["Order", "formatOrder"]);
    expect(task.units.find((u) => u.suggestedId === "billing")?.subDirs.map((s) => s.dir).sort()).toEqual([
      "packages/billing/src/charge",
      "packages/billing/src/refund",
    ]);
    expect(task.unitEdges).toEqual([
      { fromUnit: "pkg:packages/api", toUnit: "pkg:packages/billing", importCount: 1 },
      { fromUnit: "pkg:packages/api", toUnit: "pkg:packages/shared", importCount: 1 },
      { fromUnit: "pkg:packages/billing", toUnit: "pkg:packages/shared", importCount: 2 },
    ]);
    expect(task.candidateExternals).toEqual([{ packageName: "stripe", importedByUnits: ["pkg:packages/billing"], importCount: 1 }]);
    expect(task.docs.find((d) => d.path === "README.md")?.headings.map((h) => h.anchor)).toContain("架构分层");
  });

  it("[AC:infer-2] generates an origin=inferred heuristic draft whose edges match probes.scan with zero undeclared or unrealized edges", async () => {
    const repo = makeRepo(SAMPLE_REPO);
    const outDir = join(mkdtempSync(join(tmpdir(), "cartex-out-")), ".cartex");
    const res = await inferRepo(repo, { outDir });
    expect(res).toMatchObject({ mode: "heuristic", moduleCount: 3, externalCount: 0, edgeCount: 3 });

    const v = validateDir(outDir, { repoRoot: repo });
    expect(v.issues).toEqual([]);
    for (const n of v.graph.nodes.values()) {
      expect(n.origin).toBe("inferred");
      expect(n.reviewed).toBe(false);
      if (n.kind === "module") expect(n.maturity).toBe("draft");
    }
    for (const e of v.graph.edges.values()) {
      expect(e.origin).toBe("inferred");
      expect(e.reviewed).toBe(false);
    }

    const rec = reconcile(v.graph, scan(repo, v.graph));
    expect(rec.diffs.filter((d) => d.kind === "undeclared-dependency" || d.kind === "unrealized-dependency")).toEqual([]);
  });

  it("[AC:infer-2] [AC:infer-3] applies host-Agent / LlmCompleter refinement: splits/merges safely, drops hallucinated docs, demotes conflicting rules to open notes, and rejects edges field", async () => {
    const repo = makeRepo(SAMPLE_REPO);
    const outDir = join(mkdtempSync(join(tmpdir(), "cartex-refined-")), ".cartex");

    // 试图在精化 JSON 里塞入虚构 edges 时直接拒绝
    expect(() =>
      applyInferRefinement(repo, {
        generatorId: "bad",
        system: { name: "Acme", summary: "s" },
        modules: [{ id: "shared", name: "S", summary: "s", unitIds: ["pkg:packages/shared"] }],
        edges: [{ from: "shared", to: "api" }],
      }),
    ).toThrow(/edges/);

    const mockCompleter: LlmCompleter = {
      modelId: "mock:architect-v1",
      async completeJson<T>() {
        const refinement: InferRefinement = {
          generatorId: "mock:architect-v1",
          system: {
            name: "Acme 订单平台",
            summary: "订单扣款与退款平台",
            docs: [
              { path: "README.md", anchor: "架构分层" },
              { path: "docs/nonexistent.md" }, // 幻觉文件：应被过滤
            ],
            axes: {
              layer: { values: ["base", "domain", "interface"], summary: "自底向上分层" },
            },
            rules: [
              { id: "base-is-bottom", forbid: { from: "layer:base", to: ["layer:domain", "layer:interface"] } },
              // 故意给出一条与现有代码冲突的候选规则（api 实际依赖 shared）
              { id: "no-direct-shared-from-api", forbid: { from: "api", to: "shared" } },
            ],
          },
          modules: [
            {
              id: "shared",
              name: "共享内核",
              summary: "订单基础模型",
              unitIds: ["pkg:packages/shared"],
              axes: { layer: "base" },
            },
            {
              id: "billing-charge",
              name: "扣款子模块",
              summary: "调用 Stripe 完成扣款",
              unitIds: ["pkg:packages/billing"],
              subDirs: ["packages/billing/src/charge"],
              axes: { layer: "domain" },
              docs: [
                { path: "docs/architecture.md", anchor: "计费模块" },
                { path: "docs/architecture.md", anchor: "不存在的小节" }, // 幻觉锚点：应被过滤
              ],
            },
            {
              id: "billing-refund",
              name: "退款子模块",
              summary: "订单退款逻辑",
              unitIds: ["pkg:packages/billing"],
              subDirs: ["packages/billing/src/refund"],
              axes: { layer: "domain" },
            },
            {
              id: "api",
              name: "API 入口",
              summary: "对外 HTTP 接口",
              unitIds: ["pkg:packages/api"],
              axes: { layer: "interface" },
            },
          ],
          externals: [
            {
              id: "stripe",
              name: "Stripe",
              summary: "第三方支付网关",
              packages: ["stripe"],
            },
          ],
        };
        return refinement as unknown as T;
      },
    };

    const res = await inferRepo(repo, { outDir, completer: mockCompleter });
    expect(res.mode).toBe("refined");
    expect(res.generatorId).toBe("mock:architect-v1");
    expect(res.moduleCount).toBe(4);
    expect(res.externalCount).toBe(1);
    expect(res.droppedDocLinks).toHaveLength(2);
    expect(res.demotedRules).toEqual([{ ruleId: "no-direct-shared-from-api", noteId: "candidate-rule-no-direct-shared-from-api", violations: 1 }]);

    const v = validateDir(outDir, { repoRoot: repo });
    expect(v.ok).toBe(true);
    expect(v.issues).toEqual([]);
    expect(v.graph.system.rules.map((r) => r.id)).toEqual(["base-is-bottom"]);
    expect(v.graph.notes.get("candidate-rule-no-direct-shared-from-api")?.status).toBe("open");
    // billing-charge 调用了 stripe，确定性推导出了 billing-charge--depends--stripe
    expect(v.graph.edges.has("billing-charge--depends--stripe")).toBe(true);
    expect(v.graph.edges.has("billing-refund--depends--stripe")).toBe(false);
  });

  it("[AC:infer-3] rejects overlapping module claims", () => {
    const repo = makeRepo(SAMPLE_REPO);
    const outDir = join(mkdtempSync(join(tmpdir(), "cartex-overlap-")), ".cartex");
    expect(() =>
      applyInferRefinement(
        repo,
        {
          generatorId: "bad",
          system: { name: "Acme", summary: "s" },
          modules: [
            { id: "m-1", name: "M1", summary: "s", unitIds: ["pkg:packages/shared"] },
            { id: "m-2", name: "M2", summary: "s", unitIds: ["pkg:packages/shared", "pkg:packages/api"] },
          ],
        },
        { outDir },
      ),
    ).toThrow(/认领冲突/);
  });

  it("also infers a valid heuristic draft on Cartex itself", async () => {
    const outDir = join(mkdtempSync(join(tmpdir(), "cartex-self-infer-")), ".cartex");
    const res = await inferRepo(CARTEX_ROOT, { outDir });
    expect(res.moduleCount).toBeGreaterThanOrEqual(3);
    const v = validateDir(outDir, { repoRoot: CARTEX_ROOT });
    expect(v.ok).toBe(true);
    expect(v.issues).toEqual([]);
  });
});
