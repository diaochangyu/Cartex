// 影响范围与过期传播（ADR-0005）：契约归提供方所有，stale 只传播一层。
import { CartexError } from "./issues.ts";
import type { CartexEdge, IntentGraph, NodeId } from "./schema.ts";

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

export interface ImpactEntry {
  node: NodeId;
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
  /** 直接使用方：契约变化时将被标为 stale。 */
  stale: ImpactEntry[];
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

/** 直接使用方（一跳）。 */
function directConsumers(graph: IntentGraph, target: ImpactTarget): ImpactEntry[] {
  const byNode = new Map<NodeId, ImpactEntry>();
  for (const e of incoming(graph, target.node)) {
    if (!edgeUsesInterface(e, target.interface)) continue;
    const entry = byNode.get(e.from) ?? { node: e.from, distance: 1, roles: [], via: [], uses: [] };
    const role = roleOf(e)!;
    if (!entry.roles.includes(role)) entry.roles.push(role);
    entry.via.push(e.id);
    if (e.kind !== "informs") for (const u of e.uses) if (!entry.uses.includes(u)) entry.uses.push(u);
    byNode.set(e.from, entry);
  }
  return [...byNode.values()].sort((a, b) => a.node.localeCompare(b.node));
}

export function impact(graph: IntentGraph, target: ImpactTarget | string): ImpactResult {
  const t = typeof target === "string" ? parseImpactTarget(target) : target;
  checkTarget(graph, t);
  const stale = directConsumers(graph, t);

  // 更远的使用方：沿使用关系反向做 BFS
  const seen = new Set<NodeId>([t.node, ...stale.map((s) => s.node)]);
  const mayBeAffected: ImpactEntry[] = [];
  let frontier = stale.map((s) => s.node);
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
        mayBeAffected.push({ node: e.from, distance, roles: [roleOf(e)!], via: [e.id], uses: [] });
      }
    }
    frontier = next;
  }
  mayBeAffected.sort((a, b) => a.distance - b.distance || a.node.localeCompare(b.node));
  return { target: t, stale, mayBeAffected };
}

/** 一次契约变化。省略 interface 表示整个节点（例如节点被废弃）。 */
export interface ContractChange {
  node: NodeId;
  interface?: string;
}

/**
 * 按 ADR-0005 返回应变为 stale 的节点：变化契约的直接使用方（依赖方、访问方、实现方），只传一层。
 * 已废弃的节点不再改变状态。结果按 ID 排序、去重。
 */
export function propagateStale(graph: IntentGraph, changedContracts: readonly ContractChange[]): NodeId[] {
  const out = new Set<NodeId>();
  for (const change of changedContracts) {
    checkTarget(graph, change);
    for (const c of directConsumers(graph, change)) {
      const node = graph.nodes.get(c.node);
      if (node?.kind === "module" && node.maturity === "deprecated") continue;
      out.add(c.node);
    }
  }
  return [...out].sort();
}
