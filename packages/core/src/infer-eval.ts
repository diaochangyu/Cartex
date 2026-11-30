// 跨包共享的数据结构（AGENTS.md）：文件级扫描图、反向生成任务包与精化协议、三层自动评测任务包与报告。
import type { MarkdownHeading } from "./docs-anchor.ts";
import type { DocLink, NodeId, Rule } from "./schema.ts";

// ---------- 文件级扫描图（probes -> infer / eval） ----------

export interface WorkspacePackageInfo {
  name: string;
  /** 相对仓库根目录的包目录，如 `packages/core`。 */
  dir: string;
  /** 解析后的包入口文件（相对仓库根目录）。 */
  entry?: string;
  description?: string;
}

export interface DocFileInfo {
  /** 相对仓库根目录的文档路径。 */
  path: string;
  title?: string;
  /** 首段非标题摘要，供启发式与盲评提取背景。 */
  lead?: string;
  headings: MarkdownHeading[];
}

export interface FileEdge {
  from: string;
  to: string;
  line: number;
  specifier: string;
  typeOnly: boolean;
}

export interface PackageImport {
  from: string;
  packageName: string;
  line: number;
  specifier: string;
  typeOnly: boolean;
}

/** 尚无意图图时，由代码与文档确定性推导出的文件级结构。 */
export interface FileGraph {
  sourceFiles: string[];
  docFiles: DocFileInfo[];
  workspacePackages: WorkspacePackageInfo[];
  fileEdges: FileEdge[];
  packageImports: PackageImport[];
}

// ---------- 结构化生成抽象（宿主 Agent / 子代理 / 测试 Mock） ----------

export interface LlmPrompt {
  system: string;
  user: string;
  schemaHint: string;
}

/** 可选的程序内结构化生成回调；CLI 默认走任务包协议由宿主 Agent 完成，单测可注入 Mock。 */
export interface LlmCompleter {
  readonly modelId: string;
  completeJson<T>(prompt: LlmPrompt): Promise<T>;
}

// ---------- 反向生成（infer）任务包与精化协议 ----------

export interface CandidateUnit {
  /** 确定性候选单元标识，如 `pkg:core` 或 `dir:src/auth`。 */
  unitId: string;
  suggestedId: NodeId;
  suggestedName: string;
  /** 该单元认领的源码 glob（互不重叠）。 */
  paths: string[];
  /** 识别出的公开入口文件。 */
  publicEntries: string[];
  /** 公开入口导出的具名符号摘要。 */
  exportedSymbols: string[];
  /** 单元内的直接子目录（供拆分大型单元时参考）。 */
  subDirs: { dir: string; fileCount: number }[];
  /** 大型单元的二级子目录摘要（便于自主组织任意深度纯容器 parent）。 */
  subDirSummary?: { dir: string; fileCount: number; children?: { dir: string; fileCount: number }[] }[];
  fileCount: number;
  description?: string;
  relatedDocs: string[];
}

export interface CandidateUnitEdge {
  fromUnit: string;
  toUnit: string;
  importCount: number;
}

export interface CandidateExternal {
  packageName: string;
  importedByUnits: string[];
  importCount: number;
}

/** 交给宿主 Agent / 生成子代理的结构化反向生成任务包。 */
export interface InferTask {
  kind: "cartex-infer-task/v0";
  repoName: string;
  units: CandidateUnit[];
  unitEdges: CandidateUnitEdge[];
  candidateExternals: CandidateExternal[];
  docs: DocFileInfo[];
  instructions: string;
}

export interface RefinedModule {
  id: NodeId;
  name: string;
  summary: string;
  /** 可选：所属父容器模块 ID（纯容器嵌套，支持任意深度无环 DAG）。 */
  parent?: NodeId;
  /** 由哪些候选单元合并或拆分而来；纯容器父模块必须为空（或省略）。 */
  unitIds?: string[];
  /** 拆分单元时限定在该单元内的子目录前缀（如 `packages/monolith/src/auth`），省略则继承 unitIds 全部 paths。 */
  subDirs?: string[];
  /** 非递归认领目录顶层文件（如 `src/jsx` 转为 `src/jsx/*.*`），避免拆分单元时同级入口文件沦为 unowned。 */
  shallowDirs?: string[];
  public?: string[];
  axes?: Record<string, string>;
  docs?: DocLink[];
  interfaces?: { id: string; summary: string }[];
}

export interface RefinedExternal {
  id: NodeId;
  name: string;
  summary: string;
  packages: string[];
  interfaces?: { id: string; summary: string }[];
}

