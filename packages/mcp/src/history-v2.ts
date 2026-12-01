// Time Machine v2 异步 Git 历史引擎：单次 --raw 增量建表、去重 cat-file --batch、Blob OID 缓存、两层快照缓存、安全 ref 解析与按需契约行级 Diff。
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { promisify } from "node:util";
import {
  CartexError,
  computeUnifiedTextDiff,
  diffIntentGraphs,
  normalizeContractRelPath,
  parseIntentGraphFromMemory,
  type CartexEdge,
  type CartexNode,
  type ContractTextDiffResult,
  type HistoryAtlasResult,
  type HistoryCommitSummary,
  type HistoryUnionEdge,
  type HistoryUnionNode,
  type IntentGraph,
  type NodeId,
} from "@cartex/core";
import { readGitHeadSha, resolveGitContextForPath } from "./history.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 24 * 1024 * 1024;
const MAX_COMMIT_BODY_CHARS = 2048;
const MAX_CONTRACT_BYTES = 256 * 1024;
const BINARY_PROBE_BYTES = 8192;
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const SAFE_REF_PATTERN = /^(?:WORKING|[0-9a-zA-Z._/~^@{}-]{1,128})$/;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;

export class ParsedGraphLruCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, IntentGraph>();

  constructor(maxEntries = 40) {
    this.maxEntries = maxEntries;
  }

  get(key: string): IntentGraph | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, graph: IntentGraph): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, graph);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

export class AtlasLruCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, HistoryAtlasResult>();

  constructor(maxEntries = 4) {
    this.maxEntries = maxEntries;
  }

  get(key: string): HistoryAtlasResult | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, val: HistoryAtlasResult): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, val);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

export class BlobTextLruCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, string>();

  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
  }

  get(oid: string): string | undefined {
    const hit = this.map.get(oid);
    if (hit === undefined) return undefined;
    this.map.delete(oid);
    this.map.set(oid, hit);
    return hit;
  }

  set(oid: string, text: string): void {
    if (this.map.has(oid)) this.map.delete(oid);
    this.map.set(oid, text);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

export interface HistoryV2Caches {
  parsedGraphs: ParsedGraphLruCache;
  atlas: AtlasLruCache;
  blobs: BlobTextLruCache;
}

export function createHistoryV2Caches(): HistoryV2Caches {
  return {
    parsedGraphs: new ParsedGraphLruCache(40),
    atlas: new AtlasLruCache(4),
    blobs: new BlobTextLruCache(2000),
  };
}

export function clearHistoryV2Caches(caches: HistoryV2Caches): void {
  caches.parsedGraphs.clear();
  caches.atlas.clear();
  caches.blobs.clear();
}

async function runGitAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
}

async function runGitBufferAsync(cwd: string, args: string[], stdinText?: string): Promise<Buffer> {
  return new Promise<Buffer>((resolveBuf, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`git ${args[0] ?? ""} timed out after ${GIT_TIMEOUT_MS}ms`));
    }, GIT_TIMEOUT_MS);

    child.stdout.on("data", (c: Buffer) => {
      totalBytes += c.length;
      if (totalBytes > GIT_MAX_BUFFER) {
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(new Error("git stdout exceeded maxBuffer"));
        return;
      }
      chunks.push(c);
    });
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolveBuf(Buffer.concat(chunks));
      } else {
        const errText = Buffer.concat(errChunks).toString("utf8").trim();
        reject(new Error(errText || `git exited with code ${String(code)}`));
      }
    });
    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

