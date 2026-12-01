// Time Machine v2 确定性 Canonical Super-Graph 统一时空坐标系与 O(V+E) 帧投影引擎。
import type {
  CartexEdge,
  CartexNode,
  HistoryUnionEdge,
  HistoryUnionNode,
  IntentGraphDiff,
  NodeId,
} from "@cartex/core";
import {
  aggregateCollapsedGraph,
  computeElkLayout,
  type LayoutDirection,
  type LayoutResult,
  type NodeBox,
} from "./elk.ts";

export interface SuperGraphStage {
  direction: LayoutDirection;
  collapsedKey: string;
  /** 经无环校验后的每个节点规范父容器映射。 */
  canonicalParentOf: Record<NodeId, NodeId | undefined>;
  /** 一次性 ELK 算出的原始 Super-Graph 布局结果。 */
  layout: LayoutResult;
  /** 每个可见节点在世界坐标系下的绝对位置 `(absX, absY)`，供 Reparenting 脱钩安全回退。 */
  absPositions: Record<NodeId, { x: number; y: number; width: number; height: number }>;
  /** 全舞台世界坐标包围盒（用于温和三脚架相机与早期小图视口占比检测）。 */
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
}

/**
 * 打破历史 `parent` 合并可能产生的环路（例如早期 A 在 B 下、后期 B 重构到 A 下）：
 * 返回每个节点安全的 `canonicalParent`（成环或指向不存在节点时提升为顶层 `undefined`）。
 */
export function buildAcyclicParentMap(unionNodes: readonly HistoryUnionNode[]): Record<NodeId, NodeId | undefined> {
  const byId = new Map(unionNodes.map((n) => [n.id, n]));
  const rawParent: Record<NodeId, NodeId | undefined> = {};
  for (const n of unionNodes) {
    if (n.kind === "module" && n.parent && n.parent !== n.id && byId.get(n.parent)?.kind === "module") {
      rawParent[n.id] = n.parent;
    } else {
      rawParent[n.id] = undefined;
    }
  }

  // DFS 三色检测破环
  const state = new Map<NodeId, 0 | 1 | 2>(); // 0=未访问, 1=栈上, 2=安全
  for (const n of unionNodes) {
    if (state.get(n.id) === 2) continue;
    const chain: NodeId[] = [];
    let cur: NodeId | undefined = n.id;
    while (cur) {
      const st = state.get(cur) ?? 0;
      if (st === 2) break;
      if (st === 1) {
        // 检测到环：断开环入口的前驱边
        const lastInChain = chain[chain.length - 1];
        if (lastInChain) rawParent[lastInChain] = undefined;
        break;
      }
      state.set(cur, 1);
      chain.push(cur);
      cur = rawParent[cur];
    }
    for (const id of chain) state.set(id, 2);
  }
  return rawParent;
}

function toSyntheticCartexNode(u: HistoryUnionNode, parent: NodeId | undefined): CartexNode {
  if (u.kind === "module") {
    return {
      id: u.id,
      kind: "module",
      name: u.name,
      summary: "",
      maturity: "draft",
      origin: "human",
      reviewed: true,
      ...(parent ? { parent } : {}),
      axes: u.axes ?? {},
      paths: [],
      public: [],
      docs: [],
      interfaces: [],
      criteria: [],
    };
  }
  if (u.kind === "data") {
    return {
      id: u.id,
      kind: "data",
      name: u.name,
      summary: "",
      origin: "human",
      reviewed: true,
      owner: "",
      interfaces: [],
    };
  }
  if (u.kind === "external") {
    return {
      id: u.id,
      kind: "external",
      name: u.name,
      summary: "",
      origin: "human",
      reviewed: true,
      packages: [],
      interfaces: [],
    };
  }
  return {
    id: u.id,
    kind: "spike",
    name: u.name,
    question: "",
    status: "open",
    conclusion: null,
    paths: [],
    origin: "human",
    reviewed: true,
  };
}

function toSyntheticCartexEdge(e: HistoryUnionEdge): CartexEdge {
  if (e.kind === "accesses") {
    return { id: e.id, from: e.from, to: e.to, kind: "accesses", mode: "read", uses: [], origin: "human", reviewed: true };
  }
  if (e.kind === "informs") {
    return { id: e.id, from: e.from, to: e.to, kind: "informs", origin: "human", reviewed: true };
  }
  return { id: e.id, from: e.from, to: e.to, kind: "depends", via: "call", uses: [], origin: "human", reviewed: true };
}

/**
 * 一次性计算 Canonical Super-Graph 的双方向统一时空舞台布局。
 * - 先按 HEAD 节点出现顺序排序，再交给 ELK 统一排布，保证 100% 零重叠且父容器自然包络历史与 Ghost 子节点；
 * - 预计算所有节点的绝对世界坐标，供后续每帧 O(V+E) 零 ELK 投影复用。
 */
