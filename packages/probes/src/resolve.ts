// 把 import 说明符解析为仓库内的文件、外部节点、未映射的第三方包，或可忽略的内置模块。
import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, normalize, sep } from "node:path";
import type { IntentGraph, NodeId, WorkspacePackageInfo } from "@cartex/core";

export type Resolution =
  | { type: "file"; file: string }
  | { type: "external"; node: NodeId; packageName: string }
  | { type: "unmapped"; packageName: string }
  | { type: "builtin" }
  | { type: "unresolved" };

export type WorkspacePackage = WorkspacePackageInfo;

const toPosix = (p: string) => p.split(sep).join("/");
const BUILTINS = new Set(builtinModules);
const TS_FOR_JS: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".mjs": [".mts"], ".cjs": [".cts"], ".jsx": [".tsx"] };
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];

function isFile(root: string, rel: string): boolean {
  const full = join(root, rel);
  return existsSync(full) && statSync(full).isFile();
}

/** 按 NodeNext 习惯解析一个仓库内路径：原样、.js → .ts、补扩展名、目录 index。 */
export function resolvePath(root: string, rel: string): string | null {
  const p = toPosix(normalize(rel));
  if (p.startsWith("../")) return null; // 仓库之外
  const candidates = [p];
  for (const [js, tsList] of Object.entries(TS_FOR_JS)) if (p.endsWith(js)) for (const ts of tsList) candidates.push(p.slice(0, -js.length) + ts);
  for (const ext of EXTENSIONS) candidates.push(p + ext);
  for (const ext of EXTENSIONS) candidates.push(`${p}/index${ext}`);
  return candidates.find((c) => isFile(root, c)) ?? null;
}

/** `@scope/name/sub` → { name: "@scope/name", subpath: "sub" }。 */
export function splitPackage(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split("/");
  const n = specifier.startsWith("@") ? 2 : 1;
  return { name: parts.slice(0, n).join("/"), subpath: parts.slice(n).join("/") };
}

function collectEntryCandidates(pkg: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v) out.push(v);
    else if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      for (const k of ["source", "types", "import", "default", "node", "require"]) if (k in o) push(o[k]);
    }
  };
  if (typeof pkg.source === "string") out.push(pkg.source);
  const exp = pkg.exports;
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const o = exp as Record<string, unknown>;
    push("." in o ? o["."] : o);
  } else push(exp);
  if (typeof pkg.module === "string") out.push(pkg.module);
  if (typeof pkg.main === "string") out.push(pkg.main);
  // 未构建的 TS 仓库中 dist 尚不存在时，回退到常见源码入口
  out.push("src/index", "index");
  return out;
}

/** 从文件清单中的 package.json 发现 workspace 包（不含仓库根目录的 package.json）。 */
export function discoverWorkspacePackages(root: string, files: readonly string[]): Map<string, WorkspacePackage> {
  const out = new Map<string, WorkspacePackage>();
  for (const f of files) {
    if (!f.endsWith("package.json") || f === "package.json" || f.includes("node_modules/")) continue;
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(join(root, f), "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string" || out.has(pkg.name)) continue;
    const dir = dirname(f);
    let entry: string | null = null;
    for (const c of collectEntryCandidates(pkg)) {
      entry = resolvePath(root, join(dir, c));
      if (entry) break;
    }
    const description = typeof pkg.description === "string" && pkg.description.trim() ? pkg.description.trim() : undefined;
    out.set(pkg.name, {
      name: pkg.name,
      dir,
      ...(entry ? { entry } : {}),
      ...(description ? { description } : {}),
    });
  }
  return out;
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
): Resolution {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const rel = specifier.startsWith("/") ? specifier.slice(1) : join(dirname(fromFile), specifier);
    const file = resolvePath(root, rel);
    return file ? { type: "file", file } : { type: "unresolved" };
  }
  if (specifier.startsWith("node:") || BUILTINS.has(specifier.split("/")[0]!)) return { type: "builtin" };
  const { name, subpath } = splitPackage(specifier);
  const ws = workspace.get(name);
  if (ws) {
    const file = subpath
      ? (resolvePath(root, join(ws.dir, subpath)) ?? resolvePath(root, join(ws.dir, "src", subpath)))
      : (ws.entry ?? null);
    return file ? { type: "file", file } : { type: "unresolved" };
  }
  const ext = externals.get(name);
  if (ext) return { type: "external", node: ext, packageName: name };
  return { type: "unmapped", packageName: name };
}
