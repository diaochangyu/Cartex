// 轻量 .cartex/ 状态读取器（仅用 node:* + yaml + picomatch，不依赖 @cartex/core，严格遵守架构边界）。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import type {
  CartexHookSnapshot,
  HookEdgeSummary,
  HookInterfaceSummary,
  HookNodeSummary,
  HookProposalOp,
  HookProposalSummary,
} from "../types.ts";

export interface CartexLocation {
  cartexDir: string;
  repoRoot: string;
}

/** 从给定的工作区路径向上查找 `.cartex/system.yaml`（绝不隐式读取 process.cwd()）。 */
export function findCartexDir(workspaceRoot?: string): CartexLocation | null {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) return null;
  const start = resolve(workspaceRoot);
  if (existsSync(join(start, "system.yaml")) && statSync(join(start, "system.yaml")).isFile()) {
    return { cartexDir: start, repoRoot: dirname(start) };
  }
  for (let dir = start; ; dir = dirname(dir)) {
    const candidate = join(dir, ".cartex");
    const sysPath = join(candidate, "system.yaml");
    if (existsSync(sysPath) && statSync(sysPath).isFile()) {
      return { cartexDir: candidate, repoRoot: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
  }
}

function safeReadYaml(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = parseYaml(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 12);
}

function parseEdgeFileName(fileName: string): { id: string; from: string; kind: string; to: string } | null {
  if (!fileName.endsWith(".yaml")) return null;
  const id = fileName.slice(0, -5);
  const parts = id.split("--");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  return { id, from: parts[0], kind: parts[1], to: parts[2] };
}

/** 读取 `.cartex/` 与 `.cartex/.runtime/proposals/` 的轻量快照。 */
export function loadCartexSnapshot(cartexDir: string): CartexHookSnapshot {
  const absCartex = resolve(cartexDir);
  const repoRoot = dirname(absCartex);

  const sysDoc = safeReadYaml(join(absCartex, "system.yaml")) ?? {};
  const systemName = typeof sysDoc.name === "string" ? sysDoc.name : "Unknown";
  const systemSummary = typeof sysDoc.summary === "string" ? sysDoc.summary : "";
  const rulesCount = Array.isArray(sysDoc.rules) ? sysDoc.rules.length : 0;
  const principlesCount = Array.isArray(sysDoc.principles) ? sysDoc.principles.length : 0;

  // 读取 nodes/*.yaml
  const nodes = new Map<string, HookNodeSummary>();
  const nodesDir = join(absCartex, "nodes");
  if (existsSync(nodesDir) && statSync(nodesDir).isDirectory()) {
    for (const file of readdirSync(nodesDir).sort()) {
      if (!file.endsWith(".yaml")) continue;
      const id = file.slice(0, -5);
      const doc = safeReadYaml(join(nodesDir, file));
      if (!doc) continue;
      const kind = doc.kind;
      if (kind !== "module" && kind !== "data" && kind !== "external" && kind !== "spike") continue;
      const paths = Array.isArray(doc.paths)
        ? doc.paths.filter((p): p is string => typeof p === "string")
        : [];
      const interfaces: HookInterfaceSummary[] = [];
      if (Array.isArray(doc.interfaces)) {
        for (const raw of doc.interfaces) {
          if (!raw || typeof raw !== "object") continue;
          const iface = raw as Record<string, unknown>;
          if (typeof iface.id !== "string") continue;
          interfaces.push({
            id: iface.id,
            level: typeof iface.level === "string" ? iface.level : "L0",
            ...(typeof iface.contract === "string" ? { contract: iface.contract } : {}),
            summary: typeof iface.summary === "string" ? iface.summary : "",
          });
        }
      }
      const maturity = doc.maturity;
      nodes.set(id, {
        id,
        kind,
        name: typeof doc.name === "string" ? doc.name : id,
        ...(maturity === "draft" ||
        maturity === "locked" ||
        maturity === "verified" ||
        maturity === "stale" ||
        maturity === "deprecated"
          ? { maturity }
          : {}),
        paths,
        interfaces,
      });
    }
  }

  // 读取 edges/*.yaml
  const edges: HookEdgeSummary[] = [];
  const edgesDir = join(absCartex, "edges");
  if (existsSync(edgesDir) && statSync(edgesDir).isDirectory()) {
    for (const file of readdirSync(edgesDir).sort()) {
      const parsedName = parseEdgeFileName(file);
      if (!parsedName) continue;
      const doc = safeReadYaml(join(edgesDir, file));
      if (!doc) continue;
      const uses = Array.isArray(doc.uses)
        ? doc.uses.filter((u): u is string => typeof u === "string")
        : [];
      const aligned: Record<string, string> = {};
      if (doc.aligned && typeof doc.aligned === "object" && !Array.isArray(doc.aligned)) {
        for (const [k, v] of Object.entries(doc.aligned as Record<string, unknown>)) {
          if (typeof v === "string" || typeof v === "number") aligned[k] = String(v);
        }
      }
      edges.push({ ...parsedName, uses, aligned });
    }
  }

  // 读取 .runtime/proposals/*.json
  const proposals: HookProposalSummary[] = [];
  const proposalsDir = join(absCartex, ".runtime", "proposals");
  if (existsSync(proposalsDir) && statSync(proposalsDir).isDirectory()) {
    for (const file of readdirSync(proposalsDir).sort()) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = JSON.parse(readFileSync(join(proposalsDir, file), "utf8")) as Record<string, unknown>;
        if (typeof raw.id !== "string") continue;
        const zone = raw.zone === "locked" ? "locked" : "draft";
        const status = typeof raw.status === "string" ? raw.status : "pending";
        const reason = typeof raw.reason === "string" ? raw.reason : "";
        const ops = Array.isArray(raw.ops) ? (raw.ops as HookProposalOp[]) : [];
        proposals.push({ id: raw.id, zone, status, reason, ops });
      } catch {
        // 忽略损坏的单个提议 JSON，避免阻塞正常读取
      }
    }
  }

  return {
    cartexDir: absCartex,
    repoRoot,
    systemName,
    systemSummary,
    rulesCount,
    principlesCount,
    nodes,
    edges,
    proposals,
  };
}

