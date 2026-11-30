// 把 import 说明符解析为仓库内的文件、外部节点、未映射的第三方包，或可忽略的内置模块。
import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, normalize, sep } from "node:path";
import picomatch from "picomatch";
import type { IntentGraph, NodeId, WorkspacePackageInfo } from "@cartex/core";
import { findNearestTsConfig, matchTsConfigPaths, type TsConfigCache } from "./tsconfig.ts";

export type Resolution =
  | { type: "file"; file: string }
  | { type: "external"; node: NodeId; packageName: string }
  | { type: "unmapped"; packageName: string }
  | { type: "builtin" }
  | { type: "unresolved" };

export type WorkspacePackage = WorkspacePackageInfo;

export interface ResolveContext {
  tsconfigCache: TsConfigCache;
  /** 目录（相对 repoRoot POSIX，"" 表示根）→ package.json#imports */
  importsCache: Map<string, Record<string, unknown> | null>;
  /** 根 package.json 自引用包信息（不纳入 workspacePackages，仅用于解析如 hono/types 等自引用）。 */
  rootPackage?: WorkspacePackage | null;
}

export function createResolveContext(): ResolveContext {
  return { tsconfigCache: new Map(), importsCache: new Map() };
}

const toPosix = (p: string) => p.split(sep).join("/");
const BUILTINS = new Set(builtinModules);
const TS_FOR_JS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
  ".jsx": [".tsx"],
  ".d.ts": [".ts", ".tsx"],
  ".d.mts": [".mts"],
  ".d.cts": [".cts"],
};
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".d.mts", ".d.cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];

/** 记录 workspace 包对应的 package.json#exports（不污染核心 WorkspacePackageInfo 序列化结构）。 */
const workspaceExports = new WeakMap<WorkspacePackage, unknown>();

/** 无显式 workspace 声明时，回退扫描排除的非核心示例/测试/基准子目录。 */
const NON_WORKSPACE_DIR_RE =
  /(?:^|\/)(?:examples?|templates?|fixtures?|bench(?:marks?|es)?|e2e|runtime-tests|__tests__|tests?|demos?)(?:\/|$)/i;

function isFile(root: string, rel: string): boolean {
  const full = join(root, rel);
  return existsSync(full) && statSync(full).isFile();
}

/** 按 NodeNext 习惯解析一个仓库内路径：原样、.js/.d.ts → .ts、补扩展名、目录 index。 */
export function resolvePath(root: string, rel: string): string | null {
  const p = toPosix(normalize(rel));
  if (p.startsWith("../") || p === "..") return null; // 仓库之外
  const candidates = [p];
  for (const [ext, tsList] of Object.entries(TS_FOR_JS)) {
    if (p.endsWith(ext)) {
      for (const ts of tsList) candidates.push(p.slice(0, -ext.length) + ts);
    }
  }
  for (const ext of EXTENSIONS) candidates.push(p + ext);
  for (const ext of EXTENSIONS) candidates.push(`${p}/index${ext}`);
  return candidates.find((c) => isFile(root, c)) ?? null;
}

/** 未构建浅克隆仓的 dist/lib/build -> src 回退解析。 */
function resolveWithDistFallback(root: string, pkgDir: string, target: string): string | null {
  const direct = resolvePath(root, join(pkgDir, target));
  if (direct) return direct;

  const cleaned = target.replace(/^\.\//, "");
  // 匹配 dist/esm/...、dist/cjs/...、dist/types/...、dist/...、lib/...、build/...
  const distPatterns = [
    /^(?:dist|build|lib)\/(?:esm|cjs|mjs|types|dts|src)\/(.+)$/,
    /^(?:dist|build|lib)\/(.+)$/,
  ];
  for (const re of distPatterns) {
    const m = cleaned.match(re);
    if (!m?.[1]) continue;
    const srcHit = resolvePath(root, join(pkgDir, "src", m[1]));
    if (srcHit) return srcHit;
    const rootHit = resolvePath(root, join(pkgDir, m[1]));
    if (rootHit) return rootHit;
  }
  return null;
}

/** `@scope/name/sub` → { name: "@scope/name", subpath: "sub" }。 */
export function splitPackage(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split("/");
  const n = specifier.startsWith("@") ? 2 : 1;
  return { name: parts.slice(0, n).join("/"), subpath: parts.slice(n).join("/") };
}

function extractTargetStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string" && value) {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) extractTargetStrings(item, out);
  } else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    for (const k of ["source", "types", "import", "default", "node", "require", "browser", "module"]) {
      if (k in o) extractTargetStrings(o[k], out);
    }
    // 兜底其他自定义条件键
    for (const [k, v] of Object.entries(o)) {
      if (!["source", "types", "import", "default", "node", "require", "browser", "module"].includes(k)) {
        extractTargetStrings(v, out);
      }
    }
  }
  return out;
}