export async function computeSuperGraphStage(
  unionNodes: readonly HistoryUnionNode[],
  unionEdges: readonly HistoryUnionEdge[],
  headNodeOrder: readonly NodeId[],
  collapsedIds: ReadonlySet<NodeId>,
  direction: LayoutDirection,
): Promise<SuperGraphStage> {
  const canonicalParentOf = buildAcyclicParentMap(unionNodes);
  const headRank = new Map<NodeId, number>(headNodeOrder.map((id, idx) => [id, idx]));

  const sortedUnion = [...unionNodes].sort((a, b) => {
    const ra = headRank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const rb = headRank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb || a.id.localeCompare(b.id);
  });

  const synthNodes = sortedUnion.map((u) => toSyntheticCartexNode(u, canonicalParentOf[u.id]));
  const nodeIdSet = new Set(synthNodes.map((n) => n.id));
  const synthEdges = unionEdges
    .filter((e) => nodeIdSet.has(e.from) && nodeIdSet.has(e.to))
    .map(toSyntheticCartexEdge);

  const layout = await computeElkLayout(synthNodes, synthEdges, {}, collapsedIds, true, { direction });

  // 计算每个可见节点的绝对世界坐标
  const absPositions: SuperGraphStage["absPositions"] = {};
  const resolveAbs = (id: NodeId, trail = new Set<NodeId>()): { x: number; y: number } => {
    const cached = absPositions[id];
    if (cached) return { x: cached.x, y: cached.y };
    const box = layout.positions[id];
    if (!box) return { x: 0, y: 0 };
    if (!box.parentId || !layout.positions[box.parentId] || trail.has(id)) {
      return { x: box.x, y: box.y };
    }
    trail.add(id);
    const parentAbs = resolveAbs(box.parentId, trail);
    return { x: parentAbs.x + box.x, y: parentAbs.y + box.y };
  };

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const [id, box] of Object.entries(layout.positions)) {
    const abs = resolveAbs(id);
    absPositions[id] = { x: abs.x, y: abs.y, width: box.width, height: box.height };
    minX = Math.min(minX, abs.x);
    minY = Math.min(minY, abs.y);
    maxX = Math.max(maxX, abs.x + box.width);
    maxY = Math.max(maxY, abs.y + box.height);
  }

  const bounds =
    Number.isFinite(minX) && Number.isFinite(maxX)
      ? { minX, minY, maxX, maxY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
      : { minX: 0, minY: 0, maxX: 800, maxY: 600, width: 800, height: 600 };

  return {
    direction,
    collapsedKey: [...collapsedIds].sort().join(","),
    canonicalParentOf,
    layout,
    absPositions,
    bounds,
  };
}

export interface ProjectedHistoryFrame {
  /** 合并存活节点与可见 Ghost 移除节点后的渲染节点集。 */
  nodes: CartexNode[];
  /** 供 `transformCanvasView` 直接消费的零跳动布局结果。 */
  layoutResult: LayoutResult;
  /** 本帧中以 Ghost 幽灵卡片渲染的已移除节点 ID 集合。 */
  ghostNodeIds: Set<NodeId>;
  /** 因父容器被折叠而冒泡汇总的 Ghost 移除计数（父节点 ID → 移除子节点数）。 */
  collapsedRemovedCounts: Record<NodeId, number>;
}

/**
 * 纯内存 O(V+E) 将任意历史帧（含 Ghost 移除节点）投影到 Canonical Super-Graph 统一舞台上：
 * - 零 ELK 计算、零坐标跳变；
 * - 若节点在当前帧的 `parent` 尚不存在或不同于 `canonicalParent`，自动脱钩 `parentId` 并使用绝对坐标 `(absX, absY)`；
 * - 若 Ghost 移除节点归属于已折叠父容器，自动冒泡为父容器的移除计数而不漂浮。
 */
