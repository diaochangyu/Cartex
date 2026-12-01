// 探针验真与过期传播落盘（ADR-0003、ADR-0005、ADR-0013）。
import {
  CartexError,
  alignmentReport,
  formatIssue,
  isUsingEdge,
  propagateStale,
  reconcile,
  validate,
  type CoverageMatrix,
  type Issue,
  type ModuleNode,
  type NodeId,
  type VerifyNodeOutcome,
} from "@cartex/core";
import { scan, verify, writeCoverageSnapshot, writeRealitySnapshot } from "@cartex/probes";
import type { CartexRuntime } from "./state.ts";
import type { VerifyRunResult } from "./types.ts";

/**
 * 按契约指纹对齐报告落盘一跳过期传播（ADR-0005、ADR-0013）：
 * 将 `alignmentReport.shouldBeStale` 中当前为 `locked` / `verified` 的直接使用方置为 `stale`。
 * `draft` 使用方成熟度保持不变（只标记为未对齐）。
 */
export function syncStalePropagation(runtime: CartexRuntime): NodeId[] {
  const { graph } = runtime.store.read();
  const report = alignmentReport(graph);
  const transitioned: NodeId[] = [];
  for (const id of report.shouldBeStale) {
    const node = graph.nodes.get(id);
    if (!node || node.kind !== "module") continue;
    if (node.maturity === "locked" || node.maturity === "verified") {
      runtime.store.updateNode(id, { ...node, maturity: "stale" });
      transitioned.push(id);
    }
  }
  if (transitioned.length) runtime.bumpVersion();
  return transitioned;
}

/** 废弃某个提供方节点时，将一跳 `locked` / `verified` 直接使用方置为 `stale`（ADR-0005）。 */
export function propagateDeprecationStale(runtime: CartexRuntime, deprecatedNodeId: NodeId): NodeId[] {
  const { graph } = runtime.store.read();
  const targets = propagateStale(graph, [{ node: deprecatedNodeId }]);
  const transitioned: NodeId[] = [];
  for (const id of targets) {
    const node = graph.nodes.get(id);
    if (!node || node.kind !== "module") continue;
    if (node.maturity === "locked" || node.maturity === "verified") {
      runtime.store.updateNode(id, { ...node, maturity: "stale" });
      transitioned.push(id);
    }
  }
  if (transitioned.length) runtime.bumpVersion();
  return transitioned;
}

function isErrorRelevantToModule(issue: Issue, modId: NodeId): boolean {
  if (issue.severity !== "error") return false;
  if (!issue.entity || issue.entity === "system" || issue.file === "system.yaml") return true;
  if (issue.entity === modId || issue.entity === `节点 ${modId}`) return true;
  if (issue.file === `nodes/${modId}.yaml`) return true;
  if (issue.entity.startsWith(`${modId}--`)) return true;
  return false;
}

/**
 * 运行现实探针验真（`scan` + `reconcile` + `verify`），并按 ADR-0003 / ADR-0013 落盘成熟度流转：
 * - `draft` / `deprecated`：永不自动变绿，仅返回对账与覆盖矩阵报告；
 * - `locked` / `verified` / `stale`：满足与本模块相关的 validate 零错、无涉本模块的认领冲突、
 *   无阻断对账差异、覆盖矩阵 complete 且至少有 1 条已确认验收条款 → 置为 `verified` 并重新对齐；
 *   若不满足且原为 `verified` → 自动退回 `locked`。
 */
