// 纯函数图模型转换：将 CanvasState 映射为 React Flow 节点/边，支持 4 种视图模式与维度筛选。
import type { CanvasMode, CanvasState, CartexEdge, CartexNode, Diff, NodeId } from "@cartex/core";
import type { AggregatedEdge, LayoutResult } from "../layout/elk.ts";

export type NodeHighlight = "none" | "selected" | "direct-stale" | "direct-misaligned" | "may-be-affected" | "proposal" | "diff-blocked" | "dimmed";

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
  openNoteCount: number;
  pendingProposalCount: number;
}

export interface ViewEdgeModel {
  id: string;
  from: NodeId;
  to: NodeId;
  label: string;
  kind: "depends" | "accesses" | "informs" | "diff-undeclared" | "diff-penetration" | "diff-violation";
  aggregated: boolean;
  misaligned: boolean;
  highlighted: boolean;
  dashed: boolean;
  dimmed: boolean;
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

/** 轻量客户端影响范围推导（沿 depends/accesses 反向一跳 + 多跳 BFS，与 ADR-0005 / ADR-0013 一致）。 */
export function computeClientImpact(
  nodes: readonly CartexNode[],
  edges: readonly CartexEdge[],
  targetId: NodeId,
): { directStale: NodeId[]; directMisaligned: NodeId[]; mayBeAffected: NodeId[] } {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const incoming = (to: NodeId) => edges.filter((e) => e.to === to && (e.kind === "depends" || e.kind === "accesses"));

  const direct = new Set<NodeId>();
  const directStale: NodeId[] = [];
  const directMisaligned: NodeId[] = [];
  for (const e of incoming(targetId)) {
    if (direct.has(e.from)) continue;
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

  const seen = new Set<NodeId>([targetId, ...direct]);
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

export function transformCanvasView(
  state: CanvasState,
  layoutResult: LayoutResult,
  options: {
    mode: CanvasMode;
    selectedNodeId: NodeId | null;
    axisFilter: string;
    collapsedIds: ReadonlySet<NodeId>;
  },
): TransformedView {
  const { mode, selectedNodeId, axisFilter, collapsedIds } = options;

  const misalignedEdges = new Set(state.alignment.misaligned.map((m) => m.edge));
  const misalignedByConsumer = new Map<NodeId, number>();
  for (const m of state.alignment.misaligned) {
    misalignedByConsumer.set(m.consumer, (misalignedByConsumer.get(m.consumer) ?? 0) + 1);
  }

  const openNotesByNode = new Map<NodeId, number>();
  for (const note of state.notes) {
    if (note.status !== "open" && note.status !== "addressed") continue;
    if (note.target.node) {
      openNotesByNode.set(note.target.node, (openNotesByNode.get(note.target.node) ?? 0) + 1);
    }
  }

  const activeProposals = state.proposals.filter((p) => p.status === "pending" || p.status === "applied");
  const proposalNodes = new Set<NodeId>();
  const proposalEdges = new Set<string>();
  const proposalCountByNode = new Map<NodeId, number>();
  for (const p of activeProposals) {
    const touchedHere = new Set<NodeId>();
    for (const op of p.ops) {
      if (op.op === "create_node") touchedHere.add(op.node.id);
      else if (op.op === "update_node" || op.op === "delete_node") touchedHere.add(op.id);
      else if (op.op === "create_edge") {
        proposalEdges.add(op.edge.id);
        touchedHere.add(op.edge.from);
        touchedHere.add(op.edge.to);
      } else if (op.op === "update_edge" || op.op === "delete_edge") {
        proposalEdges.add(op.id);
      }
    }
    for (const nid of touchedHere) {
      proposalNodes.add(nid);
      proposalCountByNode.set(nid, (proposalCountByNode.get(nid) ?? 0) + 1);
    }
  }

  const impactSummary =
    mode === "impact" && selectedNodeId
      ? { target: selectedNodeId, ...computeClientImpact(state.nodes, state.edges, selectedNodeId) }
      : undefined;
  const blockedSet = new Set(state.reconcile?.blockedFromVerified ?? []);

  const nodes: ViewNodeModel[] = [];
  for (const n of state.nodes) {
    if (layoutResult.hiddenNodeIds.has(n.id)) continue;
    const box = layoutResult.positions[n.id];
    if (!box) continue;

    let highlight: NodeHighlight = "none";
    if (!matchesAxis(n, axisFilter)) {
      highlight = "dimmed";
    } else if (mode === "impact" && impactSummary) {
      if (n.id === selectedNodeId) highlight = "selected";
      else if (impactSummary.directStale.includes(n.id)) highlight = "direct-stale";
      else if (impactSummary.directMisaligned.includes(n.id)) highlight = "direct-misaligned";
      else if (impactSummary.mayBeAffected.includes(n.id)) highlight = "may-be-affected";
      else highlight = "dimmed";
    } else if (mode === "proposals") {
      highlight = proposalNodes.has(n.id) ? "proposal" : activeProposals.length ? "dimmed" : "none";
    } else if (mode === "diff") {
      highlight = blockedSet.has(n.id) ? "diff-blocked" : n.id === selectedNodeId ? "selected" : "none";
    } else if (n.id === selectedNodeId) {
      highlight = "selected";
    }

    nodes.push({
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
      misalignedCount: misalignedByConsumer.get(n.id) ?? 0,
      openNoteCount: openNotesByNode.get(n.id) ?? 0,
      pendingProposalCount: proposalCountByNode.get(n.id) ?? 0,
    });
  }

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
    let dimmed = false;
    if (mode === "impact" && impactSummary) {
      const relevant = new Set([
        impactSummary.target,
        ...impactSummary.directStale,
        ...impactSummary.directMisaligned,
        ...impactSummary.mayBeAffected,
      ]);
      highlighted = relevant.has(agg.from) && relevant.has(agg.to);
      dimmed = !highlighted;
    } else if (mode === "proposals") {
      highlighted = touchedByProposal;
      dimmed = activeProposals.length > 0 && !highlighted;
    } else if (selectedNodeId) {
      highlighted = agg.from === selectedNodeId || agg.to === selectedNodeId;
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

    return {
      id: agg.id,
      from: agg.from,
      to: agg.to,
      label: `${baseLabel}${suffix}`.trim(),
      kind: first.kind,
      aggregated: agg.aggregated,
      misaligned,
      highlighted,
      dashed: first.kind === "informs" || (mode === "diff" && (isUnrealized || isUnobservable)),
      dimmed,
    };
  });

  // 对账模式叠加现实图多出的虚拟差异边（未声明依赖 / 穿透 / 规则违规）
  if (mode === "diff" && state.reconcile) {
    const visibleNodeIds = new Set(nodes.map((n) => n.id));
    const addVirtual = (d: Diff, idx: number, kind: ViewEdgeModel["kind"], tag: string) => {
      if (!d.consumer || !d.provider) return;
      if (!visibleNodeIds.has(d.consumer) || !visibleNodeIds.has(d.provider)) return;
      edges.push({
        id: `diff-${kind}-${d.consumer}-${d.provider}-${idx}`,
        from: d.consumer,
        to: d.provider,
        label: tag,
        kind,
        aggregated: false,
        misaligned: false,
        highlighted: true,
        dashed: true,
        dimmed: false,
      });
    };
    state.reconcile.diffs.forEach((d, idx) => {
      if (d.kind === "undeclared-dependency") addVirtual(d, idx, "diff-undeclared", "未声明依赖");
      else if (d.kind === "penetration") addVirtual(d, idx, "diff-penetration", "穿透");
      else if (d.kind === "rule-violation") addVirtual(d, idx, "diff-violation", `违规:${d.ruleId ?? ""}`);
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