/** 安全校验并解析用户/AI 提供的 git ref（防 `--upload-pack` 等 flag 注入），归约成 40 位 hex SHA 或 `"WORKING"`。 */
export async function resolveSafeGitRef(repoRoot: string, cartexDir: string, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("..") || !SAFE_REF_PATTERN.test(trimmed)) {
    throw new CartexError("invalid-id", `无效或不安全的 Git 引用：${ref}`);
  }
  if (trimmed === "WORKING") return "WORKING";
  const ctx = resolveGitContextForPath(repoRoot, cartexDir);
  if (!ctx) {
    throw new CartexError("not-found", "当前工作区不在 Git 仓库内，无法解析历史引用");
  }
  try {
    const out = (await runGitAsync(ctx.gitRoot, ["rev-parse", "--verify", "--end-of-options", `${trimmed}^{commit}`])).trim();
    if (!FULL_SHA_PATTERN.test(out)) {
      throw new CartexError("not-found", `无法将引用 ${ref} 解析为有效提交`);
    }
    return out.toLowerCase();
  } catch (e) {
    if (e instanceof CartexError) throw e;
    throw new CartexError("not-found", `找不到对应的 Git 提交或标签：${ref}`);
  }
}

function isWantedCartexRel(rel: string): boolean {
  if (rel === "system.yaml") return true;
  if (rel.startsWith("nodes/") && rel.endsWith(".yaml") && !rel.slice(6).includes("/")) return true;
  if (rel.startsWith("edges/") && rel.endsWith(".yaml") && !rel.slice(6).includes("/")) return true;
  if (rel.startsWith("milestones/") && rel.endsWith(".yaml") && !rel.slice(11).includes("/")) return true;
  if (rel.startsWith("notes/") && rel.endsWith(".md") && !rel.slice(6).includes("/")) return true;
  if (rel.startsWith("contracts/")) return true;
  return false;
}

