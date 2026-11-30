// MCP Server 运行时状态：定位 .cartex/、维护单调版本号、加载运行时快照与构建画布状态。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CartexError,
  IntentStore,
  SCHEMA_VERSION,
  alignmentReport,
  reconcile,
  validate,
  type CanvasMode,
  type CanvasState,
  type CoverageMatrix,
  type FocusRequest,
  type IntentGraph,
  type LayoutData,
  type Maturity,
  type MilestoneProgress,
  type NodeId,
  type Proposal,
  type RealityGraph,
  type ReconcileResult,
} from "@cartex/core";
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

function collectDiskDigest(dir: string, relBase = "", parts: string[] = []): string[] {
  if (!existsSync(dir)) return parts;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const full = join(dir, e.name);
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    // 跳过临时 JUnit XML，避免测试过程引起无意义的版本号抖动
    if (rel.startsWith(".runtime/verify/") && rel.endsWith(".xml")) continue;
    if (e.isDirectory()) {
      collectDiskDigest(full, rel, parts);
    } else if (e.isFile()) {
      const st = statSync(full);
      // 对意图图与布局文件做内容哈希，防止同毫秒定长修改（如 12 位指纹）发生摘要碰撞
      if (!rel.startsWith(".runtime/") && st.size <= 256 * 1024) {
        const h = createHash("sha1").update(readFileSync(full)).digest("hex").slice(0, 12);
        parts.push(`${rel}:${h}`);
      } else {
        parts.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    }
  }
  return parts;
}

export class CartexRuntime {
  private _cartexDir: string;
  private _repoRoot: string;
  private _store: IntentStore;
  readonly canvasHtmlPath?: string;
  private readonly _activeWorkspaceFile?: string;
  private _activeWorkspaceMtime = -1;
  private _rootsActive = false;

  // 以时间戳起步，避免进程重启后 version 归 1 导致长连接画布错过轮询更新
  private _version = Date.now();
  private _lastDigest = "";
  private _focusSeq = 0;
  private _focusRequest: FocusRequest | undefined;
  private _pendingSync: Promise<void> | null = null;

  constructor(cartexDir: string, repoRoot?: string, canvasHtmlPath?: string, activeWorkspaceFile?: string) {
    this._cartexDir = resolve(cartexDir);
    this._repoRoot = resolve(repoRoot ?? dirname(this._cartexDir));
    this._store = new IntentStore(this._cartexDir);
    if (canvasHtmlPath !== undefined) this.canvasHtmlPath = canvasHtmlPath;
    if (activeWorkspaceFile !== undefined) this._activeWorkspaceFile = resolve(activeWorkspaceFile);
    this._lastDigest = this.computeDiskDigest();
  }

  markRootsActive(): void {
    this._rootsActive = true;
  }

  /** 若配置了活跃工作区指针文件且当前未由 MCP `roots/list` 接管，检测文件变更并切换工作区。 */
  syncActiveWorkspace(): boolean {
    if (!this._activeWorkspaceFile || this._rootsActive) return false;
    if (!existsSync(this._activeWorkspaceFile)) return false;
    try {
      const mtime = statSync(this._activeWorkspaceFile).mtimeMs;
      if (mtime === this._activeWorkspaceMtime) return false;
      this._activeWorkspaceMtime = mtime;
      const target = readActiveWorkspaceFile(this._activeWorkspaceFile);
      if (!target) return false;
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

  /** 显式检查当前工作区是否已存在 `.cartex/system.yaml`，严格区分「未初始化」与「语法损坏」。 */
  isInitialized(): boolean {
    const sysPath = join(this._cartexDir, "system.yaml");
    return existsSync(sysPath) && statSync(sysPath).isFile();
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
    this._store = new IntentStore(this._cartexDir);
    this._focusRequest = undefined;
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

  private computeDiskDigest(): string {
    const parts = collectDiskDigest(this.cartexDir);
    return createHash("sha1").update(parts.join("\n")).digest("hex");
  }

  /** 主动递增版本号（写操作后调用）。 */
  bumpVersion(): number {
    this._version += 1;
    this._lastDigest = this.computeDiskDigest();
    return this._version;
  }

  /** 读取当前版本号；若活跃工作区切换或磁盘上发生外部修改（如 CLI 或手工编辑），自动递增版本号。 */
  getVersion(): number {
    this.syncActiveWorkspace();
    const digest = this.computeDiskDigest();
    if (digest !== this._lastDigest) {
      this._lastDigest = digest;
      this._version += 1;
    }
    return this._version;
  }

  setFocus(focus: NodeId | null, mode: CanvasMode): FocusRequest {
    this._focusSeq += 1;
    this._focusRequest = { seq: this._focusSeq, focus, mode };
    this.bumpVersion();
    return this._focusRequest;
  }

  readLayout(): LayoutData {
    if (!existsSync(this.layoutPath)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.layoutPath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as LayoutData) : {};
    } catch {
      return {};
    }
  }

  saveLayout(layout: LayoutData): void {
    if (!existsSync(join(this.cartexDir, "system.yaml"))) {
      throw new CartexError("not-found", `当前工作区尚未初始化意图图（缺少 ${join(this.cartexDir, "system.yaml")}），无法保存 layout.json`);
    }
    mkdirSync(this.cartexDir, { recursive: true });
    writeFileSync(this.layoutPath, `${JSON.stringify(layout, null, 2)}\n`, "utf8");
    this.bumpVersion();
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

  /** 构建画布状态；若当前工作区尚未初始化 `.cartex/system.yaml` 返回清晰空态；否则检测外部契约变更并落盘一跳 stale（ADR-0013）。 */
  buildCanvasState(): CanvasState {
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
        ...(this._focusRequest ? { focusRequest: this._focusRequest } : {}),
      };
    }

    let { graph, issues: readIssues } = this.store.read();
    let alignment = alignmentReport(graph);
    if (alignment.shouldBeStale.length) {
      let mutated = false;
      for (const id of alignment.shouldBeStale) {
        const node = graph.nodes.get(id);
        if (node?.kind === "module" && (node.maturity === "locked" || node.maturity === "verified")) {
          this.store.updateNode(id, { ...node, maturity: "stale" });
          mutated = true;
        }
      }
      if (mutated) {
        this.bumpVersion();
        ({ graph, issues: readIssues } = this.store.read());
        alignment = alignmentReport(graph);
      }
    }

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
      ...(this._focusRequest ? { focusRequest: this._focusRequest } : {}),
    };
  }
}
