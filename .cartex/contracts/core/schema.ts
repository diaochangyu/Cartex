// core#schema（L2 契约）：cartex/v0 的全部实体类型、文档锚点工具与跨包共享的数据结构。
import type {
  CartexEdge,
  CartexNode,
  CoverageMatrix,
  DocLink,
  EvalL1Report,
  EvalL2Answer,
  EvalL2Report,
  EvalL2Task,
  EvalL3Answer,
  EvalL3Report,
  EvalL3Task,
  EvalReport,
  FileGraph,
  InferRefinement,
  InferResult,
  InferTask,
  IntentGraph,
  Issue,
  LlmCompleter,
  MarkdownHeading,
  Milestone,
  Note,
  RealityGraph,
  Rule,
  System,
} from "../../../packages/core/src/index.ts";

export type {
  CartexEdge,
  CartexNode,
  CoverageMatrix,
  DocLink,
  EvalL1Report,
  EvalL2Answer,
  EvalL2Report,
  EvalL2Task,
  EvalL3Answer,
  EvalL3Report,
  EvalL3Task,
  EvalReport,
  FileGraph,
  InferRefinement,
  InferResult,
  InferTask,
  IntentGraph,
  Issue,
  LlmCompleter,
  MarkdownHeading,
  Milestone,
  Note,
  RealityGraph,
  Rule,
  System,
};

export interface CoreSchemaContract {
  readonly SCHEMA_VERSION: "cartex/v0";
  edgeId(from: string, kind: CartexEdge["kind"], to: string): string;
  parseEdgeId(id: string): { from: string; kind: CartexEdge["kind"]; to: string } | null;
  extractMarkdownHeadings(markdown: string): MarkdownHeading[];
  markdownHasAnchor(markdown: string, anchor: string): boolean;
  hasErrors(issues: readonly Issue[]): boolean;
  formatIssue(issue: Issue): string;
}
