// ELK 嵌套布局与折叠汇总边计算（采用无 Worker 同步版 elk.bundled.js，兼容 MCP App 沙箱 iframe CSP）。
import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js";
import type { CartexEdge, CartexNode, LayoutData, NodeId } from "@cartex/core";

export interface NodeBox {
  x: number;
  y: number;
  width: number;
  height: number;
  parentId?: NodeId;
}

export interface AggregatedEdge {
  id: string;
  from: NodeId;
  to: NodeId;
  edges: CartexEdge[];
  aggregated: boolean;
}

export interface LayoutResult {
  positions: Record<NodeId, NodeBox>;
  visibleEdges: AggregatedEdge[];
  hiddenNodeIds: Set<NodeId>;
  parentIds: Set<NodeId>;
  /** 每个节点对应的当前可见代表节点（折叠后代映射到其可见祖先，用于视图汇总）。 */
  representativeOf: Record<NodeId, NodeId>;
}

export type LayoutDirection = "RIGHT" | "DOWN";

export interface ElkLayoutOptions {
  direction?: LayoutDirection;
}

const CARD_SIZE: Record<LayoutDirection, { width: number; height: number }> = {
  RIGHT: { width: 196, height: 68 },
  DOWN: { width: 156, height: 54 },
};

const ROOT_LAYOUT_OPTIONS_BY_DIR: Record<LayoutDirection, Record<string, string>> = {
  RIGHT: {
    "elk.algorithm": "layered",
    "elk.direction": "RIGHT",
    "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    "elk.layered.spacing.nodeNodeBetweenLayers": "64",
    "elk.spacing.nodeNode": "32",
    "elk.aspectRatio": "1.6",
    "elk.padding": "[top=40,left=20,bottom=20,right=20]",
    "elk.edgeRouting": "ORTHOGONAL",
  },
  DOWN: {
    "elk.algorithm": "layered",
    "elk.direction": "DOWN",
    "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    "elk.layered.spacing.nodeNodeBetweenLayers": "46",
    "elk.spacing.nodeNode": "20",
    "elk.aspectRatio": "0.55",
    "elk.padding": "[top=24,left=16,bottom=24,right=16]",
    "elk.edgeRouting": "ORTHOGONAL",
  },
};

const GROUP_LAYOUT_OPTIONS_BY_DIR: Record<LayoutDirection, Record<string, string>> = {
  RIGHT: {
    "elk.direction": "RIGHT",
    "elk.padding": "[top=72,left=20,bottom=20,right=20]",
    "elk.spacing.nodeNode": "28",
    "elk.layered.spacing.nodeNodeBetweenLayers": "52",
  },
  DOWN: {
    "elk.direction": "DOWN",
    "elk.padding": "[top=68,left=16,bottom=18,right=16]",
    "elk.spacing.nodeNode": "20",
    "elk.layered.spacing.nodeNodeBetweenLayers": "42",
  },
};

interface ElkInstance {
  layout(graph: ElkNode): Promise<ElkNode>;
}
type ElkCtor = new () => ElkInstance;
const ElkClass: ElkCtor = (ELK as unknown as { default?: ElkCtor }).default ?? (ELK as unknown as ElkCtor);
const elk = new ElkClass();

export function layoutBucketKey(direction: LayoutDirection): "nodes" | "nodesDown" {
  return direction === "DOWN" ? "nodesDown" : "nodes";
}

function savedPositionsOf(layout: LayoutData, direction: LayoutDirection): Record<string, { x: number; y: number }> {
  const bucket = layoutBucketKey(direction);
  const raw = (layout as Record<string, unknown>)[bucket];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, { x: number; y: number }> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === "object" && typeof (v as { x?: unknown }).x === "number" && typeof (v as { y?: unknown }).y === "number") {
      out[k] = { x: (v as { x: number }).x, y: (v as { y: number }).y };
    }
  }
  return out;
}

