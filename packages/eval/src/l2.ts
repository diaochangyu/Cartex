// L2 与官方文档对齐：构造独立评判任务包并计算概念召回率、模块职责准确度与分层规则得分，检测自评风险。
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  CartexError,
  NodeIdSchema,
  describeRule,
  readIntentGraph,
  type EvalL2Answer,
  type EvalL2Report,
  type EvalL2Task,
} from "@cartex/core";
import { isDocFile, listFiles } from "@cartex/probes";

export const EvalL2AnswerSchema = z.strictObject({
  judgeId: z.string().min(1),
  documentedConcepts: z.array(
    z.strictObject({
      name: z.string().min(1),
      matchedModuleIds: z.array(NodeIdSchema),
      covered: z.boolean(),
      note: z.string().optional(),
    }),
  ),
  moduleAccuracy: z.array(
    z.strictObject({
      moduleId: NodeIdSchema,
      score: z.number().min(0).max(1),
      verdict: z.string().min(1),
    }),
  ),
  layeringScore: z.number().min(0).max(1),
  summary: z.string().min(1),
});

function docRank(path: string): number {
  const lower = path.toLowerCase();
  const depth = path.split("/").length;
  if (depth === 1 && /^(architecture|readme|glossary|agents|claude|contributing)\.md$/.test(lower)) return 0;
  if (lower.startsWith("docs/architecture") || lower.startsWith("docs/design")) return 1;
  if (lower.startsWith("docs/adr/")) return 2;
  if (lower.startsWith("docs/") && !lower.includes("/examples/")) return 3;
  if (/^packages\/[^/]+\/readme\.md$/.test(lower)) return 4;
  if (/^apps\/[^/]+\/readme\.md$/.test(lower)) return 5;
  if (lower.includes("/examples/") || lower.startsWith("templates/")) return 8;
  return 6;
}

function readGeneratorId(cartexDir: string): string | undefined {
  const metaPath = join(cartexDir, ".runtime", "infer-meta.json");
  if (!existsSync(metaPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    return typeof raw.generatorId === "string" ? raw.generatorId : undefined;
  } catch {
    return undefined;
  }
}

export const L2_TASK_INSTRUCTIONS = [
  "请作为独立评判者（不得使用生成该意图图的同一代理会话，judgeId 必须如实填写你的模型/代理标识），对照仓库官方文档评估 graphSummary，输出符合 EvalL2Answer 结构的 JSON：",
  "1. documentedConcepts：从官方文档抽取核心模块/子系统概念，逐一检查 graphSummary.modules 是否涵盖（covered: boolean，matchedModuleIds 填对应模块 ID）。",
  "2. moduleAccuracy：对每个模块评估其名称、职责 summary 与 paths 是否同文档描述一致，给出 0～1 的 score 与简短 verdict。",
  "3. layeringScore（0～1）：若文档描述了分层或依赖禁令，评估 system.axes 与 system.rules 的覆盖程度；若文档未提及分层约束则填 1。",
  "4. summary：一段简明总评，指出最主要的对齐亮点与缺失。",
].join("\n");

export function prepareL2Task(repoRoot: string, cartexDir: string, explicitGeneratorId?: string): EvalL2Task {
  const root = resolve(repoRoot);
  const dir = resolve(cartexDir);
  const { graph } = readIntentGraph(dir);
  const generatorId = explicitGeneratorId ?? readGeneratorId(dir);

  const docPaths = listFiles(root)
    .filter((f) => isDocFile(f) && !f.startsWith("docs/phases/"))
    .sort((a, b) => docRank(a) - docRank(b) || a.localeCompare(b))
    .slice(0, 12);

  const docs = docPaths.map((path) => {
    const content = readFileSync(join(root, path), "utf8").slice(0, 4000);
    return { path, content };
  });

  const edges = [...graph.edges.values()];
  const modules = [...graph.nodes.values()]
    .filter((n) => n.kind === "module")
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => ({
      id: n.id,
      name: n.name,
      summary: n.summary,
      paths: n.paths,
      axes: n.axes,
      docs: n.docs,
      dependsOn: edges
        .filter((e) => e.kind === "depends" && e.from === n.id)
        .map((e) => e.to)
        .sort(),
    }));

  const externals = [...graph.nodes.values()]
    .filter((n) => n.kind === "external")
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => ({ id: n.id, name: n.name, summary: n.summary, packages: n.packages }));

  const axes: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(graph.system.axes)) axes[k] = v.values;

  return {
    kind: "cartex-eval-l2-task/v0",
    ...(generatorId ? { generatorId } : {}),
    docs,
    graphSummary: {
      system: {
        name: graph.system.name,
        summary: graph.system.summary,
        axes,
        rules: graph.system.rules.map((r) => `${r.id}: ${describeRule(r)}`),
      },
      modules,
      externals,
    },
    instructions: L2_TASK_INSTRUCTIONS,
  };
}

export function scoreL2Answer(task: EvalL2Task, rawAnswer: unknown): EvalL2Report {
  const parsed = EvalL2AnswerSchema.safeParse(rawAnswer);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new CartexError("invalid-l2-answer", `L2 评判结果结构不合法：${detail}`);
  }
  const data = parsed.data;
  const answer: EvalL2Answer = {
    judgeId: data.judgeId,
    documentedConcepts: data.documentedConcepts.map((c) => ({
      name: c.name,
      matchedModuleIds: c.matchedModuleIds,
      covered: c.covered,
      ...(c.note !== undefined ? { note: c.note } : {}),
    })),
    moduleAccuracy: data.moduleAccuracy,
    layeringScore: data.layeringScore,
    summary: data.summary,
  };

  const warnings: string[] = [];
  const independentJudge = !task.generatorId || answer.judgeId !== task.generatorId;
  if (!independentJudge) {
    warnings.push(`评判者（${answer.judgeId}）与生成者（${task.generatorId}）标识相同，违反独立评判原则`);
  }

  const conceptRecall =
    answer.documentedConcepts.length === 0
      ? 1
      : answer.documentedConcepts.filter((c) => c.covered).length / answer.documentedConcepts.length;
  const meanModuleAccuracy =
    answer.moduleAccuracy.length === 0
      ? 1
      : answer.moduleAccuracy.reduce((acc, m) => acc + m.score, 0) / answer.moduleAccuracy.length;
  const layeringScore = answer.layeringScore;
  const overallScore = Number(((conceptRecall + meanModuleAccuracy + layeringScore) / 3).toFixed(4));

  return {
    ...(task.generatorId ? { generatorId: task.generatorId } : {}),
    judgeId: answer.judgeId,
    independentJudge,
    warnings,
    conceptRecall,
    meanModuleAccuracy,
    layeringScore,
    overallScore,
    summary: answer.summary,
    details: answer,
  };
}