function truncateBody(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_COMMIT_BODY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_COMMIT_BODY_CHARS)}…`;
}

async function readTagsBySha(gitRoot: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  try {
    const raw = await runGitAsync(gitRoot, ["show-ref", "--tags", "-d"]);
    const tagToSha = new Map<string, string>();
    for (const line of raw.split(/\r?\n/)) {
      const m = /^([0-9a-f]{40})\s+refs\/tags\/(.+)$/i.exec(line.trim());
      if (!m) continue;
      const sha = m[1]!.toLowerCase();
      const rawName = m[2]!;
      // annotated tag 的 peeled 指向 `name^{}`，优先级高于 tag object 本身
      if (rawName.endsWith("^{}")) {
        tagToSha.set(rawName.slice(0, -3), sha);
      } else if (!tagToSha.has(rawName)) {
        tagToSha.set(rawName, sha);
      }
    }
    for (const [tag, sha] of tagToSha) {
      const list = out.get(sha) ?? [];
      list.push(tag);
      out.set(sha, list);
    }
    for (const list of out.values()) list.sort();
  } catch {
    // 仓库无标签时 git show-ref --tags 返回退出码 1，属正常情况
  }
  return out;
}

async function readTouchedAdrsBySha(
  gitRoot: string,
  relRepo: string,
  limit: number,
  offset: number,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const adrPrefix = relRepo ? `${relRepo}/docs/adr` : "docs/adr";
  try {
    const raw = await runGitAsync(gitRoot, [
      "log",
      "--first-parent",
      "--name-only",
      `-n`,
      String(limit),
      `--skip=${offset}`,
      "--format=__COMMIT__%H",
      "--",
      adrPrefix,
    ]);
    let curSha: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("__COMMIT__")) {
        curSha = t.slice(10).toLowerCase();
        continue;
      }
      if (curSha && t.endsWith(".md")) {
        const display = relRepo && t.startsWith(`${relRepo}/`) ? t.slice(relRepo.length + 1) : t;
        const arr = result.get(curSha) ?? [];
        if (!arr.includes(display)) arr.push(display);
        result.set(curSha, arr);
      }
    }
  } catch {
    // 忽略无 docs/adr 目录的情况
  }
  return result;
}

interface RawCommitEntry {
  sha: string;
  shortSha: string;
  date: string;
  author: string;
  subject: string;
  commitBody?: string;
  deltas: { status: string; newMode: string; newOid: string; relPath: string }[];
}

function parseRawLogBuffer(buf: Buffer, relCartex: string): RawCommitEntry[] {
  const prefix = `${relCartex}/`;
  const text = buf.toString("utf8");
  const records = text.split("\x1e");
  const entries: RawCommitEntry[] = [];

  for (const rec of records) {
    if (!rec.trim()) continue;
    const nulIdx = rec.indexOf("\0");
    const headerStr = nulIdx === -1 ? rec : rec.slice(0, nulIdx);
    const fields = headerStr.split("\x1f");
    if (fields.length < 5) continue;
    const sha = fields[0]!.trim().toLowerCase();
    if (!FULL_SHA_PATTERN.test(sha)) continue;
    const shortSha = fields[1]!.trim();
    const date = fields[2]!.trim();
    const author = fields[3]!.trim();
    const subject = fields[4]!.trim();
    const commitBody = truncateBody(fields[5] ?? "");

    const deltas: RawCommitEntry["deltas"] = [];
    if (nulIdx !== -1) {
      const rest = rec.slice(nulIdx + 1);
      const tokens = rest.split("\0");
      for (let i = 0; i < tokens.length; i++) {
        const meta = tokens[i]!.trim();
        if (!meta.startsWith(":")) continue;
        // 格式：:<oldMode> <newMode> <oldOid> <newOid> <status>
        const parts = meta.slice(1).split(" ");
        if (parts.length < 5) continue;
        const newMode = parts[1]!;
        const newOid = parts[3]!;
        const status = parts[4]!;
        const fullPath = tokens[i + 1];
        if (!fullPath) continue;
        i++;
        if (!fullPath.startsWith(prefix)) continue;
        const relPath = fullPath.slice(prefix.length);
        if (!isWantedCartexRel(relPath)) continue;
        deltas.push({ status, newMode, newOid, relPath });
      }
    }

    entries.push({
      sha,
      shortSha,
      date,
      author,
      subject,
      ...(commitBody !== undefined ? { commitBody } : {}),
      deltas,
    });
  }
  return entries;
}

async function readCartexTreeOidsAsync(
  gitRoot: string,
  relCartex: string,
  sha: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const prefix = `${relCartex}/`;
  try {
    const buf = await runGitBufferAsync(gitRoot, ["ls-tree", "-r", "-z", sha, "--", relCartex]);
    let start = 0;
    while (start < buf.length) {
      const nul = buf.indexOf(0, start);
      if (nul === -1) break;
      const rec = buf.subarray(start, nul).toString("utf8");
      start = nul + 1;
      const tab = rec.indexOf("\t");
      if (tab === -1) continue;
      const meta = rec.slice(0, tab).split(" ");
      const fullPath = rec.slice(tab + 1);
      if (meta.length < 3) continue;
      const [mode, objType, oid] = meta;
      // 严拒 120000 符号链接，仅接受普通文件 100644 / 100755
      if (objType !== "blob" || !REGULAR_FILE_MODES.has(mode!) || !oid) continue;
      if (!fullPath.startsWith(prefix)) continue;
      const rel = fullPath.slice(prefix.length);
      if (!isWantedCartexRel(rel)) continue;
      out.set(rel, oid);
    }
  } catch {
    // 该提交尚无 .cartex/
  }
  return out;
}

async function fetchMissingBlobsBatchAsync(
  gitRoot: string,
  oids: readonly string[],
  blobCache: BlobTextLruCache,
): Promise<void> {
  const missing = oids.filter((oid) => blobCache.get(oid) === undefined);
  if (missing.length === 0) return;
  const input = `${missing.join("\n")}\n`;
  const out = await runGitBufferAsync(gitRoot, ["cat-file", "--batch"], input);
  let offset = 0;
  for (const oid of missing) {
    const nl = out.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = out.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) continue;
    const lastSp = header.lastIndexOf(" ");
    const prevSp = lastSp > 0 ? header.lastIndexOf(" ", lastSp - 1) : -1;
    if (lastSp === -1 || prevSp === -1) continue;
    const objType = header.slice(prevSp + 1, lastSp);
    const size = Number.parseInt(header.slice(lastSp + 1), 10);
    if (!Number.isFinite(size) || size < 0) break;
    if (objType === "blob") {
      blobCache.set(oid, out.subarray(offset, offset + size).toString("utf8"));
    }
    offset += size + 1;
  }
}

async function batchCheckExternalContractOidsAsync(
  gitRoot: string,
  specs: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (specs.length === 0) return out;
  try {
    const buf = await runGitBufferAsync(gitRoot, ["cat-file", "--batch-check"], `${specs.join("\n")}\n`);
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < specs.length && i < lines.length; i++) {
      const line = lines[i]!;
      if (!line || line.endsWith(" missing")) continue;
      const parts = line.split(" ");
      if (parts.length >= 3 && parts[1] === "blob" && parts[0]) {
        out.set(specs[i]!, parts[0]);
      }
    }
  } catch {
    // 忽略外部契约 OID 探测失败
  }
  return out;
}

function buildGraphFromOidMap(
  oidMap: ReadonlyMap<string, string>,
  blobCache: BlobTextLruCache,
  extOidByPath: ReadonlyMap<string, string>,
): IntentGraph | null {
  if (!oidMap.has("system.yaml")) return null;
  const files = new Map<string, string>();
  for (const [rel, oid] of oidMap) {
    const text = blobCache.get(oid);
    if (text !== undefined) files.set(rel, text);
  }
  // 外部契约仅在 Atlas 阶段注入 OID 占位符指纹（零读大文件），足以精确识别契约变更
  for (const [rel, extOid] of extOidByPath) {
    if (!files.has(rel)) files.set(rel, `__cartex_blob_oid__:${extOid}`);
  }
  const { graph } = parseIntentGraphFromMemory(files, { lenient: true });
  if (graph.system.name === "(system.yaml 无效)") return null;
  return graph;
}

async function hasUncommittedCartexChangesAsync(gitRoot: string, relCartex: string): Promise<boolean> {
  try {
    const out = await runGitAsync(gitRoot, [
      "status",
      "--porcelain",
      "--",
      relCartex,
      `:(exclude)${relCartex}/layout.json`,
      `:(exclude)${relCartex}/.runtime`,
    ]);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * 异步构建 Time Machine v2 历史图集（History Atlas）：
 * - 单次 `git log --first-parent --raw -z` + 窗口最老帧 1 次 `ls-tree` + 去重 `cat-file --batch`；
 * - 复用 Blob OID 解析缓存与两层缓存（`ParsedGraphCache(40)` / `AtlasCache(4)`）；
 * - 产出每帧变更统计、touchedNodeIds、Git Tags、Commit 正文、关联 ADR 与 Canonical Super-Graph 并集。
 */
export async function loadHistoryAtlas(
  repoRoot: string,
  cartexDir: string,
  options: { limit?: number; offset?: number } = {},
  caches?: HistoryV2Caches,
): Promise<HistoryAtlasResult> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const ctx = resolveGitContextForPath(repoRoot, cartexDir);
  if (!ctx) {
    return {
      commits: [],
      unionNodes: [],
      unionEdges: [],
      hasMore: false,
      totalScanned: 0,
      warning: "当前工作区不是 Git 仓库，无法使用架构历史时光机。",
    };
  }

  const headSha = readGitHeadSha(ctx.gitRoot);
  const cacheKey = `${ctx.gitRoot}:${headSha ?? "nohead"}:${offset}:${limit}`;
  const cached = caches?.atlas.get(cacheKey);
  if (cached) {
    const hasWorkingChanges = await hasUncommittedCartexChangesAsync(ctx.gitRoot, ctx.relCartex);
    return { ...cached, hasWorkingChanges };
  }

  let rawLogBuf: Buffer;
  try {
    rawLogBuf = await runGitBufferAsync(ctx.gitRoot, [
      "log",
      "--first-parent",
      "--raw",
      "-z",
      "--no-renames",
      "-n",
      String(limit + 1),
      `--skip=${offset}`,
      "--format=%x1e%H%x1f%h%x1f%aI%x1f%an%x1f%s%x1f%b",
      "--",
      ctx.relCartex,
      `:(exclude)${ctx.relCartex}/layout.json`,
    ]);
  } catch {
    return {
      commits: [],
      unionNodes: [],
      unionEdges: [],
      hasMore: false,
      totalScanned: 0,
      ...(headSha ? { headSha } : {}),
      warning: "当前 Git 仓库尚无任何架构提交记录。",
    };
  }

  const parsedEntries = parseRawLogBuffer(rawLogBuf, ctx.relCartex);
  const hasMore = parsedEntries.length > limit;
  const oldestPrevSha = hasMore ? parsedEntries[limit]!.sha : undefined;
  const windowEntries = hasMore ? parsedEntries.slice(0, limit) : parsedEntries;

  if (windowEntries.length === 0) {
    return {
      commits: [],
      unionNodes: [],
      unionEdges: [],
      hasMore: false,
      totalScanned: 0,
      ...(headSha ? { headSha } : {}),
      warning: offset > 0 ? "已到达最早的架构提交记录。" : "当前仓库尚无触及 .cartex/ 的提交记录。",
    };
  }

  // 并行拉取 Tags、关联 ADR、浅克隆标识与未提交状态
  const [tagsBySha, adrsBySha, shallowFlag, hasWorkingChanges] = await Promise.all([
    readTagsBySha(ctx.gitRoot),
    readTouchedAdrsBySha(ctx.gitRoot, ctx.relRepo, limit, offset),
    runGitAsync(ctx.gitRoot, ["rev-parse", "--is-shallow-repository"])
      .then((s) => s.trim() === "true")
      .catch(() => false),
    hasUncommittedCartexChangesAsync(ctx.gitRoot, ctx.relCartex),
  ]);

  const shallowBoundary = shallowFlag && !hasMore;

  // 正序（旧 → 新）构造每帧的 .cartex/ 文件 OID 映射：仅对最老帧（及其前驱）跑 1 次 ls-tree
  const chronological = [...windowEntries].reverse();
  const oldestSha = chronological[0]!.sha;
  const basePrevTreePromise = oldestPrevSha
    ? readCartexTreeOidsAsync(ctx.gitRoot, ctx.relCartex, oldestPrevSha)
    : Promise.resolve(new Map<string, string>());
  const [oldestTree, prevBoundaryTree] = await Promise.all([
    readCartexTreeOidsAsync(ctx.gitRoot, ctx.relCartex, oldestSha),
    basePrevTreePromise,
  ]);

  const frameTrees = new Map<string, Map<string, string>>();
  let curTree = new Map(oldestTree);
  frameTrees.set(oldestSha, new Map(curTree));

  for (let i = 1; i < chronological.length; i++) {
    const entry = chronological[i]!;
    for (const d of entry.deltas) {
      if (d.status.startsWith("D")) {
        curTree.delete(d.relPath);
      } else if (REGULAR_FILE_MODES.has(d.newMode) && d.newOid && !/^0+$/.test(d.newOid)) {
        curTree.set(d.relPath, d.newOid);
      }
    }
    frameTrees.set(entry.sha, new Map(curTree));
  }

  // 去重所有未缓存的 unique blob OID，单次 cat-file --batch 拉出
  const blobCache = caches?.blobs ?? new BlobTextLruCache(2000);
  const allOids = new Set<string>();
  for (const oid of prevBoundaryTree.values()) allOids.add(oid);
  for (const tree of frameTrees.values()) {
    for (const oid of tree.values()) allOids.add(oid);
  }
  await fetchMissingBlobsBatchAsync(ctx.gitRoot, [...allOids], blobCache);

  // 扫描外部（仓内非 .cartex/）契约引用，用单次 batch-check 获取 OID（绝不读外部契约大文件正文）
  const contractRe = /^\s*contract:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/gm;
  const extSpecPerFrame = new Map<string, { rel: string; spec: string }[]>();
  const allExtSpecs = new Set<string>();
  const collectExtForTree = (sha: string, tree: ReadonlyMap<string, string>) => {
    const list: { rel: string; spec: string }[] = [];
    const seen = new Set<string>();
    for (const [rel, oid] of tree) {
      if (!rel.startsWith("nodes/") || !rel.endsWith(".yaml")) continue;
      const text = blobCache.get(oid);
      if (!text) continue;
      for (const m of text.matchAll(contractRe)) {
        const raw = m[1]?.trim();
        const norm = raw ? normalizeContractRelPath(raw) : null;
        if (!norm || tree.has(norm) || seen.has(norm)) continue;
        seen.add(norm);
        const spec = `${sha}:${ctx.relRepo ? `${ctx.relRepo}/${norm}` : norm}`;
        list.push({ rel: norm, spec });
        allExtSpecs.add(spec);
      }
    }
    extSpecPerFrame.set(sha, list);
  };
  if (oldestPrevSha && prevBoundaryTree.size > 0) collectExtForTree(oldestPrevSha, prevBoundaryTree);
  for (const entry of chronological) {
    collectExtForTree(entry.sha, frameTrees.get(entry.sha)!);
  }
  const extOids = await batchCheckExternalContractOidsAsync(ctx.gitRoot, [...allExtSpecs]);

  const getOrBuildGraph = (sha: string, tree: ReadonlyMap<string, string>): IntentGraph | null => {
    const graphKey = `${ctx.gitRoot}:${sha}`;
    const cachedGraph = caches?.parsedGraphs.get(graphKey);
    if (cachedGraph) return cachedGraph;
    const extMap = new Map<string, string>();
    for (const item of extSpecPerFrame.get(sha) ?? []) {
      const oid = extOids.get(item.spec);
      if (oid) extMap.set(item.rel, oid);
    }
    const built = buildGraphFromOidMap(tree, blobCache, extMap);
    if (built) caches?.parsedGraphs.set(graphKey, built);
    return built;
  };

  let prevGraph: IntentGraph | null =
    oldestPrevSha && prevBoundaryTree.size > 0 ? getOrBuildGraph(oldestPrevSha, prevBoundaryTree) : null;

  const unionNodeMap = new Map<NodeId, HistoryUnionNode>();
  const unionEdgeMap = new Map<string, HistoryUnionEdge>();
  const summariesChrono: HistoryCommitSummary[] = [];

  for (let i = 0; i < chronological.length; i++) {
    const entry = chronological[i]!;
    const tree = frameTrees.get(entry.sha)!;
    const graph = getOrBuildGraph(entry.sha, tree);

    if (graph) {
      // 正序覆盖：每个节点最终保留「最后一次存活帧」的 name / parent / axes（Canonical Super-Graph）
      for (const node of graph.nodes.values()) {
        const unionNode: HistoryUnionNode = {
          id: node.id,
          kind: node.kind,
          name: node.name,
          ...(node.kind === "module" && node.parent ? { parent: node.parent } : {}),
          ...(node.kind === "module" ? { axes: { ...node.axes } } : {}),
        };
        unionNodeMap.set(node.id, unionNode);
      }
      for (const edge of graph.edges.values()) {
        unionEdgeMap.set(edge.id, {
          id: edge.id,
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
        });
      }
    }

    const touchedSet = new Set<NodeId>();
    let stats = {
      addedNodes: 0,
      removedNodes: 0,
      modifiedNodes: 0,
      addedEdges: 0,
      removedEdges: 0,
      modifiedEdges: 0,
      contractChanges: 0,
      rulesChanged: false,
      maturityTransitions: 0,
    };

    if (graph) {
      const isShallowOrigin = i === 0 && shallowBoundary && !oldestPrevSha;
      if (!isShallowOrigin) {
        const diff = diffIntentGraphs(prevGraph, graph, prevGraph ? (i === 0 ? oldestPrevSha ?? null : chronological[i - 1]!.sha) : null, entry.sha);
        let contractChanges = 0;
        let maturityTransitions = 0;
        for (const nd of diff.nodes) {
          touchedSet.add(nd.id);
          if (nd.changedFields.some((f) => f === "contract" || f === "interfaces")) contractChanges++;
          if (nd.previousMaturity && nd.nextMaturity && nd.previousMaturity !== nd.nextMaturity) {
            maturityTransitions++;
          }
        }
        for (const ed of diff.edges) {
          touchedSet.add(ed.from);
          touchedSet.add(ed.to);
        }
        stats = {
          addedNodes: diff.summary.addedNodes,
          removedNodes: diff.summary.removedNodes,
          modifiedNodes: diff.summary.modifiedNodes,
          addedEdges: diff.summary.addedEdges,
          removedEdges: diff.summary.removedEdges,
          modifiedEdges: diff.summary.modifiedEdges,
          contractChanges,
          rulesChanged: diff.rulesChanged,
          maturityTransitions,
        };
      }
      prevGraph = graph;
    }

    const isMilestoneFrame =
      stats.addedNodes > 0 ||
      stats.removedNodes > 0 ||
      stats.contractChanges > 0 ||
      stats.rulesChanged ||
      stats.maturityTransitions > 0 ||
      (tagsBySha.get(entry.sha)?.length ?? 0) > 0;

    summariesChrono.push({
      sha: entry.sha,
      shortSha: entry.shortSha,
      date: entry.date,
      author: entry.author,
      subject: entry.subject,
      ...(entry.commitBody !== undefined ? { commitBody: entry.commitBody } : {}),
      tags: tagsBySha.get(entry.sha) ?? [],
      touchedAdrs: adrsBySha.get(entry.sha) ?? [],
      stats,
      isMilestoneFrame,
      touchedNodeIds: [...touchedSet].sort(),
    });
  }

  const result: HistoryAtlasResult = {
    commits: summariesChrono.reverse(), // 最新在前
    unionNodes: [...unionNodeMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
    unionEdges: [...unionEdgeMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
    hasMore,
    totalScanned: windowEntries.length,
    ...(oldestPrevSha ? { oldestPrevSha } : {}),
    ...(shallowBoundary ? { shallowBoundary: true } : {}),
    ...(headSha ? { headSha } : {}),
    hasWorkingChanges,
  };

  caches?.atlas.set(cacheKey, result);
  return result;
}

/** 校验并规范化契约相对路径，允许 `.cartex/contracts/**` 或仓内相对路径，禁止路径穿越与绝对路径。 */
function resolveContractGitRelPath(
  relCartex: string,
  relRepo: string,
  rawPath: string,
): { displayPath: string; gitPath: string; fsPathParts: string[] } {
  const clean = normalize(rawPath.trim()).replace(/\\/g, "/");
  if (!clean || clean.startsWith("/") || clean.startsWith("../") || clean === ".." || clean.includes("/../")) {
    throw new CartexError("invalid-path", `契约路径非法：${rawPath}`);
  }
  const inCartex = clean.startsWith("contracts/");
  const gitPath = inCartex ? `${relCartex}/${clean}` : relRepo ? `${relRepo}/${clean}` : clean;
  return {
    displayPath: clean,
    gitPath,
    fsPathParts: inCartex ? [clean] : ["..", clean],
  };
}

