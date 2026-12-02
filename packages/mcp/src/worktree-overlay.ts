// 项目级多 Worktree 并发叠加层与冲突雷达引擎（只读、零锁、单飞+TTL缓存、Hub沙箱裁剪与父子祖先去重）。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  impact,
  normalizeContractRelPath,
  type IntentGraph,
  type NodeId,
  type ProjectWorktreeOverlayResult,
  type WorktreeActivityItem,
  type WorktreeConflictItem,
  type WorktreeContractTouch,
} from "@cartex/core";
import { claimFiles } from "@cartex/probes";
import { isCartexDir, readGitWorkspaceMeta, safeRealpathStr, type CartexRuntime } from "./state.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 3000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_WORKTREES = 24;
const MAX_CHANGED_FILES_PER_WORKTREE = 500;
const SCAN_CONCURRENCY = 4;
const CACHE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 16;

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const ZERO_SHA_PATTERN = /^0{40}$/;

export interface WorktreeOverlayOptions {
  force?: boolean;
}

export interface ParsedWorktreeEntry {
  path: string;
  headSha?: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
}

interface DiscoveredWorktree {
  repoRoot: string;
  canonRoot: string;
  name: string;
  headSha?: string;
  branch?: string;
  isMainRepo: boolean;
  initialized: boolean;
  lastModifiedMs?: number;
}

interface ScannedWorktree extends DiscoveredWorktree {
  committedFiles: string[];
  dirtyFiles: string[];
  allFiles: string[];
  changedFiles: string[];
  touchedNodes: NodeId[];
  touchedContracts: WorktreeContractTouch[];
  dirtyCount: number;
  aheadCount: number;
}

interface CacheEntry {
  at: number;
  result: ProjectWorktreeOverlayResult;
}

const overlayCache = new Map<string, CacheEntry>();
const inFlightScans = new Map<string, Promise<ProjectWorktreeOverlayResult>>();

/** 清空多 Worktree 叠加层内存缓存（供测试或调试使用）。 */
export function clearWorktreeOverlayCache(): void {
  overlayCache.clear();
}

export function isValidGitSha(sha: string | undefined): sha is string {
  return Boolean(sha && FULL_SHA_PATTERN.test(sha) && !ZERO_SHA_PATTERN.test(sha));
}

function normalizeRepoRelPath(raw: string): string {
  const posix = raw.replace(/\\/g, "/").trim();
  if (!posix) return "";
  let stripped = posix;
  while (stripped.startsWith("./")) stripped = stripped.slice(2);
  while (stripped.startsWith("/")) stripped = stripped.slice(1);
  while (stripped.endsWith("/")) stripped = stripped.slice(0, -1);
  if (!stripped || stripped === "." || stripped === ".." || stripped.startsWith("../")) return "";
  return stripped;
}

/** 解析 `git worktree list --porcelain` 输出，保留 bare / prunable / detached 等状态标记。 */
export function parseWorktreeListPorcelain(raw: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  let current: ParsedWorktreeEntry | null = null;

  const flush = () => {
    if (!current || !current.path) return;
    if (!current.branch && current.detached && current.headSha) {
      current.branch = `@${current.headSha.slice(0, 7)}`;
    }
    entries.push(current);
    current = null;
  };

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: line.slice("worktree ".length).trim(),
        detached: false,
        bare: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) {
      const sha = line.slice("HEAD ".length).trim().toLowerCase();
      if (isValidGitSha(sha)) {
        current.headSha = sha;
      }
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  flush();
  return entries;
}

/** 解析 `-z` NUL 分隔的相对路径列表（去重并归一化为 POSIX 相对路径）。 */
export function parseNullSeparatedPaths(raw: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of raw.split("\0")) {
    const rel = normalizeRepoRelPath(token);
    if (rel && !seen.has(rel)) {
      seen.add(rel);
      out.push(rel);
    }
  }
  return out;
}

/**
 * 使用严格 NUL 游标状态机解析 `git status --porcelain=v1 -z -uall`：
 * - 普通条目格式：`XY path\0`
 * - 重命名/复制条目（X 或 Y 为 `R`/`C`）格式：`XY dest_path\0src_path\0`，连续消费两个 token 防止游标失步。
 */
