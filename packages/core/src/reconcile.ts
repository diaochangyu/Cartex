// 对账：比较意图图与现实图，按使用方成熟度给出差异。
// 差异表与判定规则见 docs/design/reconciliation.md（源自设计讨论第三轮 Q9，按 ADR-0010 修订）。
import { ruleViolations } from "./rules.ts";
import type { DependsEdge, IntentGraph, Maturity, NodeId } from "./schema.ts";

// ---------- 现实图 ----------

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

/** 从代码确定性推导出的现实图。永远不由人或 AI 手工编辑。 */
export interface RealityGraph {
  dependencies: RealityDependency[];
  penetrations: RealityPenetration[];
  /** 不属于任何叶子模块的文件。 */
  unownedFiles: string[];
  /** 参与认领计算的文件总数，用于计算覆盖率。 */
  totalFiles: number;
}

// ---------- 差异 ----------

export type DiffKind =
  | "undeclared-dependency"
  | "unrealized-dependency"
  | "unobservable-dependency"
  | "penetration"
  | "rule-violation"
  | "deprecated-provider"
  | "unowned-file";

/** info：正常或仅计入统计；hint：提示；violation：违规。 */
export type DiffSeverity = "info" | "hint" | "violation";

export interface Diff {
  kind: DiffKind;
  severity: DiffSeverity;
  /** 使用方（未归属文件没有使用方）。 */
  consumer?: NodeId;
  consumerMaturity?: Maturity;
  provider?: NodeId;
  /** 该差异是否阻止使用方变为 verified（"不能变绿"）。 */
  blocksVerified: boolean;
  /** AI 可以提议把这条依赖补进意图图。 */
  proposable: boolean;
  ruleId?: string;
  /** 对应的意图图依赖 ID（未落地依赖）。 */
  edge?: string;
  file?: string;
  evidence?: RealityEvidence[];
  message: string;
}

export interface ReconcileResult {
  diffs: Diff[];
  coverage: { totalFiles: number; unownedFiles: number; ownedRatio: number };
  /** 意图图中的 depends 有多少能被 import 扫描观测到。 */
  observability: { observable: number; unobservable: number; observableRatio: number };
  /** 至少有一条差异阻止其变绿的节点。 */
  blockedFromVerified: NodeId[];
  counts: Record<DiffSeverity, number>;
}

/** locked、verified、stale 按已确认的边界严格处理；draft 与 deprecated 宽松处理（ADR-0010）。 */
export function isStrict(maturity: Maturity | undefined): boolean {
  return maturity === "locked" || maturity === "verified" || maturity === "stale";
}

/**
 * 一条意图依赖能否被 import 扫描观测到：via 为 data（使用构建产物）的不能；
 * 提供方是模块的能；提供方是外部节点且声明了 packages 的能；其余不能。
 */
export function isObservable(intent: IntentGraph, edge: DependsEdge): boolean {
  if (edge.via === "data") return false;
  const provider = intent.nodes.get(edge.to);
  if (provider?.kind === "module") return true;
  return provider?.kind === "external" && provider.packages.length > 0;
}

function maturityOf(graph: IntentGraph, id: NodeId): Maturity | undefined {
  const n = graph.nodes.get(id);
  return n?.kind === "module" ? n.maturity : undefined;
}

