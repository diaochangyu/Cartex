// 契约对齐（ADR-0013）：使用方在依赖上记录它所对齐的提供方契约指纹；
// 指纹与当前契约不一致即"未对齐"。成熟度只反映人的确认，对齐只反映契约是否最新。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, normalize, relative, resolve } from "node:path";
import { CartexError } from "./issues.ts";
import type { AccessesEdge, CartexEdge, CartexNode, DependsEdge, IntentGraph, NodeId } from "./schema.ts";

export function fingerprintOf(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 12);
}

export const fingerprintKey = (node: NodeId, iface: string) => `${node}#${iface}`;

/** 校验并规范化契约相对路径（拒绝绝对路径与 `..` 路径逃逸）。 */
export function normalizeContractRelPath(contractPath: string): string | null {
  if (!contractPath || isAbsolute(contractPath)) return null;
  const norm = normalize(contractPath).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || norm === "." || norm.split("/").includes("..")) return null;
  return norm;
}

/**
 * 解析只读契约文件的磁盘绝对路径：
 * 1. 优先尝试 `.cartex/contracts/...`（当路径以 `contracts/` 开头且提供 `cartexRoot`）；
 * 2. 未命中时回退至 `repoRoot`（默认取 `dirname(cartexRoot)`）下的仓内相对协议路径（如 `api/openapi.yaml`、`proto/svc.proto`）。
 */
export function resolveContractFile(
  contractPath: string,
  cartexRoot?: string,
  repoRoot?: string,
): string | null {
  const norm = normalizeContractRelPath(contractPath);
  if (!norm) return null;
  if (cartexRoot && norm.startsWith("contracts/")) {
    const cartexAbs = resolve(cartexRoot);
    const full = resolve(cartexAbs, norm);
    const rel = relative(cartexAbs, full).replace(/\\/g, "/");
    if (rel.startsWith("contracts/") && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(full) && statSync(full).isFile()) {
      return full;
    }
  }
  const effectiveRepoRoot = repoRoot ?? (cartexRoot ? dirname(resolve(cartexRoot)) : undefined);
  if (effectiveRepoRoot) {
    const repoAbs = resolve(effectiveRepoRoot);
    const full = resolve(repoAbs, norm);
    const rel = relative(repoAbs, full).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(full) && statSync(full).isFile()) {
      return full;
    }
  }
  return null;
}

/**
 * 计算每个接口的契约指纹：声明了契约文件的取文件内容（L1 YAML、L2/L3 类型或 schema），
 * 否则取 summary 文本（L0）。契约文件缺失或非法路径时以缺失路径计算，文件出现后指纹随之变化。
 * 可选提供 `readContract` 内存回调（如从 Git 历史树直接读取），避免访问工作区磁盘。
 */
export function computeFingerprints(
  nodes: Iterable<CartexNode>,
  root?: string,
  readContract?: (relPath: string) => string | undefined,
  repoRoot?: string,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const node of nodes) {
    if (node.kind === "spike") continue;
    for (const i of node.interfaces) {
      let basis = `summary:${i.summary}`;
      if (i.contract) {
        if (readContract) {
          const rel = normalizeContractRelPath(i.contract);
          const content = rel ? readContract(rel) : undefined;
          basis = content !== undefined ? `contract:${content}` : `missing:${i.contract}`;
        } else {
          const file = resolveContractFile(i.contract, root, repoRoot);
          basis = file ? `contract:${readFileSync(file, "utf8")}` : `missing:${i.contract}`;
        }
      }
      out.set(fingerprintKey(node.id, i.id), fingerprintOf(basis));
    }
  }
  return out;
}

export type UsingEdge = DependsEdge | AccessesEdge;

export function isUsingEdge(e: CartexEdge): e is UsingEdge {
  return e.kind === "depends" || e.kind === "accesses";
}

/** 依赖实际用到的接口：写了 uses 就是 uses，否则是提供方的全部接口。 */
export function usedInterfaces(graph: IntentGraph, edge: UsingEdge): string[] {
  if (edge.uses.length) return [...edge.uses];
  const provider = graph.nodes.get(edge.to);
  return provider && provider.kind !== "spike" ? provider.interfaces.map((i) => i.id) : [];
}

