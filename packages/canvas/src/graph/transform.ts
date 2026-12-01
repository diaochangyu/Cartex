// 纯函数图模型转换：将 CanvasState 映射为 React Flow 节点/边，支持 4 种视图模式、维度筛选、折叠汇总与父→子拓扑排序。
import type {
  CanvasMode,
  CanvasState,
  CartexEdge,
  CartexNode,
  Diff,
  GraphNodeDiff,
  IntentGraphDiff,
  NodeId,
} from "@cartex/core";
import type { AggregatedEdge, LayoutResult } from "../layout/elk.ts";

export type NodeHighlight =
  | "none"
  | "selected"
  | "direct-stale"
  | "direct-misaligned"
  | "may-be-affected"
  | "proposal"
  | "diff-blocked"
  | "history-added"
  | "history-modified"
  | "history-removed"
  | "dimmed";

export interface ViewNodeModel {
  id: NodeId;
  node: CartexNode;
  x: number;
  y: number;
  width: number;
  height: number;
  parentId?: NodeId;
  isParent: boolean;
  isCollapsed: boolean;
  highlight: NodeHighlight;
  misalignedCount: number;
  staleCount: number;
  subtreeViolationCount: number;
  openNoteCount: number;
  pendingProposalCount: number;
  historyDiff?: GraphNodeDiff;
  /** Time Machine v2：该节点为本帧（或 A→B 区间）刚被移除的 Ghost 幽灵节点。 */
  isGhost?: boolean;
  /** Time Machine v2：折叠容器内冒泡汇总的 Ghost 移除子节点数。 */
  collapsedRemovedCount?: number;
  /** Time Machine v2：疑似从旧模块迁移/更名而来时的原节点 ID。 */
  renamedFrom?: NodeId;
}

export interface ViewEdgeModel {
  id: string;
  from: NodeId;
  to: NodeId;
  label: string;
  kind: "depends" | "accesses" | "informs" | "diff-undeclared" | "diff-penetration" | "diff-violation" | "history-removed";
  aggregated: boolean;
  misaligned: boolean;
  highlighted: boolean;
  dashed: boolean;
  dimmed: boolean;
  openNoteCount: number;
  /** Time Machine v2：历史模式下该边的新增/变更/删除差异态。 */
  historyDiffKind?: "added" | "modified" | "removed";
  /** 底层真实的意图边列表（普通边为 1 条，折叠汇总边为 1..N 条，diff/历史删除虚拟边为空数组）。 */
  underlyingEdges: CartexEdge[];
  /** 若为 diff 视图叠加的虚拟差异边，附带原始差异对象。 */
  diff?: Diff;
}

export interface TransformedView {
  nodes: ViewNodeModel[];
  edges: ViewEdgeModel[];
  impactSummary?: {
    target: NodeId;
    directStale: NodeId[];
    directMisaligned: NodeId[];
    mayBeAffected: NodeId[];
  };
  diffCounts?: { violation: number; hint: number; info: number; ownedRatio: number };
}