export function reconcile(intent: IntentGraph, reality: RealityGraph): ReconcileResult {
  const diffs: Diff[] = [];
  const declared = new Set<string>();
  for (const e of intent.edges.values()) if (e.kind !== "informs") declared.add(`${e.from}->${e.to}`);
  const realized = new Set(reality.dependencies.map((d) => `${d.from}->${d.to}`));

  const consumerFields = (id: NodeId) => {
    const m = maturityOf(intent, id);
    return { consumer: id, ...(m !== undefined ? { consumerMaturity: m } : {}) };
  };
  const label = (id: NodeId) => `${id}（${maturityOf(intent, id) ?? "未知"}）`;

  // 未声明依赖 + 现实依赖上的规则违规
  for (const dep of reality.dependencies) {
    const strict = isStrict(maturityOf(intent, dep.from));
    if (!declared.has(`${dep.from}->${dep.to}`)) {
      diffs.push({
        kind: "undeclared-dependency",
        severity: strict ? "violation" : "hint",
        ...consumerFields(dep.from),
        provider: dep.to,
        blocksVerified: strict,
        proposable: !strict,
        evidence: dep.evidence,
        message: strict
          ? `未声明依赖：已确认边界的 ${label(dep.from)} 在代码中依赖了 ${dep.to}，意图图中没有这条依赖`
          : `未声明依赖：${label(dep.from)} 在代码中依赖了 ${dep.to}，可以提议补上 ${dep.from}--depends--${dep.to}`,
      });
    }
    const provider = intent.nodes.get(dep.to);
    if (!declared.has(`${dep.from}->${dep.to}`) && provider?.kind === "module" && provider.maturity === "deprecated") {
      diffs.push({
        kind: "deprecated-provider",
        severity: "violation",
        ...consumerFields(dep.from),
        provider: dep.to,
        blocksVerified: strict,
        proposable: false,
        evidence: dep.evidence,
        message: `代码中新出现了 ${dep.from} 对已废弃模块 ${dep.to} 的依赖`,
      });
    }
    for (const v of ruleViolations(intent, dep.from, dep.to)) {
      diffs.push({
        kind: "rule-violation",
        severity: "violation",
        ...consumerFields(dep.from),
        provider: dep.to,
        blocksVerified: true,
        proposable: false,
        ruleId: v.rule.id,
        evidence: dep.evidence,
        message: `代码中 ${dep.from} → ${dep.to} 的依赖违反规则 ${v.rule.id}（${v.explanation}）`,
      });
    }
  }

  // 未落地依赖 / 无法观测的依赖
  let observable = 0;
  let unobservable = 0;
  for (const e of intent.edges.values()) {
    if (e.kind !== "depends") continue;
    const canObserve = isObservable(intent, e);
    if (canObserve) observable++;
    else unobservable++;
    if (realized.has(`${e.from}->${e.to}`)) continue;
    if (!canObserve) {
      diffs.push({
        kind: "unobservable-dependency",
        severity: "info",
        ...consumerFields(e.from),
        provider: e.to,
        blocksVerified: false,
        proposable: false,
        edge: e.id,
        message: `无法观测：${e.id} 不能由 import 扫描确认（${e.via === "data" ? "via: data" : `${e.to} 没有声明 packages`}），由验收测试提供证据`,
      });
      continue;
    }
    const strict = isStrict(maturityOf(intent, e.from));
    diffs.push({
      kind: "unrealized-dependency",
      severity: "info",
      ...consumerFields(e.from),
      provider: e.to,
      blocksVerified: strict,
      proposable: false,
      edge: e.id,
      message: strict
        ? `未落地依赖：${e.id} 在代码中还不存在；可以存在，但 ${e.from} 在落地前不能变绿`
        : `未落地依赖：${e.id} 在代码中还不存在（draft，正常）`,
    });
  }

  // 穿透
  for (const p of reality.penetrations) {
    const strict = isStrict(maturityOf(intent, p.from));
    diffs.push({
      kind: "penetration",
      severity: strict ? "violation" : "hint",
      ...consumerFields(p.from),
      provider: p.to,
      blocksVerified: strict,
      proposable: false,
      file: p.file,
      evidence: [{ file: p.file, ...(p.line !== undefined ? { line: p.line } : {}), specifier: p.target }],
      message: `穿透：${label(p.from)} 的 ${p.file} 绕过 ${p.to} 的公开入口，直接引用了 ${p.target}`,
    });
  }

  // 未归属文件
  for (const file of reality.unownedFiles) {
    diffs.push({
      kind: "unowned-file",
      severity: "info",
      blocksVerified: false,
      proposable: false,
      file,
      message: `未归属文件：${file} 不属于任何叶子模块（计入覆盖率）`,
    });
  }

  const unowned = reality.unownedFiles.length;
  const total = Math.max(reality.totalFiles, unowned);
  const blocked = new Set<NodeId>();
  for (const d of diffs) if (d.blocksVerified && d.consumer) blocked.add(d.consumer);
  const counts: Record<DiffSeverity, number> = { info: 0, hint: 0, violation: 0 };
  for (const d of diffs) counts[d.severity]++;

  return {
    diffs,
    coverage: { totalFiles: total, unownedFiles: unowned, ownedRatio: total === 0 ? 1 : (total - unowned) / total },
    observability: { observable, unobservable, observableRatio: observable + unobservable === 0 ? 1 : observable / (observable + unobservable) },
    blockedFromVerified: [...blocked].sort(),
    counts,
  };
}