export function parseStatusPorcelainZ(raw: string): { files: string[]; dirtyCount: number } {
  if (!raw) return { files: [], dirtyCount: 0 };
  const tokens = raw.split("\0");
  const files: string[] = [];
  const seen = new Set<string>();
  let dirtyCount = 0;

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    i++;
    if (token.length < 4) continue;
    const x = token[0]!;
    const y = token[1]!;
    if (token[2] !== " ") continue;
    if (x === "!" && y === "!") continue;

    dirtyCount++;
    const destPath = normalizeRepoRelPath(token.slice(3));
    if (destPath && !seen.has(destPath)) {
      seen.add(destPath);
      files.push(destPath);
    }

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const srcToken = i < tokens.length ? tokens[i]! : "";
      i++;
      const srcPath = normalizeRepoRelPath(srcToken);
      if (srcPath && !seen.has(srcPath)) {
        seen.add(srcPath);
        files.push(srcPath);
      }
    }
  }

  return { files, dirtyCount };
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function expandSimpleBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close === -1) return [pattern];
  const prefix = pattern.slice(0, open);
  const body = pattern.slice(open + 1, close);
  const suffix = pattern.slice(close + 1);
  const parts = body.split(",");
  if (parts.length <= 1) return [pattern];
  const expanded: string[] = [];
  for (const part of parts) {
    for (const tail of expandSimpleBraces(suffix)) {
      expanded.push(`${prefix}${part}${tail}`);
    }
  }
  return expanded;
}

