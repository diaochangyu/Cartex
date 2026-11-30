// 影响范围与过期传播（ADR-0005）：契约归提供方所有，stale 只传播一层。
import { CartexError } from "./issues.ts";
import type { CartexEdge, IntentGraph, Maturity, NodeId } from "./schema.ts";

/** 直接使用方的角色。 */
export type ConsumerRole = "dependent" | "implementer" | "accessor";

export const ROLE_LABEL: Record<ConsumerRole, string> = {
  dependent: "依赖方",
  implementer: "实现方",
  accessor: "访问方",
};

export interface ImpactTarget {
  node: NodeId;
  /** 只看某个接口时给出。 */
  interface?: string;
}

/**
 * 契约变化对直接使用方的后果（ADR-0013）：locked / verified 变为 stale；draft 标记为未对齐、成熟度不变；
 * 已是 stale 的保持 stale；已废弃的不处理。更远的使用方一律为 none。
 */
export type ImpactEffect = "stale" | "misaligned" | "none";

export interface ImpactEntry {
  node: NodeId;
  /** 模块的当前成熟度。 */
  maturity?: Maturity;
  effect: ImpactEffect;
  /** 与目标相隔几跳（直接使用方为 1）。 */
  distance: number;
  roles: ConsumerRole[];
  /** 把它连到上一跳的依赖。 */
  via: string[];
  /** 直接使用方用到了目标的哪些接口（空表示整体）。 */
  uses: string[];
}

export interface ImpactResult {
  target: ImpactTarget;
  /** 直接使用方：已锁定者将变为 stale，draft 将被标为未对齐。 */
  direct: ImpactEntry[];
  /** 更远的使用方：只在影响范围视图里显示为"可能受影响"。 */
  mayBeAffected: ImpactEntry[];
}

/** 解析 `nodeId` 或 `nodeId#interfaceId`。 */
export function parseImpactTarget(spec: string): ImpactTarget {
  const [node, iface, ...rest] = spec.split("#");
  if (!node || rest.length || iface === "") throw new CartexError("bad-target", `无法解析 ${spec}：应为 <节点ID> 或 <节点ID>#<接口ID>`);
  return iface === undefined ? { node } : { node, interface: iface };
}

function roleOf(edge: CartexEdge): ConsumerRole | null {
  if (edge.kind === "accesses") return "accessor";
  if (edge.kind === "depends") return edge.via === "implements" ? "implementer" : "dependent";
  return null; // informs 是溯源关系，不传播影响
}

/** 指向 nodeId 的使用关系（depends / accesses）。 */
function incoming(graph: IntentGraph, nodeId: NodeId): CartexEdge[] {
  return [...graph.edges.values()].filter((e) => e.to === nodeId && roleOf(e) !== null);
}

function edgeUsesInterface(edge: CartexEdge, iface: string | undefined): boolean {
  if (iface === undefined || edge.kind === "informs") return true;
  // 没有写 uses 的访问视为使用整体
  return edge.uses.length === 0 || edge.uses.includes(iface);
}

function checkTarget(graph: IntentGraph, target: ImpactTarget): void {
  const node = graph.nodes.get(target.node);
  if (!node) throw new CartexError("not-found", `节点 ${target.node} 不存在`);
  if (target.interface !== undefined) {
    const ifaces = node.kind === "spike" ? [] : node.interfaces.map((i) => i.id);
    if (!ifaces.includes(target.interface)) {
      throw new CartexError("not-found", `节点 ${target.node} 没有接口 ${target.interface}（可选：${ifaces.join("、") || "无"}）`);
    }
  }
}

function maturityOf(graph: IntentGraph, id: NodeId): Maturity | undefined {
  const n = graph.nodes.get(id);
  return n?.kind === "module" ? n.maturity : undefined;
}

export function effectOf(maturity: Maturity | undefined): ImpactEffect {
  if (maturity === "locked" || maturity === "verified" || maturity === "stale") return "stale";
  if (maturity === "draft") return "misaligned";
  return "none";
}

