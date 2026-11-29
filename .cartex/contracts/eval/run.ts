// eval#run（L2 契约）：L1 结构正确性、L2 官方文档对齐盲评、L3 Git 历史回放三层自动评测。
import type { EvalL1Report, EvalL2Report, EvalL2Task, EvalL3GroundTruthCase, EvalL3Report, EvalReport } from "../../../packages/core/src/index.ts";
import type {
  EmitEvalTasksOptions,
  EmittedEvalTasks,
  PreparedL3,
  RunEvalOptions,
  ScoreEvalTasksOptions,
} from "../../../packages/eval/src/index.ts";

export interface EvalRunContract {
  evaluateL1(repoRoot: string, cartexDir: string): EvalL1Report;
  prepareL2Task(repoRoot: string, cartexDir: string, explicitGeneratorId?: string): EvalL2Task;
  scoreL2Answer(task: EvalL2Task, rawAnswer: unknown): EvalL2Report;
  prepareL3(repoRoot: string, cartexDir: string, commitLimit?: number): PreparedL3;
  scoreL3Answer(baseReport: EvalL3Report, groundTruth: readonly EvalL3GroundTruthCase[], rawAnswer: unknown): EvalL3Report;
  emitEvalTasks(repoRoot: string, options: EmitEvalTasksOptions): EmittedEvalTasks;
  scoreEvalTasks(repoRoot: string, options: ScoreEvalTasksOptions): EvalReport;
  runEval(repoRoot: string, options?: RunEvalOptions): Promise<EvalReport>;
  renderEvalMarkdown(report: EvalReport): string;
}
