// 轻量 .cartex/ 状态读取器（仅用 node:* + yaml + picomatch，不依赖 @cartex/core，严格遵守架构边界）。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import type {
  CartexHookSnapshot,
  HookEdgeSummary,
  HookInterfaceSummary,
  HookNodeSummary,
  HookProposalOp,
  HookProposalSummary,
  PendingLockedGate,
  PendingLockedTarget,
} from "../spi.ts";

export interface CartexLocation {
  cartexDir: string;
  repoRoot: string;
}

/** 对路径的最近已存在祖先执行 realpathSync，防止符号链接绕过目录边界检查。 */
export function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    if (existsSync(cur)) {
      try {
        const real = realpathSync(cur);
        return tail.length > 0 ? join(real, ...tail.reverse()) : real;
      } catch {
        return abs;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.push(basename(cur));
    cur = parent;
  }
}

function isValidCartexDir(dir: string): boolean {
  const sysPath = join(dir, "system.yaml");
  if (!existsSync(sysPath) || !statSync(sysPath).isFile()) return false;
  if (basename(dir) === ".cartex") return true;
  try {
    const head = readFileSync(sysPath, "utf8").slice(0, 512);
    return /^\s*schema\s*:\s*["']?cartex\/v0["']?\s*(?:#.*)?$/m.test(head);
  } catch {
    return false;
  }
}

/** 从给定的工作区路径向上查找 `.cartex/system.yaml`（绝不隐式读取 process.cwd()，遇到 `.git` 根边界即停止）。 */
export function findCartexDir(workspaceRoot?: string): CartexLocation | null {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) return null;
  const start = canonicalizePath(workspaceRoot);
  const startDir = existsSync(start) && statSync(start).isFile() ? dirname(start) : start;
  if (isValidCartexDir(startDir)) {
    return { cartexDir: startDir, repoRoot: dirname(startDir) };
  }
  for (let dir = startDir; ; dir = dirname(dir)) {
    const candidate = join(dir, ".cartex");
    if (isValidCartexDir(candidate)) {
      return { cartexDir: candidate, repoRoot: dir };
    }
    // 遇到独立 Git 仓库根边界即停止向上查找，防止子仓被祖先目录的 .cartex/ 劫持
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
  }
}

/** 为尚无 `.cartex/` 的合法工作区计算待记录的活跃位置（拒绝 `/` 与 `$HOME`，若位于 Git 子目录则向上对齐到 `.git` 根）。 */
export function resolveUninitializedWorkspace(workspaceRoot?: string): CartexLocation | null {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) return null;
  const canon = canonicalizePath(workspaceRoot);
  if (!existsSync(canon) || !statSync(canon).isDirectory()) return null;
  const home = canonicalizePath(homedir());
  if (dirname(canon) === canon || canon === home) return null;

  let repoRoot = canon;
  for (let dir = canon; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      if (dirname(dir) !== dir && dir !== home) repoRoot = dir;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir || parent === home) break;
  }
  return { repoRoot, cartexDir: join(repoRoot, ".cartex") };
}

/** 解析 Hook 与 MCP Server 共享的活跃工作区指针文件路径（优先 CARTEX_DATA_DIR / PLUGIN_DATA，其次在允许时回退 ~/.cache/cartex）。 */
export function resolveActiveWorkspaceFile(allowGlobalCache = true): string | null {
  const raw = process.env.CARTEX_DATA_DIR ?? process.env.PLUGIN_DATA;
  const dataDir =
    raw && raw.trim() && !raw.includes("${PLUGIN_DATA}")
      ? raw.trim()
      : !allowGlobalCache || process.env.VITEST
        ? null
        : join(homedir(), ".cache", "cartex");
  return dataDir ? join(dataDir, "active-workspace.json") : null;
}

export interface RecordWorkspaceOptions {
  /** 是否允许在未设置 CARTEX_DATA_DIR/PLUGIN_DATA 时写入 ~/.cache/cartex/active-workspace.json（Claude Code 默认 false）。 */
  allowGlobalCache?: boolean;
  /** 当新目标未初始化 .cartex/ 时，是否允许覆盖已初始化项目的指针（默认 false，防止后台非 Cartex 项目抢占画布）。 */
  allowOverwriteInitialized?: boolean;
}