async function readSafeContractTextAtRef(
  gitRoot: string,
  cartexDir: string,
  repoRoot: string,
  gitPath: string,
  displayPath: string,
  ref: string,
): Promise<{ ok: true; text: string | null } | { ok: false; reason: "too-large" | "binary" }> {
  if (ref === "WORKING") {
    const full = displayPath.startsWith("contracts/")
      ? resolve(cartexDir, displayPath)
      : resolve(repoRoot, displayPath);
    const rootBoundary = displayPath.startsWith("contracts/") ? resolve(cartexDir) : resolve(repoRoot);
    if (!full.startsWith(`${rootBoundary}/`) || !existsSync(full)) {
      return { ok: true, text: null };
    }
    const st = statSync(full);
    if (!st.isFile()) return { ok: true, text: null };
    if (st.size > MAX_CONTRACT_BYTES) return { ok: false, reason: "too-large" };
    const buf = readFileSync(full);
    const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return { ok: false, reason: "binary" };
    }
    return { ok: true, text: buf.toString("utf8") };
  }

  // 历史提交：先通过 ls-tree 检查普通文件模式（拒 120000 软链），再 batch-check 校验体积上限
  let oid: string | null = null;
  try {
    const treeLine = (await runGitAsync(gitRoot, ["ls-tree", "-z", ref, "--", gitPath])).replace(/\0+$/, "");
    if (!treeLine) return { ok: true, text: null };
    const tab = treeLine.indexOf("\t");
    if (tab === -1) return { ok: true, text: null };
    const [mode, objType, objOid] = treeLine.slice(0, tab).split(" ");
    if (objType !== "blob" || !REGULAR_FILE_MODES.has(mode!) || !objOid) {
      return { ok: true, text: null };
    }
    oid = objOid;
  } catch {
    return { ok: true, text: null };
  }

  const checkOut = (await runGitBufferAsync(gitRoot, ["cat-file", "--batch-check"], `${oid}\n`)).toString("utf8").trim();
  const checkParts = checkOut.split(" ");
  if (checkParts.length < 3 || checkParts[1] !== "blob") return { ok: true, text: null };
  const size = Number.parseInt(checkParts[2]!, 10);
  if (!Number.isFinite(size) || size > MAX_CONTRACT_BYTES) {
    return { ok: false, reason: "too-large" };
  }

  const rawBuf = await runGitBufferAsync(gitRoot, ["cat-file", "blob", oid]);
  const probeLen = Math.min(rawBuf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i++) {
    if (rawBuf[i] === 0) return { ok: false, reason: "binary" };
  }
  return { ok: true, text: rawBuf.toString("utf8") };
}