/** 宿主 Agent 返回的精化方案。刻意不包含任何 edges 字段——连线只能由 probes.scan 确定性生成。 */
export interface InferRefinement {
  generatorId: string;
  system: {
    name: string;
    summary: string;
    docs?: DocLink[];
    axes?: Record<string, { values: string[]; summary?: string }>;
    rules?: Rule[];
    principles?: string[];
  };
  modules: RefinedModule[];
  externals?: RefinedExternal[];
}

export interface DroppedDocLink {
  owner: string;
  path: string;
  anchor?: string;
  reason: string;
}

export interface DemotedRule {
  ruleId: string;
  noteId: string;
  violations: number;
}

export interface InferResult {
  outDir: string;
  mode: "heuristic" | "refined";
  generatorId: string;
  moduleCount: number;
  externalCount: number;
  edgeCount: number;
  droppedDocLinks: DroppedDocLink[];
  demotedRules: DemotedRule[];
}

// ---------- 三层自动评测（eval）任务包与报告 ----------

export interface EvalL1Report {
  validateOk: boolean;
  validateErrorCount: number;
  claimConflicts: number;
  ownedRatio: number;
  emptyPathModules: NodeId[];
  undeclaredCount: number;
  unrealizedObservableCount: number;
  edgePrecision: number;
  edgeRecall: number;
  totalDocLinks: number;
  validDocLinks: number;
  docLinkValidRatio: number;
  brokenDocLinks: DroppedDocLink[];
  passed: boolean;
}

export interface EvalL2Task {
  kind: "cartex-eval-l2-task/v0";
  generatorId?: string;
  docs: { path: string; content: string }[];
  graphSummary: {
    system: { name: string; summary: string; axes: Record<string, string[]>; rules: string[] };
    modules: {
      id: NodeId;
      name: string;
      summary: string;
      paths: string[];
      axes: Record<string, string>;
      docs: DocLink[];
      dependsOn: NodeId[];
    }[];
    externals: { id: NodeId; name: string; summary: string; packages: string[] }[];
  };
  instructions: string;
}

export interface EvalL2Answer {
  judgeId: string;
  documentedConcepts: { name: string; matchedModuleIds: NodeId[]; covered: boolean; note?: string }[];
  moduleAccuracy: { moduleId: NodeId; score: number; verdict: string }[];
  /** 0～1：官方文档中的分层或架构约束在图中被表达的程度（文档未提分层时给 1）。 */
  layeringScore: number;
  summary: string;
}

export interface EvalL2Report {
  generatorId?: string;
  judgeId: string;
  independentJudge: boolean;
  warnings: string[];
  conceptRecall: number;
  meanModuleAccuracy: number;
  layeringScore: number;
  overallScore: number;
  summary: string;
  details: EvalL2Answer;
}

/** 盲测预测任务包：刻意不含 commit SHA 与改动文件列表，防止预测模型偷看真值。 */
export interface EvalL3Task {
  kind: "cartex-eval-l3-task/v0";
  modules: { id: NodeId; name: string; summary: string; paths: string[]; dependsOn: NodeId[]; dependedBy: NodeId[] }[];
  cases: { caseId: string; message: string }[];
  instructions: string;
}

export interface EvalL3GroundTruthCase {
  caseId: string;
  sha: string;
  subject: string;
  actualModules: NodeId[];
}

export interface EvalL3Answer {
  predictorId: string;
  predictions: { caseId: string; predictedModules: NodeId[]; rationale?: string }[];
}

export interface EvalL3ImpactCase {
  sha: string;
  subject: string;
  changedPublicModules: NodeId[];
  otherTouchedModules: NodeId[];
  coveredByDirect: NodeId[];
  coveredByTransitive: NodeId[];
  directHitRatio: number;
  transitiveHitRatio: number;
}

export interface EvalL3PredictionCaseReport {
  caseId: string;
  sha: string;
  subject: string;
  actualModules: NodeId[];
  predictedModules: NodeId[];
  precision: number;
  recall: number;
  f1: number;
}

export interface EvalL3Report {
  analyzedCommits: number;
  publicChangeCommits: number;
  impactDirectHitRatio: number;
  impactTransitiveHitRatio: number;
  impactCases: EvalL3ImpactCase[];
  prediction?: {
    predictorId: string;
    caseCount: number;
    meanPrecision: number;
    meanRecall: number;
    meanF1: number;
    cases: EvalL3PredictionCaseReport[];
  };
}

export interface EvalReport {
  repoRoot: string;
  cartexDir: string;
  timestamp: string;
  l1: EvalL1Report;
  l2?: EvalL2Report;
  l3: EvalL3Report;
}