function compileSingleGlob(pattern: string): RegExp {
  const norm = normalizeRepoRelPath(pattern);
  let regex = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i++;
      continue;
    }
    if (ch === "[") {
      const close = norm.indexOf("]", i + 1);
      if (close !== -1) {
        let cls = norm.slice(i + 1, close);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        regex += `[${cls}]`;
        i = close + 1;
        continue;
      }
    }
    regex += escapeRegexChar(ch);
    i++;
  }
  regex += "$";
  try {
    return new RegExp(regex);
  } catch {
    return new RegExp(`^${norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  }
}

const globCache = new Map<string, RegExp[]>();

/** 轻量 POSIX Glob 匹配器（支持 `**`、`*`、`?`、简单 `{a,b}` 与精确路径，零外部依赖）。 */
export function matchGlobPattern(filePath: string, pattern: string): boolean {
  const normFile = normalizeRepoRelPath(filePath);
  const normPat = normalizeRepoRelPath(pattern);
  if (!normFile || !normPat) return false;
  if (normFile === normPat) return true;

  let compiled = globCache.get(normPat);
  if (!compiled) {
    compiled = expandSimpleBraces(normPat).map(compileSingleGlob);
    if (globCache.size >= 512) globCache.clear();
    globCache.set(normPat, compiled);
  }
  return compiled.some((re) => re.test(normFile));
}

/** 将 `interfaces[].contract` 归一化为可能命中的仓内 POSIX 相对路径集合（兼容 `.cartex/contracts/` 与仓根相对路径）。 */
export function resolveContractRepoRelPaths(rawContract: string, cartexRelPrefix = ".cartex"): string[] {
  const norm = normalizeContractRelPath(rawContract);
  if (!norm) return [];
  const prefix = normalizeRepoRelPath(cartexRelPrefix) || ".cartex";
  const candidates = new Set<string>([norm]);
  if (norm.startsWith("contracts/")) {
    candidates.add(`${prefix}/${norm}`);
  } else if (!norm.startsWith(`${prefix}/`)) {
    candidates.add(`${prefix}/contracts/${norm}`);
    candidates.add(`${prefix}/${norm}`);
  }
  return [...candidates];
}

async function runGitReadOnly(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, "-c", "core.quotepath=false", ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout;
}

async function runGitExitCode(cwd: string, args: readonly string[]): Promise<number> {
  try {
    await execFileAsync("git", ["-C", cwd, "-c", "core.quotepath=false", ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return 0;
  } catch (err: unknown) {
    const code = (err as { code?: unknown } | null)?.code;
    return typeof code === "number" ? code : 2;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runWorker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function isWithinHubRoots(canonPath: string, canonHubRoots: readonly string[]): boolean {
  return canonHubRoots.some((hub) => canonPath === hub || canonPath.startsWith(`${hub}${sep}`));
}

function dedupeMergeFiles(a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of a) {
    if (f && !seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  }
  for (const f of b) {
    if (f && !seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  }
  return out;
}

function mapFilesToTouchedNodes(graph: IntentGraph, files: readonly string[]): {
  touchedNodes: NodeId[];
  filesByNode: Map<NodeId, Set<string>>;
} {
  if (files.length === 0) {
    return { touchedNodes: [], filesByNode: new Map() };
  }
  const claims = claimFiles(graph, files);
  const filesByNode = new Map<NodeId, Set<string>>();
  const addNodeFile = (nodeId: NodeId, file: string) => {
    let set = filesByNode.get(nodeId);
    if (!set) {
      set = new Set<string>();
      filesByNode.set(nodeId, set);
    }
    set.add(file);
  };

  for (const [file, nodeId] of claims.owner.entries()) {
    addNodeFile(nodeId, file);
  }
  for (const conflict of claims.conflicts) {
    for (const claimant of conflict.claimants) {
      addNodeFile(claimant, conflict.file);
    }
  }

  return {
    touchedNodes: [...filesByNode.keys()].sort(),
    filesByNode,
  };
}

function mapFilesToTouchedContracts(
  graph: IntentGraph,
  files: readonly string[],
  cartexRelPrefix: string,
): WorktreeContractTouch[] {
  if (files.length === 0) return [];
  const fileSet = new Set(files);
  const touches: WorktreeContractTouch[] = [];

  for (const node of graph.nodes.values()) {
    if (node.kind === "spike") continue;
    const matchedIfaces = new Set<string>();
    for (const iface of node.interfaces) {
      if (!iface.contract) continue;
      const candidates = resolveContractRepoRelPaths(iface.contract, cartexRelPrefix);
      if (candidates.some((c) => fileSet.has(c))) {
        matchedIfaces.add(iface.id);
      }
    }

    let touchedPublic = false;
    if (node.kind === "module" && node.public.length > 0) {
      for (const f of files) {
        if (node.public.some((pat) => matchGlobPattern(f, pat))) {
          touchedPublic = true;
          break;
        }
      }
    }

    if (matchedIfaces.size > 0 || touchedPublic) {
      touches.push({
        nodeId: node.id,
        interfaceIds: [...matchedIfaces].sort(),
        touchedPublic,
      });
    }
  }

  return touches.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
}

function selectBaselineWorktree(
  worktrees: readonly DiscoveredWorktree[],
  activeRepoRoot: string,
): DiscoveredWorktree {
  // 优先级：(1) 已初始化主仓 > (2) 已初始化当前仓 > (3) 最近活跃已初始化 worktree > (4) 主仓 / 当前仓
  const mainInitialized = worktrees.find((w) => w.isMainRepo && w.initialized);
  if (mainInitialized) return mainInitialized;

  const activeInitialized = worktrees.find((w) => w.repoRoot === activeRepoRoot && w.initialized);
  if (activeInitialized) return activeInitialized;

  const otherInitialized = worktrees
    .filter((w) => w.initialized)
    .sort((a, b) => (b.lastModifiedMs ?? 0) - (a.lastModifiedMs ?? 0) || a.name.localeCompare(b.name));
  if (otherInitialized[0]) return otherInitialized[0];

  const mainAny = worktrees.find((w) => w.isMainRepo);
  if (mainAny) return mainAny;

  const activeAny = worktrees.find((w) => w.repoRoot === activeRepoRoot);
  return activeAny ?? worktrees[0]!;
}

function sortAndCapWorktrees(
  worktrees: readonly DiscoveredWorktree[],
  baselineRepoRoot: string,
  activeRepoRoot: string,
): { items: DiscoveredWorktree[]; truncated: boolean } {
  const sorted = [...worktrees].sort((a, b) => {
    const aIsPrimary = a.repoRoot === baselineRepoRoot || a.isMainRepo;
    const bIsPrimary = b.repoRoot === baselineRepoRoot || b.isMainRepo;
    if (aIsPrimary !== bIsPrimary) return aIsPrimary ? -1 : 1;
    if (aIsPrimary && bIsPrimary) {
      const aIsBase = a.repoRoot === baselineRepoRoot;
      const bIsBase = b.repoRoot === baselineRepoRoot;
      if (aIsBase !== bIsBase) return aIsBase ? -1 : 1;
      if (a.isMainRepo !== b.isMainRepo) return a.isMainRepo ? -1 : 1;
    }
    const timeDiff = (b.lastModifiedMs ?? 0) - (a.lastModifiedMs ?? 0);
    if (timeDiff !== 0) return timeDiff;
    return a.name.localeCompare(b.name);
  });

  if (sorted.length <= MAX_WORKTREES) {
    return { items: sorted, truncated: false };
  }

  const capped = sorted.slice(0, MAX_WORKTREES);
  if (!capped.some((w) => w.repoRoot === activeRepoRoot)) {
    const active = sorted.find((w) => w.repoRoot === activeRepoRoot);
    if (active) {
      capped[MAX_WORKTREES - 1] = active;
    }
  }
  return { items: capped, truncated: true };
}

function toPublicActivityItem(wt: ScannedWorktree): WorktreeActivityItem {
  return {
    repoRoot: wt.repoRoot,
    name: wt.name,
    ...(wt.branch ? { branch: wt.branch } : {}),
    ...(wt.isMainRepo ? { isMainRepo: true } : {}),
    initialized: wt.initialized,
    ...(wt.headSha ? { headSha: wt.headSha } : {}),
    changedFiles: wt.changedFiles,
    touchedNodes: wt.touchedNodes,
    touchedContracts: wt.touchedContracts,
    dirtyCount: wt.dirtyCount,
    aheadCount: wt.aheadCount,
    ...(wt.lastModifiedMs !== undefined ? { lastModifiedMs: wt.lastModifiedMs } : {}),
  };
}

interface PairwiseResolution {
  sameHead: boolean;
  filesA: string[];
  filesB: string[];
}

async function computeConflicts(
  graph: IntentGraph,
  worktrees: readonly ScannedWorktree[],
  gitCwd: string,
  cartexRelPrefix: string,
): Promise<WorktreeConflictItem[]> {
  if (worktrees.length < 2) return [];

  const ancestorCache = new Map<string, boolean>();
  const exclusiveDiffCache = new Map<string, string[]>();

  const isStrictAncestor = async (ancSha: string, descSha: string): Promise<boolean> => {
    if (!isValidGitSha(ancSha) || !isValidGitSha(descSha) || ancSha === descSha) return false;
    const key = `${ancSha}->${descSha}`;
    const cached = ancestorCache.get(key);
    if (cached !== undefined) return cached;
    const code = await runGitExitCode(gitCwd, ["merge-base", "--is-ancestor", ancSha, descSha]);
    const result = code === 0;
    ancestorCache.set(key, result);
    return result;
  };

  const getExclusiveCommittedFiles = async (wt: ScannedWorktree, ancSha: string): Promise<string[]> => {
    const key = `${wt.repoRoot}::${ancSha}`;
    const cached = exclusiveDiffCache.get(key);
    if (cached) return cached;
    try {
      const out = await runGitReadOnly(wt.repoRoot, ["diff", "--name-only", "-z", `${ancSha}..HEAD`, "--"]);
      const parsed = parseNullSeparatedPaths(out);
      exclusiveDiffCache.set(key, parsed);
      return parsed;
    } catch {
      exclusiveDiffCache.set(key, []);
      return [];
    }
  };

  const resolvePairFiles = async (a: ScannedWorktree, b: ScannedWorktree): Promise<PairwiseResolution> => {
    if (isValidGitSha(a.headSha) && isValidGitSha(b.headSha)) {
      if (a.headSha === b.headSha) {
        return { sameHead: true, filesA: a.allFiles, filesB: b.allFiles };
      }
      if (await isStrictAncestor(a.headSha, b.headSha)) {
        const bExclCommitted = await getExclusiveCommittedFiles(b, a.headSha);
        return {
          sameHead: false,
          filesA: a.allFiles,
          filesB: dedupeMergeFiles(bExclCommitted, b.dirtyFiles),
        };
      }
      if (await isStrictAncestor(b.headSha, a.headSha)) {
        const aExclCommitted = await getExclusiveCommittedFiles(a, b.headSha);
        return {
          sameHead: false,
          filesA: dedupeMergeFiles(aExclCommitted, a.dirtyFiles),
          filesB: b.allFiles,
        };
      }
    }
    return { sameHead: false, filesA: a.allFiles, filesB: b.allFiles };
  };

  // 缓存每个 worktree 全量 / dirty 集合的节点与契约映射，避免重复计算
  const fullNodeMapByRoot = new Map<string, Map<NodeId, Set<string>>>();
  const dirtyNodeMapByRoot = new Map<string, Map<NodeId, Set<string>>>();
  const dirtyContractsByRoot = new Map<string, WorktreeContractTouch[]>();

  for (const wt of worktrees) {
    fullNodeMapByRoot.set(wt.repoRoot, mapFilesToTouchedNodes(graph, wt.allFiles).filesByNode);
    dirtyNodeMapByRoot.set(wt.repoRoot, mapFilesToTouchedNodes(graph, wt.dirtyFiles).filesByNode);
    dirtyContractsByRoot.set(wt.repoRoot, mapFilesToTouchedContracts(graph, wt.dirtyFiles, cartexRelPrefix));
  }

  const wtIndexByRoot = new Map<string, number>(worktrees.map((w, idx) => [w.repoRoot, idx]));
  const wtNameByRoot = new Map<string, string>(worktrees.map((w) => [w.repoRoot, w.name]));

  // 1. 按模块聚合 same-module 冲突（基于去重后的两两冲突对）
  const sameModuleAgg = new Map<
    NodeId,
    { worktrees: Set<string>; overlappingFiles: Set<string> }
  >();

  const recordSameModule = (nodeId: NodeId, rootA: string, rootB: string, overlapFiles: readonly string[]) => {
    let agg = sameModuleAgg.get(nodeId);
    if (!agg) {
      agg = { worktrees: new Set<string>(), overlappingFiles: new Set<string>() };
      sameModuleAgg.set(nodeId, agg);
    }
    agg.worktrees.add(rootA);
    agg.worktrees.add(rootB);
    for (const f of overlapFiles) agg.overlappingFiles.add(f);
  };

  const compareNodeMaps = (
    rootA: string,
    mapA: Map<NodeId, Set<string>>,
    rootB: string,
    mapB: Map<NodeId, Set<string>>,
  ) => {
    for (const [nodeId, filesA] of mapA.entries()) {
      const filesB = mapB.get(nodeId);
      if (!filesB) continue;
      const overlap: string[] = [];
      for (const f of filesA) {
        if (filesB.has(f)) overlap.push(f);
      }
      recordSameModule(nodeId, rootA, rootB, overlap);
    }
  };

  // 2. contract-impact 冲突收集（去重）
  const impactCache = new Map<string, NodeId[]>();
  const getDirectAffectedConsumers = (providerId: NodeId, ifaceId?: string): NodeId[] => {
    const key = ifaceId ? `${providerId}#${ifaceId}` : providerId;
    const cached = impactCache.get(key);
    if (cached) return cached;
    try {
      const res = ifaceId
        ? impact(graph, { node: providerId, interface: ifaceId })
        : impact(graph, providerId);
      const nodes = res.direct.map((entry) => entry.node).filter((id) => id !== providerId);
      impactCache.set(key, nodes);
      return nodes;
    } catch {
      impactCache.set(key, []);
      return [];
    }
  };

  const contractConflicts = new Map<string, WorktreeConflictItem>();
  const evaluateContractDirection = (
    providerWt: ScannedWorktree,
    providerTouches: readonly WorktreeContractTouch[],
    consumerWt: ScannedWorktree,
    consumerNodeSet: ReadonlySet<NodeId>,
  ) => {
    if (providerTouches.length === 0 || consumerNodeSet.size === 0) return;
    for (const touch of providerTouches) {
      if (touch.interfaceIds.length > 0) {
        for (const ifaceId of touch.interfaceIds) {
          const affected = getDirectAffectedConsumers(touch.nodeId, ifaceId);
          for (const consumerNodeId of affected) {
            if (!consumerNodeSet.has(consumerNodeId)) continue;
            const dedupeKey = `contract-impact::${consumerNodeId}::${touch.nodeId}::${ifaceId}::${providerWt.repoRoot}|${consumerWt.repoRoot}`;
            if (contractConflicts.has(dedupeKey)) continue;
            contractConflicts.set(dedupeKey, {
              kind: "contract-impact",
              severity: "warning",
              nodeId: consumerNodeId,
              providerNodeId: touch.nodeId,
              interfaceId: ifaceId,
              worktrees: [providerWt.repoRoot, consumerWt.repoRoot],
              message: `${providerWt.name} 修改了 ${touch.nodeId}#${ifaceId} 契约，可能波及 ${consumerWt.name} 正在修改的下游模块 ${consumerNodeId}`,
            });
          }
        }
      } else if (touch.touchedPublic) {
        const affected = getDirectAffectedConsumers(touch.nodeId);
        for (const consumerNodeId of affected) {
          if (!consumerNodeSet.has(consumerNodeId)) continue;
          const dedupeKey = `contract-impact::${consumerNodeId}::${touch.nodeId}::::${providerWt.repoRoot}|${consumerWt.repoRoot}`;
          if (contractConflicts.has(dedupeKey)) continue;
          contractConflicts.set(dedupeKey, {
            kind: "contract-impact",
            severity: "warning",
            nodeId: consumerNodeId,
            providerNodeId: touch.nodeId,
            worktrees: [providerWt.repoRoot, consumerWt.repoRoot],
            message: `${providerWt.name} 修改了 ${touch.nodeId} 公开入口，可能波及 ${consumerWt.name} 正在修改的下游模块 ${consumerNodeId}`,
          });
        }
      }
    }
  };

  for (let i = 0; i < worktrees.length; i++) {
    const a = worktrees[i]!;
    for (let j = i + 1; j < worktrees.length; j++) {
      const b = worktrees[j]!;
      const resolved = await resolvePairFiles(a, b);

      if (resolved.sameHead) {
        // 相同 HEAD 时 committed 历史完全一致，仅比较双方各自工作区的未提交脏改动，避免干净同源 worktree 误报冲突
        const aDirtyMap = dirtyNodeMapByRoot.get(a.repoRoot)!;
        const bDirtyMap = dirtyNodeMapByRoot.get(b.repoRoot)!;
        const aDirtyContracts = dirtyContractsByRoot.get(a.repoRoot)!;
        const bDirtyContracts = dirtyContractsByRoot.get(b.repoRoot)!;

        if (aDirtyMap.size > 0 && bDirtyMap.size > 0) {
          compareNodeMaps(a.repoRoot, aDirtyMap, b.repoRoot, bDirtyMap);
        }
        if (aDirtyContracts.length > 0 && bDirtyMap.size > 0) {
          evaluateContractDirection(a, aDirtyContracts, b, new Set(bDirtyMap.keys()));
        }
        if (bDirtyContracts.length > 0 && aDirtyMap.size > 0) {
          evaluateContractDirection(b, bDirtyContracts, a, new Set(aDirtyMap.keys()));
        }
        continue;
      }

      const mapA =
        resolved.filesA === a.allFiles
          ? fullNodeMapByRoot.get(a.repoRoot)!
          : mapFilesToTouchedNodes(graph, resolved.filesA).filesByNode;
      const mapB =
        resolved.filesB === b.allFiles
          ? fullNodeMapByRoot.get(b.repoRoot)!
          : mapFilesToTouchedNodes(graph, resolved.filesB).filesByNode;

      compareNodeMaps(a.repoRoot, mapA, b.repoRoot, mapB);

      const touchesA =
        resolved.filesA === a.allFiles
          ? a.touchedContracts
          : mapFilesToTouchedContracts(graph, resolved.filesA, cartexRelPrefix);
      const touchesB =
        resolved.filesB === b.allFiles
          ? b.touchedContracts
          : mapFilesToTouchedContracts(graph, resolved.filesB, cartexRelPrefix);

      evaluateContractDirection(a, touchesA, b, new Set(mapB.keys()));
      evaluateContractDirection(b, touchesB, a, new Set(mapA.keys()));
    }
  }

  const conflicts: WorktreeConflictItem[] = [];

  for (const [nodeId, agg] of sameModuleAgg.entries()) {
    const wtList = [...agg.worktrees].sort((x, y) => (wtIndexByRoot.get(x) ?? 0) - (wtIndexByRoot.get(y) ?? 0));
    if (wtList.length < 2) continue;
    const overlap = [...agg.overlappingFiles].sort();
    const severity: WorktreeConflictItem["severity"] = overlap.length > 0 ? "error" : "warning";
    const wtNames = wtList.map((r) => wtNameByRoot.get(r) ?? basename(r)).join(" / ");
    const message =
      overlap.length > 0
        ? `模块 ${nodeId} 在 ${wtNames} 中存在同文件并发修改（${overlap.slice(0, 3).join("、")}${overlap.length > 3 ? ` 等 ${overlap.length} 个` : ""}）`
        : `模块 ${nodeId} 在 ${wtNames} 中被并发修改（涉及不同文件）`;
    conflicts.push({
      kind: "same-module",
      severity,
      nodeId,
      worktrees: wtList,
      ...(overlap.length > 0 ? { overlappingFiles: overlap } : {}),
      message,
    });
  }

  for (const item of contractConflicts.values()) {
    conflicts.push(item);
  }

  const severityRank = (s: WorktreeConflictItem["severity"]): number => (s === "error" ? 0 : 1);
  return conflicts.sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      a.nodeId.localeCompare(b.nodeId) ||
      a.kind.localeCompare(b.kind) ||
      (a.providerNodeId ?? "").localeCompare(b.providerNodeId ?? "") ||
      (a.interfaceId ?? "").localeCompare(b.interfaceId ?? "") ||
      a.worktrees.join("\0").localeCompare(b.worktrees.join("\0")),
  );
}