export function runVerify(runtime: CartexRuntime, nodeId?: NodeId): VerifyRunResult {
  return runtime.withScanLock(() => {
  const stalePropagated = syncStalePropagation(runtime);

  const { graph, issues: readIssues } = runtime.store.read();
  const valIssues = validate(graph, { root: runtime.cartexDir, repoRoot: runtime.repoRoot });
  const allIssues = [...readIssues, ...valIssues];

  const reality = scan(runtime.repoRoot, graph);
  writeRealitySnapshot(runtime.cartexDir, reality);
  const rec = reconcile(graph, reality);
  const claimConflicts = reality.claimConflicts ?? [];

  let targets: ModuleNode[];
  if (nodeId !== undefined) {
    const node = graph.nodes.get(nodeId);
    if (!node || node.kind !== "module") throw new CartexError("not-found", `模块 ${nodeId} 不存在`);
    if (!node.verify_cmd) throw new CartexError("no-verify-cmd", `模块 ${nodeId} 没有声明 verify_cmd`);
    targets = [node];
  } else {
    targets = [...graph.nodes.values()]
      .filter((n): n is ModuleNode => n.kind === "module" && n.maturity !== "deprecated" && Boolean(n.verify_cmd))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  const outcomes: VerifyNodeOutcome[] = [];
  for (const mod of targets) {
    let coverage: CoverageMatrix | undefined;
    let error: string | undefined;
    try {
      coverage = verify(runtime.repoRoot, graph, mod.id, { outDir: runtime.verifyDir });
      writeCoverageSnapshot(runtime.cartexDir, coverage);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }

    const blockedReasons: string[] = [];
    const relevantErrors = allIssues.filter((i) => isErrorRelevantToModule(i, mod.id));
    if (relevantErrors.length) {
      blockedReasons.push(`意图图存在 ${relevantErrors.length} 个相关校验错误：${relevantErrors.slice(0, 3).map(formatIssue).join("；")}`);
    }
    const relevantConflicts = claimConflicts.filter((c) => c.claimants.includes(mod.id));
    if (relevantConflicts.length) {
      blockedReasons.push(`存在 ${relevantConflicts.length} 处涉及 ${mod.id} 的文件认领冲突`);
    }
    if (rec.blockedFromVerified.includes(mod.id)) {
      const nodeDiffs = rec.diffs.filter((d) => d.blocksVerified && d.consumer === mod.id);
      blockedReasons.push(...nodeDiffs.map((d) => d.message));
    }
    if (error) {
      blockedReasons.push(error);
    } else if (coverage) {
      if (coverage.exitCode !== 0) blockedReasons.push(`verify_cmd 退出码非零（${coverage.exitCode}）`);
      if (mod.criteria.length === 0) blockedReasons.push("模块没有声明任何验收条款（至少需要 1 条已确认条款才能变绿）");
      const unconfirmed = mod.criteria.filter((c) => !c.confirmed).map((c) => c.id);
      if (unconfirmed.length) blockedReasons.push(`存在未确认的验收条款：${unconfirmed.join("、")}`);
      const uncovered = coverage.criteria.filter((c) => c.status !== "covered").map((c) => `${c.criterion}(${c.status})`);
      if (uncovered.length) blockedReasons.push(`验收条款未全部通过测试覆盖：${uncovered.join("、")}`);
    }

    const previousMaturity = mod.maturity;
    let nextMaturity = previousMaturity;
    let alignedEdges: string[] = [];

    if (previousMaturity === "draft" || previousMaturity === "deprecated") {
      blockedReasons.push(`当前成熟度为 ${previousMaturity}，只有已锁定节点可以通过探针变为 verified（ADR-0003）`);
    } else if (blockedReasons.length === 0 && coverage?.complete) {
      nextMaturity = "verified";
      if (previousMaturity !== "verified") {
        runtime.store.updateNode(mod.id, { ...mod, maturity: "verified" });
      }
      // ADR-0013：探针按新契约验证通过即 verified，同时重新对齐该模块作为使用方的依赖指纹
      const outgoing = [...graph.edges.values()]
        .filter((e) => e.from === mod.id && isUsingEdge(e))
        .map((e) => e.id);
      if (outgoing.length) alignedEdges = runtime.store.align(outgoing, "all");
    } else if (previousMaturity === "verified") {
      // ADR-0003：已验证节点验证失败时自动退回 locked
      nextMaturity = "locked";
      runtime.store.updateNode(mod.id, { ...mod, maturity: "locked" });
    }

    outcomes.push({
      node: mod.id,
      previousMaturity,
      nextMaturity,
      changed: previousMaturity !== nextMaturity,
      alignedEdges,
      ...(coverage ? { coverage } : {}),
      blockedReasons,
      ...(error !== undefined ? { error } : {}),
    });
  }

  runtime.bumpVersion();
  return { outcomes, stalePropagated, reconcile: rec, claimConflicts };
  });
}
