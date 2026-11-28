// scan：认领文件、解析 import、汇总为模块级现实图。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import type { ClaimConflict, IntentGraph, NodeId, RealityDependency, RealityGraph, RealityPenetration } from "@cartex/core";
import { listFiles, isSourceFile } from "./files.ts";
import { parseImports } from "./parse.ts";
import { discoverWorkspacePackages, externalPackageMap, resolveSpecifier } from "./resolve.ts";

export interface Claims {
  /** 文件 → 唯一的认领节点。 */
  owner: Map<string, NodeId>;
  conflicts: ClaimConflict[];
  unowned: string[];
}

/** 按 paths 认领文件。模块与探索都可以认领；一个文件最多属于一个节点。 */
export function claimFiles(intent: IntentGraph, files: readonly string[]): Claims {
  const matchers: { id: NodeId; match: (f: string) => boolean }[] = [];
  for (const n of intent.nodes.values()) {
    if ((n.kind === "module" || n.kind === "spike") && n.paths.length) matchers.push({ id: n.id, match: picomatch(n.paths, { dot: true }) });
  }
  const owner = new Map<string, NodeId>();
  const conflicts: ClaimConflict[] = [];
  const unowned: string[] = [];
  for (const f of files) {
    const claimants = matchers.filter((m) => m.match(f)).map((m) => m.id);
    if (claimants.length === 1) owner.set(f, claimants[0]!);
    else if (claimants.length === 0) unowned.push(f);
    else conflicts.push({ file: f, claimants: claimants.sort() });
  }
  return { owner, conflicts, unowned };
}

export interface ScanOptions {
  /** 只扫描这些文件（默认：仓库中全部源码文件）。 */
  files?: string[];
}

/** 扫描仓库，推导现实图。repoRoot 是 `.cartex/` 所在的目录。 */
export function scan(repoRoot: string, intent: IntentGraph, options: ScanOptions = {}): RealityGraph {
  const all = listFiles(repoRoot);
  const sources = options.files ?? all.filter(isSourceFile);
  const claims = claimFiles(intent, sources);
  const workspace = discoverWorkspacePackages(repoRoot, all);
  const externals = externalPackageMap(intent);
  const publicMatchers = new Map<NodeId, (f: string) => boolean>();
  for (const n of intent.nodes.values()) {
    if (n.kind === "module") publicMatchers.set(n.id, n.public.length ? picomatch(n.public) : () => false);
  }
  // 被多个节点认领的文件不参与依赖汇总，但仍可作为引用目标定位到某个节点：此处一律跳过
  const ownerOf = (file: string) => claims.owner.get(file);

  const deps = new Map<string, RealityDependency>();
  const penetrations: RealityPenetration[] = [];
  const unmapped = new Map<string, Set<string>>();

  for (const file of sources) {
    const from = ownerOf(file);
    const fromNode = from ? intent.nodes.get(from) : undefined;
    if (!from || fromNode?.kind !== "module") continue; // 只汇总模块的依赖
    const { imports } = parseImports(file, readFileSync(join(repoRoot, file), "utf8"));
    for (const imp of imports) {
      const r = resolveSpecifier(repoRoot, file, imp.specifier, workspace, externals);
      let to: NodeId | undefined;
      if (r.type === "external") to = r.node;
      else if (r.type === "unmapped") {
        const set = unmapped.get(r.packageName) ?? new Set<string>();
        set.add(file);
        unmapped.set(r.packageName, set);
      } else if (r.type === "file") {
        to = ownerOf(r.file);
        if (to && to !== from && intent.nodes.get(to)?.kind === "module" && !publicMatchers.get(to)!(r.file)) {
          penetrations.push({ from, to, file, target: r.file, line: imp.line });
        }
      }
      if (!to || to === from) continue;
      const key = `${from}->${to}`;
      const dep = deps.get(key) ?? { from, to, evidence: [] };
      dep.evidence.push({ file, line: imp.line, specifier: imp.specifier });
      deps.set(key, dep);
    }
  }

  return {
    dependencies: [...deps.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    penetrations: penetrations.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0)),
    unownedFiles: claims.unowned,
    totalFiles: sources.length,
    claimConflicts: claims.conflicts,
    unmappedPackages: [...unmapped.entries()]
      .map(([name, files]) => ({ name, files: [...files].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
