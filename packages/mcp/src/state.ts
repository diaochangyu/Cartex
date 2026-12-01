// MCP Server 运行时状态：定位 .cartex/、维护单调版本号、槽位级布局合并、纯只读画布投影与画布在场自动重扫。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CartexError,
  IntentStore,
  SCHEMA_VERSION,
  alignmentReport,
  normalizeContractRelPath,
  reconcile,
  resolveContractFile,
  validate,
  type AlignmentReport,
  type CanvasMode,
  type CanvasState,
  type CoverageMatrix,
  type FocusRequest,
  type IntentGraph,
  type LayoutData,
  type LayoutSaveScope,
  type Maturity,
  type MilestoneProgress,
  type NodeId,
  type Proposal,
  type RealityGraph,
  type ReconcileResult,
  type WorkspaceOption,
} from "@cartex/core";
import { listSourceFiles, scan, writeRealitySnapshot } from "@cartex/probes";
import { SnapshotLruCache, readGitHeadSha } from "./history.ts";
import { clearHistoryV2Caches, createHistoryV2Caches } from "./history-v2.ts";
import { PROPOSAL_ID_PATTERN } from "./types.ts";

const MATURITY_RANK: Record<Maturity, number> = {
  draft: 0,
  stale: 1,
  locked: 2,
  verified: 3,
  deprecated: -1,
};

/**
 * 判断目录是否为合法的 Cartex 意图图目录：
 * - 若目录名为 `.cartex` 且包含 `system.yaml`，直接认定；
 * - 若目录名非 `.cartex`，必须校验 `system.yaml` 声明了 `schema: cartex/v0`，避免把含同名 `system.yaml` 的普通外部仓库误判为 `cartexDir`。
 */
function isCartexDir(dir: string): boolean {
  const sysPath = join(dir, "system.yaml");
  if (!existsSync(sysPath)) return false;
  if (basename(dir) === ".cartex") return true;
  try {
    const head = readFileSync(sysPath, "utf8").slice(0, 512);
    return /^\s*schema\s*:\s*["']?cartex\/v0["']?\s*(?:#.*)?$/m.test(head);
  } catch {
    return false;
  }
}

/** 向上查找已存在的 `.cartex/`（含 `system.yaml`）；遇到 `.git` 根边界即停止，找不到时返回 `null`。 */
export function findExistingCartexDir(inputDir?: string): string | null {
  const start = resolve(inputDir ?? process.cwd());
  if (isCartexDir(start)) return start;
  if (isCartexDir(join(start, ".cartex"))) return join(start, ".cartex");
  for (let dir = start; ; dir = dirname(dir)) {
    const candidate = join(dir, ".cartex");
    if (isCartexDir(candidate)) return candidate;
    // 遇到独立 Git 仓库根边界即停止向上查找，防止子仓被祖先目录的 .cartex/ 劫持
    if (existsSync(join(dir, ".git"))) return null;
    if (dirname(dir) === dir) return null;
  }
}

/** 从给定路径定位 `.cartex/`：接受 `.cartex` 目录本身、仓库根目录，或向上查找。 */
export function resolveCartexDir(inputDir?: string): string {
  const start = resolve(inputDir ?? process.cwd());
  return findExistingCartexDir(start) ?? (basename(start) === ".cartex" ? start : join(start, ".cartex"));
}

function parseFileRootUri(uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  try {
    return resolve(fileURLToPath(uri));
  } catch {
    return null;
  }
}

/**
 * 从 MCP `roots/list` 返回的根 URI 列表中选择目标工作区：
 * 1. 优先命中根目录直接是合法 Cartex 目录或包含 `.cartex/system.yaml` 的 root；
 * 2. 其次命中向上能查找到 `.cartex/system.yaml` 的 root；
 * 3. 若均未建图，则回退到首个合法 `file://` root（便于后续创建或提示）。
 */
export function selectCartexDirFromRoots(
  roots: readonly { uri: string; name?: string | undefined }[],
): { cartexDir: string; repoRoot: string } | null {
  const localPaths: string[] = [];
  for (const r of roots) {
    const p = parseFileRootUri(r.uri);
    if (p) localPaths.push(p);
  }
  if (localPaths.length === 0) return null;

  for (const p of localPaths) {
    if (isCartexDir(p)) {
      return { cartexDir: p, repoRoot: dirname(p) };
    }
    if (isCartexDir(join(p, ".cartex"))) {
      return { cartexDir: join(p, ".cartex"), repoRoot: p };
    }
  }

  for (const p of localPaths) {
    const found = findExistingCartexDir(p);
    if (found) {
      return { cartexDir: found, repoRoot: dirname(found) };
    }
  }

  const fallbackRoot = localPaths[0]!;
  return { cartexDir: join(fallbackRoot, ".cartex"), repoRoot: fallbackRoot };
}

function isForbiddenRoot(absDir: string): boolean {
  const canon = existsSync(absDir) ? (() => { try { return realpathSync(absDir); } catch { return absDir; } })() : absDir;
  if (dirname(canon) === canon) return true;
  const home = (() => { try { return realpathSync(homedir()); } catch { return resolve(homedir()); } })();
  return canon === home;
}

/** 读取由 Antigravity Hooks 写入的活跃工作区指针文件；允许尚未建图的合法工作区（`cartexDir` 为 `<repoRoot>/.cartex`）。 */
export function readActiveWorkspaceFile(filePath: string): { cartexDir: string; repoRoot: string } | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { cartexDir?: unknown; repoRoot?: unknown };
    if (typeof parsed.cartexDir !== "string" || !parsed.cartexDir.trim()) return null;
    const cartexDir = resolve(parsed.cartexDir);
    const repoRoot =
      typeof parsed.repoRoot === "string" && parsed.repoRoot.trim() ? resolve(parsed.repoRoot) : dirname(cartexDir);
    if (isCartexDir(cartexDir)) return { cartexDir, repoRoot };
    // 允许尚无 system.yaml 的合法工作区目录切换（拒绝 / 与 $HOME）
    if (
      basename(cartexDir) === ".cartex" &&
      existsSync(repoRoot) &&
      statSync(repoRoot).isDirectory() &&
      !isForbiddenRoot(repoRoot)
    ) {
      return { cartexDir, repoRoot };
    }
    return null;
  } catch {
    return null;
  }
}

