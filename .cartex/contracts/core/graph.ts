// core#graph（L2 契约）：结构与跨实体校验、上下文切片、影响范围、过期传播、契约对齐报告、规则与改名检测。
import type {
  AlignmentReport,
  ContextSlice,
  ContractChange,
  ImpactResult,
  ImpactTarget,
  IntentGraph,
  Issue,
  RenameSuspect,
  RuleViolation,
  ValidateDirResult,
  ValidateOptions,
} from "../../../packages/core/src/index.ts";

export interface CoreGraphContract {
  validate(graph: IntentGraph, options?: ValidateOptions): Issue[];
  validateDir(root: string, options?: Omit<ValidateOptions, "root">): ValidateDirResult;
  slice(graph: IntentGraph, nodeId: string): ContextSlice;
  renderSliceMarkdown(s: ContextSlice): string;
  impact(graph: IntentGraph, target: ImpactTarget | string): ImpactResult;
  propagateStale(graph: IntentGraph, changedContracts: readonly ContractChange[]): string[];
  alignmentReport(graph: IntentGraph): AlignmentReport;
  ruleViolations(graph: IntentGraph, from: string, to: string): RuleViolation[];
  detectRenames(base: Map<string, string>, current: Map<string, string>, threshold?: number): RenameSuspect[];
}