export function projectFrameOntoSuperGraph(
  stage: SuperGraphStage,
  frameNodes: readonly CartexNode[],
  frameEdges: readonly CartexEdge[],
  removedNodes: readonly CartexNode[],
  collapsedIds: ReadonlySet<NodeId>,
): ProjectedHistoryFrame {
  const aliveById = new Map(frameNodes.map((n) => [n.id, n]));
  const ghostNodeIds = new Set<NodeId>();
  const collapsedRemovedCounts: Record<NodeId, number> = {};

  const combinedNodes: CartexNode[] = [...frameNodes];
  for (const rn of removedNodes) {
    if (aliveById.has(rn.id)) continue;
    const stageRep = stage.layout.representativeOf[rn.id];
    if (stageRep && stageRep !== rn.id && aliveById.has(stageRep) && collapsedIds.has(stageRep)) {
      collapsedRemovedCounts[stageRep] = (collapsedRemovedCounts[stageRep] ?? 0) + 1;
      continue;
    }
    ghostNodeIds.add(rn.id);
    combinedNodes.push(rn);
  }

  const agg = aggregateCollapsedGraph(combinedNodes, frameEdges, collapsedIds);
  const visibleIdSet = new Set(agg.visibleNodes.map((n) => n.id));
  const positions: Record<NodeId, NodeBox> = {};

  for (const n of agg.visibleNodes) {
    const stageBox = stage.layout.positions[n.id];
    const absBox = stage.absPositions[n.id];
    if (!stageBox || !absBox) continue;

    const frameParent = n.kind === "module" ? n.parent : undefined;
    const stageParent = stageBox.parentId;
    const canKeepParent =
      Boolean(stageParent) &&
      frameParent === stageParent &&
      visibleIdSet.has(stageParent!) &&
      !agg.hiddenNodeIds.has(stageParent!);

    if (canKeepParent) {
      positions[n.id] = {
        x: stageBox.x,
        y: stageBox.y,
        width: stageBox.width,
        height: stageBox.height,
        parentId: stageParent!,
      };
    } else {
      // Reparenting / 父容器尚未诞生 / Ghost 节点脱钩：使用预计算的世界绝对坐标，绝不产生悬挂 parentId
      positions[n.id] = {
        x: absBox.x,
        y: absBox.y,
        width: absBox.width,
        height: absBox.height,
      };
    }
  }

  return {
    nodes: combinedNodes,
    layoutResult: {
      positions,
      visibleEdges: agg.visibleEdges,
      hiddenNodeIds: agg.hiddenNodeIds,
      parentIds: agg.parentIds,
      representativeOf: agg.representativeOf,
    },
    ghostNodeIds,
    collapsedRemovedCounts,
  };
}

/** 浏览器端零 Node 依赖的架构变更日志 Markdown 格式化（与 core#graph#formatArchitectureChangelog 语义对齐）。 */
export function formatCanvasChangelogMarkdown(
  diff: IntentGraphDiff,
  options: {
    fromLabel?: string;
    toLabel?: string;
    subject?: string;
    commitBody?: string;
    touchedAdrs?: readonly string[];
  } = {},
): string {
  const fromText = options.fromLabel ?? (diff.fromSha ? diff.fromSha.slice(0, 7) : "初始基线");
  const toText = options.toLabel ?? (diff.toSha === "WORKING" ? "WORKING（未提交）" : diff.toSha.slice(0, 7));
  const lines: string[] = [`## 架构演进变更日志（\`${fromText}\` → \`${toText}\`）`];
  if (options.subject) lines.push("", `> ${options.subject}`);
  const { summary } = diff;
  lines.push(
    "",
    `- **摘要**：节点 +${summary.addedNodes} / ~${summary.modifiedNodes} / -${summary.removedNodes}；依赖 +${summary.addedEdges} / ~${summary.modifiedEdges} / -${summary.removedEdges}${diff.rulesChanged ? "；全局规则已变更" : ""}`,
  );
  const added = diff.nodes.filter((n) => n.kind === "added");
  const modified = diff.nodes.filter((n) => n.kind === "modified");
  const removed = diff.nodes.filter((n) => n.kind === "removed");
  if (added.length) {
    lines.push("", "### 新增节点", ...added.map((n) => `- **${n.name}** (\`${n.id}\`)`));
  }
  if (modified.length) {
    lines.push(
      "",
      "### 变更与成熟度跃迁",
      ...modified.map((n) => {
        const mat =
          n.previousMaturity && n.nextMaturity && n.previousMaturity !== n.nextMaturity
            ? `（${n.previousMaturity} → ${n.nextMaturity}）`
            : "";
        return `- **${n.name}** (\`${n.id}\`)${mat}${n.changedFields.length ? `：${n.changedFields.join("、")}` : ""}`;
      }),
    );
  }
  if (removed.length) {
    lines.push("", "### 移除节点", ...removed.map((n) => `- ~~${n.name}~~ (\`${n.id}\`)`));
  }
  if (diff.edges.length) {
    lines.push(
      "",
      "### 依赖关系变更（使用方 → 提供方）",
      ...diff.edges.map((e) => `- ${e.kind === "added" ? "+" : e.kind === "removed" ? "-" : "~"} \`${e.from}\` → \`${e.to}\` (${e.edgeKind})`),
    );
  }
  if (options.touchedAdrs?.length) {
    lines.push("", "### 关联架构决策（ADR）", ...options.touchedAdrs.map((a) => `- \`${a}\``));
  }
  if (options.commitBody?.trim()) {
    lines.push("", "### 提交背景", options.commitBody.trim());
  }
  return lines.join("\n");
}