function collectEntryCandidates(pkg: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof pkg.source === "string") out.push(pkg.source);
  const exp = pkg.exports;
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const o = exp as Record<string, unknown>;
    extractTargetStrings("." in o ? o["."] : o, out);
  } else {
    extractTargetStrings(exp, out);
  }
  if (typeof pkg.module === "string") out.push(pkg.module);
  if (typeof pkg.main === "string") out.push(pkg.main);
  // 未构建的 TS 仓库中 dist 尚不存在时，回退到常见源码入口
  out.push("src/index", "index");
  return out;
}

/** 从 package.json#exports 解析子路径（支持精确匹配、* 通配与 dist -> src 回退）。 */
function resolveExportsSubpath(root: string, ws: WorkspacePackage, subpath: string): string | null {
  const exp = workspaceExports.get(ws);
  if (!exp || typeof exp !== "object" || Array.isArray(exp)) return null;
  const o = exp as Record<string, unknown>;
  const reqKey = `./${subpath}`;

  // 1. 精确匹配
  if (reqKey in o) {
    for (const target of extractTargetStrings(o[reqKey])) {
      const hit = resolveWithDistFallback(root, ws.dir, target);
      if (hit) return hit;
    }
  }

  // 2. 通配符匹配（按前缀最长优先）
  let best: { key: string; prefixLen: number; star: string; value: unknown } | null = null;
  for (const [key, value] of Object.entries(o)) {
    const starIdx = key.indexOf("*");
    if (starIdx === -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (!reqKey.startsWith(prefix) || !reqKey.endsWith(suffix)) continue;
    if (reqKey.length < prefix.length + suffix.length) continue;
    if (!best || prefix.length > best.prefixLen) {
      const star = reqKey.slice(prefix.length, suffix.length ? reqKey.length - suffix.length : undefined);
      best = { key, prefixLen: prefix.length, star, value };
    }
  }
  if (best) {
    for (const target of extractTargetStrings(best.value)) {
      const expanded = target.replace(/\*/g, best.star);
      const hit = resolveWithDistFallback(root, ws.dir, expanded);
      if (hit) return hit;
    }
  }
  return null;
}

/** 解析根 pnpm-workspace.yaml 的 packages 列表（轻量无额外依赖）。 */
function readPnpmWorkspaceGlobs(root: string): string[] | null {
  const p = join(root, "pnpm-workspace.yaml");
  if (!existsSync(p) || !statSync(p).isFile()) return null;
  let text: string;
  try {
    text = readFileSync(p, "utf8");
  } catch {
    return null;
  }
  const globs: string[] = [];
  let inPackages = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!inPackages) {
      if (/^\s*packages\s*:\s*$/.test(line)) inPackages = true;
      continue;
    }
    if (/^\S/.test(line) && line.trim()) break; // 下一个顶层键
    const m = line.match(/^\s*-\s*(.+?)\s*$/);
    if (!m?.[1]) continue;
    const val = m[1].replace(/^['"]|['"]$/g, "").replace(/\/+$/, "");
    if (val) globs.push(val);
  }
  return globs.length > 0 ? globs : null;
}

/** 解析根 package.json#workspaces。 */
function readPackageJsonWorkspaceGlobs(root: string): string[] | null {
  const p = join(root, "package.json");
  if (!existsSync(p) || !statSync(p).isFile()) return null;
  try {
    const pkg = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    const ws = pkg.workspaces;
    const arr = Array.isArray(ws)
      ? ws
      : ws && typeof ws === "object" && Array.isArray((ws as Record<string, unknown>).packages)
        ? ((ws as Record<string, unknown>).packages as unknown[])
        : null;
    if (!arr) return null;
    const globs = arr
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim().replace(/\/+$/, ""));
    return globs.length > 0 ? globs : null;
  } catch {
    return null;
  }
}