function entry(graph: IntentGraph, node: NodeId, distance: number, effect?: ImpactEffect): ImpactEntry {
  const maturity = maturityOf(graph, node);
  return { node, ...(maturity ? { maturity } : {}), effect: effect ?? effectOf(maturity), distance, roles: [], via: [], uses: [] };
}

/** 收集模块及其全部后代模块 ID（用于纯容器父模块聚合影响范围）。 */
function collectModuleSubtree(graph: IntentGraph, rootId: NodeId): Set<NodeId> {
  const childrenByParent = new Map<NodeId, NodeId[]>();
  for (const n of graph.nodes.values()) {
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

/** 直接使用方（一跳）；目标省略 interface 且为纯容器父模块时自动聚合全部后代模块的外部入边。 */
function directConsumers(
  graph: IntentGraph,
  target: ImpactTarget,
  targetSet: ReadonlySet<NodeId> = target.interface === undefined ? collectModuleSubtree(graph, target.node) : new Set([target.node]),
): ImpactEntry[] {
  const byNode = new Map<NodeId, ImpactEntry>();
  for (const tid of targetSet) {
    for (const e of incoming(graph, tid)) {
      if (targetSet.has(e.from)) continue;
      if (!edgeUsesInterface(e, target.interface)) continue;
      const item = byNode.get(e.from) ?? entry(graph, e.from, 1);
      const role = roleOf(e)!;
      if (!item.roles.includes(role)) item.roles.push(role);
      if (!item.via.includes(e.id)) item.via.push(e.id);
      if (e.kind !== "informs") for (const u of e.uses) if (!item.uses.includes(u)) item.uses.push(u);
      byNode.set(e.from, item);
    }
  }
  return [...byNode.values()].sort((a, b) => a.node.localeCompare(b.node));
}

export function impact(graph: IntentGraph, target: ImpactTarget | string): ImpactResult {
  const t = typeof target === "string" ? parseImpactTarget(target) : target;
  checkTarget(graph, t);
  const targetSet = t.interface === undefined ? collectModuleSubtree(graph, t.node) : new Set<NodeId>([t.node]);
  const direct = directConsumers(graph, t, targetSet);

  // 更远的使用方：沿使用关系反向做 BFS
  const seen = new Set<NodeId>([...targetSet, ...direct.map((s) => s.node)]);
  const mayBeAffected: ImpactEntry[] = [];
  let frontier = direct.map((s) => s.node);
  for (let distance = 2; frontier.length; distance++) {
    const next: NodeId[] = [];
    for (const n of frontier) {
      for (const e of incoming(graph, n)) {
        const existing = mayBeAffected.find((m) => m.node === e.from && m.distance === distance);
        if (existing) {
          existing.via.push(e.id);
          const r = roleOf(e)!;
          if (!existing.roles.includes(r)) existing.roles.push(r);
          continue;
        }
        if (seen.has(e.from)) continue;
        seen.add(e.from);
        next.push(e.from);
        mayBeAffected.push({ ...entry(graph, e.from, distance, "none"), roles: [roleOf(e)!], via: [e.id] });
      }
    }
    frontier = next;
  }
  mayBeAffected.sort((a, b) => a.distance - b.distance || a.node.localeCompare(b.node));
  return { target: t, direct, mayBeAffected };
}

/** 一次契约变化。省略 interface 表示整个节点（例如节点被废弃）。 */
export interface ContractChange {
  node: NodeId;
  interface?: string;
}

/**
 * 按 ADR-0005 / ADR-0013 返回应为 stale 的节点：变化契约的直接使用方（依赖方、访问方、实现方）中
 * 当前为 locked、verified（或已是 stale）的模块，只传一层。draft 使用方只标记未对齐，已废弃的不处理。
 * 这是"如果这些契约变了"的推演；实际状态请用 alignmentReport（按依赖上的契约指纹判断）。
 */
export function propagateStale(graph: IntentGraph, changedContracts: readonly ContractChange[]): NodeId[] {
  const out = new Set<NodeId>();
  for (const change of changedContracts) {
    checkTarget(graph, change);
    for (const c of directConsumers(graph, change)) if (c.effect === "stale") out.add(c.node);
  }
  return [...out].sort();
}