async function scanProjectWorktreeOverlay(runtime: CartexRuntime): Promise<ProjectWorktreeOverlayResult> {
  const activeRepoRoot = runtime.repoRoot;
  const canonActive = safeRealpathStr(activeRepoRoot);
  const activeInitialized = runtime.isInitialized();
  const activeMeta = readGitWorkspaceMeta(activeRepoRoot);
  const scannedAt = new Date().toISOString();

  // 1. Git Worktree 发现（全只读零锁）
  let porcelainRaw: string;
  try {
    porcelainRaw = await runGitReadOnly(activeRepoRoot, ["worktree", "list", "--porcelain"]);
  } catch {
    return {
      projectKey: activeMeta.commonDir ?? canonActive,
      projectName: basename(activeRepoRoot) || activeRepoRoot,
      baselineRepoRoot: activeRepoRoot,
      ...(activeMeta.branch ? { baselineBranch: activeMeta.branch } : {}),
      baselineInitialized: activeInitialized,
      activeRepoRoot,
      worktrees: [],
      conflicts: [],
      scannedAt,
    };
  }

  const parsedEntries = parseWorktreeListPorcelain(porcelainRaw);
  const hubRoots = runtime.getHubRoots();
  const canonHubRoots = hubRoots.map((hr) => safeRealpathStr(hr));

  // 2. 过滤 bare/prunable/不存在路径 + Hub 沙箱裁剪 + realpath 去重
  const discovered: DiscoveredWorktree[] = [];
  const seenCanon = new Set<string>();

  for (const entry of parsedEntries) {
    if (entry.bare || entry.prunable) continue;
    const resolvedPath = resolve(entry.path);
    if (!existsSync(resolvedPath)) continue;
    const canonPath = safeRealpathStr(resolvedPath);
    if (seenCanon.has(canonPath)) continue;

    const isActive = canonPath === canonActive;
    if (canonHubRoots.length > 0 && !isActive && !isWithinHubRoots(canonPath, canonHubRoots)) {
      continue;
    }

    seenCanon.add(canonPath);
    const repoRoot = isActive ? activeRepoRoot : resolvedPath;
    const meta = isActive ? activeMeta : readGitWorkspaceMeta(repoRoot);
    const initialized = isActive ? activeInitialized : isCartexDir(join(repoRoot, ".cartex"));
    const branch = entry.branch ?? meta.branch;

    discovered.push({
      repoRoot,
      canonRoot: canonPath,
      name: basename(repoRoot) || repoRoot,
      ...(entry.headSha ? { headSha: entry.headSha } : {}),
      ...(branch ? { branch } : {}),
      isMainRepo: !meta.isWorktree,
      initialized,
      ...(meta.lastModifiedMs !== undefined ? { lastModifiedMs: meta.lastModifiedMs } : {}),
    });
  }

  if (discovered.length === 0) {
    return {
      projectKey: activeMeta.commonDir ?? canonActive,
      projectName: basename(activeRepoRoot) || activeRepoRoot,
      baselineRepoRoot: activeRepoRoot,
      ...(activeMeta.branch ? { baselineBranch: activeMeta.branch } : {}),
      baselineInitialized: activeInitialized,
      activeRepoRoot,
      worktrees: [],
      conflicts: [],
      scannedAt,
    };
  }

  const baseline = selectBaselineWorktree(discovered, activeRepoRoot);
  const mainEntry = discovered.find((w) => w.isMainRepo);
  const projectKey = activeMeta.commonDir ?? baseline.canonRoot;
  const projectName = mainEntry?.name ?? baseline.name;

  // 3. 单 Worktree 短路：不额外派生 git diff / git status 子进程
  if (discovered.length <= 1) {
    const only = discovered[0]!;
    return {
      projectKey,
      projectName,
      baselineRepoRoot: baseline.repoRoot,
      ...(baseline.branch ? { baselineBranch: baseline.branch } : {}),
      baselineInitialized: baseline.initialized,
      activeRepoRoot,
      worktrees: [
        {
          repoRoot: only.repoRoot,
          name: only.name,
          ...(only.branch ? { branch: only.branch } : {}),
          ...(only.isMainRepo ? { isMainRepo: true } : {}),
          initialized: only.initialized,
          ...(only.headSha ? { headSha: only.headSha } : {}),
          changedFiles: [],
          touchedNodes: [],
          touchedContracts: [],
          dirtyCount: 0,
          aheadCount: 0,
          ...(only.lastModifiedMs !== undefined ? { lastModifiedMs: only.lastModifiedMs } : {}),
        },
      ],
      conflicts: [],
      scannedAt,
    };
  }

  // 4. 排序并截断至最多 24 个 Worktree
  const { items: selectedWorktrees, truncated } = sortAndCapWorktrees(
    discovered,
    baseline.repoRoot,
    activeRepoRoot,
  );

  // 5. 单一真相源：仅使用当前绑定 runtime 的已加载意图图（若未初始化则保持模块/契约映射为空）
  let graph: IntentGraph | null = null;
  if (activeInitialized) {
    try {
      graph = runtime.store.read().graph;
    } catch {
      graph = null;
    }
  }
  const rawCartexRel = relative(canonActive, safeRealpathStr(runtime.cartexDir)).replace(/\\/g, "/");
  const cartexRelPrefix =
    rawCartexRel && rawCartexRel !== "." && !rawCartexRel.startsWith("..") ? rawCartexRel : ".cartex";

  const baselineHeadSha = isValidGitSha(baseline.headSha) ? baseline.headSha : undefined;

  // 6. 限流并发=4 采集每个 Worktree 的零锁轻量 diff 与工作区 status
  const scannedWorktrees = await mapWithConcurrency(
    selectedWorktrees,
    SCAN_CONCURRENCY,
    async (wt): Promise<ScannedWorktree> => {
      let committedFiles: string[] = [];
      let aheadCount = 0;

      if (baselineHeadSha && isValidGitSha(wt.headSha) && wt.headSha !== baselineHeadSha) {
        try {
          const diffRaw = await runGitReadOnly(wt.repoRoot, [
            "diff",
            "--name-only",
            "-z",
            `${baselineHeadSha}...HEAD`,
            "--",
          ]);
          committedFiles = parseNullSeparatedPaths(diffRaw);
        } catch {
          committedFiles = [];
        }
        try {
          const countRaw = await runGitReadOnly(wt.repoRoot, [
            "rev-list",
            "--count",
            `${baselineHeadSha}..HEAD`,
          ]);
          const parsedCount = Number.parseInt(countRaw.trim(), 10);
          aheadCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0;
        } catch {
          aheadCount = 0;
        }
      }

      let dirtyFiles: string[] = [];
      let dirtyCount = 0;
      try {
        const statusRaw = await runGitReadOnly(wt.repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]);
        const parsedStatus = parseStatusPorcelainZ(statusRaw);
        dirtyFiles = parsedStatus.files;
        dirtyCount = parsedStatus.dirtyCount;
      } catch {
        dirtyFiles = [];
        dirtyCount = 0;
      }

      const allFiles = dedupeMergeFiles(committedFiles, dirtyFiles);
      const changedFiles =
        allFiles.length > MAX_CHANGED_FILES_PER_WORKTREE
          ? allFiles.slice(0, MAX_CHANGED_FILES_PER_WORKTREE)
          : allFiles;

      const touchedNodes = graph ? mapFilesToTouchedNodes(graph, allFiles).touchedNodes : [];
      const touchedContracts = graph ? mapFilesToTouchedContracts(graph, allFiles, cartexRelPrefix) : [];

      return {
        ...wt,
        committedFiles,
        dirtyFiles,
        allFiles,
        changedFiles,
        touchedNodes,
        touchedContracts,
        dirtyCount,
        aheadCount,
      };
    },
  );

  // 7. 冲突雷达计算（含父子 Worktree 祖先提交去重与接口级契约波及）
  const conflicts = graph
    ? await computeConflicts(graph, scannedWorktrees, baseline.repoRoot, cartexRelPrefix)
    : [];

  return {
    projectKey,
    projectName,
    baselineRepoRoot: baseline.repoRoot,
    ...(baseline.branch ? { baselineBranch: baseline.branch } : {}),
    baselineInitialized: baseline.initialized,
    activeRepoRoot,
    worktrees: scannedWorktrees.map(toPublicActivityItem),
    conflicts,
    scannedAt,
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * 计算同项目多 Worktree 的只读并发叠加层与冲突雷达：
 * - 带 10s TTL 缓存与单飞去重（`force: true` 跳过缓存）；
 * - 全部 Git 子进程注入 `GIT_OPTIONAL_LOCKS=0` 与 `-c core.quotepath=false`，绝不争抢 `.git/index.lock`。
 */
export async function computeProjectWorktreeOverlay(
  runtime: CartexRuntime,
  options: WorktreeOverlayOptions = {},
): Promise<ProjectWorktreeOverlayResult> {
  const force = Boolean(options.force);
  const version = runtime.getVersion();
  const hubKey = runtime.getHubRoots().join("\0");
  const cacheKey = `${runtime.repoRoot}::${version}::${hubKey}`;

  if (!force) {
    const cached = overlayCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.result;
    }
    const existing = inFlightScans.get(cacheKey);
    if (existing) return existing;
  } else {
    overlayCache.delete(cacheKey);
    const existingForced = inFlightScans.get(`${cacheKey}::force`);
    if (existingForced) return existingForced;
  }

  const flightKey = force ? `${cacheKey}::force` : cacheKey;
  const task = scanProjectWorktreeOverlay(runtime)
    .then((result) => {
      if (overlayCache.size >= MAX_CACHE_ENTRIES && !overlayCache.has(cacheKey)) {
        const oldestKey = overlayCache.keys().next().value;
        if (oldestKey !== undefined) overlayCache.delete(oldestKey);
      }
      overlayCache.set(cacheKey, { at: Date.now(), result });
      return result;
    })
    .finally(() => {
      if (inFlightScans.get(flightKey) === task) {
        inFlightScans.delete(flightKey);
      }
    });

  inFlightScans.set(flightKey, task);
  return task;
}
