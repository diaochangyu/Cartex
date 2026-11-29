import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EvalL2Answer, EvalL3Answer, LlmCompleter } from "@cartex/core";
import { inferRepo } from "@cartex/infer";
import { emitEvalTasks, evaluateL1, renderEvalMarkdown, runEval, scoreEvalTasks } from "../src/index.ts";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

function buildGitMonorepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-eval-repo-"));
  git(dir, "init", "-q");

  // Commit 1: 初始骨架
  writeFiles(dir, {
    "README.md": "# Storefront\n\n由 catalog（商品目录）与 checkout（结账）两个核心模块组成。\n\n## 分层规则\n\ncatalog 在底层，checkout 依赖 catalog。\n",
    "packages/catalog/package.json": JSON.stringify({ name: "@sf/catalog", main: "src/index.ts", description: "商品目录" }),
    "packages/catalog/src/index.ts": "export interface Item { id: string; priceCents: number }\nexport const findItem = (id: string): Item => ({ id, priceCents: 100 });\n",
    "packages/checkout/package.json": JSON.stringify({ name: "@sf/checkout", main: "src/index.ts", description: "结账流程" }),
    "packages/checkout/src/index.ts": 'import { findItem } from "@sf/catalog";\nexport const total = (id: string) => findItem(id).priceCents;\n',
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Initial catalog and checkout packages");

  // Commit 2: 修改 catalog 公开入口签名，连带修改直接使用方 checkout（用于检验 L3 公开入口影响命中率）
  writeFiles(dir, {
    "packages/catalog/src/index.ts":
      "export interface Item { sku: string; priceCents: number }\nexport const findItem = (sku: string): Item => ({ sku, priceCents: 100 });\n",
    "packages/checkout/src/index.ts":
      'import { findItem } from "@sf/catalog";\nexport const total = (sku: string) => findItem(sku).priceCents;\n',
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Rename Item.id to sku across catalog public API and checkout");

  // Commit 3: 仅修改 checkout 支持优惠券（用于检验盲测模块预测）
  writeFiles(dir, {
    "packages/checkout/src/coupon.ts": "export const applyCoupon = (cents: number) => Math.max(0, cents - 10);\n",
    "packages/checkout/src/index.ts":
      'import { findItem } from "@sf/catalog";\nimport { applyCoupon } from "./coupon.ts";\nexport const total = (sku: string) => applyCoupon(findItem(sku).priceCents);\n',
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Add coupon discount support in checkout");

  return dir;
}

describe("packages/eval", () => {
  it("[AC:eval-1] passes L1 on a clean inferred graph and catches empty paths, undeclared edges and broken doc anchors", async () => {
    const repo = buildGitMonorepo();
    await inferRepo(repo);

    const ok = evaluateL1(repo, join(repo, ".cartex"));
    expect(ok).toMatchObject({
      passed: true,
      validateOk: true,
      claimConflicts: 0,
      ownedRatio: 1,
      emptyPathModules: [],
      undeclaredCount: 0,
      unrealizedObservableCount: 0,
      edgePrecision: 1,
      edgeRecall: 1,
      docLinkValidRatio: 1,
    });

    // 破坏：添加一个空领地模块 + 断链锚点，并删掉一条真实存在的依赖边
    writeFiles(repo, {
      ".cartex/nodes/ghost.yaml":
        'kind: module\nname: Ghost\nsummary: 空领地模块\nmaturity: draft\norigin: inferred\npaths: ["packages/nonexistent/**"]\ndocs:\n  - { path: README.md, anchor: 不存在的小节 }\ninterfaces:\n  - { id: api, level: L0, summary: x }\n',
    });
    // 删除 checkout--depends--catalog 制造未声明依赖
    writeFileSync(join(repo, ".cartex/edges/checkout--depends--catalog.yaml"), "");
    const { rmSync } = await import("node:fs");
    rmSync(join(repo, ".cartex/edges/checkout--depends--catalog.yaml"));

    const bad = evaluateL1(repo, join(repo, ".cartex"));
    expect(bad.passed).toBe(false);
    expect(bad.emptyPathModules).toEqual(["ghost"]);
    expect(bad.undeclaredCount).toBe(1);
    expect(bad.brokenDocLinks).toHaveLength(1);
  });

  it("[AC:eval-2] [AC:eval-3] exports leak-free blind L2/L3 task packets, scores independent answers and warns on self-judging", async () => {
    const repo = buildGitMonorepo();
    await inferRepo(repo);

    const tasksDir = mkdtempSync(join(tmpdir(), "cartex-eval-tasks-"));
    const emitted = emitEvalTasks(repo, { tasksDir, commitLimit: 5 });

    // L3a 公开入口变更命中率：Commit 2 修改了 catalog/src/index.ts，连带修改的 checkout 正好在 impact(catalog).direct 内
    expect(emitted.report.l3.publicChangeCommits).toBe(1);
    expect(emitted.report.l3.impactDirectHitRatio).toBe(1);

    // 盲测任务包不得包含真实改动文件路径，且真值文件不在 tasksDir 内
    const l3TaskText = readFileSync(emitted.l3TaskPath, "utf8");
    expect(l3TaskText).not.toContain("packages/checkout/src/coupon.ts");
    expect(existsSync(join(tasksDir, "eval-l3-ground-truth.json"))).toBe(false);

    // 写入独立评判者的 L2 答案与盲测预测者的 L3 答案
    const l2Answer: EvalL2Answer = {
      judgeId: "independent-judge:flash",
      documentedConcepts: [
        { name: "catalog 商品目录", matchedModuleIds: ["catalog"], covered: true },
        { name: "checkout 结账流程", matchedModuleIds: ["checkout"], covered: true },
      ],
      moduleAccuracy: [
        { moduleId: "catalog", score: 1, verdict: "准确" },
        { moduleId: "checkout", score: 0.9, verdict: "准确" },
      ],
      layeringScore: 0.8,
      summary: "两个核心模块与 README 完全对齐。",
    };
    const l3Answer: EvalL3Answer = {
      predictorId: "blind-predictor:flash",
      predictions: [
        { caseId: "case-1", predictedModules: ["checkout"] },
        { caseId: "case-2", predictedModules: ["catalog", "checkout"] },
      ],
    };
    writeFileSync(emitted.l2AnswerPath, JSON.stringify(l2Answer, null, 2));
    writeFileSync(emitted.l3AnswerPath, JSON.stringify(l3Answer, null, 2));

    const scored = scoreEvalTasks(repo, { tasksDir, commitLimit: 5 });
    expect(scored.l1.passed).toBe(true);
    expect(scored.l2?.independentJudge).toBe(true);
    expect(scored.l2?.warnings).toEqual([]);
    expect(scored.l2?.conceptRecall).toBe(1);
    expect(scored.l3.prediction?.meanF1).toBe(1);

    const md = renderEvalMarkdown(scored);
    expect(md).toContain("✅ 独立评判");
    expect(md).toContain("F1 100.0%");

    // 若评判者与生成者标识相同（cartex-heuristic/v0），必须发出非独立评判警告
    writeFileSync(emitted.l2AnswerPath, JSON.stringify({ ...l2Answer, judgeId: "cartex-heuristic/v0" }, null, 2));
    const selfJudged = scoreEvalTasks(repo, { tasksDir, commitLimit: 5 });
    expect(selfJudged.l2?.independentJudge).toBe(false);
    expect(selfJudged.l2?.warnings[0]).toContain("违反独立评判原则");
  });

  it("supports single-call programmatic runEval with injected completers", async () => {
    const repo = buildGitMonorepo();
    const judge: LlmCompleter = {
      modelId: "mock:judge-v2",
      async completeJson<T>() {
        const ans: EvalL2Answer = {
          judgeId: "mock:judge-v2",
          documentedConcepts: [{ name: "catalog", matchedModuleIds: ["catalog"], covered: true }],
          moduleAccuracy: [{ moduleId: "catalog", score: 1, verdict: "ok" }],
          layeringScore: 1,
          summary: "ok",
        };
        return ans as unknown as T;
      },
    };
    const report = await runEval(repo, { inferIfMissing: true, judgeCompleter: judge });
    expect(report.l1.passed).toBe(true);
    expect(report.l2?.overallScore).toBe(1);
  });
});