/** 计算折叠状态下的可见节点、隐藏后代及汇总后的跨容器依赖边。 */
export function aggregateCollapsedGraph(
  nodes: readonly CartexNode[],
  edges: readonly CartexEdge[],
  collapsedIds: ReadonlySet<NodeId>,
): {
  visibleNodes: CartexNode[];
  hiddenNodeIds: Set<NodeId>;
  visibleEdges: AggregatedEdge[];
  parentIds: Set<NodeId>;
  representativeOf: Record<NodeId, NodeId>;
} {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const parentOf = new Map<NodeId, NodeId>();
  const parentIds = new Set<NodeId>();
  for (const n of nodes) {
    if (n.kind === "module" && n.parent && nodeMap.has(n.parent)) {
      parentOf.set(n.id, n.parent);
      parentIds.add(n.parent);
    }
  }

  // 查找某节点最高的已折叠祖先（若自身不在任何已折叠容器内则返回自身）
  const visibleRepresentative = (id: NodeId): NodeId => {
    const chain: NodeId[] = [id];
    let cur = id;
    while (parentOf.has(cur)) {
      const p = parentOf.get(cur)!;
      if (chain.includes(p)) break;
      chain.push(p);
      cur = p;
    }
    // 从最顶层向下找第一个被折叠的祖先
    for (let i = chain.length - 1; i >= 1; i--) {
      const anc = chain[i]!;
      if (collapsedIds.has(anc)) return anc;
    }
    return id;
  };

  const hiddenNodeIds = new Set<NodeId>();
  const representativeOf: Record<NodeId, NodeId> = {};
  for (const n of nodes) {
    const rep = visibleRepresentative(n.id);
    representativeOf[n.id] = rep;
    if (rep !== n.id) hiddenNodeIds.add(n.id);
  }
  const visibleNodes = nodes.filter((n) => !hiddenNodeIds.has(n.id));

  const edgeBuckets = new Map<string, { from: NodeId; to: NodeId; edges: CartexEdge[] }>();
  for (const e of edges) {
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
    const from = visibleRepresentative(e.from);
    const to = visibleRepresentative(e.to);
    if (from === to) continue; // 折叠容器内部的边隐藏
    const isDirect = from === e.from && to === e.to;
    const key = isDirect ? e.id : `agg:${from}-->${to}`;
    const bucket = edgeBuckets.get(key) ?? { from, to, edges: [] };
    bucket.edges.push(e);
    edgeBuckets.set(key, bucket);
  }

  const visibleEdges: AggregatedEdge[] = [...edgeBuckets.entries()].map(([id, b]) => ({
    id,
    from: b.from,
    to: b.to,
    edges: b.edges,
    aggregated: b.edges.length > 1 || b.edges[0]!.from !== b.from || b.edges[0]!.to !== b.to,
  }));

  return { visibleNodes, hiddenNodeIds, visibleEdges, parentIds, representativeOf };
}

/** 运行 ELK 嵌套布局；默认保留 `layout.json` 对应方向槽位的手动坐标，`forceAutoLayout` 时全部重排。 */
export async function computeElkLayout(
  nodes: readonly CartexNode[],
  edges: readonly CartexEdge[],
  layout: LayoutData,
  collapsedIds: ReadonlySet<NodeId> = new Set(),
  forceAutoLayout = false,
  options?: ElkLayoutOptions,
): Promise<LayoutResult> {
  const direction: LayoutDirection = options?.direction ?? "RIGHT";
  const cardSize = CARD_SIZE[direction];
  const { visibleNodes, hiddenNodeIds, visibleEdges, parentIds, representativeOf } = aggregateCollapsedGraph(nodes, edges, collapsedIds);
  const visibleSet = new Set(visibleNodes.map((n) => n.id));
  const childrenByParent = new Map<NodeId, CartexNode[]>();
  const roots: CartexNode[] = [];

  for (const n of visibleNodes) {
    const p = n.kind === "module" && n.parent && visibleSet.has(n.parent) ? n.parent : undefined;
    if (p) {
      childrenByParent.set(p, [...(childrenByParent.get(p) ?? []), n]);
    } else {
      roots.push(n);
    }
  }

  const toElkNode = (n: CartexNode): ElkNode => {
    const kids = childrenByParent.get(n.id) ?? [];
    if (kids.length > 0) {
      return {
        id: n.id,
        layoutOptions: GROUP_LAYOUT_OPTIONS_BY_DIR[direction],
        children: kids.map(toElkNode),
      };
    }
    return {
      id: n.id,
      width: cardSize.width,
      height: cardSize.height,
    };
  };

  const elkGraph: ElkNode = {
    id: "cartex-root",
    layoutOptions: ROOT_LAYOUT_OPTIONS_BY_DIR[direction],
    children: roots.map(toElkNode),
    edges: visibleEdges.map((e) => ({
      id: e.id,
      sources: [e.from],
      targets: [e.to],
    })),
  };

  const laidOut = await elk.layout(elkGraph);
  const positions: Record<NodeId, NodeBox> = {};
  const saved = forceAutoLayout ? {} : savedPositionsOf(layout, direction);

  const collect = (parent: ElkNode, parentId?: NodeId) => {
    for (const c of parent.children ?? []) {
      const manual = saved[c.id];
      positions[c.id] = {
        x: manual ? manual.x : Math.round(c.x ?? 0),
        y: manual ? manual.y : Math.round(c.y ?? 0),
        width: Math.round(c.width ?? cardSize.width),
        height: Math.round(c.height ?? cardSize.height),
        ...(parentId ? { parentId } : {}),
      };
      if (c.children?.length) collect(c, c.id);
    }
  };
  collect(laidOut);

  return { positions, visibleEdges, hiddenNodeIds, parentIds, representativeOf };
}
