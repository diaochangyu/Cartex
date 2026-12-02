// @cartex/core 的唯一对外入口。其他包只能引用这里导出的内容。

// schema
export * from "./schema.ts";
export { CARTEX_GITHUB_REPO, CARTEX_VERSION } from "./version.ts";
export { CartexError, formatIssue, hasErrors, type Issue, type IssueCode, type Severity } from "./issues.ts";

// store
export { IntentStore, parseIntentGraphFromMemory, readIntentGraph, splitFrontmatter, type ReadResult } from "./store.ts";

// graph
export { validate, validateDir, RELATION_ENDS, type ValidateOptions, type ValidateDirResult } from "./validate.ts";
export { describeRule, matchesSelector, ruleViolations, type RuleViolation } from "./rules.ts";
export {
  slice,
  renderSliceMarkdown,
  type ContextSlice,
  type SliceNeighbor,
  type SliceNodeRef,
  type SliceNote,
  type SliceSpike,
} from "./slice.ts";
export {
  impact,
  parseImpactTarget,
  propagateStale,
  ROLE_LABEL,
  effectOf,
  type ImpactEffect,
  type ConsumerRole,
  type ContractChange,
  type ImpactEntry,
  type ImpactResult,
  type ImpactTarget,
} from "./impact.ts";

export {
  alignmentReport,
  computeFingerprints,
  currentFingerprints,
  edgeAlignment,
  fingerprintKey,
  fingerprintOf,
  isUsingEdge,
  normalizeContractRelPath,
  realign,
  resolveContractFile,
  usedInterfaces,
  type AlignmentReport,
  type AlignmentStatus,
  type EdgeAlignment,
  type InterfaceAlignment,
  type UsingEdge,
} from "./alignment.ts";

// reconcile
export {
  reconcile,
  isObservable,
  isStrict,
  type Diff,
  type DiffKind,
  type DiffSeverity,
  type ReconcileResult,
} from "./reconcile.ts";
export type {
  ClaimConflict,
  CoverageMatrix,
  CriterionCoverage,
  CriterionCoverageStatus,
  RealityDependency,
  RealityEvidence,
  RealityGraph,
  RealityPenetration,
  TestResult,
  TestStatus,
  UnmappedPackage,
} from "./reality.ts";
export { detectRenames, type RenameSuspect } from "./renames.ts";
export { computeUnifiedTextDiff, diffIntentGraphs, formatArchitectureChangelog } from "./history-diff.ts";
export { extractMarkdownHeadings, markdownHasAnchor, slugifyHeading, type MarkdownHeading } from "./docs-anchor.ts";
export type * from "./infer-eval.ts";
export type * from "./mcp-types.ts";
