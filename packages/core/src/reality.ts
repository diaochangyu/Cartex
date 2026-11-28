// 现实图与验收覆盖矩阵：由探针确定性推导、被 cli / mcp 等使用的跨包数据结构。
// 永远不由人或 AI 手工编辑（见 GLOSSARY"现实图"）。
import type { NodeId } from "./schema.ts";

/** 一处产生现实依赖的代码位置。 */
export interface RealityEvidence {
  file: string;
  line?: number;
  /** import 的原始说明符。 */
  specifier?: string;
}

/** 模块级现实依赖：from 是模块，to 是模块或外部节点（通过 packages 识别）。 */
export interface RealityDependency {
  from: NodeId;
  to: NodeId;
  evidence: RealityEvidence[];
}

/** 穿透：from 的某个文件绕过 to 的公开入口，直接引用了 to 的内部文件。 */
export interface RealityPenetration {
  from: NodeId;
  to: NodeId;
  /** 发起引用的文件。 */
  file: string;
  /** 被引用的内部文件。 */
  target: string;
  line?: number;
}

/** 认领冲突：同一文件被多个节点的 paths 认领。这是意图图的错误，不是对账差异。 */
export interface ClaimConflict {
  file: string;
  claimants: NodeId[];
}

/** 没有被任何外部节点 packages 声明的第三方包；只供参考，不参与对账。 */
export interface UnmappedPackage {
  name: string;
  files: string[];
}

/** 从代码确定性推导出的现实图。 */
export interface RealityGraph {
  dependencies: RealityDependency[];
  penetrations: RealityPenetration[];
  /** 不属于任何节点的文件。 */
  unownedFiles: string[];
  /** 参与认领计算的文件总数，用于计算覆盖率。 */
  totalFiles: number;
  claimConflicts?: ClaimConflict[];
  unmappedPackages?: UnmappedPackage[];
}

// ---------- 验收覆盖矩阵（ADR-0006） ----------

export type TestStatus = "passed" | "failed" | "skipped";

export interface TestResult {
  /** JUnit testcase 的 name。 */
  name: string;
  classname?: string;
  status: TestStatus;
  /** 测试名中 `[AC:<条款ID>]` 标记的条款。 */
  criteria: string[];
}

/** covered：至少一个通过的测试；failing：有对应测试但没有通过的；uncovered：没有对应测试。 */
export type CriterionCoverageStatus = "covered" | "failing" | "uncovered";

export interface CriterionCoverage {
  criterion: string;
  confirmed: boolean;
  status: CriterionCoverageStatus;
  tests: { name: string; status: TestStatus }[];
}

export interface CoverageMatrix {
  node: NodeId;
  command: string;
  exitCode: number;
  tests: TestResult[];
  criteria: CriterionCoverage[];
  /** 测试名引用了本模块不存在的条款。 */
  unknownTags: { test: string; criterion: string }[];
  /** 每条条款都至少有一个通过的测试，且命令成功。 */
  complete: boolean;
}