/** 读取同目录的 known-workspaces.json 历史访问项目列表。 */
export function readKnownWorkspaces(activeWorkspaceFile?: string): { cartexDir: string; repoRoot: string }[] {
  if (!activeWorkspaceFile) return [];
  const knownFile = join(dirname(activeWorkspaceFile), "known-workspaces.json");
  if (!existsSync(knownFile)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(knownFile, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const out: { cartexDir: string; repoRoot: string }[] = [];
    for (const item of parsed) {
      if (!isPlainObject(item)) continue;
      const repoRoot = typeof item.repoRoot === "string" && item.repoRoot.trim() ? resolve(item.repoRoot) : null;
      const cartexDir = typeof item.cartexDir === "string" && item.cartexDir.trim() ? resolve(item.cartexDir) : null;
      if (!repoRoot || !existsSync(repoRoot) || isForbiddenRoot(repoRoot)) continue;
      out.push({ repoRoot, cartexDir: cartexDir ?? join(repoRoot, ".cartex") });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 启动期初始工作区选择：
 * 1. 若 active-workspace.json 指向已初始化 `.cartex/` 的项目，优先选中；
 * 2. 若 active-workspace.json 指向未初始化项目，但 known-workspaces.json 中存在最近活跃的已初始化项目，优先选中后者；
 * 3. 否则回退 active-workspace.json。
 */
export function selectInitialWorkspace(activeWorkspaceFile?: string): { cartexDir: string; repoRoot: string } | null {
  if (!activeWorkspaceFile) return null;
  const active = readActiveWorkspaceFile(activeWorkspaceFile);
  if (active && isCartexDir(active.cartexDir)) return active;
  const known = readKnownWorkspaces(activeWorkspaceFile);
  const initializedKnown = known.find((k) => isCartexDir(k.cartexDir));
  if (initializedKnown) return initializedKnown;
  return active;
}

const HUB_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".cartex",
  "dist",
  "build",
  "out",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".turbo",
  ".cache",
]);

/**
 * 扫描 Hub 根目录（最多 2 层子目录，上限 maxWorkspaces），发现已初始化 `.cartex/` 或 Git 仓库工作区。
 * 供单进程多项目 Hub（`cartex serve --hub <dir>`）在画布左下角直接下拉切换全部项目。
 */
export function scanHubWorkspaces(
  hubRoots: readonly string[],
  maxWorkspaces = 64,
): { cartexDir: string; repoRoot: string }[] {
  const found = new Map<string, { cartexDir: string; repoRoot: string }>();

  const tryAdd = (dir: string): boolean => {
    if (found.size >= maxWorkspaces) return false;
    const resolved = resolve(dir);
    if (found.has(resolved) || isForbiddenRoot(resolved)) return false;
    const cartexDir = join(resolved, ".cartex");
    const hasCartex = isCartexDir(cartexDir);
    const hasGit = existsSync(join(resolved, ".git"));
    if (hasCartex || hasGit) {
      found.set(resolved, { repoRoot: resolved, cartexDir });
      return true;
    }
    return false;
  };

  const walk = (dir: string, depth: number) => {
    if (found.size >= maxWorkspaces || depth > 2) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (found.size >= maxWorkspaces) return;
      if (name.startsWith(".") || HUB_SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      // 命中仓库根后不再下钻其内部子目录，避免把 monorepo 子包误判为独立仓库
      if (tryAdd(full)) continue;
      if (depth < 2) walk(full, depth + 1);
    }
  };

  for (const rawRoot of hubRoots) {
    if (!rawRoot.trim()) continue;
    const resolvedRoot = resolve(rawRoot);
    if (!existsSync(resolvedRoot)) continue;
    try {
      if (!statSync(resolvedRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    tryAdd(resolvedRoot);
    walk(resolvedRoot, 1);
  }

  return [...found.values()].sort((a, b) => {
    const aInit = isCartexDir(a.cartexDir);
    const bInit = isCartexDir(b.cartexDir);
    if (aInit !== bInit) return aInit ? -1 : 1;
    return basename(a.repoRoot).localeCompare(basename(b.repoRoot));
  });
}

/** 纯内存投影：将 `alignmentReport.shouldBeStale` 中的 `locked`/`verified` 节点在克隆图上投影为 `stale`，绝不写盘。 */
export function projectShouldBeStale(graph: IntentGraph): { graph: IntentGraph; alignment: AlignmentReport } {
  const alignment = alignmentReport(graph);
  if (alignment.shouldBeStale.length === 0) {
    return { graph, alignment };
  }
  const nodes = new Map(graph.nodes);
  for (const id of alignment.shouldBeStale) {
    const node = nodes.get(id);
    if (node?.kind === "module" && (node.maturity === "locked" || node.maturity === "verified")) {
      nodes.set(id, { ...node, maturity: "stale" });
    }
  }
  return { graph: { ...graph, nodes }, alignment };
}

export function computeMilestoneProgress(graph: IntentGraph): MilestoneProgress[] {
  const out: MilestoneProgress[] = [];
  for (const m of [...graph.milestones.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const remaining: MilestoneProgress["remaining"] = [];
    let reached = 0;
    const entries = Object.entries(m.targets).sort(([a], [b]) => a.localeCompare(b));
    for (const [nodeId, target] of entries) {
      const node = graph.nodes.get(nodeId);
      if (!node || node.kind !== "module") {
        remaining.push({ node: nodeId, current: "missing", target });
        continue;
      }
      if (MATURITY_RANK[node.maturity] >= MATURITY_RANK[target]) {
        reached++;
      } else {
        remaining.push({ node: nodeId, current: node.maturity, target });
      }
    }
    out.push({
      id: m.id,
      name: m.name,
      ...(m.summary !== undefined ? { summary: m.summary } : {}),
      ...(m.due !== undefined ? { due: m.due } : {}),
      total: entries.length,
      reached,
      remaining,
    });
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** 槽位级合并共享布局（layout.json）与个人覆盖布局（.runtime/ui-state.json），防止新节点坐标被个人态遮蔽。 */
export function mergeLayouts(shared: LayoutData, personal: LayoutData): LayoutData {
  if (Object.keys(personal).length === 0) return { ...shared };
  const merged: LayoutData = { ...shared, ...personal };
  for (const slot of ["nodes", "nodesDown"] as const) {
    const s = shared[slot];
    const p = personal[slot];
    if (isPlainObject(s) || isPlainObject(p)) {
      merged[slot] = { ...(isPlainObject(s) ? s : {}), ...(isPlainObject(p) ? p : {}) };
    }
  }
  return merged;
}

function collectDiskDigest(dir: string, relBase = "", parts: string[] = []): string[] {
  if (!existsSync(dir)) return parts;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const full = join(dir, e.name);
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    // 跳过临时 JUnit XML 与原子写临时文件，避免测试或扫描过程引起版本号抖动
    if (rel.startsWith(".runtime/verify/") && rel.endsWith(".xml")) continue;
    if (rel.includes(".tmp.")) continue;
    if (e.isDirectory()) {
      collectDiskDigest(full, rel, parts);
    } else if (e.isFile()) {
      const st = statSync(full);
      // 对意图图、布局文件、ui-state.json 及 <=256KB 的 .runtime/*.json 做内容哈希，彻底消除同毫秒摘要碰撞
      const isRuntimeJson = rel.startsWith(".runtime/") && rel.endsWith(".json");
      if ((!rel.startsWith(".runtime/") || isRuntimeJson) && st.size <= 256 * 1024) {
        const h = createHash("sha1").update(readFileSync(full)).digest("hex").slice(0, 12);
        parts.push(`${rel}:${h}`);
      } else {
        parts.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    }
  }
  return parts;
}

function collectExternalContractDigest(cartexDir: string, repoRoot: string, parts: string[]): void {
  const nodesDir = join(cartexDir, "nodes");
  if (!existsSync(nodesDir)) return;
  const contractPaths = new Set<string>();
  const re = /^\s*contract:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/gm;
  try {
    for (const f of readdirSync(nodesDir).sort()) {
      if (!f.endsWith(".yaml")) continue;
      const text = readFileSync(join(nodesDir, f), "utf8");
      for (const m of text.matchAll(re)) {
        const raw = m[1]?.trim();
        if (raw) {
          const norm = normalizeContractRelPath(raw);
          if (norm) contractPaths.add(norm);
        }
      }
    }
  } catch {
    return;
  }
  const cartexPrefix = `${resolve(cartexDir)}/`;
  for (const rel of [...contractPaths].sort()) {
    const full = resolveContractFile(rel, cartexDir, repoRoot);
    if (!full || full.startsWith(cartexPrefix)) continue;
    try {
      const st = statSync(full);
      if (st.size <= 256 * 1024) {
        const h = createHash("sha1").update(readFileSync(full)).digest("hex").slice(0, 12);
        parts.push(`repo-contract:${rel}:${h}`);
      } else {
        parts.push(`repo-contract:${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    } catch {
      // 忽略瞬时读取异常
    }
  }
}

export interface AutoRescanConfig {
  sampleIntervalMs?: number;
  debounceMs?: number;
  maxAutoScanFiles?: number;
  maxAutoScanMs?: number;
}

export class CartexRuntime {
  private _cartexDir: string;
  private _repoRoot: string;
  private _store: IntentStore;
  readonly canvasHtmlPath?: string;
  private readonly _activeWorkspaceFile?: string;
  private _activeWorkspaceMtime = -1;
  private _rootsActive = false;
  private _rootsSyncedAt = 0;
  private _workspacePinned = false;
  private _clientRootPaths: string[] = [];
  private _hubRoots: string[] = [];
  private _rootsRefresher: (() => Promise<void>) | null = null;
  private _lastRootsRefreshAt = 0;

  // 以时间戳起步，避免进程重启后 version 归 1 导致长连接画布错过轮询更新
  private _version = Date.now();
  private _lastDigest = "";
  private _focusSeq = 0;
  private _focusRequest: FocusRequest | undefined;
  private _pendingSync: Promise<void> | null = null;

  // 历史快照 20 帧 LRU 缓存 + Time Machine v2 两层异步图集缓存（retarget 时清空）
  readonly historyCache = new SnapshotLruCache(20);
  readonly historyV2Caches = createHistoryV2Caches();

  // 画布在场驱动的源码自动重扫状态与互斥锁
  private _scanRunning = false;
  private _realityStale = false;
  private _lastSourceSampleAt = 0;
  private _sourceSampleSig = "";
  private _lastScanDurationMs = 0;
  private _autoScanTimer: ReturnType<typeof setTimeout> | null = null;
  private _autoRescanConfig: Required<AutoRescanConfig> = {
    sampleIntervalMs: 4000,
    debounceMs: 3000,
    maxAutoScanFiles: 500,
    maxAutoScanMs: 500,
  };

  constructor(cartexDir: string, repoRoot?: string, canvasHtmlPath?: string, activeWorkspaceFile?: string) {
    this._cartexDir = resolve(cartexDir);
    this._repoRoot = resolve(repoRoot ?? dirname(this._cartexDir));
    this._store = new IntentStore(this._cartexDir, this._repoRoot);
    if (canvasHtmlPath !== undefined) this.canvasHtmlPath = canvasHtmlPath;
    if (activeWorkspaceFile !== undefined) this._activeWorkspaceFile = resolve(activeWorkspaceFile);
    this._lastDigest = this.computeDiskDigest();
  }

  configureAutoRescan(config: AutoRescanConfig): void {
    this._autoRescanConfig = { ...this._autoRescanConfig, ...config };
  }

  markRootsActive(): void {
    this._rootsActive = true;
    this._rootsSyncedAt = Date.now();
  }

  setClientRootPaths(paths: readonly string[]): void {
    this._clientRootPaths = paths.map((p) => resolve(p));
  }

  setHubRoots(roots: readonly string[]): void {
    this._hubRoots = roots.map((r) => r.trim()).filter(Boolean).map((r) => resolve(r));
    this.bumpVersion();
  }

  setRootsRefresher(fn: (() => Promise<void>) | null): void {
    this._rootsRefresher = fn;
  }

  async maybeRefreshRoots(): Promise<void> {
    if (this._workspacePinned || !this._rootsRefresher) return;
    const now = Date.now();
    if (now - this._lastRootsRefreshAt < 3000) return;
    this._lastRootsRefreshAt = now;
    await this._rootsRefresher();
  }

  isWorkspacePinned(): boolean {
    return this._workspacePinned;
  }

  setWorkspacePinned(pinned: boolean): void {
    if (this._workspacePinned === pinned) return;
    this._workspacePinned = pinned;
    this.bumpVersion();
  }

  /** 由画布显式切换工作区，并同步更新活跃工作区指针与已知工作区列表。 */
  switchWorkspace(targetRepoRoot: string): boolean {
    const resolvedRoot = resolve(targetRepoRoot);
    if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory()) {
      throw new CartexError("not-found", `目标工作区目录不存在：${resolvedRoot}`);
    }
    if (isForbiddenRoot(resolvedRoot)) {
      throw new CartexError("invalid-path", `禁止将根目录或用户主目录作为工作区：${resolvedRoot}`);
    }
    if (this._hubRoots.length > 0) {
      const canonTarget = (() => {
        try {
          return realpathSync(resolvedRoot);
        } catch {
          return resolvedRoot;
        }
      })();
      const inHub = this._hubRoots.some((hr) => {
        const canonHub = (() => {
          try {
            return realpathSync(hr);
          } catch {
            return hr;
          }
        })();
        return canonTarget === canonHub || canonTarget.startsWith(`${canonHub}${sep}`);
      });
      const knownOption = this.listAvailableWorkspaces().some((w) => w.repoRoot === resolvedRoot);
      if (!inHub && !knownOption) {
        throw new CartexError("permission-denied", `目标目录不在允许的 Hub 工作区范围内：${resolvedRoot}`);
      }
    }
    const isGitRepo = existsSync(join(resolvedRoot, ".git"));
    const nextCartexDir = isCartexDir(resolvedRoot)
      ? resolvedRoot
      : isCartexDir(join(resolvedRoot, ".cartex")) || isGitRepo
        ? join(resolvedRoot, ".cartex")
        : findExistingCartexDir(resolvedRoot) ?? join(resolvedRoot, ".cartex");
    const effectiveRoot = isCartexDir(resolvedRoot) ? dirname(resolvedRoot) : resolvedRoot;
    const changed = this.retarget(nextCartexDir, effectiveRoot);
    if (this._activeWorkspaceFile) {
      try {
        const now = new Date().toISOString();
        mkdirSync(dirname(this._activeWorkspaceFile), { recursive: true });
        writeFileSync(
          this._activeWorkspaceFile,
          `${JSON.stringify({ cartexDir: nextCartexDir, repoRoot: effectiveRoot, updatedAt: now }, null, 2)}\n`,
          "utf8",
        );
        this._activeWorkspaceMtime = statSync(this._activeWorkspaceFile).mtimeMs;
        const knownFile = join(dirname(this._activeWorkspaceFile), "known-workspaces.json");
        const prev = readKnownWorkspaces(this._activeWorkspaceFile).filter((k) => k.repoRoot !== effectiveRoot);
        const nextKnown = [{ cartexDir: nextCartexDir, repoRoot: effectiveRoot, updatedAt: now }, ...prev.map((k) => ({ ...k, updatedAt: now }))].slice(0, 16);
        writeFileSync(knownFile, `${JSON.stringify(nextKnown, null, 2)}\n`, "utf8");
      } catch {
        // 写指针失败不影响内存切换
      }
    }
    if (!changed) this.bumpVersion();
    return changed;
  }

  /** 列出画布可一键切换的候选工作区（聚合当前工作区、roots/list 与 known-workspaces.json）。 */
  listAvailableWorkspaces(): WorkspaceOption[] {
    const seen = new Map<string, WorkspaceOption>();
    const addCandidate = (repoRoot: string, cartexDir?: string) => {
      const resolvedRoot = resolve(repoRoot);
      if (!existsSync(resolvedRoot) || seen.has(resolvedRoot)) return;
      const cDir = cartexDir ?? join(resolvedRoot, ".cartex");
      seen.set(resolvedRoot, {
        repoRoot: resolvedRoot,
        name: basename(resolvedRoot) || resolvedRoot,
        initialized: isCartexDir(cDir),
        active: resolvedRoot === this._repoRoot,
      });
    };

    addCandidate(this._repoRoot, this._cartexDir);
    for (const p of this._clientRootPaths) addCandidate(p);
    for (const h of scanHubWorkspaces(this._hubRoots)) addCandidate(h.repoRoot, h.cartexDir);
    for (const k of readKnownWorkspaces(this._activeWorkspaceFile)) addCandidate(k.repoRoot, k.cartexDir);
    if (this._activeWorkspaceFile) {
      const act = readActiveWorkspaceFile(this._activeWorkspaceFile);
      if (act) addCandidate(act.repoRoot, act.cartexDir);
    }

    return [...seen.values()].sort((a, b) => {
      if (a.initialized !== b.initialized) return a.initialized ? -1 : 1;
      if (a.active !== b.active) return a.active ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  /**
   * 检测活跃工作区指针文件变更并切换工作区：
   * 0. 若用户在画布手动锁定了工作区（`_workspacePinned === true`），绝不自动跳转；
   * 1. 若指针文件 mtime 新于最近一次 roots 同步，允许在两个已初始化 Cartex 项目间切换；
   * 2. 若当前已绑定初始化好的 `.cartex/` 项目，绝不允许被未初始化 `.cartex/` 的后台项目抢占跳转。
   */
  syncActiveWorkspace(): boolean {
    if (this._workspacePinned) return false;
    if (!this._activeWorkspaceFile) return false;
    if (!existsSync(this._activeWorkspaceFile)) return false;
    try {
      const mtime = statSync(this._activeWorkspaceFile).mtimeMs;
      if (this._rootsActive && mtime <= this._rootsSyncedAt) return false;
      if (mtime === this._activeWorkspaceMtime) return false;
      this._activeWorkspaceMtime = mtime;
      const target = readActiveWorkspaceFile(this._activeWorkspaceFile);
      if (!target) return false;
      if (this.isInitialized() && !existsSync(join(target.cartexDir, "system.yaml"))) {
        return false;
      }
      return this.retarget(target.cartexDir, target.repoRoot);
    } catch {
      return false;
    }
  }

  get cartexDir(): string {
    return this._cartexDir;
  }

  get repoRoot(): string {
    return this._repoRoot;
  }

  get store(): IntentStore {
    return this._store;
  }

  get isScanRunning(): boolean {
    return this._scanRunning;
  }

  get realityStale(): boolean {
    return this._realityStale;
  }

  /** 在扫描互斥锁保护下执行回调，防止 verify / infer / 自动重扫并发冲突。 */
  withScanLock<T>(fn: () => T): T {
    this._scanRunning = true;
    try {
      return fn();
    } finally {
      this._scanRunning = false;
    }
  }

  /** 显式检查当前工作区是否已存在 `.cartex/system.yaml`，严格区分「未初始化」与「语法损坏」。 */
  isInitialized(): boolean {
    const sysPath = join(this._cartexDir, "system.yaml");
    return existsSync(sysPath) && statSync(sysPath).isFile();
  }

  private resetAutoRescanState(): void {
    if (this._autoScanTimer) {
      clearTimeout(this._autoScanTimer);
      this._autoScanTimer = null;
    }
    this._realityStale = false;
    this._lastSourceSampleAt = 0;
    this._sourceSampleSig = "";
    this._lastScanDurationMs = 0;
  }

  /** 动态切换运行时绑定的 `.cartex/` 与仓库根目录（供 MCP `roots/list` 与 `roots/list_changed` 使用）。 */
  retarget(cartexDir: string, repoRoot?: string): boolean {
    const nextCartexDir = resolve(cartexDir);
    const nextRepoRoot = resolve(repoRoot ?? dirname(nextCartexDir));
    if (nextCartexDir === this._cartexDir && nextRepoRoot === this._repoRoot) {
      return false;
    }
    this._cartexDir = nextCartexDir;
    this._repoRoot = nextRepoRoot;
    this._store = new IntentStore(this._cartexDir, this._repoRoot);
    this._focusRequest = undefined;
    this.historyCache.clear();
    clearHistoryV2Caches(this.historyV2Caches);
    this.resetAutoRescanState();
    this.bumpVersion();
    return true;
  }

  /** 记录正在进行的工作区发现/切换任务，防止首条工具调用早于 `roots/list` 响应执行。 */
  trackSync(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      if (this._pendingSync === tracked) this._pendingSync = null;
    });
    this._pendingSync = tracked;
  }

  /** 等待进行中的工作区同步（若有）完成；使用 while 防止并发 roots/list_changed 导致旧同步早退唤醒。 */
  async waitForReady(): Promise<void> {
    while (this._pendingSync) {
      await this._pendingSync;
    }
    this.syncActiveWorkspace();
  }

  get proposalsDir(): string {
    return join(this.cartexDir, ".runtime", "proposals");
  }

  get verifyDir(): string {
    return join(this.cartexDir, ".runtime", "verify");
  }

  get realityPath(): string {
    return join(this.cartexDir, ".runtime", "reality.json");
  }

  get layoutPath(): string {
    return join(this.cartexDir, "layout.json");
  }

  get personalLayoutPath(): string {
    return join(this.cartexDir, ".runtime", "ui-state.json");
  }

  get focusPath(): string {
    return join(this.cartexDir, ".runtime", "focus.json");
  }

  hasPersonalLayoutOverride(): boolean {
    return existsSync(this.personalLayoutPath);
  }

  private computeDiskDigest(): string {
    const parts = collectDiskDigest(this.cartexDir);
    collectExternalContractDigest(this.cartexDir, this._repoRoot, parts);
    const headSha = readGitHeadSha(this._repoRoot);
    parts.push(`head:${headSha ?? ""}`);
    parts.push(`realityStale:${this._realityStale ? "1" : "0"}`);
    return createHash("sha1").update(parts.join("\n")).digest("hex");
  }

  /** 主动递增版本号（写操作后调用）。 */
  bumpVersion(): number {
    this._version += 1;
    this._lastDigest = this.computeDiskDigest();
    return this._version;
  }

  /** 读取当前版本号；若活跃工作区切换、HEAD 变化或磁盘上发生外部修改，自动递增版本号。 */
  getVersion(): number {
    this.syncActiveWorkspace();
    const digest = this.computeDiskDigest();
    if (digest !== this._lastDigest) {
      this._lastDigest = digest;
      this._version += 1;
    }
    return this._version;
  }

  private readDiskFocus(): FocusRequest | undefined {
    if (!existsSync(this.focusPath)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.focusPath, "utf8"));
      if (!isPlainObject(parsed)) return undefined;
      const seq = parsed.seq;
      const focus = parsed.focus;
      const mode = parsed.mode;
      if (
        typeof seq !== "number" ||
        !Number.isFinite(seq) ||
        (focus !== null && typeof focus !== "string") ||
        (mode !== "overview" && mode !== "impact" && mode !== "diff" && mode !== "proposals")
      ) {
        return undefined;
      }
      return { seq, focus, mode };
    } catch {
      return undefined;
    }
  }

  getFocusRequest(): FocusRequest | undefined {
    const disk = this.readDiskFocus();
    if (!disk) return this._focusRequest;
    if (!this._focusRequest || disk.seq > this._focusRequest.seq) {
      this._focusRequest = disk;
      this._focusSeq = Math.max(this._focusSeq, disk.seq);
    }
    return this._focusRequest;
  }

  setFocus(focus: NodeId | null, mode: CanvasMode): FocusRequest {
    const disk = this.readDiskFocus();
    const baseSeq = Math.max(this._focusSeq, disk?.seq ?? 0, Date.now());
    this._focusSeq = baseSeq + 1;
    this._focusRequest = { seq: this._focusSeq, focus, mode };
    if (this.isInitialized()) {
      try {
        const runtimeDir = join(this.cartexDir, ".runtime");
        mkdirSync(runtimeDir, { recursive: true });
        const tmp = `${this.focusPath}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(this._focusRequest)}\n`, "utf8");
        renameSync(tmp, this.focusPath);
      } catch {
        // 跨进程聚焦写入失败不影响内存态主流程
      }
    }
    this.bumpVersion();
    return this._focusRequest;
  }

  private readJsonObject(filePath: string): LayoutData {
    if (!existsSync(filePath)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  readLayout(): LayoutData {
    const shared = this.readJsonObject(this.layoutPath);
    const personal = this.readJsonObject(this.personalLayoutPath);
    return mergeLayouts(shared, personal);
  }

  saveLayout(layout: LayoutData, scope: LayoutSaveScope = "personal"): LayoutData {
    if (!existsSync(join(this.cartexDir, "system.yaml"))) {
      throw new CartexError("not-found", `当前工作区尚未初始化意图图（缺少 ${join(this.cartexDir, "system.yaml")}），无法保存布局`);
    }
    if (scope === "personal") {
      mkdirSync(join(this.cartexDir, ".runtime"), { recursive: true });
      writeFileSync(this.personalLayoutPath, `${JSON.stringify(layout, null, 2)}\n`, "utf8");
    } else {
      mkdirSync(this.cartexDir, { recursive: true });
      writeFileSync(this.layoutPath, `${JSON.stringify(layout, null, 2)}\n`, "utf8");
      if (existsSync(this.personalLayoutPath)) {
        rmSync(this.personalLayoutPath, { force: true });
      }
    }
    this.bumpVersion();
    return this.readLayout();
  }

  resetPersonalLayout(): LayoutData {
    if (existsSync(this.personalLayoutPath)) {
      rmSync(this.personalLayoutPath, { force: true });
    }
    this.bumpVersion();
    return this.readLayout();
  }

  readReality(): RealityGraph | undefined {
    if (!existsSync(this.realityPath)) return undefined;
    try {
      return JSON.parse(readFileSync(this.realityPath, "utf8")) as RealityGraph;
    } catch {
      return undefined;
    }
  }

  readCoverageAll(): Record<string, CoverageMatrix> {
    const out: Record<string, CoverageMatrix> = {};
    if (!existsSync(this.verifyDir)) return out;
    for (const f of readdirSync(this.verifyDir).filter((x) => x.endsWith(".json")).sort()) {
      try {
        const m = JSON.parse(readFileSync(join(this.verifyDir, f), "utf8")) as CoverageMatrix;
        if (m && typeof m.node === "string") out[m.node] = m;
      } catch {
        // 忽略损坏的运行时缓存文件
      }
    }
    return out;
  }

  private sampleSourceTree(): { count: number; sig: string } {
    const files = listSourceFiles(this._repoRoot);
    let maxMtime = 0;
    let totalSize = 0;
    for (const rel of files) {
      try {
        const st = statSync(join(this._repoRoot, rel));
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        totalSize += st.size;
      } catch {
        // 忽略采样瞬间消失的临时文件
      }
    }
    return { count: files.length, sig: `${files.length}:${Math.trunc(maxMtime)}:${totalSize}` };
  }

  /**
   * 画布在场驱动的源码树轻量采样（仅在 `cartex_app_get_state` 轮询期间触发）：
   * - 中小仓（`<= 500` 文件且上次扫描 `< 500ms`）：3s 防抖后后台自动重扫并刷新 `reality.json`；
   * - 大仓（`> 500` 文件或上次扫描 `>= 500ms`）：置 `realityStale = true`，由用户在对账横幅按需点击刷新。
   */
  onCanvasPoll(): void {
    if (!this.isInitialized() || this._scanRunning) return;
    const now = Date.now();
    if (this._lastSourceSampleAt > 0 && now - this._lastSourceSampleAt < this._autoRescanConfig.sampleIntervalMs) {
      return;
    }
    this._lastSourceSampleAt = now;

    let sample: { count: number; sig: string };
    try {
      sample = this.sampleSourceTree();
    } catch {
      return;
    }

    if (!this._sourceSampleSig) {
      this._sourceSampleSig = sample.sig;
      return;
    }
    if (sample.sig === this._sourceSampleSig) return;

    this._sourceSampleSig = sample.sig;
    const isLargeRepo =
      sample.count > this._autoRescanConfig.maxAutoScanFiles ||
      this._lastScanDurationMs >= this._autoRescanConfig.maxAutoScanMs;

    if (isLargeRepo) {
      if (!this._realityStale) {
        this._realityStale = true;
        this.bumpVersion();
      }
      return;
    }

    if (this._autoScanTimer) clearTimeout(this._autoScanTimer);
    this._autoScanTimer = setTimeout(() => {
      this._autoScanTimer = null;
      if (this._scanRunning || !this.isInitialized()) return;
      try {
        this.refreshReality();
      } catch {
        // 后台自动扫描异常不中断服务
      }
    }, this._autoRescanConfig.debounceMs);
    this._autoScanTimer.unref?.();
  }

  /** 执行现实图扫描并原子写入 `.cartex/.runtime/reality.json`，受 `_scanRunning` 互斥锁保护。 */
  refreshReality(): {
    version: number;
    realityUpdatedAt: string;
    totalFiles: number;
    unownedFiles: number;
    dependencyCount: number;
    durationMs: number;
  } {
    if (!this.isInitialized()) {
      throw new CartexError("uninitialized", `当前工作区（${this.repoRoot}）尚未初始化 .cartex/ 意图图`);
    }
    return this.withScanLock(() => {
      const { graph } = this.store.read();
      const t0 = performance.now();
      const reality = scan(this.repoRoot, graph);
      const durationMs = Math.max(0, Math.round(performance.now() - t0));
      writeRealitySnapshot(this.cartexDir, reality);
      this._lastScanDurationMs = durationMs;
      this._realityStale = false;
      try {
        this._sourceSampleSig = this.sampleSourceTree().sig;
      } catch {
        // 忽略采样失败
      }
      const version = this.bumpVersion();
      let realityUpdatedAt = new Date().toISOString();
      try {
        realityUpdatedAt = statSync(this.realityPath).mtime.toISOString();
      } catch {
        // 使用当前时间戳
      }
      return {
        version,
        realityUpdatedAt,
        totalFiles: reality.totalFiles,
        unownedFiles: reality.unownedFiles.length,
        dependencyCount: reality.dependencies.length,
        durationMs,
      };
    });
  }

  private assertValidProposalId(id: string): void {
    if (!PROPOSAL_ID_PATTERN.test(id)) {
      throw new CartexError("invalid-id", `提议 ID ${JSON.stringify(id)} 格式无效`);
    }
  }

  listProposals(): Proposal[] {
    if (!existsSync(this.proposalsDir)) return [];
    const out: Proposal[] = [];
    for (const f of readdirSync(this.proposalsDir).filter((x) => x.endsWith(".json")).sort()) {
      try {
        const parsed = JSON.parse(readFileSync(join(this.proposalsDir, f), "utf8")) as Proposal;
        // 列表态裁剪 rollbackSnapshots，避免大仓库画布轮询或列表查询载荷膨胀；撤回时仍通过 readProposal 读取完整快照
        const { rollbackSnapshots: _omit, ...slim } = parsed;
        out.push(slim);
      } catch {
        // 忽略损坏的提议文件
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  readProposal(id: string): Proposal | null {
    this.assertValidProposalId(id);
    const file = join(this.proposalsDir, `${id}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8")) as Proposal;
  }

  writeProposal(proposal: Proposal): void {
    this.assertValidProposalId(proposal.id);
    mkdirSync(this.proposalsDir, { recursive: true });
    writeFileSync(join(this.proposalsDir, `${proposal.id}.json`), `${JSON.stringify(proposal, null, 2)}\n`, "utf8");
  }

  /** 纯只读构建画布状态：绝不隐式写 `.cartex/nodes/*.yaml`，在内存克隆图上将 `shouldBeStale` 投影为 `stale` 后再算对账与里程碑。 */
  buildCanvasState(): CanvasState {
    const headSha = readGitHeadSha(this.repoRoot);
    const focusRequest = this.getFocusRequest();
    if (!this.isInitialized()) {
      const version = this.getVersion();
      return {
        version,
        repoRoot: this.repoRoot,
        uninitialized: true,
        system: {
          schema: SCHEMA_VERSION,
          name: basename(this.repoRoot) || "Repository",
          summary: "当前工作区尚未初始化 `.cartex/` 架构意图图。请在对话中调用 `cartex_infer` 完成冷启动建图。",
          docs: [],
          axes: {},
          rules: [],
          principles: [],
        },
        nodes: [],
        edges: [],
        milestones: [],
        notes: [],
        alignment: { edges: [], misaligned: [], shouldBeStale: [], misalignedDraft: [], staleResolved: [], unrecorded: [] },
        coverage: {},
        proposals: [],
        layout: {},
        issues: [],
        ...(focusRequest ? { focusRequest } : {}),
        ...(headSha ? { headSha } : {}),
        availableWorkspaces: this.listAvailableWorkspaces(),
        workspacePinned: this._workspacePinned,
      };
    }

    const { graph: rawGraph, issues: readIssues } = this.store.read();
    const { graph, alignment } = projectShouldBeStale(rawGraph);
    const version = this.getVersion();
    const valIssues = validate(graph, { root: this.cartexDir, repoRoot: this.repoRoot });
    const reality = this.readReality();
    let realityUpdatedAt: string | undefined;
    if (reality && existsSync(this.realityPath)) {
      try {
        realityUpdatedAt = statSync(this.realityPath).mtime.toISOString();
      } catch {
        realityUpdatedAt = undefined;
      }
    }
    const rec: ReconcileResult | undefined = reality ? reconcile(graph, reality) : undefined;
    return {
      version,
      repoRoot: this.repoRoot,
      system: graph.system,
      nodes: [...graph.nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: [...graph.edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
      milestones: computeMilestoneProgress(graph),
      notes: [...graph.notes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      alignment,
      ...(reality ? { reality } : {}),
      ...(realityUpdatedAt !== undefined ? { realityUpdatedAt } : {}),
      ...(rec ? { reconcile: rec } : {}),
      coverage: this.readCoverageAll(),
      proposals: this.listProposals(),
      layout: this.readLayout(),
      issues: [...readIssues, ...valIssues],
      ...(focusRequest ? { focusRequest } : {}),
      ...(headSha ? { headSha } : {}),
      ...(this._realityStale ? { realityStale: true } : {}),
      hasPersonalLayoutOverride: this.hasPersonalLayoutOverride(),
      availableWorkspaces: this.listAvailableWorkspaces(),
      workspacePinned: this._workspacePinned,
    };
  }
}
