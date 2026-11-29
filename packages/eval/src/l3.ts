// L3 Git 历史变更回放：
// (a) 纯确定性的"公开入口变更 -> 影响范围命中率"；
// (b) 物理隔离真值的"仅看提交描述预测改动模块"盲测任务包与 Precision/Recall/F1 判分。
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import picomatch from "picomatch";
import { z } from "zod";
import {
  CartexError,
  NodeIdSchema,
  impact,
  readIntentGraph,
  type EvalL3Answer,
  type EvalL3GroundTruthCase,
  type EvalL3ImpactCase,
  type EvalL3PredictionCaseReport,
  type EvalL3Report,
  type EvalL3Task,
  type IntentGraph,
  type NodeId,
} from "@cartex/core";
import { claimFiles, isSourceFile } from "@cartex/probes";

export const EvalL3AnswerSchema = z.strictObject({
  predictorId: z.string().min(1),
  predictions: z.array(
    z.strictObject({
      caseId: z.string().min(1),
      predictedModules: z.array(NodeIdSchema),
      rationale: z.string().optional(),
    }),
  ),
});

interface GitCommitRecord {
  sha: string;
  subject: string;
  body: string;
  files: string[];
}

function readGitHistory(repoRoot: string, maxCommits: number): GitCommitRecord[] {
  let raw: string;
  try {
    raw = execFileSync(
      "git",
      ["log", "--no-merges", "--min-parents=1", `-n`, String(maxCommits), "--name-only", "--format=%x1e%H%x1f%s%x1f%b%x1d"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
    );
  } catch {
    return [];
  }
  const records: GitCommitRecord[] = [];
  for (const chunk of raw.split("\x1e")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const sepIdx = trimmed.indexOf("\x1d");
    if (sepIdx < 0) continue;
    const header = trimmed.slice(0, sepIdx);
    const filesPart = trimmed.slice(sepIdx + 1);
    const [sha = "", subject = "", body = ""] = header.split("\x1f");
    if (!sha) continue;
    const files = filesPart
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter((f) => f && isSourceFile(f));
    if (files.length > 0) records.push({ sha, subject: subject.trim(), body: body.trim(), files });
  }
  return records;
}

export const L3_TASK_INSTRUCTIONS = [
  "请仅根据每条历史提交的文字说明（cases[].message）以及上方意图图的模块概览，预测该提交实际修改了哪些模块，输出符合 EvalL3Answer 结构的 JSON：",
  "1. predictorId：如实填写你的代理与模型标识（如 'agy-subagent:flash'）。",
  "2. predictions：对每个 caseId 给出 predictedModules（模块 ID 数组，只填 modules 列表中存在的 ID）。严禁查阅仓库 Git 历史或文件。",
].join("\n");

export interface PreparedL3 {
  baseReport: EvalL3Report;
  task: EvalL3Task;
  groundTruth: EvalL3GroundTruthCase[];
}

export function prepareL3(repoRoot: string, cartexDir: string, commitLimit = 10): PreparedL3 {
  const root = resolve(repoRoot);
  const { graph } = readIntentGraph(resolve(cartexDir));
  return prepareL3FromGraph(root, graph, commitLimit);
}

export function prepareL3FromGraph(repoRoot: string, graph: IntentGraph, commitLimit = 10): PreparedL3 {
  const commits = readGitHistory(repoRoot, Math.max(commitLimit * 6, 40));
  const moduleIds = [...graph.nodes.values()].filter((n) => n.kind === "module").map((n) => n.id);
  const moduleSet = new Set(moduleIds);

  const publicMatchers = new Map<NodeId, (f: string) => boolean>();
  for (const n of graph.nodes.values()) {
    if (n.kind === "module" && n.public.length) publicMatchers.set(n.id, picomatch(n.public));
  }

  const impactCases: EvalL3ImpactCase[] = [];
  const candidatePredictCommits: { sha: string; subject: string; body: string; modules: NodeId[] }[] = [];
  const maxReasonableSweep = moduleIds.length >= 6 ? Math.ceil(moduleIds.length * 0.6) : moduleIds.length;

  for (const c of commits) {
    const claims = claimFiles(graph, c.files);
    const touchedModules = [...new Set([...claims.owner.values()].filter((id) => moduleSet.has(id)))].sort();
    if (!touchedModules.length || touchedModules.length > maxReasonableSweep) continue;

    // L3a：检查是否修改了某模块的公开入口文件，且同时波及其他模块
    const changedPublicModules = touchedModules.filter((id) => {
      const m = publicMatchers.get(id);
      return m ? c.files.some((f) => claims.owner.get(f) === id && m(f)) : false;
    });
    if (changedPublicModules.length > 0) {
      // 若使用方与提供方的公开入口在同一次提交中一起修改，只把最上游的公开入口模块作为契约变更源
      const downstreamOfChangedPublic = new Set<NodeId>();
      for (const pubMod of changedPublicModules) {
        const imp = impact(graph, pubMod);
        for (const d of imp.direct) downstreamOfChangedPublic.add(d.node);
        for (const m of imp.mayBeAffected) downstreamOfChangedPublic.add(m.node);
      }
      const rootPublicModules = changedPublicModules.filter((id) => !downstreamOfChangedPublic.has(id));
      const origins = rootPublicModules.length > 0 ? rootPublicModules : changedPublicModules;
      const otherTouched = touchedModules.filter((id) => !origins.includes(id));
      if (otherTouched.length > 0) {
        const directSet = new Set<NodeId>();
        const transitiveSet = new Set<NodeId>();
        for (const pubMod of origins) {
          const imp = impact(graph, pubMod);
          for (const d of imp.direct) {
            directSet.add(d.node);
            transitiveSet.add(d.node);
          }
          for (const m of imp.mayBeAffected) transitiveSet.add(m.node);
        }
        const coveredByDirect = otherTouched.filter((id) => directSet.has(id));
        const coveredByTransitive = otherTouched.filter((id) => transitiveSet.has(id));
        impactCases.push({
          sha: c.sha.slice(0, 12),
          subject: c.subject,
          changedPublicModules: origins,
          otherTouchedModules: otherTouched,
          coveredByDirect,
          coveredByTransitive,
          directHitRatio: coveredByDirect.length / otherTouched.length,
          transitiveHitRatio: coveredByTransitive.length / otherTouched.length,
        });
      }
    }

    // L3b：筛选描述清晰、适合盲测回放的提交
    const isReleaseNoise = /^(?:chore\(release\)|release\b|bump\b|v\d+\.\d+\.\d+)/i.test(c.subject);
    if (!isReleaseNoise && c.subject.length >= 8 && candidatePredictCommits.length < commitLimit) {
      candidatePredictCommits.push({ sha: c.sha.slice(0, 12), subject: c.subject, body: c.body, modules: touchedModules });
    }
  }

  const impactDirectHitRatio =
    impactCases.length === 0 ? 1 : impactCases.reduce((s, x) => s + x.directHitRatio, 0) / impactCases.length;
  const impactTransitiveHitRatio =
    impactCases.length === 0 ? 1 : impactCases.reduce((s, x) => s + x.transitiveHitRatio, 0) / impactCases.length;

  const edges = [...graph.edges.values()].filter((e) => e.kind === "depends");
  const modulesSummary = [...graph.nodes.values()]
    .filter((n) => n.kind === "module")
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => ({
      id: n.id,
      name: n.name,
      summary: n.summary,
      paths: n.paths,
      dependsOn: edges
        .filter((e) => e.from === n.id && moduleSet.has(e.to))
        .map((e) => e.to)
        .sort(),
      dependedBy: edges
        .filter((e) => e.to === n.id && moduleSet.has(e.from))
        .map((e) => e.from)
        .sort(),
    }));

  const cases: { caseId: string; message: string }[] = [];
  const groundTruth: EvalL3GroundTruthCase[] = [];
  candidatePredictCommits.forEach((c, idx) => {
    const caseId = `case-${idx + 1}`;
    const message = c.body ? `${c.subject}\n\n${c.body.slice(0, 800)}` : c.subject;
    cases.push({ caseId, message });
    groundTruth.push({ caseId, sha: c.sha, subject: c.subject, actualModules: c.modules });
  });

  return {
    baseReport: {
      analyzedCommits: commits.length,
      publicChangeCommits: impactCases.length,
      impactDirectHitRatio,
      impactTransitiveHitRatio,
      impactCases,
    },
    task: {
      kind: "cartex-eval-l3-task/v0",
      modules: modulesSummary,
      cases,
      instructions: L3_TASK_INSTRUCTIONS,
    },
    groundTruth,
  };
}