/** 将工作区追加记录至同目录的 known-workspaces.json（上限 16 条），供画布启动兜底与一键切换。 */
function recordKnownWorkspace(activeFilePath: string, loc: CartexLocation): void {
  const knownFile = join(dirname(activeFilePath), "known-workspaces.json");
  try {
    let entries: { cartexDir: string; repoRoot: string; updatedAt: string }[] = [];
    if (existsSync(knownFile)) {
      const parsed = JSON.parse(readFileSync(knownFile, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        entries = parsed.filter(
          (e): e is { cartexDir: string; repoRoot: string; updatedAt: string } =>
            Boolean(e && typeof e === "object" && typeof (e as { repoRoot?: unknown }).repoRoot === "string"),
        );
      }
    }
    const now = new Date().toISOString();
    const filtered = entries.filter((e) => e.repoRoot !== loc.repoRoot);
    filtered.unshift({ cartexDir: loc.cartexDir, repoRoot: loc.repoRoot, updatedAt: now });
    mkdirSync(dirname(knownFile), { recursive: true });
    writeFileSync(knownFile, `${JSON.stringify(filtered.slice(0, 16), null, 2)}\n`, "utf8");
  } catch {
    // 忽略已知工作区缓存写入失败
  }
}

/** 将当前会话命中的工作区写入共享指针文件，供全局 MCP Server 自动发现并切换。 */
export function recordActiveWorkspace(loc: CartexLocation, options: RecordWorkspaceOptions = {}): void {
  const filePath = resolveActiveWorkspaceFile(options.allowGlobalCache ?? true);
  if (!filePath) return;
  try {
    recordKnownWorkspace(filePath, loc);
    const nextInitialized = existsSync(join(loc.cartexDir, "system.yaml"));
    if (existsSync(filePath)) {
      const prev = JSON.parse(readFileSync(filePath, "utf8")) as { cartexDir?: string; repoRoot?: string };
      if (prev.cartexDir === loc.cartexDir && prev.repoRoot === loc.repoRoot) return;
      if (!nextInitialized && !options.allowOverwriteInitialized && typeof prev.cartexDir === "string") {
        if (existsSync(join(prev.cartexDir, "system.yaml"))) {
          return;
        }
      }
    }
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `${JSON.stringify({ cartexDir: loc.cartexDir, repoRoot: loc.repoRoot, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // 写入指针文件失败不影响 Hook 主逻辑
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

/** 与 @cartex/core/src/alignment.ts 完全一致的契约指纹计算（标准化换行 + trim + sha256 前 12 位）。 */
export function fingerprintOf(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 12);
}

/** 与 @cartex/core/src/alignment.ts 完全一致的契约文件路径安全校验：优先 .cartex/contracts/...，未命中回退 repoRoot 下安全相对路径。 */
function safeContractFile(cartexDir: string, repoRoot: string, contractPath: string): string | null {
  if (!contractPath || isAbsolute(contractPath)) return null;
  const norm = normalize(contractPath).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || norm === "." || norm.split("/").includes("..")) return null;
  if (norm.startsWith("contracts/")) {
    const cartexAbs = resolve(cartexDir);
    const full = resolve(cartexAbs, norm);
    const rel = relative(cartexAbs, full).replace(/\\/g, "/");
    if (rel.startsWith("contracts/") && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(full) && statSync(full).isFile()) {
      return full;
    }
  }
  const repoAbs = resolve(repoRoot);
  const full = resolve(repoAbs, norm);
  const rel = relative(repoAbs, full).replace(/\\/g, "/");
  if (rel && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(full) && statSync(full).isFile()) {
    return full;
  }
  return null;
}

function computeInterfaceFingerprint(cartexDir: string, repoRoot: string, iface: HookInterfaceSummary): string {
  let basis = `summary:${iface.summary}`;
  if (iface.contract) {
    const file = safeContractFile(cartexDir, repoRoot, iface.contract);
    basis = file ? `contract:${readFileSync(file, "utf8")}` : `missing:${iface.contract}`;
  }
  return fingerprintOf(basis);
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
  const absCartex = canonicalizePath(cartexDir);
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
        // 忽略损坏的单个提议 JSON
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

/** 计算当前意图图中未对齐依赖的数量（与 @cartex/core/src/alignment.ts 100% 一致）。 */
export function countMisalignedEdges(snapshot: CartexHookSnapshot): number {
  let count = 0;
  for (const edge of snapshot.edges) {
    if (edge.kind !== "depends" && edge.kind !== "accesses") continue;
    const provider = snapshot.nodes.get(edge.to);
    const used =
      edge.uses.length > 0
        ? edge.uses
        : provider && provider.kind !== "spike"
          ? provider.interfaces.map((i) => i.id)
          : [];
    let misaligned = false;
    for (const ifaceId of used) {
      const recorded = edge.aligned[ifaceId];
      if (recorded === undefined) continue;
      const iface = provider && provider.kind !== "spike"
        ? provider.interfaces.find((i) => i.id === ifaceId)
        : undefined;
      const currentFp = iface ? computeInterfaceFingerprint(snapshot.cartexDir, snapshot.repoRoot, iface) : undefined;
      if (recorded !== currentFp) {
        misaligned = true;
        break;
      }
    }
    if (misaligned) count++;
  }
  return count;
}

/**
 * 构建待审 locked 区提议的阻塞门禁集合（严格对齐 packages/mcp/src/proposals.ts 的 classifyProposalZone）：
 * - 覆盖 locked/verified/stale 模块及存在 locked 区提议的 draft/新建模块（如改 interfaces/verify_cmd/L2 契约）；
 * - 覆盖 update_system（修改全局规则）；
 * - write_contract 反查引用该契约路径的所有节点；update_node 合并拟新增的 paths；
 * - 边变更仅阻塞使用方 edge.from（仅 informs 阻塞 edge.to），不误杀无关提供方。
 */
export function findPendingLockedProposalGate(snapshot: CartexHookSnapshot): PendingLockedGate {
  const byNode = new Map<string, PendingLockedTarget>();
  const systemProposalIds: string[] = [];

  const ensureTarget = (
    nodeId: string | undefined,
    proposalId: string,
    extraPaths: readonly string[] = [],
  ) => {
    if (!nodeId) return;
    const existing = snapshot.nodes.get(nodeId);
    if (existing && existing.kind !== "module") return;
    let entry = byNode.get(nodeId);
    if (!entry) {
      entry = {
        nodeId,
        maturity: existing?.maturity ?? "draft",
        proposalIds: [],
        paths: [...(existing?.paths ?? [])],
      };
      byNode.set(nodeId, entry);
    }
    if (!entry.proposalIds.includes(proposalId)) {
      entry.proposalIds.push(proposalId);
    }
    for (const p of extraPaths) {
      if (typeof p === "string" && p.length > 0 && !entry.paths.includes(p)) {
        entry.paths.push(p);
      }
    }
  };

  for (const proposal of snapshot.proposals) {
    if (proposal.status !== "pending" || proposal.zone !== "locked") continue;
    for (const op of proposal.ops) {
      switch (op.op) {
        case "update_system": {
          if (!systemProposalIds.includes(proposal.id)) {
            systemProposalIds.push(proposal.id);
          }
          break;
        }
        case "create_node": {
          const newPaths = Array.isArray(op.node?.paths)
            ? op.node.paths.filter((p): p is string => typeof p === "string")
            : [];
          ensureTarget(op.node?.id, proposal.id, newPaths);
          break;
        }
        case "update_node": {
          const patchPaths = Array.isArray(op.patch?.paths)
            ? op.patch.paths.filter((p): p is string => typeof p === "string")
            : [];
          ensureTarget(op.id, proposal.id, patchPaths);
          break;
        }
        case "delete_node": {
          ensureTarget(op.id, proposal.id);
          break;
        }
        case "create_edge": {
          const parts = typeof op.edge?.id === "string" ? op.edge.id.split("--") : [];
          const from = op.edge?.from ?? (parts.length === 3 ? parts[0] : undefined);
          const kind = op.edge?.kind ?? (parts.length === 3 ? parts[1] : undefined);
          const to = op.edge?.to ?? (parts.length === 3 ? parts[2] : undefined);
          if (kind === "informs") {
            ensureTarget(to, proposal.id);
          } else {
            ensureTarget(from, proposal.id);
          }
          break;
        }
        case "update_edge":
        case "delete_edge": {
          if (typeof op.id === "string") {
            const parts = op.id.split("--");
            if (parts.length === 3) {
              const [from, kind, to] = parts;
              if (kind === "informs") {
                ensureTarget(to, proposal.id);
              } else {
                ensureTarget(from, proposal.id);
              }
            }
          }
          break;
        }
        case "write_contract": {
          if (typeof op.path === "string") {
            const normPath = normalize(op.path).replace(/\\/g, "/");
            let matchedAny = false;
            for (const node of snapshot.nodes.values()) {
              if (node.kind !== "module") continue;
              if (node.interfaces.some((i) => i.contract && normalize(i.contract).replace(/\\/g, "/") === normPath)) {
                ensureTarget(node.id, proposal.id);
                matchedAny = true;
              }
            }
            if (!matchedAny && normPath.startsWith("contracts/")) {
              const seg = normPath.slice("contracts/".length).split("/")[0];
              ensureTarget(seg, proposal.id);
            }
          }
          break;
        }
      }
    }
  }

  return {
    targets: [...byNode.values()],
    systemProposalIds,
  };
}

/** 向后兼容导出：返回存在待审 locked 提议的模块 ID → 提议 ID 列表映射。 */
export function findPendingLockedProposalTargets(
  snapshot: CartexHookSnapshot,
): Map<string, string[]> {
  const gate = findPendingLockedProposalGate(snapshot);
  const out = new Map<string, string[]>();
  for (const t of gate.targets) {
    out.set(t.nodeId, t.proposalIds);
  }
  return out;
}

/** 找出认领目标文件的所有模块节点（按节点 paths glob 匹配，与 probes 保持一致）。 */
export function matchOwnedModules(
  repoRoot: string,
  targetAbsPath: string,
  nodes: Iterable<HookNodeSummary>,
): HookNodeSummary[] {
  const rel = relative(canonicalizePath(repoRoot), canonicalizePath(targetAbsPath)).replace(/\\/g, "/");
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

/** 判断相对路径是否命中一组 glob 模式。 */
export function matchesAnyPathPattern(relPath: string, patterns: readonly string[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((pattern) => picomatch(pattern, { dot: true })(norm));
}
