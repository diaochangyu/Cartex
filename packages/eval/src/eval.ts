// eval 编排：一步评测、导出独立子代理盲测任务包、对照本地真值判分，以及 Markdown 报告渲染。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CartexError,
  type EvalL2Answer,
  type EvalL2Task,
  type EvalL3Answer,
  type EvalL3GroundTruthCase,
  type EvalL3Task,
  type EvalReport,
  type LlmCompleter,
} from "@cartex/core";
import { inferRepo } from "@cartex/infer";
import { evaluateL1 } from "./l1.ts";
import { prepareL2Task, scoreL2Answer } from "./l2.ts";
import { prepareL3, scoreL3Answer } from "./l3.ts";

export interface EmitEvalTasksOptions {
  cartexDir?: string;
  tasksDir: string;
  commitLimit?: number;
  generatorId?: string;
}

export interface EmittedEvalTasks {
  report: EvalReport;
  l2TaskPath: string;
  l3TaskPath: string;
  l2AnswerPath: string;
  l3AnswerPath: string;
}

const GROUND_TRUTH_REL = ".runtime/eval-l3-ground-truth.json";

export function emitEvalTasks(repoRoot: string, options: EmitEvalTasksOptions): EmittedEvalTasks {
  const root = resolve(repoRoot);
  const cartexDir = resolve(options.cartexDir ?? join(root, ".cartex"));
  const tasksDir = resolve(options.tasksDir);
  mkdirSync(tasksDir, { recursive: true });

  const l1 = evaluateL1(root, cartexDir);
  const l2Task = prepareL2Task(root, cartexDir, options.generatorId);
  const l3Prepared = prepareL3(root, cartexDir, options.commitLimit ?? 10);

  const l2TaskPath = join(tasksDir, "l2-judge-task.json");
  const l3TaskPath = join(tasksDir, "l3-predict-task.json");
  const l2AnswerPath = join(tasksDir, "l2-judge-answer.json");
  const l3AnswerPath = join(tasksDir, "l3-predict-answer.json");

  writeFileSync(l2TaskPath, `${JSON.stringify(l2Task, null, 2)}\n`);
  writeFileSync(l3TaskPath, `${JSON.stringify(l3Prepared.task, null, 2)}\n`);

  // 真值只保存在 .cartex/.runtime 下，不放进盲测任务目录
  const gtPath = join(cartexDir, GROUND_TRUTH_REL);
  mkdirSync(join(gtPath, ".."), { recursive: true });
  writeFileSync(gtPath, `${JSON.stringify(l3Prepared.groundTruth, null, 2)}\n`);

  const report: EvalReport = {
    repoRoot: root,
    cartexDir,
    timestamp: new Date().toISOString(),
    l1,
    l3: l3Prepared.baseReport,
  };
  return { report, l2TaskPath, l3TaskPath, l2AnswerPath, l3AnswerPath };
}

export interface ScoreEvalTasksOptions {
  cartexDir?: string;
  tasksDir: string;
  commitLimit?: number;
}