/** 计算当前意图图中未对齐依赖的数量（按 ADR-0013 契约指纹规则）。 */
export function countMisalignedEdges(snapshot: CartexHookSnapshot): number {
  let count = 0;
  for (const edge of snapshot.edges) {
    if (edge.kind !== "depends" && edge.kind !== "accesses") continue;
    const provider = snapshot.nodes.get(edge.to);
    if (!provider) continue;
    let misaligned = false;
    for (const ifaceId of edge.uses) {
      const recorded = edge.aligned[ifaceId];
      if (recorded === undefined) continue;
      const iface = provider.interfaces.find((i) => i.id === ifaceId);
      if (!iface) continue;
      const currentFp = computeInterfaceFingerprint(snapshot.cartexDir, iface);
      if (recorded !== currentFp) {
        misaligned = true;
        break;
      }
    }
    if (misaligned) count++;
  }
  return count;
}

function computeInterfaceFingerprint(cartexDir: string, iface: HookInterfaceSummary): string {
  if (iface.contract) {
    const full = join(cartexDir, iface.contract);
    if (existsSync(full) && statSync(full).isFile()) {
      return sha256Short(readFileSync(full, "utf8"));
    }
  }
  return sha256Short(iface.summary);
}

/** 找出所有存在 pending（locked 区）待审提议的 locked/verified/stale 模块及其关联提议 ID。 */
export function findPendingLockedProposalTargets(
  snapshot: CartexHookSnapshot,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const addTarget = (nodeId: string | undefined, proposalId: string) => {
    if (!nodeId) return;
    const node = snapshot.nodes.get(nodeId);
    if (!node || node.kind !== "module") return;
    if (node.maturity !== "locked" && node.maturity !== "verified" && node.maturity !== "stale") return;
    const list = result.get(nodeId) ?? [];
    if (!list.includes(proposalId)) list.push(proposalId);
    result.set(nodeId, list);
  };

  for (const proposal of snapshot.proposals) {
    if (proposal.status !== "pending" || proposal.zone !== "locked") continue;
    for (const op of proposal.ops) {
      switch (op.op) {
        case "update_node":
        case "delete_node":
          addTarget(op.id, proposal.id);
          break;
        case "create_node":
          addTarget(op.node?.id, proposal.id);
          break;
        case "create_edge": {
          addTarget(op.edge?.from, proposal.id);
          addTarget(op.edge?.to, proposal.id);
          if (typeof op.edge?.id === "string") {
            const parts = op.edge.id.split("--");
            if (parts.length === 3) {
              addTarget(parts[0], proposal.id);
              addTarget(parts[2], proposal.id);
            }
          }
          break;
        }
        case "update_edge":
        case "delete_edge": {
          if (typeof op.id === "string") {
            const parts = op.id.split("--");
            if (parts.length === 3) {
              addTarget(parts[0], proposal.id);
              addTarget(parts[2], proposal.id);
            }
          }
          break;
        }
        case "write_contract": {
          if (typeof op.path === "string" && op.path.startsWith("contracts/")) {
            const seg = op.path.slice("contracts/".length).split("/")[0];
            addTarget(seg, proposal.id);
          }
          break;
        }
      }
    }
  }
  return result;
}

/** 找出认领目标文件的所有模块节点（按节点 paths glob 匹配，与 probes 保持一致）。 */
export function matchOwnedModules(
  repoRoot: string,
  targetAbsPath: string,
  nodes: Iterable<HookNodeSummary>,
): HookNodeSummary[] {
  const rel = relative(resolve(repoRoot), resolve(targetAbsPath)).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return [];
  const matched: HookNodeSummary[] = [];
  for (const node of nodes) {
    if (node.kind !== "module" || node.paths.length === 0) continue;
    if (node.paths.some((pattern) => picomatch(pattern, { dot: true })(rel))) {
      matched.push(node);
    }
  }
  return matched;
}