function buildWorkspaceMatcher(root: string): ((dir: string) => boolean) | null {
  const globs = readPnpmWorkspaceGlobs(root) ?? readPackageJsonWorkspaceGlobs(root);
  if (!globs) return null;
  const includes = globs.filter((g) => !g.startsWith("!"));
  const excludes = globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1).replace(/\/+$/, ""));
  if (includes.length === 0) return null;
  const matchInc = picomatch(includes, { dot: true });
  const matchExc = excludes.length > 0 ? picomatch(excludes, { dot: true }) : () => false;
  return (dir: string) => matchInc(dir) && !matchExc(dir);
}

/** 从文件清单中的 package.json 发现 workspace 包（不含仓库根目录的 package.json）。 */
export function discoverWorkspacePackages(root: string, files: readonly string[]): Map<string, WorkspacePackage> {
  const out = new Map<string, WorkspacePackage>();
  const wsMatcher = buildWorkspaceMatcher(root);

  for (const f of files) {
    if (!f.endsWith("package.json") || f === "package.json" || f.includes("node_modules/")) continue;
    const dir = dirname(f);
    if (wsMatcher) {
      if (!wsMatcher(dir)) continue;
    } else if (NON_WORKSPACE_DIR_RE.test(dir)) {
      continue;
    }
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(join(root, f), "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string" || out.has(pkg.name)) continue;
    let entry: string | null = null;
    for (const c of collectEntryCandidates(pkg)) {
      entry = resolveWithDistFallback(root, dir, c);
      if (entry) break;
    }
    const description = typeof pkg.description === "string" && pkg.description.trim() ? pkg.description.trim() : undefined;
    const info: WorkspacePackage = {
      name: pkg.name,
      dir,
      ...(entry ? { entry } : {}),
      ...(description ? { description } : {}),
    };
    if (pkg.exports !== undefined) workspaceExports.set(info, pkg.exports);
    out.set(pkg.name, info);
  }
  return out;
}

/** 向上查找最近的 package.json#imports（含仓库根目录），解析 `#*` Subpath Imports。 */
function resolveSubpathImport(
  root: string,
  fromFile: string,
  specifier: string,
  ctx?: ResolveContext,
): string | null {
  let curRel = dirname(fromFile);
  if (curRel === ".") curRel = "";

  while (true) {
    let importsObj: Record<string, unknown> | null | undefined = ctx?.importsCache.get(curRel);
    if (importsObj === undefined) {
      const pkgPath = curRel ? join(root, curRel, "package.json") : join(root, "package.json");
      if (existsSync(pkgPath) && statSync(pkgPath).isFile()) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
          importsObj =
            pkg.imports && typeof pkg.imports === "object" && !Array.isArray(pkg.imports)
              ? (pkg.imports as Record<string, unknown>)
              : null;
        } catch {
          importsObj = null;
        }
      } else {
        importsObj = null;
      }
      ctx?.importsCache.set(curRel, importsObj);
    }

    if (importsObj) {
      // 1. 精确匹配
      if (specifier in importsObj) {
        for (const target of extractTargetStrings(importsObj[specifier])) {
          if (target.startsWith(".") || target.startsWith("/")) {
            const hit = resolveWithDistFallback(root, curRel, target);
            if (hit) return hit;
          }
        }
      }
      // 2. 通配符匹配
      let best: { prefixLen: number; star: string; value: unknown } | null = null;
      for (const [key, value] of Object.entries(importsObj)) {
        const starIdx = key.indexOf("*");
        if (starIdx === -1) continue;
        const prefix = key.slice(0, starIdx);
        const suffix = key.slice(starIdx + 1);
        if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
        if (specifier.length < prefix.length + suffix.length) continue;
        if (!best || prefix.length > best.prefixLen) {
          const star = specifier.slice(prefix.length, suffix.length ? specifier.length - suffix.length : undefined);
          best = { prefixLen: prefix.length, star, value };
        }
      }
      if (best) {
        for (const target of extractTargetStrings(best.value)) {
          const expanded = target.replace(/\*/g, best.star);
          if (expanded.startsWith(".") || expanded.startsWith("/")) {
            const hit = resolveWithDistFallback(root, curRel, expanded);
            if (hit) return hit;
          }
        }
      }
      // 找到含 imports 的最近 package.json 后即停止继续向上
      return null;
    }

    if (!curRel) break;
    const parent = dirname(curRel);
    curRel = parent === "." || parent === curRel ? "" : parent;
  }
  return null;
}