/** 收集节点及其全部后代模块 ID（用于纯容器父节点在 impact 模式中聚合子模块影响范围）。 */
export function collectSubtreeIds(nodes: readonly CartexNode[], rootId: NodeId): Set<NodeId> {
  const childrenByParent = new Map<NodeId, NodeId[]>();
  for (const n of nodes) {
    if (n.kind === "module" && n.parent) {
      childrenByParent.set(n.parent, [...(childrenByParent.get(n.parent) ?? []), n.id]);
    }
  }
  const result = new Set<NodeId>([rootId]);
  const queue: NodeId[] = [rootId];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

/** 轻量客户端影响范围推导（沿 depends/accesses 反向一跳 + 多跳 BFS，与 ADR-0005 / ADR-0013 一致；选中父容器时自动聚合全部后代叶子）。 */
export function computeClientImpact(
  nodes: readonly CartexNode[],
  edges: readonly CartexEdge[],
  targetId: NodeId,
): { directStale: NodeId[]; directMisaligned: NodeId[]; mayBeAffected: NodeId[] } {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const targetSet = collectSubtreeIds(nodes, targetId);
  const incoming = (to: NodeId) => edges.filter((e) => e.to === to && (e.kind === "depends" || e.kind === "accesses"));

  const direct = new Set<NodeId>();
  const directStale: NodeId[] = [];
  const directMisaligned: NodeId[] = [];
  for (const tid of targetSet) {
    for (const e of incoming(tid)) {
      if (targetSet.has(e.from) || direct.has(e.from)) continue;
      direct.add(e.from);
      const consumer = nodeMap.get(e.from);
      if (consumer?.kind === "module") {
        if (consumer.maturity === "locked" || consumer.maturity === "verified" || consumer.maturity === "stale") {
          directStale.push(e.from);
        } else if (consumer.maturity === "draft") {
          directMisaligned.push(e.from);
        }
      }
    }
  }

  const seen = new Set<NodeId>([...targetSet, ...direct]);
  const mayBeAffected: NodeId[] = [];
  let frontier = [...direct];
  while (frontier.length) {
    const next: NodeId[] = [];
    for (const cur of frontier) {
      for (const e of incoming(cur)) {
        if (seen.has(e.from)) continue;
        seen.add(e.from);
        next.push(e.from);
        mayBeAffected.push(e.from);
      }
    }
    frontier = next;
  }

  return {
    directStale: directStale.sort(),
    directMisaligned: directMisaligned.sort(),
    mayBeAffected: mayBeAffected.sort(),
  };
}

function edgeLabel(agg: AggregatedEdge): string {
  if (agg.aggregated) return `${agg.edges.length} 条汇总依赖`;
  const e = agg.edges[0]!;
  if (e.kind === "informs") return "informs";
  if (e.kind === "accesses") return e.mode;
  const parts: string[] = [];
  if (e.via !== "call") parts.push(e.via);
  if (e.flow) {
    parts.push(e.flow === "to-consumer" ? "←数据" : e.flow === "to-provider" ? "数据→" : "⇄数据");
  }
  if (e.uses.length) parts.push(e.uses.join(", "));
  return parts.join(" · ");
}

function matchesAxis(node: CartexNode, axisFilter: string): boolean {
  if (!axisFilter) return true;
  const [k, v] = axisFilter.split(":");
  if (k === "kind") return v ? node.kind === v : true;
  if (node.kind !== "module") return false;
  return v ? node.axes[k ?? ""] === v : (k ?? "") in node.axes;
}

/**
 * 判断节点是否为「孤立的已废弃模块」：
 * - `kind === "module"` 且 `maturity === "deprecated"`；
 * - 无源码领地（`paths.length === 0`）；
 * - 无任何入边或出边；
 * - 不是其他节点的父容器。
 */
export function isIsolatedDeprecatedNode(
  node: CartexNode,
  edges: readonly CartexEdge[],
  nodes: readonly CartexNode[] = [],
): boolean {
  if (node.kind !== "module" || node.maturity !== "deprecated") return false;
  if (node.paths.length > 0) return false;
  if (edges.some((e) => e.from === node.id || e.to === node.id)) return false;
  if (nodes.some((n) => n.kind === "module" && n.parent === node.id)) return false;
  return true;
}

/** 父节点在前、子节点在后的拓扑排序，满足 React Flow 对 `parentId` 顺序的要求（BUG-2）。 */
function sortParentBeforeChild(nodes: ViewNodeModel[]): ViewNodeModel[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depthCache = new Map<NodeId, number>();
  const depthOf = (id: NodeId, trail = new Set<NodeId>()): number => {
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    const n = byId.get(id);
    if (!n?.parentId || !byId.has(n.parentId) || trail.has(id)) {
      depthCache.set(id, 0);
      return 0;
    }
    trail.add(id);
    const d = 1 + depthOf(n.parentId, trail);
    depthCache.set(id, d);
    return d;
  };
  return [...nodes].sort((a, b) => depthOf(a.id) - depthOf(b.id) || a.id.localeCompare(b.id));
}

export function transformCanvasView(
  state: CanvasState,
  layoutResult: LayoutResult,
  options: {
    mode: CanvasMode;
    selectedNodeId: NodeId | null;
    selectedEdgeId?: string | null;
    axisFilter: string;
    collapsedIds: ReadonlySet<NodeId>;
    historyDiff?: IntentGraphDiff;
    ghostNodeIds?: ReadonlySet<NodeId>;
    collapsedRemovedCounts?: Record<NodeId, number>;
    renderNodes?: readonly CartexNode[];
  },
): TransformedView {
  const {
    mode,
    selectedNodeId,
    selectedEdgeId = null,
    axisFilter,
    collapsedIds,
    historyDiff,
    ghostNodeIds,
    collapsedRemovedCounts,
    renderNodes,
  } = options;
  const sourceNodes = renderNodes ?? state.nodes;
  const repOf = (id: NodeId): NodeId => layoutResult.representativeOf[id] ?? id;
  const historyNodeDiffById = new Map<NodeId, GraphNodeDiff>();
  const historyEdgeDiffById = new Map<string, "added" | "modified" | "removed">();
  const renamedFromByTo = new Map<NodeId, NodeId>();
  if (historyDiff) {
    for (const nd of historyDiff.nodes) {
      historyNodeDiffById.set(nd.id, nd);
    }
    for (const ed of historyDiff.edges) {
      historyEdgeDiffById.set(ed.id, ed.kind);
    }
    for (const rn of historyDiff.renames) {
      renamedFromByTo.set(rn.to, rn.from);
    }
  }

  // 契约文件路径 → 所属节点 ID（用于 proposals 视图高亮 write_contract）
  const contractOwner = new Map<string, NodeId>();
  for (const n of state.nodes) {
    if (n.kind === "spike") continue;
    for (const iface of n.interfaces) {
      if (iface.contract) contractOwner.set(iface.contract, n.id);
    }
  }

  const misalignedEdges = new Set(state.alignment.misaligned.map((m) => m.edge));
  const misalignedByRep = new Map<NodeId, number>();
  for (const m of state.alignment.misaligned) {
    const r = repOf(m.consumer);
    misalignedByRep.set(r, (misalignedByRep.get(r) ?? 0) + 1);
  }

  // 折叠容器补齐唯一后代 stale / shouldBeStale 模块计数（含零未对齐但待确认的 stale）
  const shouldBeStaleSet = new Set(state.alignment.shouldBeStale);
  const staleDescendantsByRep = new Map<NodeId, Set<NodeId>>();
  for (const n of state.nodes) {
    if (n.kind !== "module") continue;
    if (n.maturity !== "stale" && !shouldBeStaleSet.has(n.id)) continue;
    const r = repOf(n.id);
    if (r !== n.id) {
      const set = staleDescendantsByRep.get(r) ?? new Set<NodeId>();
      set.add(n.id);
      staleDescendantsByRep.set(r, set);
    }
  }

  // 折叠容器汇总被折叠隐藏的子树违规（rule-violation / penetration / undeclared / deprecated-provider）
  const subtreeViolationsByRep = new Map<NodeId, number>();
  for (const d of state.reconcile?.diffs ?? []) {
    if (d.severity !== "violation" || !d.consumer) continue;
    const rc = repOf(d.consumer);
    const rp = d.provider ? repOf(d.provider) : undefined;
    if (rc !== d.consumer || (rp !== undefined && rc === rp && d.provider !== d.consumer)) {
      subtreeViolationsByRep.set(rc, (subtreeViolationsByRep.get(rc) ?? 0) + 1);
    }
  }

  const edgeById = new Map(state.edges.map((e) => [e.id, e]));
  const openNotesByRep = new Map<NodeId, number>();
  const openNotesByEdge = new Map<string, number>();
  for (const note of state.notes) {
    if (note.status !== "open" && note.status !== "addressed") continue;
    if (note.target.node) {
      const r = repOf(note.target.node);
      openNotesByRep.set(r, (openNotesByRep.get(r) ?? 0) + 1);
    } else if (note.target.edge) {
      openNotesByEdge.set(note.target.edge, (openNotesByEdge.get(note.target.edge) ?? 0) + 1);
      // 若该边位于已折叠容器内部（被聚合隐藏），将其未关闭批注计入代表节点，避免折叠后隐身
      const edge = edgeById.get(note.target.edge);
      if (edge) {
        const rf = repOf(edge.from);
        const rt = repOf(edge.to);
        if (rf === rt) {
          openNotesByRep.set(rf, (openNotesByRep.get(rf) ?? 0) + 1);
        }
      }
    }
  }

  const activeProposals = state.proposals.filter((p) => p.status === "pending" || p.status === "applied");
  const proposalNodes = new Set<NodeId>();
  const proposalEdges = new Set<string>();
  const proposalCountByRep = new Map<NodeId, number>();
  for (const p of activeProposals) {
    const touchedReps = new Set<NodeId>();
    for (const op of p.ops) {
      if (op.op === "create_node") {
        // pending 提议中的新建节点尚未落盘，representativeOf 中无记录，回退取其 parent 的代表节点冒泡
        const targetRep =
          op.node.id in layoutResult.representativeOf
            ? repOf(op.node.id)
            : op.node.kind === "module" && op.node.parent
              ? repOf(op.node.parent)
              : repOf(op.node.id);
        touchedReps.add(targetRep);
      } else if (op.op === "update_node" || op.op === "delete_node") touchedReps.add(repOf(op.id));
      else if (op.op === "create_edge") {
        proposalEdges.add(op.edge.id);
        touchedReps.add(repOf(op.edge.from));
        touchedReps.add(repOf(op.edge.to));
      } else if (op.op === "update_edge" || op.op === "delete_edge") {
        proposalEdges.add(op.id);
        const parts = op.id.split("--");
        if (parts.length === 3) {
          touchedReps.add(repOf(parts[0]!));
          touchedReps.add(repOf(parts[2]!));
        }
      } else if (op.op === "write_contract") {
        const owner = contractOwner.get(op.path);
        if (owner) touchedReps.add(repOf(owner));
      }
    }
    for (const r of touchedReps) {
      proposalNodes.add(r);
      proposalCountByRep.set(r, (proposalCountByRep.get(r) ?? 0) + 1);
    }
  }

  const impactSummary =
    mode === "impact" && selectedNodeId
      ? { target: selectedNodeId, ...computeClientImpact(state.nodes, state.edges, selectedNodeId) }
      : undefined;
  const impactTargetSubtree =
    mode === "impact" && selectedNodeId ? collectSubtreeIds(state.nodes, selectedNodeId) : new Set<NodeId>();
  const impactDirectStaleReps = new Set((impactSummary?.directStale ?? []).map(repOf));
  const impactDirectMisalignedReps = new Set((impactSummary?.directMisaligned ?? []).map(repOf));
  const impactMayBeAffectedReps = new Set((impactSummary?.mayBeAffected ?? []).map(repOf));
  const blockedReps = new Set((state.reconcile?.blockedFromVerified ?? []).map(repOf));

  const rawNodes: ViewNodeModel[] = [];
  const dimmedNodes = new Set<NodeId>();
  for (const n of sourceNodes) {
    if (layoutResult.hiddenNodeIds.has(n.id)) continue;
    const box = layoutResult.positions[n.id];
    if (!box) continue;

    const isGhost = Boolean(ghostNodeIds?.has(n.id));
    const nodeHistDiff = historyNodeDiffById.get(n.id);
    const collapsedRemoved = collapsedRemovedCounts?.[n.id] ?? 0;
    const renamedFrom = renamedFromByTo.get(n.id);
    let highlight: NodeHighlight = "none";
    if (!matchesAxis(n, axisFilter)) {
      highlight = "dimmed";
      dimmedNodes.add(n.id);
    } else if (isGhost) {
      highlight = n.id === selectedNodeId ? "selected" : "history-removed";
    } else if (mode === "impact" && impactSummary) {
      if (n.id === repOf(selectedNodeId!) || impactTargetSubtree.has(n.id)) highlight = "selected";
      else if (impactDirectStaleReps.has(n.id)) highlight = "direct-stale";
      else if (impactDirectMisalignedReps.has(n.id)) highlight = "direct-misaligned";
      else if (impactMayBeAffectedReps.has(n.id)) highlight = "may-be-affected";
      else highlight = "dimmed";
    } else if (mode === "proposals") {
      highlight = proposalNodes.has(n.id) ? "proposal" : activeProposals.length ? "dimmed" : "none";
    } else if (mode === "diff") {
      highlight = blockedReps.has(n.id) ? "diff-blocked" : n.id === selectedNodeId ? "selected" : "none";
    } else if (n.id === selectedNodeId) {
      highlight = "selected";
    } else if (nodeHistDiff?.kind === "added") {
      highlight = "history-added";
    } else if (nodeHistDiff?.kind === "modified") {
      highlight = "history-modified";
    }

    rawNodes.push({
      id: n.id,
      node: n,
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      ...(box.parentId ? { parentId: box.parentId } : {}),
      isParent: layoutResult.parentIds.has(n.id),
      isCollapsed: collapsedIds.has(n.id),
      highlight,
      misalignedCount: misalignedByRep.get(n.id) ?? 0,
      staleCount: staleDescendantsByRep.get(n.id)?.size ?? 0,
      subtreeViolationCount: subtreeViolationsByRep.get(n.id) ?? 0,
      openNoteCount: openNotesByRep.get(n.id) ?? 0,
      pendingProposalCount: proposalCountByRep.get(n.id) ?? 0,
      ...(nodeHistDiff ? { historyDiff: nodeHistDiff } : {}),
      ...(isGhost ? { isGhost: true } : {}),
      ...(collapsedRemoved > 0 ? { collapsedRemovedCount: collapsedRemoved } : {}),
      ...(renamedFrom ? { renamedFrom } : {}),
    });
  }

  // 若展开的父容器内存在任意非 dimmed 的可见后代，则该父容器框本身不应被置为 dimmed（防外框半透明压暗子内容）
  const visibleById = new Map(rawNodes.map((vn) => [vn.id, vn]));
  for (const vn of rawNodes) {
    if (vn.highlight === "dimmed") continue;
    let p = vn.parentId;
    const visited = new Set<NodeId>([vn.id]);
    while (p && !visited.has(p)) {
      visited.add(p);
      const pNode = visibleById.get(p);
      if (pNode && pNode.highlight === "dimmed") {
        pNode.highlight = "none";
        dimmedNodes.delete(pNode.id);
      }
      p = pNode?.parentId;
    }
  }

  const nodes = sortParentBeforeChild(rawNodes);

  const unrealizedEdges = new Set(
    (state.reconcile?.diffs ?? []).filter((d) => d.kind === "unrealized-dependency" && d.edge).map((d) => d.edge!),
  );
  const unobservableEdges = new Set(
    (state.reconcile?.diffs ?? []).filter((d) => d.kind === "unobservable-dependency" && d.edge).map((d) => d.edge!),
  );

  const edges: ViewEdgeModel[] = layoutResult.visibleEdges.map((agg) => {
    const first = agg.edges[0]!;
    const misaligned = agg.edges.some((e) => misalignedEdges.has(e.id));
    const touchedByProposal = agg.edges.some((e) => proposalEdges.has(e.id));
    const isUnrealized = agg.edges.some((e) => unrealizedEdges.has(e.id));
    const isUnobservable = agg.edges.some((e) => unobservableEdges.has(e.id));

    let highlighted = false;
    let dimmed = axisFilter !== "" && dimmedNodes.has(agg.from) && dimmedNodes.has(agg.to);
    if (mode === "impact" && impactSummary) {
      const relevant = new Set([
        repOf(impactSummary.target),
        ...[...impactTargetSubtree].map(repOf),
        ...impactDirectStaleReps,
        ...impactDirectMisalignedReps,
        ...impactMayBeAffectedReps,
      ]);
      highlighted = relevant.has(agg.from) && relevant.has(agg.to);
      dimmed = !highlighted;
    } else if (mode === "proposals") {
      highlighted = touchedByProposal || (proposalNodes.has(agg.from) && proposalNodes.has(agg.to));
      dimmed = activeProposals.length > 0 && !highlighted;
    } else if (selectedNodeId) {
      highlighted = agg.from === selectedNodeId || agg.to === selectedNodeId;
    }

    const isSelectedEdge = selectedEdgeId !== null && selectedEdgeId === agg.id;
    if (isSelectedEdge) {
      highlighted = true;
      dimmed = false;
    }

    const baseLabel = edgeLabel(agg);
    const suffix =
      mode === "diff"
        ? isUnrealized
          ? " [未落地]"
          : isUnobservable
            ? " [无法观测]"
            : ""
        : misaligned
          ? " [未对齐]"
          : "";
    const openNoteCount = agg.edges.reduce((sum, e) => sum + (openNotesByEdge.get(e.id) ?? 0), 0);
    const historyDiffKind = historyDiff
      ? agg.edges.some((e) => historyEdgeDiffById.get(e.id) === "added")
        ? ("added" as const)
        : agg.edges.some((e) => historyEdgeDiffById.get(e.id) === "modified")
          ? ("modified" as const)
          : undefined
      : undefined;

    return {
      id: agg.id,
      from: agg.from,
      to: agg.to,
      label: `${baseLabel}${suffix}`.trim(),
      kind: first.kind,
      aggregated: agg.aggregated,
      misaligned,
      highlighted: highlighted || historyDiffKind !== undefined,
      dashed: first.kind === "informs" || (mode === "diff" && (isUnrealized || isUnobservable)),
      dimmed,
      openNoteCount,
      ...(historyDiffKind !== undefined ? { historyDiffKind } : {}),
      underlyingEdges: agg.edges,
    };
  });

  // 对账模式叠加现实图多出的虚拟差异边（汇总到可见祖先）
  if (mode === "diff" && state.reconcile) {
    const visibleNodeIds = new Set(nodes.map((n) => n.id));
    const addVirtual = (d: Diff, idx: number, kind: ViewEdgeModel["kind"], tag: string) => {
      if (!d.consumer || !d.provider) return;
      const from = repOf(d.consumer);
      const to = repOf(d.provider);
      if (from === to || !visibleNodeIds.has(from) || !visibleNodeIds.has(to)) return;
      edges.push({
        id: `diff-${kind}-${from}-${to}-${idx}`,
        from,
        to,
        label: tag,
        kind,
        aggregated: from !== d.consumer || to !== d.provider,
        misaligned: false,
        highlighted: true,
        dashed: true,
        dimmed: false,
        openNoteCount: 0,
        underlyingEdges: [],
        diff: d,
      });
    };
    state.reconcile.diffs.forEach((d, idx) => {
      if (d.kind === "undeclared-dependency") {
        addVirtual(d, idx, d.severity === "violation" ? "diff-violation" : "diff-undeclared", "未声明依赖");
      } else if (d.kind === "penetration") {
        addVirtual(d, idx, "diff-penetration", "穿透");
      } else if (d.kind === "rule-violation") {
        addVirtual(d, idx, "diff-violation", `违规:${d.ruleId ?? ""}`);
      } else if (d.kind === "deprecated-provider") {
        addVirtual(d, idx, "diff-violation", "依赖已废弃提供方");
      }
    });
  }

  // 历史回放模式：将两端均存活的已删除边以红色虚线虚拟边叠加展示
  if (historyDiff) {
    const visibleNodeIds = new Set(nodes.map((n) => n.id));
    historyDiff.edges.forEach((ed, idx) => {
      if (ed.kind !== "removed") return;
      const from = repOf(ed.from);
      const to = repOf(ed.to);
      if (from === to || !visibleNodeIds.has(from) || !visibleNodeIds.has(to)) return;
      edges.push({
        id: `history-removed-${ed.id}-${idx}`,
        from,
        to,
        label: "已删除依赖",
        kind: "history-removed",
        aggregated: from !== ed.from || to !== ed.to,
        misaligned: false,
        highlighted: true,
        dashed: true,
        dimmed: false,
        openNoteCount: 0,
        historyDiffKind: "removed",
        underlyingEdges: [],
      });
    });
  }

  return {
    nodes,
    edges,
    ...(impactSummary ? { impactSummary } : {}),
    ...(state.reconcile
      ? {
          diffCounts: {
            ...state.reconcile.counts,
            ownedRatio: state.reconcile.coverage.ownedRatio,
          },
        }
      : {}),
  };
}
