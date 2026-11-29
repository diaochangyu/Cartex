// infer#infer（L2 契约）：确定性代码骨架提取、宿主 Agent 精化任务包应用与启发式反向生成（绝不凭空造边）。
import type { FileGraph, InferRefinement, InferResult, InferTask } from "../../../packages/core/src/index.ts";
import type { ApplyInferOptions, InferRepoOptions } from "../../../packages/infer/src/index.ts";

export interface InferContract {
  prepareInferTask(repoRoot: string, fg?: FileGraph): InferTask;
  buildHeuristicRefinement(task: InferTask): InferRefinement;
  applyInferRefinement(repoRoot: string, rawRefinement: unknown, options?: ApplyInferOptions): InferResult;
  inferRepo(repoRoot: string, options?: InferRepoOptions): Promise<InferResult>;
}