function getRootPackage(root: string, ctx?: ResolveContext): WorkspacePackage | null {
  if (ctx && ctx.rootPackage !== undefined) return ctx.rootPackage;
  const pkgPath = join(root, "package.json");
  let info: WorkspacePackage | null = null;
  if (existsSync(pkgPath) && statSync(pkgPath).isFile()) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      if (typeof pkg.name === "string" && pkg.name.trim()) {
        let entry: string | null = null;
        for (const c of collectEntryCandidates(pkg)) {
          entry = resolveWithDistFallback(root, ".", c);
          if (entry) break;
        }
        info = { name: pkg.name, dir: ".", ...(entry ? { entry } : {}) };
        if (pkg.exports !== undefined) workspaceExports.set(info, pkg.exports);
      }
    } catch {
      info = null;
    }
  }
  if (ctx) ctx.rootPackage = info;
  return info;
}

/** 外部节点的 packages → 节点 ID。 */
export function externalPackageMap(intent: IntentGraph): Map<string, NodeId> {
  const out = new Map<string, NodeId>();
  for (const n of intent.nodes.values()) if (n.kind === "external") for (const p of n.packages) out.set(p, n.id);
  return out;
}

export function resolveSpecifier(
  root: string,
  fromFile: string,
  specifier: string,
  workspace: Map<string, WorkspacePackage>,
  externals: Map<string, NodeId>,
  ctx?: ResolveContext,
): Resolution {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const rel = specifier.startsWith("/") ? specifier.slice(1) : join(dirname(fromFile), specifier);
    const file = resolvePath(root, rel);
    return file ? { type: "file", file } : { type: "unresolved" };
  }
  if (specifier.startsWith("node:") || BUILTINS.has(specifier.split("/")[0]!)) return { type: "builtin" };

  // #* Subpath Imports（就近 package.json#imports，含根目录）
  if (specifier.startsWith("#")) {
    const hit = resolveSubpathImport(root, fromFile, specifier, ctx);
    if (hit) return { type: "file", file: hit };
    // 若未在 imports 命中，也允许回退尝试 tsconfig paths（少数项目用 tsconfig paths 配 #*）
    const tsCfg = findNearestTsConfig(root, fromFile, workspace, ctx?.tsconfigCache);
    if (tsCfg) {
      for (const cand of matchTsConfigPaths(tsCfg, specifier)) {
        const file = resolvePath(root, cand);
        if (file) return { type: "file", file };
      }
    }
    return { type: "unresolved" };
  }

  // 1. 优先尝试 tsconfig paths（消除 @/*、~/* 等被误判为 unmapped）
  const tsCfg = findNearestTsConfig(root, fromFile, workspace, ctx?.tsconfigCache);
  let matchedPathAlias = false;
  if (tsCfg && tsCfg.paths.length > 0) {
    const pathCandidates = matchTsConfigPaths(tsCfg, specifier);
    if (pathCandidates.length > 0) {
      matchedPathAlias = true;
      for (const cand of pathCandidates) {
        const file = resolvePath(root, cand);
        if (file) return { type: "file", file };
      }
    }
  }

  // 2. Workspace 包与根包自引用（支持 exports 子路径、通配符与 dist -> src 回退）
  const { name, subpath } = splitPackage(specifier);
  const rootPkg = getRootPackage(root, ctx);
  const ws = workspace.get(name) ?? (rootPkg?.name === name ? rootPkg : undefined);
  if (ws) {
    const file = subpath
      ? (resolveExportsSubpath(root, ws, subpath) ??
          resolvePath(root, join(ws.dir, subpath)) ??
          resolvePath(root, join(ws.dir, "src", subpath)))
      : (ws.entry ?? null);
    return file ? { type: "file", file } : { type: "unresolved" };
  }

  // 若已命中明确的内部路径别名（如 @/*、~/*）但目标文件尚未构建生成，归类为 unresolved 而非第三方 unmapped 包
  if (matchedPathAlias && (specifier.startsWith("@/") || specifier.startsWith("~/"))) {
    return { type: "unresolved" };
  }

  // 3. tsconfig baseUrl 回退（仅当实际命中仓库内源码文件时）
  if (tsCfg?.baseUrl !== undefined) {
    const rel = tsCfg.baseUrl === "." ? specifier : join(tsCfg.baseUrl, specifier);
    const file = resolvePath(root, rel);
    if (file) return { type: "file", file };
  }

  // 4. 外部节点与未映射包
  const ext = externals.get(name);
  if (ext) return { type: "external", node: ext, packageName: name };
  return { type: "unmapped", packageName: name };
}
