// JSONC 感知的 tsconfig.json / jsconfig.json 解析器：支持 extends（含数组）、${configDir}、references 与目录级缓存。
import { readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import type { WorkspacePackageInfo } from "@cartex/core";

const toPosix = (p: string) => p.split(sep).join("/");

/** 状态机剥离 JSONC 中的 //、/* *\/ 注释与尾逗号，严格保留双引号字符串内容（不会误截 https:// 等）。 */
export function stripJsonc(input: string): string {
  let out = "";
  let i = 0;
  const len = input.length;
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < len) {
    const ch = input[i]!;
    const next = i + 1 < len ? input[i + 1]! : "";

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        out += ch;
      }
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
      } else {
        if (ch === "\n" || ch === "\r") out += ch;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // 第二遍：剥离字符串外的尾逗号（, 后只跟空白再接 ] 或 }）
  let cleaned = "";
  inString = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (ch === "\\" && j + 1 < out.length) {
        cleaned += out[j + 1]!;
        j++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && (out[k] === " " || out[k] === "\t" || out[k] === "\n" || out[k] === "\r")) k++;
      if (k < out.length && (out[k] === "]" || out[k] === "}")) continue;
    }
    cleaned += ch;
  }

  return cleaned;
}

export function parseJsonc<T = Record<string, unknown>>(text: string): T | null {
  try {
    return JSON.parse(stripJsonc(text)) as T;
  } catch {
    return null;
  }
}

export interface PathMapping {
  pattern: string;
  /** 已解析为相对 repoRoot 的 POSIX 路径（可能含 * 通配符）。 */
  targets: string[];
}

export interface ResolvedTsConfig {
  /** 相对 repoRoot 的 baseUrl（POSIX，空串表示 repoRoot，undefined 表示未设置）。 */
  baseUrl?: string;
  paths: PathMapping[];
}

export type TsConfigCache = Map<string, ResolvedTsConfig | null>;

interface RawTsConfig {
  extends?: string | string[];
  compilerOptions?: {
    baseUrl?: string;
    paths?: Record<string, string[]>;
  };
  references?: Array<{ path?: string }>;
}