/** 按需懒加载计算两帧之间单个契约文件的行级 Unified Diff（含 256 KiB、软链、二进制与 120 行硬封顶）。 */
export async function loadContractTextDiff(
  repoRoot: string,
  cartexDir: string,
  input: { path: string; fromSha?: string | null; toSha: string; maxLines?: number },
): Promise<ContractTextDiffResult> {
  const ctx = resolveGitContextForPath(repoRoot, cartexDir);
  if (!ctx) {
    throw new CartexError("not-found", "当前工作区不在 Git 仓库内");
  }
  const { displayPath, gitPath } = resolveContractGitRelPath(ctx.relCartex, ctx.relRepo, input.path);
  const toResolved = await resolveSafeGitRef(repoRoot, cartexDir, input.toSha);
  const fromResolved =
    input.fromSha && input.fromSha.trim() ? await resolveSafeGitRef(repoRoot, cartexDir, input.fromSha) : null;

  const [prevRes, nextRes] = await Promise.all([
    fromResolved
      ? readSafeContractTextAtRef(ctx.gitRoot, cartexDir, repoRoot, gitPath, displayPath, fromResolved)
      : Promise.resolve({ ok: true as const, text: null }),
    readSafeContractTextAtRef(ctx.gitRoot, cartexDir, repoRoot, gitPath, displayPath, toResolved),
  ]);

  if (!prevRes.ok) {
    return {
      path: displayPath,
      fromSha: fromResolved,
      toSha: toResolved,
      unifiedDiff: "",
      addedLines: 0,
      removedLines: 0,
      truncated: true,
      reason: prevRes.reason,
    };
  }
  if (!nextRes.ok) {
    return {
      path: displayPath,
      fromSha: fromResolved,
      toSha: toResolved,
      unifiedDiff: "",
      addedLines: 0,
      removedLines: 0,
      truncated: true,
      reason: nextRes.reason,
    };
  }
  if (prevRes.text === null && nextRes.text === null) {
    return {
      path: displayPath,
      fromSha: fromResolved,
      toSha: toResolved,
      unifiedDiff: "",
      addedLines: 0,
      removedLines: 0,
      truncated: false,
      reason: "missing",
    };
  }

  const maxLines = Math.max(10, Math.min(200, Math.floor(input.maxLines ?? 120)));
  const computed = computeUnifiedTextDiff(prevRes.text, nextRes.text, displayPath, maxLines);
  return {
    path: displayPath,
    fromSha: fromResolved,
    toSha: toResolved,
    unifiedDiff: computed.unifiedDiff,
    addedLines: computed.addedLines,
    removedLines: computed.removedLines,
    truncated: computed.truncated,
    ...(computed.truncated ? { reason: "line-limit" as const } : {}),
  };
}