/** 依赖当前应记录的指纹。 */
export function currentFingerprints(graph: IntentGraph, edge: UsingEdge): Record<string, string> {
  const out: Record<string, string> = {};
  for (const iface of usedInterfaces(graph, edge)) {
    const fp = graph.fingerprints.get(fingerprintKey(edge.to, iface));
    if (fp) out[iface] = fp;
  }
  return out;
}

export type AlignmentStatus = "aligned" | "misaligned" | "unrecorded";

export interface InterfaceAlignment {
  interface: string;
  recorded?: string;
  current?: string;
  status: AlignmentStatus;
}

export interface EdgeAlignment {
  edge: string;
  consumer: NodeId;
  provider: NodeId;
  /** 任一接口未对齐即 misaligned；否则任一接口未记录即 unrecorded。 */
  status: AlignmentStatus;
  interfaces: InterfaceAlignment[];
  /** 记录了指纹但已不在 uses 中的接口。 */
  extraneous: string[];
}

export function edgeAlignment(graph: IntentGraph, edge: UsingEdge): EdgeAlignment {
  const recorded = edge.aligned ?? {};
  const current = currentFingerprints(graph, edge);
  const used = usedInterfaces(graph, edge);
  const interfaces: InterfaceAlignment[] = used.map((iface) => {
    const r = recorded[iface];
    const c = current[iface];
    const status: AlignmentStatus = r === undefined ? "unrecorded" : r === c ? "aligned" : "misaligned";
    return { interface: iface, ...(r !== undefined ? { recorded: r } : {}), ...(c !== undefined ? { current: c } : {}), status };
  });
  const status: AlignmentStatus = interfaces.some((i) => i.status === "misaligned")
    ? "misaligned"
    : interfaces.some((i) => i.status === "unrecorded")
      ? "unrecorded"
      : "aligned";
  return { edge: edge.id, consumer: edge.from, provider: edge.to, status, interfaces, extraneous: Object.keys(recorded).filter((k) => !used.includes(k)) };
}

export interface AlignmentReport {
  edges: EdgeAlignment[];
  misaligned: EdgeAlignment[];
  /** 有未对齐依赖、当前为 locked / verified 的节点：传播规则应把它们置为 stale。 */
  shouldBeStale: NodeId[];
  /** 有未对齐依赖的 draft 节点：只标记未对齐，成熟度不变。 */
  misalignedDraft: NodeId[];
  /** 已是 stale 但没有任何未对齐依赖的节点：可由人恢复为 locked，或由探针验证为 verified。 */
  staleResolved: NodeId[];
  /** 还没有记录指纹的依赖。 */
  unrecorded: string[];
}

export function alignmentReport(graph: IntentGraph): AlignmentReport {
  const edges = [...graph.edges.values()].filter(isUsingEdge).map((e) => edgeAlignment(graph, e));
  const misaligned = edges.filter((e) => e.status === "misaligned");
  const maturity = (id: NodeId) => {
    const n = graph.nodes.get(id);
    return n?.kind === "module" ? n.maturity : undefined;
  };
  const misalignedConsumers = new Set(misaligned.map((e) => e.consumer));
  const pick = (pred: (id: NodeId) => boolean) => [...misalignedConsumers].filter(pred).sort();
  return {
    edges,
    misaligned,
    shouldBeStale: pick((id) => maturity(id) === "locked" || maturity(id) === "verified"),
    misalignedDraft: pick((id) => maturity(id) === "draft"),
    staleResolved: [...graph.nodes.values()]
      .filter((n) => n.kind === "module" && n.maturity === "stale" && !misalignedConsumers.has(n.id))
      .map((n) => n.id)
      .sort(),
    unrecorded: edges.filter((e) => e.status === "unrecorded").map((e) => e.edge),
  };
}

/** 计算一条依赖重新对齐后的 aligned 字段。 */
export function realign(graph: IntentGraph, edgeId: string, mode: "all" | "missing" = "all"): Record<string, string> {
  const edge = graph.edges.get(edgeId);
  if (!edge || !isUsingEdge(edge)) throw new CartexError("not-found", `依赖 ${edgeId} 不存在，或不是 depends / accesses`);
  const current = currentFingerprints(graph, edge);
  return mode === "all" ? current : { ...current, ...(edge.aligned ?? {}) };
}