function isFilePath(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirPath(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function expandConfigDir(value: string, configDirAbs: string): string {
  return value.replace(/\$\{configDir\}/g, configDirAbs);
}

function toRepoRel(repoRootAbs: string, absPath: string): string | null {
  const rel = toPosix(relative(repoRootAbs, absPath));
  if (rel.startsWith("../") || rel === "..") return null;
  return rel === "" ? "." : rel;
}

function resolveExtendsTarget(
  spec: string,
  fromConfigDirAbs: string,
  repoRootAbs: string,
  workspace?: Map<string, WorkspacePackageInfo>,
): string | null {
  const expanded = expandConfigDir(spec, fromConfigDirAbs);

  const tryFile = (candidate: string): string | null => {
    if (isFilePath(candidate)) return candidate;
    if (!candidate.endsWith(".json") && isFilePath(`${candidate}.json`)) return `${candidate}.json`;
    if (isDirPath(candidate) && isFilePath(join(candidate, "tsconfig.json"))) return join(candidate, "tsconfig.json");
    return null;
  };

  if (expanded.startsWith(".") || expanded.startsWith("/")) {
    return tryFile(resolve(fromConfigDirAbs, expanded));
  }

  // 非相对 extends：在未装 node_modules 的浅克隆仓优先查本仓 workspace 包
  if (workspace) {
    const parts = expanded.split("/");
    const pkgLen = expanded.startsWith("@") ? 2 : 1;
    const pkgName = parts.slice(0, pkgLen).join("/");
    const subpath = parts.slice(pkgLen).join("/");
    const ws = workspace.get(pkgName);
    if (ws) {
      const wsDirAbs = join(repoRootAbs, ws.dir);
      const target = subpath ? join(wsDirAbs, subpath) : join(wsDirAbs, "tsconfig.json");
      const hit = tryFile(target);
      if (hit) return hit;
    }
  }

  // 退回到本仓 node_modules（若存在）
  const nmCandidate = join(repoRootAbs, "node_modules", expanded);
  return tryFile(nmCandidate);
}

interface InternalResolved {
  baseUrlAbs?: string;
  /** pattern -> 已解析为绝对路径的 targets */
  pathsMap: Map<string, string[]>;
}

function loadConfigFile(
  configAbs: string,
  repoRootAbs: string,
  workspace: Map<string, WorkspacePackageInfo> | undefined,
  visited: Set<string>,
  inheritingDirAbs: string,
): InternalResolved | null {
  const norm = resolve(configAbs);
  if (visited.has(norm) || !isFilePath(norm)) return null;
  visited.add(norm);

  let raw: RawTsConfig | null;
  try {
    raw = parseJsonc<RawTsConfig>(readFileSync(norm, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  const configDirAbs = dirname(norm);
  let baseUrlAbs: string | undefined;
  const pathsMap = new Map<string, string[]>();

  // 1. 先处理 extends（TS 5.0 支持数组，后者覆盖前者）
  const extendsList = Array.isArray(raw.extends) ? raw.extends : typeof raw.extends === "string" ? [raw.extends] : [];
  for (const extSpec of extendsList) {
    if (typeof extSpec !== "string" || !extSpec) continue;
    const target = resolveExtendsTarget(extSpec, configDirAbs, repoRootAbs, workspace);
    if (!target) continue;
    const base = loadConfigFile(target, repoRootAbs, workspace, visited, inheritingDirAbs);
    if (!base) continue;
    if (base.baseUrlAbs !== undefined) baseUrlAbs = base.baseUrlAbs;
    for (const [k, v] of base.pathsMap) pathsMap.set(k, v);
  }

  // 2. 当前文件的 compilerOptions
  const opts = raw.compilerOptions;
  if (opts && typeof opts === "object") {
    if (typeof opts.baseUrl === "string" && opts.baseUrl.trim()) {
      const expandedBase = expandConfigDir(opts.baseUrl.trim(), inheritingDirAbs);
      baseUrlAbs = resolve(configDirAbs, expandedBase);
    }
    if (opts.paths && typeof opts.paths === "object") {
      // 无 baseUrl 时 paths 相对声明 paths 的配置文件目录解析；有 baseUrl 时相对 baseUrl 解析
      const pathsBaseAbs = baseUrlAbs ?? configDirAbs;
      for (const [pattern, targets] of Object.entries(opts.paths)) {
        if (!Array.isArray(targets)) continue;
        const resolvedTargets: string[] = [];
        for (const t of targets) {
          if (typeof t !== "string" || !t) continue;
          const expanded = expandConfigDir(t, inheritingDirAbs);
          resolvedTargets.push(resolve(pathsBaseAbs, expanded));
        }
        if (resolvedTargets.length > 0) pathsMap.set(pattern, resolvedTargets);
      }
    }
  }

  // 3. Solution-style references：合并引用配置中的 baseUrl / paths（不覆盖当前已显式声明的项）
  if (Array.isArray(raw.references)) {
    for (const ref of raw.references) {
      if (!ref || typeof ref.path !== "string" || !ref.path) continue;
      const refAbs = resolve(configDirAbs, expandConfigDir(ref.path, configDirAbs));
      const refFile = isFilePath(refAbs)
        ? refAbs
        : isDirPath(refAbs) && isFilePath(join(refAbs, "tsconfig.json"))
          ? join(refAbs, "tsconfig.json")
          : null;
      if (!refFile) continue;
      const refResolved = loadConfigFile(refFile, repoRootAbs, workspace, visited, dirname(refFile));
      if (!refResolved) continue;
      if (baseUrlAbs === undefined && refResolved.baseUrlAbs !== undefined) {
        baseUrlAbs = refResolved.baseUrlAbs;
      }
      for (const [k, v] of refResolved.pathsMap) {
        if (!pathsMap.has(k)) pathsMap.set(k, v);
      }
    }
  }

  return {
    ...(baseUrlAbs !== undefined ? { baseUrlAbs } : {}),
    pathsMap,
  };
}

function finalizeConfig(internal: InternalResolved, repoRootAbs: string): ResolvedTsConfig {
  const baseUrl = internal.baseUrlAbs !== undefined ? (toRepoRel(repoRootAbs, internal.baseUrlAbs) ?? undefined) : undefined;
  const paths: PathMapping[] = [];
  for (const [pattern, absTargets] of internal.pathsMap) {
    const targets: string[] = [];
    for (const abs of absTargets) {
      const rel = toRepoRel(repoRootAbs, abs);
      if (rel) targets.push(rel === "." ? "" : rel);
    }
    if (targets.length > 0) paths.push({ pattern, targets });
  }
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    paths,
  };
}

/** 从源文件所在目录向上就近查找 tsconfig.json / jsconfig.json（止于 repoRoot），带目录级缓存。 */
export function findNearestTsConfig(
  repoRoot: string,
  fromFile: string,
  workspace?: Map<string, WorkspacePackageInfo>,
  cache?: TsConfigCache,
): ResolvedTsConfig | null {
  const repoRootAbs = resolve(repoRoot);
  const startDir = dirname(fromFile);
  const key = startDir === "." ? "" : startDir;
  if (cache?.has(key)) return cache.get(key) ?? null;

  const visitedDirs: string[] = [];
  let curRel = key;
  let found: ResolvedTsConfig | null = null;

  while (true) {
    if (cache?.has(curRel)) {
      found = cache.get(curRel) ?? null;
      break;
    }
    visitedDirs.push(curRel);
    const curAbs = curRel ? join(repoRootAbs, curRel) : repoRootAbs;
    const tsPath = join(curAbs, "tsconfig.json");
    const jsPath = join(curAbs, "jsconfig.json");
    const cfgPath = isFilePath(tsPath) ? tsPath : isFilePath(jsPath) ? jsPath : null;
    if (cfgPath) {
      const internal = loadConfigFile(cfgPath, repoRootAbs, workspace, new Set(), dirname(cfgPath));
      if (internal) found = finalizeConfig(internal, repoRootAbs);
      break;
    }
    if (!curRel) break;
    const parent = dirname(curRel);
    curRel = parent === "." || parent === curRel ? "" : parent;
  }

  if (cache) {
    for (const d of visitedDirs) cache.set(d, found);
  }
  return found;
}

/** 仅按 tsconfig paths 映射尝试把 specifier 展开为候选仓库相对路径（按最长精确/前缀优先）。 */
export function matchTsConfigPaths(config: ResolvedTsConfig, specifier: string): string[] {
  const exact = config.paths.find((m) => !m.pattern.includes("*") && m.pattern === specifier);
  if (exact) return exact.targets;

  let best: { mapping: PathMapping; prefixLen: number; star: string } | null = null;
  for (const m of config.paths) {
    const starIdx = m.pattern.indexOf("*");
    if (starIdx === -1) continue;
    const prefix = m.pattern.slice(0, starIdx);
    const suffix = m.pattern.slice(starIdx + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    if (specifier.length < prefix.length + suffix.length) continue;
    if (!best || prefix.length > best.prefixLen) {
      const star = specifier.slice(prefix.length, suffix.length ? specifier.length - suffix.length : undefined);
      best = { mapping: m, prefixLen: prefix.length, star };
    }
  }

  if (!best) return [];
  return best.mapping.targets.map((t) => toPosix(normalize(t.replace("*", best.star))));
}
