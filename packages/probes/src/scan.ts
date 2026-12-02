// scanFileGraph（无意图图时的确定性文件级扫描）与 scan（按意图图认领并汇总为模块级现实图）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import {
  extractMarkdownHeadings,
  type ClaimConflict,
  type DocFileInfo,
  type FileEdge,
  type FileGraph,
  type IntentGraph,
  type NodeId,
  type PackageImport,
  type RealityDependency,
  type RealityGraph,
  type RealityPenetration,
  type WorkspacePackageInfo,
} from "@cartex/core";
import { isDocFile, isSourceFile, isTestFile, listFiles } from "./files.ts";
import { findProbeForFile, getLanguageProbes } from "./language-probe.ts";
import { externalPackageMap } from "./resolve.ts";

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

function extractLead(markdown: string): string | undefined {
  let inFence = false;
  for (const raw of markdown.replace(/\r\n/g, "\n").split("\n\n")) {
    const block = raw.trim();
    if (!block) continue;
    if (block.startsWith("```") || block.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || block.startsWith("#") || block.startsWith(">") || block.startsWith("|") || block.startsWith("<!--") || block.startsWith("---")) {
      continue;
    }
    const oneLine = block.replace(/\s+/g, " ").trim();
    if (oneLine.length >= 8) return oneLine.slice(0, 240);
  }
  return undefined;
}

function scanDocFile(repoRoot: string, path: string): DocFileInfo | null {
  let text: string;
  try {
    text = readFileSync(join(repoRoot, path), "utf8");
  } catch {
    return null;
  }
  const headings = extractMarkdownHeadings(text);
  const title = headings.find((h) => h.level === 1)?.text ?? headings[0]?.text;
  const lead = extractLead(text);
  return {
    path,
    ...(title ? { title } : {}),
    ...(lead ? { lead } : {}),
    headings,
  };
}

export interface ScanOptions {
  /** 只扫描这些源码文件（默认：仓库中全部源码文件）。 */
  files?: string[];
}

/** 在尚无意图图时确定性扫描仓库：源码文件、Markdown 标题锚点、多语言 workspace 包、文件级引用与第三方包引用。 */
export function scanFileGraph(repoRoot: string, options: ScanOptions = {}): FileGraph {
  const all = listFiles(repoRoot);
  const sourceFiles = options.files ?? all.filter(isSourceFile);
  const docFiles = all
    .filter(isDocFile)
    .map((f) => scanDocFile(repoRoot, f))
    .filter((d): d is DocFileInfo => d !== null);

  // 汇总所有已注册语言探针发现的 workspace 包（按 dir 去重，保留先发现者）
  const workspaceByDir = new Map<string, WorkspacePackageInfo>();
  const probes = getLanguageProbes();
  for (const probe of probes) {
    if (!probe.discoverPackages) continue;
    for (const pkg of probe.discoverPackages(repoRoot, all)) {
      if (!workspaceByDir.has(pkg.dir)) workspaceByDir.set(pkg.dir, pkg);
    }
  }
  const workspacePackages = [...workspaceByDir.values()].sort((a, b) => a.dir.localeCompare(b.dir));

  // 按需为本次扫描实际命中的语言探针构建上下文缓存
  const ctxByProbe = new Map<string, unknown>();
  const fileEdges: FileEdge[] = [];
  const packageImports: PackageImport[] = [];

  for (const file of sourceFiles) {
    const probe = findProbeForFile(file);
    if (!probe) continue;
    if (!ctxByProbe.has(probe.id)) {
      ctxByProbe.set(probe.id, probe.createContext ? probe.createContext(repoRoot, all, workspacePackages) : undefined);
    }
    let text: string;
    try {
      text = readFileSync(join(repoRoot, file), "utf8");
    } catch {
      continue;
    }
    const res = probe.parseAndResolve(repoRoot, file, text, ctxByProbe.get(probe.id));
    fileEdges.push(...res.fileEdges);
    packageImports.push(...res.packageImports);
  }

  return {
    sourceFiles,
    docFiles,
    workspacePackages,
    fileEdges,
    packageImports,
  };
}

/** 扫描仓库，按意图图认领并汇总为模块级现实图。repoRoot 是 `.cartex/` 所在的父目录。 */
export function scan(repoRoot: string, intent: IntentGraph, options: ScanOptions = {}): RealityGraph {
  const fg = scanFileGraph(repoRoot, options);
  const claims = claimFiles(intent, fg.sourceFiles);
  const externals = externalPackageMap(intent);
  const publicMatchers = new Map<NodeId, (f: string) => boolean>();
  for (const n of intent.nodes.values()) {
    if (n.kind === "module") publicMatchers.set(n.id, n.public.length ? picomatch(n.public) : () => false);
  }
  const ownerOf = (file: string) => claims.owner.get(file);
  const isModule = (id: NodeId | undefined): id is NodeId => Boolean(id && intent.nodes.get(id)?.kind === "module");

  const deps = new Map<string, RealityDependency>();
  const penetrations: RealityPenetration[] = [];
  const unmapped = new Map<string, Set<string>>();

  const recordDep = (from: NodeId, to: NodeId, file: string, line: number, specifier: string) => {
    const key = `${from}->${to}`;
    const dep = deps.get(key) ?? { from, to, evidence: [] };
    dep.evidence.push({ file, line, specifier });
    deps.set(key, dep);
  };

  for (const edge of fg.fileEdges) {
    if (isTestFile(edge.from)) continue;
    const from = ownerOf(edge.from);
    if (!isModule(from)) continue;
    const to = ownerOf(edge.to);
    if (!to || to === from) continue;
    if (isModule(to) && !publicMatchers.get(to)!(edge.to)) {
      penetrations.push({ from, to, file: edge.from, target: edge.to, line: edge.line });
    }
    recordDep(from, to, edge.from, edge.line, edge.specifier);
  }

  for (const pkgImp of fg.packageImports) {
    if (isTestFile(pkgImp.from)) continue;
    const from = ownerOf(pkgImp.from);
    if (!isModule(from)) continue;
    const extNode = externals.get(pkgImp.packageName);
    if (extNode) {
      recordDep(from, extNode, pkgImp.from, pkgImp.line, pkgImp.specifier);
    } else {
      const set = unmapped.get(pkgImp.packageName) ?? new Set<string>();
      set.add(pkgImp.from);
      unmapped.set(pkgImp.packageName, set);
    }
  }

  for (const dep of deps.values()) {
    dep.evidence.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || (a.specifier ?? "").localeCompare(b.specifier ?? ""));
  }

  return {
    dependencies: [...deps.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    penetrations: penetrations.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0)),
    unownedFiles: claims.unowned,
    totalFiles: fg.sourceFiles.length,
    claimConflicts: claims.conflicts,
    unmappedPackages: [...unmapped.entries()]
      .map(([name, files]) => ({ name, files: [...files].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