export function scoreL3Answer(
  baseReport: EvalL3Report,
  groundTruth: readonly EvalL3GroundTruthCase[],
  rawAnswer: unknown,
): EvalL3Report {
  const parsed = EvalL3AnswerSchema.safeParse(rawAnswer);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new CartexError("invalid-l3-answer", `L3 预测结果结构不合法：${detail}`);
  }
  const answer: EvalL3Answer = {
    predictorId: parsed.data.predictorId,
    predictions: parsed.data.predictions.map((p) => ({
      caseId: p.caseId,
      predictedModules: p.predictedModules,
      ...(p.rationale !== undefined ? { rationale: p.rationale } : {}),
    })),
  };
  const predByCase = new Map(answer.predictions.map((p) => [p.caseId, [...new Set(p.predictedModules)].sort()]));

  const caseReports: EvalL3PredictionCaseReport[] = groundTruth.map((gt) => {
    const predicted = predByCase.get(gt.caseId) ?? [];
    const actualSet = new Set(gt.actualModules);
    const tp = predicted.filter((m) => actualSet.has(m)).length;
    const precision = predicted.length === 0 ? 0 : tp / predicted.length;
    const recall = gt.actualModules.length === 0 ? 1 : tp / gt.actualModules.length;
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    return {
      caseId: gt.caseId,
      sha: gt.sha,
      subject: gt.subject,
      actualModules: gt.actualModules,
      predictedModules: predicted,
      precision,
      recall,
      f1,
    };
  });

  const n = caseReports.length;
  const meanPrecision = n === 0 ? 1 : caseReports.reduce((s, c) => s + c.precision, 0) / n;
  const meanRecall = n === 0 ? 1 : caseReports.reduce((s, c) => s + c.recall, 0) / n;
  const meanF1 = n === 0 ? 1 : caseReports.reduce((s, c) => s + c.f1, 0) / n;

  return {
    ...baseReport,
    prediction: {
      predictorId: answer.predictorId,
      caseCount: n,
      meanPrecision,
      meanRecall,
      meanF1,
      cases: caseReports,
    },
  };
}
