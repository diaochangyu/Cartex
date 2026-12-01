// Git 历史只读读取引擎与纯 FS HEAD 感知：零写盘、单次 cat-file --batch 内存读取、宽松归一化与 20 帧 LRU 缓存。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  CartexError,
  IntentStore,
  alignmentReport,
  diffIntentGraphs,
  normalizeContractRelPath,
  parseIntentGraphFromMemory,
  validate,
  type CanvasState,
  type CartexNode,
  type HistoryCommit,
  type HistoryListResult,
  type HistorySnapshotResult,
  type IntentGraph,
  type LayoutData,
} from "@cartex/core";
import { computeMilestoneProgress } from "./state.ts";

const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/**
 * 纯 FS 读取当前仓库的 Git HEAD SHA（<0.1ms，零子进程）。
 * 兼容普通仓库、detached HEAD、Git Worktree（`.git` 文件 + `commondir`）与 `packed-refs`。
 */
export function readGitHeadSha(repoRoot: string): string | undefined {
  try {
    let dir = resolve(repoRoot);
    let gitEntry: string | undefined;
    for (;;) {
      const candidate = join(dir, ".git");
      if (existsSync(candidate)) {
        gitEntry = candidate;
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }

    let gitDir: string;
    const st = statSync(gitEntry);
    if (st.isDirectory()) {
      gitDir = gitEntry;
    } else if (st.isFile()) {
      const text = readFileSync(gitEntry, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (!m?.[1]) return undefined;
      gitDir = resolve(dirname(gitEntry), m[1].trim());
    } else {
      return undefined;
    }

    let commonDir = gitDir;
    const commonDirFile = join(gitDir, "commondir");
    if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
      const rel = readFileSync(commonDirFile, "utf8").trim();
      if (rel) commonDir = resolve(gitDir, rel);
    }

    const headFile = join(gitDir, "HEAD");
    if (!existsSync(headFile)) return undefined;
    const headText = readFileSync(headFile, "utf8").trim();
    if (FULL_SHA_PATTERN.test(headText)) return headText.toLowerCase();
    if (!headText.startsWith("ref:")) return undefined;
    const refName = headText.slice(4).trim();
    if (!refName) return undefined;

    for (const base of [gitDir, commonDir]) {
      const refPath = join(base, refName);
      if (existsSync(refPath) && statSync(refPath).isFile()) {
        const sha = readFileSync(refPath, "utf8").trim();
        if (FULL_SHA_PATTERN.test(sha)) return sha.toLowerCase();
      }
    }

    const packedRefs = join(commonDir, "packed-refs");
    if (existsSync(packedRefs) && statSync(packedRefs).isFile()) {
      const lines = readFileSync(packedRefs, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const spaceIdx = line.indexOf(" ");
        if (spaceIdx === -1) continue;
        const sha = line.slice(0, spaceIdx).trim();
        const ref = line.slice(spaceIdx + 1).trim();
        if (ref === refName && FULL_SHA_PATTERN.test(sha)) {
          return sha.toLowerCase();
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function runGitText(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const parent = dirname(abs);
  if (parent !== abs && existsSync(parent)) {
    try {
      return join(realpathSync(parent), abs.slice(parent.length + 1));
    } catch {
      return abs;
    }
  }
  return abs;
}

function resolveGitContext(repoRoot: string, cartexDir: string): { gitRoot: string; relCartex: string; relRepo: string } | null {
  try {
    const toplevel = runGitText(repoRoot, ["rev-parse", "--show-toplevel"]).trim();
    if (!toplevel) return null;
    const gitRoot = canonicalPath(toplevel);
    const canonCartex = canonicalPath(cartexDir);
    const relCartex = relative(gitRoot, canonCartex).replace(/\\/g, "/");
    if (!relCartex || relCartex === "." || relCartex.startsWith("../") || relCartex === "..") {
      return null;
    }
    const canonRepo = canonicalPath(repoRoot);
    const rawRelRepo = relative(gitRoot, canonRepo).replace(/\\/g, "/");
    const relRepo = !rawRelRepo || rawRelRepo === "." || rawRelRepo.startsWith("..") ? "" : rawRelRepo;
    return { gitRoot, relCartex, relRepo };
  } catch {
    return null;
  }
}

export function resolveGitContextForPath(
  repoRoot: string,
  cartexDir: string,
): { gitRoot: string; relCartex: string; relRepo: string } | null {
  return resolveGitContext(repoRoot, cartexDir);
}

function parseCommitLine(line: string): HistoryCommit | null {
  const parts = line.split("\x1f");
  if (parts.length < 5) return null;
  const [sha, shortSha, date, author, ...subjectParts] = parts;
  if (!sha || !shortSha) return null;
  return {
    sha,
    shortSha,
    date: date ?? "",
    author: author ?? "",
    subject: subjectParts.join("\x1f"),
  };
}

/** 列出触及 `.cartex/`（排除纯 `layout.json` 改动）的提交历史，按时间倒序返回，支持 offset 分页。 */
export function listCartexHistory(repoRoot: string, cartexDir: string, limit = 50, offset = 0): HistoryListResult {
  const clampedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const clampedOffset = Math.max(0, Math.floor(offset));
  const ctx = resolveGitContext(repoRoot, cartexDir);
  if (!ctx) {
    return {
      commits: [],
      warning: "当前工作区不在 Git 仓库内（或 `.cartex/` 不在仓库范围内），无法查看架构时间轴。",
    };
  }

  const headSha = readGitHeadSha(ctx.gitRoot);
  let rawLog = "";
  try {
    rawLog = runGitText(ctx.gitRoot, [
      "log",
      "--first-parent",
      "-n",
      String(clampedLimit + 1),
      `--skip=${clampedOffset}`,
      "--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s",
      "--",
      ctx.relCartex,
      `:(exclude)${ctx.relCartex}/layout.json`,
    ]);
  } catch {
    // 尚无提交的新仓库（unborn HEAD）
    return {
      commits: [],
      ...(headSha ? { headSha } : {}),
      warning: "当前 Git 仓库尚无任何提交记录。",
    };
  }

  const parsed = rawLog
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(parseCommitLine)
    .filter((c): c is HistoryCommit => c !== null);

  let oldestPrevSha: string | undefined;
  let commits = parsed;
  if (parsed.length > clampedLimit) {
    oldestPrevSha = parsed[clampedLimit]!.sha;
    commits = parsed.slice(0, clampedLimit);
  }

  let shallowBoundary = false;
  try {
    const isShallow = runGitText(ctx.gitRoot, ["rev-parse", "--is-shallow-repository"]).trim();
    if (isShallow === "true" && parsed.length <= clampedLimit) {
      shallowBoundary = true;
    }
  } catch {
    shallowBoundary = false;
  }

  return {
    commits,
    ...(oldestPrevSha ? { oldestPrevSha } : {}),
    ...(shallowBoundary ? { shallowBoundary: true } : {}),
    ...(headSha ? { headSha } : {}),
  };
}

function isWantedCartexRelPath(rel: string): boolean {
  if (rel === "system.yaml" || rel === "layout.json") return true;
  if (rel.startsWith("nodes/") && rel.endsWith(".yaml") && !rel.slice(6).includes("/")) return true;
  if (rel.startsWith("edges/") && rel.endsWith(".yaml") && !rel.slice(6).includes("/")) return true;
  if (rel.startsWith("milestones/") && rel.endsWith(".yaml") && !rel.slice(11).includes("/")) return true;
  if (rel.startsWith("notes/") && rel.endsWith(".md") && !rel.slice(6).includes("/")) return true;
  if (rel.startsWith("contracts/")) return true;
  return false;
}

/** 单次 `git ls-tree` + 单次 `git cat-file --batch` 内存读取某提交下的全部 `.cartex/` 所需文件。 */
function readCartexFilesAtCommit(gitRoot: string, relCartex: string, sha: string, relRepo = ""): Map<string, string> {
  const files = new Map<string, string>();
  const prefix = `${relCartex}/`;

  let treeOut: Buffer;
  try {
    treeOut = execFileSync("git", ["-C", gitRoot, "ls-tree", "-r", "-z", sha, "--", relCartex], {
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return files;
  }

  const entries: { oid: string; relPath: string }[] = [];
  let start = 0;
  while (start < treeOut.length) {
    const nul = treeOut.indexOf(0, start);
    if (nul === -1) break;
    const record = treeOut.subarray(start, nul).toString("utf8");
    start = nul + 1;
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const meta = record.slice(0, tab).split(" ");
    const fullPath = record.slice(tab + 1);
    // 严拒 120000 符号链接，仅接受普通文件 100644 / 100755
    if (meta.length < 3 || meta[1] !== "blob" || (meta[0] !== "100644" && meta[0] !== "100755")) continue;
    if (!fullPath.startsWith(prefix)) continue;
    const relPath = fullPath.slice(prefix.length);
    if (!isWantedCartexRelPath(relPath)) continue;
    entries.push({ oid: meta[2]!, relPath });
  }

  if (entries.length === 0) return files;

  const batchInput = `${entries.map((e) => e.oid).join("\n")}\n`;
  const batchOut = execFileSync("git", ["-C", gitRoot, "cat-file", "--batch"], {
    input: batchInput,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });

  let offset = 0;
  for (const entry of entries) {
    const nl = batchOut.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = batchOut.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const parts = header.split(" ");
    if (parts[1] === "missing" || parts.length < 3) continue;
    const size = Number.parseInt(parts[2]!, 10);
    if (!Number.isFinite(size) || size < 0) break;
    const content = batchOut.subarray(offset, offset + size).toString("utf8");
    files.set(entry.relPath, content);
    offset += size + 1; // 跳过对象尾部的 '\n'
  }

  // 补拉 nodes/*.yaml 中引用的仓内协议文件（不在 .cartex/ 内的只读契约，如 api/openapi.yaml）
  const extraContracts = new Set<string>();
  const contractRe = /^\s*contract:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/gm;
  for (const [relPath, text] of files) {
    if (!relPath.startsWith("nodes/") || !relPath.endsWith(".yaml")) continue;
    for (const m of text.matchAll(contractRe)) {
      const raw = m[1]?.trim();
      const norm = raw ? normalizeContractRelPath(raw) : null;
      if (norm && !files.has(norm)) extraContracts.add(norm);
    }
  }
  if (extraContracts.size > 0) {
    const extraList = [...extraContracts].sort();
    try {
      const extraInput = `${extraList.map((p) => `${sha}:${relRepo ? `${relRepo}/${p}` : p}`).join("\n")}\n`;
      const extraOut = execFileSync("git", ["-C", gitRoot, "cat-file", "--batch"], {
        input: extraInput,
        stdio: ["pipe", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
      });
      let exOffset = 0;
      for (const relPath of extraList) {
        const nl = extraOut.indexOf(0x0a, exOffset);
        if (nl === -1) break;
        const header = extraOut.subarray(exOffset, nl).toString("utf8");
        exOffset = nl + 1;
        if (header.endsWith(" missing")) continue;
        const lastSp = header.lastIndexOf(" ");
        const prevSp = lastSp > 0 ? header.lastIndexOf(" ", lastSp - 1) : -1;
        if (lastSp === -1 || prevSp === -1) continue;
        const objType = header.slice(prevSp + 1, lastSp);
        const size = Number.parseInt(header.slice(lastSp + 1), 10);
        if (!Number.isFinite(size) || size < 0) break;
        if (objType === "blob") {
          files.set(relPath, extraOut.subarray(exOffset, exOffset + size).toString("utf8"));
        }
        exOffset += size + 1;
      }
    } catch {
      // 忽略拉取仓内契约失败，保留 missing 指纹语义
    }
  }

  return files;
}

function readFirstParentSha(gitRoot: string, sha: string): string | null {
  try {
    const raw = runGitText(gitRoot, ["cat-file", "commit", sha]);
    for (const line of raw.split(/\r?\n/)) {
      if (line === "") break; // commit header 结束
      if (line.startsWith("parent ")) {
        const p = line.slice(7).trim();
        if (SHA_PATTERN.test(p)) return p;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function commitExistsLocally(gitRoot: string, sha: string): boolean {
  try {
    execFileSync("git", ["-C", gitRoot, "cat-file", "-e", `${sha}^{commit}`], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

function readCommitMeta(gitRoot: string, sha: string): HistoryCommit {
  const line = runGitText(gitRoot, ["show", "-s", "--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s", sha]).trim();
  const parsed = parseCommitLine(line);
  if (!parsed) {
    throw new CartexError("not-found", `无法读取提交 ${sha} 的元数据`);
  }
  return parsed;
}

function parseHistoricalLayout(files: ReadonlyMap<string, string>): LayoutData {
  const raw = files.get("layout.json");
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as LayoutData) : {};
  } catch {
    return {};
  }
}

/** 判断历史帧中是否存在未命中该帧 `layout.json` 的可见节点（用于触发 ELK 统一重排防叠压）。 */
function computeNeedsAutoLayout(graph: IntentGraph, layout: LayoutData): boolean {
  if (graph.nodes.size === 0) return false;
  const rawNodes = layout.nodes;
  if (!rawNodes || typeof rawNodes !== "object" || Array.isArray(rawNodes)) return true;
  const placed = rawNodes as Record<string, unknown>;
  const collapsed = new Set<string>(
    Array.isArray(layout.collapsed) ? layout.collapsed.filter((x): x is string => typeof x === "string") : [],
  );

  const parentMap = new Map<string, string>();
  for (const n of graph.nodes.values()) {
    if (n.kind === "module" && n.parent) parentMap.set(n.id, n.parent);
  }
  const isHiddenByCollapsedAncestor = (id: string): boolean => {
    let cur = parentMap.get(id);
    const seen = new Set<string>([id]);
    while (cur) {
      if (collapsed.has(cur)) return true;
      if (seen.has(cur)) break;
      seen.add(cur);
      cur = parentMap.get(cur);
    }
    return false;
  };

  for (const node of graph.nodes.values()) {
    if (isHiddenByCollapsedAncestor(node.id)) continue;
    const pos = placed[node.id];
    if (!pos || typeof pos !== "object") return true;
  }
  return false;
}

/** 20 帧 LRU 快照缓存，键为 `${gitRoot}:${sha}:${prevSha ?? ""}`。 */
export class SnapshotLruCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, HistorySnapshotResult>();

  constructor(maxEntries = 20) {
    this.maxEntries = maxEntries;
  }

  get(key: string): HistorySnapshotResult | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, value: HistorySnapshotResult): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

function readCommitBodyAndAdrs(
  gitRoot: string,
  relRepo: string,
  sha: string,
): { commitBody?: string; touchedAdrs: string[] } {
  let commitBody: string | undefined;
  try {
    const rawBody = runGitText(gitRoot, ["show", "-s", "--format=%b", sha]).trim();
    if (rawBody) {
      commitBody = rawBody.length <= 2048 ? rawBody : `${rawBody.slice(0, 2048)}…`;
    }
  } catch {
    commitBody = undefined;
  }
  const touchedAdrs: string[] = [];
  try {
    const adrPrefix = relRepo ? `${relRepo}/docs/adr` : "docs/adr";
    const rawFiles = runGitText(gitRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha, "--", adrPrefix]);
    for (const line of rawFiles.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || !t.endsWith(".md")) continue;
      const display = relRepo && t.startsWith(`${relRepo}/`) ? t.slice(relRepo.length + 1) : t;
      if (!touchedAdrs.includes(display)) touchedAdrs.push(display);
    }
  } catch {
    // 忽略无 ADR 目录的情况
  }
  return { ...(commitBody !== undefined ? { commitBody } : {}), touchedAdrs };
}

/** 读取指定历史提交（或 `"WORKING"` 未提交工作区）的只读意图图快照、Ghost 移除节点与相对前驱提交的图级 Diff。 */
export function loadCartexSnapshot(
  repoRoot: string,
  cartexDir: string,
  sha: string,
  prevSha?: string | null,
  cache?: SnapshotLruCache,
): HistorySnapshotResult {
  const isWorking = sha === "WORKING";
  if (!isWorking && !SHA_PATTERN.test(sha)) {
    throw new CartexError("invalid-id", `无效的提交 SHA：${sha}`);
  }
  if (prevSha !== undefined && prevSha !== null && prevSha !== "WORKING" && !SHA_PATTERN.test(prevSha)) {
    throw new CartexError("invalid-id", `无效的前驱提交 SHA：${prevSha}`);
  }

  const ctx = resolveGitContext(repoRoot, cartexDir);
  if (!ctx) {
    throw new CartexError("not-found", "当前工作区不在 Git 仓库内，无法读取历史快照");
  }

  const normalizedPrev = prevSha ?? null;
  const cacheKey = `${ctx.gitRoot}:${sha}:${normalizedPrev ?? ""}`;
  if (!isWorking && normalizedPrev !== "WORKING") {
    const cached = cache?.get(cacheKey);
    if (cached) return cached;
  }

  let commit: HistoryCommit;
  let graph: IntentGraph;
  let readIssues: ReturnType<typeof parseIntentGraphFromMemory>["issues"] = [];
  let layout: LayoutData = {};
  let commitBody: string | undefined;
  let touchedAdrs: string[] = [];

  if (isWorking) {
    commit = {
      sha: "WORKING",
      shortSha: "WORKING",
      date: new Date().toISOString(),
      author: "working-tree",
      subject: "当前工作区（未提交变更）",
    };
    const store = new IntentStore(cartexDir, repoRoot);
    const readRes = store.read();
    graph = readRes.graph;
    readIssues = readRes.issues;
    const layoutFile = join(cartexDir, "layout.json");
    if (existsSync(layoutFile)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(layoutFile, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          layout = parsed as LayoutData;
        }
      } catch {
        layout = {};
      }
    }
  } else {
    commit = readCommitMeta(ctx.gitRoot, sha);
    const files = readCartexFilesAtCommit(ctx.gitRoot, ctx.relCartex, commit.sha, ctx.relRepo);
    if (!files.has("system.yaml")) {
      const fail: HistorySnapshotResult = {
        ok: false,
        commit,
        prevSha: normalizedPrev,
        error: `提交 ${commit.shortSha} 中不存在 ${ctx.relCartex}/system.yaml`,
      };
      cache?.set(cacheKey, fail);
      return fail;
    }

    const parsed = parseIntentGraphFromMemory(files, { lenient: true });
    graph = parsed.graph;
    readIssues = parsed.issues;
    if (graph.system.name === "(system.yaml 无效)") {
      const detail = readIssues.map((i) => i.message).slice(0, 3).join("；");
      const fail: HistorySnapshotResult = {
        ok: false,
        commit,
        prevSha: normalizedPrev,
        error: `提交 ${commit.shortSha} 的 system.yaml 无法解析：${detail}`,
      };
      cache?.set(cacheKey, fail);
      return fail;
    }
    layout = parseHistoricalLayout(files);
    const extraMeta = readCommitBodyAndAdrs(ctx.gitRoot, ctx.relRepo, commit.sha);
    commitBody = extraMeta.commitBody;
    touchedAdrs = extraMeta.touchedAdrs;
  }

  let prevGraph: IntentGraph | null = null;
  let diffFromSha: string | null = normalizedPrev;
  let omitDiffForShallowBoundary = false;

  const effectivePrevRef = isWorking && !normalizedPrev ? readGitHeadSha(ctx.gitRoot) ?? null : normalizedPrev;
  if (effectivePrevRef === "WORKING") {
    try {
      prevGraph = new IntentStore(cartexDir, repoRoot).read().graph;
      diffFromSha = "WORKING";
    } catch {
      prevGraph = null;
    }
  } else if (effectivePrevRef) {
    diffFromSha = effectivePrevRef;
    try {
      const prevFiles = readCartexFilesAtCommit(ctx.gitRoot, ctx.relCartex, effectivePrevRef, ctx.relRepo);
      if (prevFiles.has("system.yaml")) {
        const prevParsed = parseIntentGraphFromMemory(prevFiles, { lenient: true });
        if (prevParsed.graph.system.name !== "(system.yaml 无效)") {
          prevGraph = prevParsed.graph;
        }
      }
    } catch {
      prevGraph = null;
    }
  } else if (!isWorking) {
    // 当调用方未提供前驱 SHA 时，区分「真实根提交 / 首次引入 .cartex/」与「浅克隆裁剪边界」
    const firstParent = readFirstParentSha(ctx.gitRoot, commit.sha);
    if (firstParent) {
      if (!commitExistsLocally(ctx.gitRoot, firstParent)) {
        // 命中浅克隆边界：父提交已被裁剪，绝不伪造全量 +added Diff
        omitDiffForShallowBoundary = true;
      } else {
        try {
          const parentFiles = readCartexFilesAtCommit(ctx.gitRoot, ctx.relCartex, firstParent, ctx.relRepo);
          if (parentFiles.has("system.yaml")) {
            const parentParsed = parseIntentGraphFromMemory(parentFiles, { lenient: true });
            if (parentParsed.graph.system.name !== "(system.yaml 无效)") {
              prevGraph = parentParsed.graph;
              diffFromSha = firstParent;
            }
          }
        } catch {
          prevGraph = null;
        }
      }
    }
  }

  // 历史校验严禁传工作区磁盘路径（root/repoRoot），避免把当前工作区文件错误套用到历史快照
  const valIssues = isWorking ? validate(graph, { root: cartexDir, repoRoot }) : validate(graph);
  const alignment = alignmentReport(graph);
  const needsAutoLayout = computeNeedsAutoLayout(graph, layout);
  const diff = omitDiffForShallowBoundary ? undefined : diffIntentGraphs(prevGraph, graph, diffFromSha, commit.sha);

  // 附带本帧（或 A→B 区间）被移除节点的删除前完整快照，供画布渲染可点击的 Ghost 幽灵卡片
  const removedNodes: CartexNode[] = [];
  if (diff && prevGraph) {
    for (const nd of diff.nodes) {
      if (nd.kind !== "removed") continue;
      const oldNode = prevGraph.nodes.get(nd.id);
      if (oldNode) removedNodes.push(oldNode);
    }
  }

  const state: CanvasState = {
    version: 0,
    repoRoot: ctx.gitRoot,
    system: graph.system,
    nodes: [...graph.nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...graph.edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
    milestones: computeMilestoneProgress(graph),
    notes: [...graph.notes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    alignment,
    coverage: {},
    proposals: [],
    layout,
    issues: [...readIssues, ...valIssues],
    headSha: commit.sha,
  };

  const result: HistorySnapshotResult = {
    ok: true,
    commit,
    prevSha: diffFromSha,
    state,
    ...(diff !== undefined ? { diff } : {}),
    ...(removedNodes.length > 0 ? { removedNodes } : {}),
    ...(commitBody !== undefined ? { commitBody } : {}),
    ...(touchedAdrs.length > 0 ? { touchedAdrs } : {}),
    ...(needsAutoLayout ? { needsAutoLayout: true } : {}),
  };
  if (!isWorking && normalizedPrev !== "WORKING") {
    cache?.set(cacheKey, result);
  }
  return result;
}