export function scoreEvalTasks(repoRoot: string, options: ScoreEvalTasksOptions): EvalReport {
  const root = resolve(repoRoot);
  const cartexDir = resolve(options.cartexDir ?? join(root, ".cartex"));
  const tasksDir = resolve(options.tasksDir);

  const l1 = evaluateL1(root, cartexDir);
  const l2TaskPath = join(tasksDir, "l2-judge-task.json");
  const l2AnswerPath = join(tasksDir, "l2-judge-answer.json");
  const l3AnswerPath = join(tasksDir, "l3-predict-answer.json");
  const gtPath = join(cartexDir, GROUND_TRUTH_REL);

  const l3Prepared = prepareL3(root, cartexDir, options.commitLimit ?? 10);
  let l3 = l3Prepared.baseReport;
  if (existsSync(l3AnswerPath)) {
    const gt: EvalL3GroundTruthCase[] = existsSync(gtPath)
      ? (JSON.parse(readFileSync(gtPath, "utf8")) as EvalL3GroundTruthCase[])
      : l3Prepared.groundTruth;
    const rawL3: unknown = JSON.parse(readFileSync(l3AnswerPath, "utf8"));
    l3 = scoreL3Answer(l3Prepared.baseReport, gt, rawL3);
  }

  let l2;
  if (existsSync(l2AnswerPath)) {
    const l2Task: EvalL2Task = existsSync(l2TaskPath)
      ? (JSON.parse(readFileSync(l2TaskPath, "utf8")) as EvalL2Task)
      : prepareL2Task(root, cartexDir);
    const rawL2: unknown = JSON.parse(readFileSync(l2AnswerPath, "utf8"));
    l2 = scoreL2Answer(l2Task, rawL2);
  }

  if (!l2 && !l3.prediction) {
    throw new CartexError(
      "missing-eval-answers",
      `在 ${tasksDir} 中未找到 l2-judge-answer.json 或 l3-predict-answer.json`,
    );
  }

  const report: EvalReport = {
    repoRoot: root,
    cartexDir,
    timestamp: new Date().toISOString(),
    l1,
    ...(l2 ? { l2 } : {}),
    l3,
  };
  mkdirSync(join(cartexDir, ".runtime"), { recursive: true });
  writeFileSync(join(cartexDir, ".runtime", "eval-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export interface RunEvalOptions {
  cartexDir?: string;
  commitLimit?: number;
  /** 目标意图图尚不存在时先自动运行反向生成。 */
  inferIfMissing?: boolean;
  inferCompleter?: LlmCompleter;
  judgeCompleter?: LlmCompleter;
  predictorCompleter?: LlmCompleter;
}

export async function runEval(repoRoot: string, options: RunEvalOptions = {}): Promise<EvalReport> {
  const root = resolve(repoRoot);
  const cartexDir = resolve(options.cartexDir ?? join(root, ".cartex"));
  let generatorId: string | undefined;

  if (!existsSync(join(cartexDir, "system.yaml"))) {
    if (!options.inferIfMissing) {
      throw new CartexError("not-found", `未找到 ${cartexDir}/system.yaml；请先运行 cartex infer 或开启 inferIfMissing`);
    }
    const inferred = await inferRepo(root, {
      outDir: cartexDir,
      ...(options.inferCompleter ? { completer: options.inferCompleter } : {}),
    });
    generatorId = inferred.generatorId;
  }

  const l1 = evaluateL1(root, cartexDir);
  const l3Prepared = prepareL3(root, cartexDir, options.commitLimit ?? 10);
  let l3 = l3Prepared.baseReport;

  if (options.predictorCompleter && l3Prepared.task.cases.length > 0) {
    const rawPred = await options.predictorCompleter.completeJson<EvalL3Answer>({
      system: "你是盲测评测器，只凭提交说明与架构概览预测被改动的模块。",
      user: JSON.stringify(l3Prepared.task, null, 2),
      schemaHint: l3Prepared.task.instructions,
    });
    l3 = scoreL3Answer(l3Prepared.baseReport, l3Prepared.groundTruth, {
      ...rawPred,
      predictorId: rawPred.predictorId || options.predictorCompleter.modelId,
    });
  }

  let l2;
  if (options.judgeCompleter) {
    const l2Task = prepareL2Task(root, cartexDir, generatorId);
    const rawJudge = await options.judgeCompleter.completeJson<EvalL2Answer>({
      system: "你是独立架构评判者，对照官方文档严格评估意图图草稿。",
      user: JSON.stringify(l2Task, null, 2),
      schemaHint: l2Task.instructions,
    });
    l2 = scoreL2Answer(l2Task, {
      ...rawJudge,
      judgeId: rawJudge.judgeId || options.judgeCompleter.modelId,
    });
  }

  const report: EvalReport = {
    repoRoot: root,
    cartexDir,
    timestamp: new Date().toISOString(),
    l1,
    ...(l2 ? { l2 } : {}),
    l3,
  };
  mkdirSync(join(cartexDir, ".runtime"), { recursive: true });
  writeFileSync(join(cartexDir, ".runtime", "eval-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

export function renderEvalMarkdown(r: EvalReport): string {
  const lines: string[] = [`# Cartex 自动评测报告`, "", `- 仓库：\`${r.repoRoot}\``, `- 意图图：\`${r.cartexDir}\``, ""];

  lines.push(`## L1 结构正确性：${r.l1.passed ? "✅ 通过" : "❌ 未通过"}`, "");
  lines.push(
    `- 意图图校验：${r.l1.validateOk ? "通过" : `失败（${r.l1.validateErrorCount} 个错误）`}`,
    `- 认领覆盖率：${pct(r.l1.ownedRatio)}（认领冲突 ${r.l1.claimConflicts} 处，空领地模块 ${r.l1.emptyPathModules.length} 个）`,
    `- 可观测依赖一致性：精确率 ${pct(r.l1.edgePrecision)}，召回率 ${pct(r.l1.edgeRecall)}（未声明 ${r.l1.undeclaredCount}，未落地 ${r.l1.unrealizedObservableCount}）`,
    `- 文档链接与标题锚点：${r.l1.validDocLinks}/${r.l1.totalDocLinks} 有效（${pct(r.l1.docLinkValidRatio)}）`,
  );
  for (const b of r.l1.brokenDocLinks) {
    lines.push(`  - ❌ ${b.owner} → \`${b.path}${b.anchor ? `#${b.anchor}` : ""}\`：${b.reason}`);
  }
  lines.push("");

  lines.push(`## L2 官方文档对齐${r.l2 ? `（综合得分 ${pct(r.l2.overallScore)}）` : "（待独立子代理盲评）"}`, "");
  if (r.l2) {
    lines.push(
      `- 评判者：\`${r.l2.judgeId}\`${r.l2.generatorId ? `（生成者：\`${r.l2.generatorId}\`）` : ""} — ${r.l2.independentJudge ? "✅ 独立评判" : "⚠️ 非独立评判"}`,
      `- 文档概念召回率：${pct(r.l2.conceptRecall)}`,
      `- 模块职责准确度：${pct(r.l2.meanModuleAccuracy)}`,
      `- 分层与规则对齐度：${pct(r.l2.layeringScore)}`,
      `- 总评：${r.l2.summary}`,
    );
    for (const w of r.l2.warnings) lines.push(`- ⚠️ ${w}`);
  } else {
    lines.push("- 使用 `cartex eval <repo> --emit-tasks <dir>` 导出任务包，由独立子代理评判后运行 `--score <dir>`。");
  }
  lines.push("");

  lines.push(`## L3 Git 历史变更回放`, "");
  lines.push(
    `- 扫描有效代码提交：${r.l3.analyzedCommits} 个（其中涉及模块公开入口改动的跨模块提交 ${r.l3.publicChangeCommits} 个）`,
    `- 公开入口变更影响范围命中率：直接一跳 ${pct(r.l3.impactDirectHitRatio)}，含传递影响 ${pct(r.l3.impactTransitiveHitRatio)}`,
  );
  if (r.l3.prediction) {
    const p = r.l3.prediction;
    lines.push(
      `- 提交描述盲测模块预测（\`${p.predictorId}\`，${p.caseCount} 个样本）：Precision ${pct(p.meanPrecision)}，Recall ${pct(p.meanRecall)}，**F1 ${pct(p.meanF1)}**`,
    );
  } else {
    lines.push("- 提交描述盲测预测：尚未提供 `l3-predict-answer.json`。");
  }
  lines.push("");

  return lines.join("\n");
}
