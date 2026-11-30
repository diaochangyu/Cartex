// 确定性骨架（skeleton）：从 FileGraph 划分互不重叠的候选模块单元、公开入口导出符号、单元间引用计数与候选外部包。
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import picomatch from "picomatch";
import type { CandidateExternal, CandidateUnit, CandidateUnitEdge, FileGraph, InferTask, NodeId } from "@cartex/core";
import { isTestFile, parseImports, scanFileGraph } from "@cartex/probes";

/** 把包名或目录名规范化为合法的节点 ID（小写字母、数字、单连字符）。 */
export function toNodeId(raw: string): NodeId {
  const stripped = raw.replace(/^@[^/]+\//, "");
  const slug = stripped
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "module";
}

function uniqueId(desired: string, taken: Set<string>): NodeId {
  const base = toNodeId(desired);
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

function titleCase(id: string): string {
  return id
    .split("-")
    .map((w) => (w.length <= 3 && /^(cli|mcp|llm|api|ui|sdk|db|ast|dom|id)$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

const SKIP_TOP_DIRS = new Set([
  "test",
  "tests",
  "__tests__",
  "fixtures",
  "examples",
  "example",
  "docs_src",
  "bench",
  "benches",
  "benchmarks",
  "e2e",
  "cypress",
  "playwright",
]);

/** 即使存在 workspace 包，仍需为根部未归属源码补建候选单元的常见顶层应用目录。 */
const APP_TOP_DIRS = new Set([
  "src",
  "app",
  "pages",
  "components",
  "lib",
  "server",
  "client",
  "api",
  "hooks",
  "utils",
  "styles",
  "config",
  "types",
  "actions",
  "routes",
  "features",
  "modules",
  "services",
  "store",
  "state",
  "shared",
  "common",
]);

const MAX_CANDIDATE_EXTERNALS = 40;

interface RawUnit {
  unitId: string;
  rawName: string;
  baseDir: string;
  paths: string[];
  entry?: string;
  description?: string;
}

/** 为包含嵌套子目录的父包计算互不重叠的精确路径前缀（如根 Cargo [package]+[workspace] 收缩为 crates/core/** + build.rs）。 */
function computeNonOverlappingPaths(
  wsDir: string,
  matched: readonly string[],
  nestedDirs: readonly string[],
): string[] {
  const out = new Set<string>();
  const hasNestedUnder = (prefix: string) =>
    nestedDirs.some((nd) => nd === prefix || nd.startsWith(`${prefix}/`));

  for (const f of matched) {
    const rel = wsDir === "." ? f : f.slice(wsDir.length + 1);
    const segs = rel.split("/");
    if (segs.length === 1) {
      out.add(f);
      continue;
    }
    let chosen: string | null = null;
    for (let len = 1; len < segs.length; len++) {
      const sub = segs.slice(0, len).join("/");
      const fullPrefix = wsDir === "." ? sub : `${wsDir}/${sub}`;
      if (!hasNestedUnder(fullPrefix)) {
        chosen = `${fullPrefix}/**`;
        break;
      }
    }
    out.add(chosen ?? f);
  }
  return [...out].sort();
}

function attachOrCreateTestUnits(units: RawUnit[], sources: readonly string[], claimedFiles: Set<string>): void {
  const testDirs = ["tests", "test"] as const;
  for (const td of testDirs) {
    const unclaimed = sources.filter((f) => !claimedFiles.has(f) && f.startsWith(`${td}/`));
    if (unclaimed.length === 0) continue;
    for (const f of unclaimed) claimedFiles.add(f);
    if (units.length === 1) {
      units[0]!.paths = [...new Set([...units[0]!.paths, `${td}/**`])];
    } else {
      const rootUnit = units.find((u) => u.baseDir === ".");
      if (rootUnit) {
        rootUnit.paths = [...new Set([...rootUnit.paths, `${td}/**`])];
      } else {
        units.push({
          unitId: `dir:${td}`,
          rawName: td,
          baseDir: td,
          paths: [`${td}/**`],
        });
      }
    }
  }
}

function discoverRawUnits(fg: FileGraph): RawUnit[] {
  const sources = fg.sourceFiles;
  if (!sources.length) return [];

  const wsMatches = (wsDir: string, f: string) => (wsDir === "." ? true : f.startsWith(`${wsDir}/`));

  // 1. 优先使用包含源码文件的 workspace 包（按目录长度降序，且根包 `.` 放最后避免嵌套包冲突）
  const wsWithSources = fg.workspacePackages
    .filter((ws) => !ws.dir.startsWith("spikes/") && sources.some((f) => wsMatches(ws.dir, f)))
    .sort((a, b) => {
      if (a.dir === "." && b.dir !== ".") return 1;
      if (b.dir === "." && a.dir !== ".") return -1;
      return b.dir.length - a.dir.length || a.dir.localeCompare(b.dir);
    });

  if (wsWithSources.length >= 2) {
    const units: RawUnit[] = [];
    const claimedFiles = new Set<string>();
    for (const ws of wsWithSources) {
      const matched = sources.filter((f) => wsMatches(ws.dir, f) && !claimedFiles.has(f));
      if (!matched.length) continue;
      // 根混合包跳过 examples/bench/docs_src 等非核心顶层目录（保留 tests/）
      const filteredMatched =
        ws.dir === "."
          ? matched.filter((f) => {
              const slash = f.indexOf("/");
              if (slash <= 0) return true;
              const top = f.slice(0, slash);
              return top === "tests" || top === "test" || (!SKIP_TOP_DIRS.has(top) && top !== "spikes");
            })
          : matched;
      if (!filteredMatched.length) continue;
      for (const f of filteredMatched) claimedFiles.add(f);

      const nestedDirs = units
        .filter((u) => (ws.dir === "." ? u.baseDir !== "." : u.baseDir.startsWith(`${ws.dir}/`)))
        .map((u) => u.baseDir);
      const paths =
        nestedDirs.length === 0 && ws.dir !== "."
          ? [`${ws.dir}/**`]
          : computeNonOverlappingPaths(ws.dir, filteredMatched, nestedDirs);

      units.push({
        unitId: ws.dir === "." ? `pkg:${ws.name}` : `pkg:${ws.dir}`,
        rawName: ws.name,
        baseDir: ws.dir,
        paths,
        ...(ws.entry ? { entry: ws.entry } : {}),
        ...(ws.description ? { description: ws.description } : {}),
      });
    }
    // 补建未归属的根 src/ 或顶层应用目录（app/、pages/、components/、lib/ 等）
    const unclaimedTopDirs = new Set<string>();
    for (const f of sources) {
      if (claimedFiles.has(f)) continue;
      const slash = f.indexOf("/");
      if (slash <= 0) continue;
      const top = f.slice(0, slash);
      if (APP_TOP_DIRS.has(top)) unclaimedTopDirs.add(top);
    }
    for (const top of [...unclaimedTopDirs].sort()) {
      const topFiles = sources.filter((f) => !claimedFiles.has(f) && f.startsWith(`${top}/`));
      if (!topFiles.length) continue;
      for (const f of topFiles) claimedFiles.add(f);
      units.push({
        unitId: `dir:${top}`,
        rawName: top,
        baseDir: top,
        paths: [`${top}/**`],
      });
    }
    attachOrCreateTestUnits(units, sources, claimedFiles);
    return units.sort((a, b) => a.baseDir.localeCompare(b.baseDir));
  }

  // 2. 单包仓库：若 src/ 下有多个子目录则按子目录划分，否则按顶层源码目录划分
  const srcFiles = sources.filter((f) => f.startsWith("src/"));
  if (srcFiles.length > 0) {
    const subDirs = new Set<string>();
    const rootSrcFiles: string[] = [];
    for (const f of srcFiles) {
      const rest = f.slice("src/".length);
      const slash = rest.indexOf("/");
      if (slash > 0) {
        const sub = rest.slice(0, slash);
        if (!SKIP_TOP_DIRS.has(sub)) subDirs.add(sub);
      } else {
        rootSrcFiles.push(f);
      }
    }
    if (subDirs.size >= 2) {
      const units: RawUnit[] = [...subDirs].sort().map((sub) => ({
        unitId: `dir:src/${sub}`,
        rawName: sub,
        baseDir: `src/${sub}`,
        paths: [`src/${sub}/**`],
      }));
      if (rootSrcFiles.length > 0) {
        units.unshift({
          unitId: "dir:src-root",
          rawName: "entry",
          baseDir: "src",
          paths: ["src/*.*"],
        });
      }
      const claimed = new Set(sources.filter((f) => f.startsWith("src/")));
      attachOrCreateTestUnits(units, sources, claimed);
      return units;
    }
    const paths = ["src/**"];
    if (sources.some((f) => f.startsWith("test/"))) paths.push("test/**");
    if (sources.some((f) => f.startsWith("tests/"))) paths.push("tests/**");
    const ws0 = fg.workspacePackages[0];
    return [
      {
        unitId: "dir:src",
        rawName: ws0?.name ?? "core",
        baseDir: "src",
        paths,
        ...(ws0?.entry ? { entry: ws0.entry } : {}),
        ...(ws0?.description ? { description: ws0.description } : {}),
      },
    ];
  }

  // 3. 没有 src/ 的仓库：按顶层目录划分，并保留根包文件（dir:root）与顶层 tests/ 归属
  const topDirs = new Set<string>();
  const rootFiles: string[] = [];
  for (const f of sources) {
    const slash = f.indexOf("/");
    if (slash > 0) {
      const top = f.slice(0, slash);
      if (!SKIP_TOP_DIRS.has(top) && top !== "spikes") topDirs.add(top);
    } else {
      rootFiles.push(f);
    }
  }
  if (topDirs.size >= 1) {
    const wsByDir = new Map(fg.workspacePackages.map((w) => [w.dir, w]));
    const units: RawUnit[] = [...topDirs].sort().map((top) => {
      const ws = wsByDir.get(top);
      return {
        unitId: `dir:${top}`,
        rawName: ws?.name ?? top,
        baseDir: top,
        paths: [`${top}/**`],
        ...(ws?.entry ? { entry: ws.entry } : {}),
        ...(ws?.description ? { description: ws.description } : {}),
      };
    });
    if (rootFiles.length > 0) {
      units.unshift({
        unitId: "dir:root",
        rawName: "root",
        baseDir: ".",
        paths: ["*.*"],
      });
    }
    const claimed = new Set<string>();
    for (const u of units) {
      const m = picomatch(u.paths, { dot: true });
      for (const f of sources) if (m(f)) claimed.add(f);
    }
    attachOrCreateTestUnits(units, sources, claimed);
    return units;
  }
  return [{ unitId: "dir:root", rawName: "app", baseDir: ".", paths: ["*.*"] }];
}

function findPublicEntries(unit: RawUnit, matchedFiles: string[]): string[] {
  if (unit.entry && matchedFiles.includes(unit.entry)) return [unit.entry];
  const base = unit.baseDir === "." ? "" : `${unit.baseDir}/`;
  const candidates = [
    `${base}src/index.ts`,
    `${base}src/index.tsx`,
    `${base}src/index.mts`,
    `${base}src/index.js`,
    `${base}src/index.mjs`,
    `${base}index.ts`,
    `${base}index.tsx`,
    `${base}index.mts`,
    `${base}index.js`,
    `${base}index.mjs`,
    `${base}__init__.py`,
    `${base}src/__init__.py`,
    `${base}src/lib.rs`,
    `${base}src/main.rs`,
    `${base}lib.rs`,
    `${base}main.rs`,
  ];
  const found = candidates.filter((c) => matchedFiles.includes(c));
  if (found.length) return [found[0]!];
  const nonTest = matchedFiles.filter((f) => !isTestFile(f));
  // Go 包：优先取目录同名 .go 或 doc.go 作为导出符号提取入口
  if (nonTest.length > 0 && nonTest.every((f) => f.endsWith(".go"))) {
    const dirName = unit.baseDir === "." ? "" : basename(unit.baseDir);
    const preferred = dirName ? `${base}${dirName}.go` : undefined;
    const hit =
      (preferred && nonTest.includes(preferred) ? preferred : undefined) ??
      (nonTest.includes(`${base}doc.go`) ? `${base}doc.go` : undefined) ??
      nonTest[0]!;
    return [hit];
  }
  return nonTest.length <= 3 ? nonTest : nonTest.slice(0, 1);
}

function computeSubDirs(baseDir: string, matchedFiles: string[]): { dir: string; fileCount: number }[] {
  const counts = new Map<string, number>();
  const prefix = baseDir === "." ? "" : `${baseDir}/`;
  const srcPrefix = `${prefix}src/`;
  const useSrc = matchedFiles.some((f) => f.startsWith(srcPrefix));
  const anchor = useSrc ? srcPrefix : prefix;
  for (const f of matchedFiles) {
    if (!f.startsWith(anchor)) continue;
    const rest = f.slice(anchor.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) continue;
    const sub = `${anchor}${rest.slice(0, slash)}`;
    counts.set(sub, (counts.get(sub) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([dir, fileCount]) => ({ dir, fileCount }))
    .sort((a, b) => b.fileCount - a.fileCount || a.dir.localeCompare(b.dir))
    .slice(0, 12);
}

function computeSubDirSummary(
  baseDir: string,
  matchedFiles: string[],
): { dir: string; fileCount: number; children?: { dir: string; fileCount: number }[] }[] | undefined {
  if (matchedFiles.length < 12) return undefined;
  const topDirs = computeSubDirs(baseDir, matchedFiles);
  if (!topDirs.length) return undefined;
  return topDirs.map(({ dir, fileCount }) => {
    if (fileCount < 4) return { dir, fileCount };
    const prefix = `${dir}/`;
    const childCounts = new Map<string, number>();
    for (const f of matchedFiles) {
      if (!f.startsWith(prefix)) continue;
      const rest = f.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash <= 0) continue;
      const child = `${prefix}${rest.slice(0, slash)}`;
      childCounts.set(child, (childCounts.get(child) ?? 0) + 1);
    }
    const children = [...childCounts.entries()]
      .map(([cDir, cCount]) => ({ dir: cDir, fileCount: cCount }))
      .sort((a, b) => b.fileCount - a.fileCount || a.dir.localeCompare(b.dir))
      .slice(0, 8);
    return children.length > 0 ? { dir, fileCount, children } : { dir, fileCount };
  });
}

export const INFER_TASK_INSTRUCTIONS = [
  "请基于上述确定性代码骨架产出 JSON 格式的 InferRefinement（严禁输出任何连线 edges，所有连线将由 probes.scan 从真实代码确定性生成）：",
  "1. generatorId：填写当前代理与模型标识（如 'agy-subagent:pro'），用于后续盲评独立性校验。",
  "2. modules：支持任意深度的自然语义嵌套（通过 parent 指定父容器模块 ID，构成无环 DAG）：",
  "   - 所有被引用为 parent 的父模块必须是纯容器：unitIds 必须为空（[] 或省略），且不得填 subDirs / shallowDirs（落盘后 paths 为空）。",
  "   - 所有叶子模块必须通过 unitIds 引用一个或多个候选单元（合并），或对大型单元使用 subDirs（递归子目录）和/或 shallowDirs（非递归顶层文件，如 shallowDirs: ['src/jsx'] 认领 src/jsx/*.*，避免拆分单元时同级入口文件沦为 unowned）；所有 ID 必须匹配 ^[a-z0-9]+(-[a-z0-9]+)*$，不得使两个叶子模块认领重叠文件。",
  "   - 叶子模块若省略某个维度（axes），将自动继承最近祖先父容器的对应维度值。",
  "3. docs：只能引用任务包 docs 列表中真实存在的 path 与 anchor，不要凭空编造路径或标题锚点。",
  "4. externals：只保留具有架构边界意义的第三方能力（如宿主 SDK、数据库客户端、AI SDK、核心渲染引擎），忽略通用小工具库与测试开发依赖。",
  "5. system.axes 与 system.rules：如有清晰分层（如 foundation / analysis / interface 或 base / editor / ui），用维度与 forbid/only 规则表达。",
].join("\n");

/** 构建确定性反向生成任务包。 */
export function prepareInferTask(repoRoot: string, fg: FileGraph = scanFileGraph(repoRoot)): InferTask {
  const rawUnits = discoverRawUnits(fg);
  const takenIds = new Set<string>();
  const fileOwner = new Map<string, string>();
  const units: CandidateUnit[] = [];

  for (const raw of rawUnits) {
    const match = picomatch(raw.paths, { dot: true });
    // 确保不会抢占前面单元已认领的文件
    const matched = fg.sourceFiles.filter((f) => !fileOwner.has(f) && match(f));
    if (!matched.length) continue;
    for (const f of matched) fileOwner.set(f, raw.unitId);

    const suggestedId = uniqueId(raw.rawName, takenIds);
    const publicEntries = findPublicEntries(raw, matched);
    const exported = new Set<string>();
    for (const pub of publicEntries) {
      try {
        const parsed = parseImports(pub, readFileSync(join(repoRoot, pub), "utf8"));
        for (const sym of parsed.exportedNames) exported.add(sym);
      } catch {
        // 忽略个别无法读取的文件
      }
    }

    const relatedDocs = fg.docFiles
      .filter((d) => (raw.baseDir !== "." && d.path.startsWith(`${raw.baseDir}/`)) || d.path.toLowerCase().includes(suggestedId))
      .map((d) => d.path)
      .slice(0, 6);

    const leadFromReadme = fg.docFiles.find((d) => dirname(d.path) === raw.baseDir && /^readme\.md$/i.test(basename(d.path)))?.lead;
    const description = raw.description ?? leadFromReadme;

    const subDirSummary = computeSubDirSummary(raw.baseDir, matched);
    units.push({
      unitId: raw.unitId,
      suggestedId,
      suggestedName: titleCase(suggestedId),
      paths: raw.paths,
      publicEntries,
      exportedSymbols: [...exported].slice(0, 25),
      subDirs: computeSubDirs(raw.baseDir, matched),
      ...(subDirSummary ? { subDirSummary } : {}),
      fileCount: matched.length,
      ...(description ? { description } : {}),
      relatedDocs,
    });
  }

  // 汇总单元间引用计数（跳过测试文件发起的引用）
  const edgeCounts = new Map<string, number>();
  for (const e of fg.fileEdges) {
    if (isTestFile(e.from)) continue;
    const fromU = fileOwner.get(e.from);
    const toU = fileOwner.get(e.to);
    if (!fromU || !toU || fromU === toU) continue;
    const key = `${fromU}-->${toU}`;
    edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
  }
  const unitEdges: CandidateUnitEdge[] = [...edgeCounts.entries()]
    .map(([k, importCount]) => {
      const [fromUnit, toUnit] = k.split("-->") as [string, string];
      return { fromUnit, toUnit, importCount };
    })
    .sort((a, b) => a.fromUnit.localeCompare(b.fromUnit) || a.toUnit.localeCompare(b.toUnit));

  // 汇总第三方包（跳过测试文件发起的测试框架引用，如 vitest / pytest / testify）
  const TEST_LIB_RE =
    /^(?:vitest|jest|@testing-library\/|chai|mocha|pytest|_pytest|unittest|hypothesis|stretchr\/testify|github\.com\/stretchr\/testify|proptest|quickcheck|criterion|rstest)/;
  const extByPkg = new Map<string, { units: Set<string>; count: number }>();
  for (const p of fg.packageImports) {
    const fromU = fileOwner.get(p.from);
    if (!fromU) continue;
    if (isTestFile(p.from) && TEST_LIB_RE.test(p.packageName)) {
      continue;
    }
    const rec = extByPkg.get(p.packageName) ?? { units: new Set<string>(), count: 0 };
    rec.units.add(fromU);
    rec.count++;
    extByPkg.set(p.packageName, rec);
  }
  const candidateExternals: CandidateExternal[] = [...extByPkg.entries()]
    .map(([packageName, v]) => ({ packageName, importedByUnits: [...v.units].sort(), importCount: v.count }))
    .sort((a, b) => b.importedByUnits.length - a.importedByUnits.length || b.importCount - a.importCount || a.packageName.localeCompare(b.packageName))
    .slice(0, MAX_CANDIDATE_EXTERNALS);

  // 控制任务包体积：文档最多保留前 40 份核心文档（根文档、docs/、各包 README），每份最多 20 个标题
  const prioritizedDocs = [...fg.docFiles]
    .sort((a, b) => docPriority(a.path) - docPriority(b.path) || a.path.localeCompare(b.path))
    .slice(0, 40)
    .map((d) => ({ ...d, headings: d.headings.slice(0, 20) }));

  return {
    kind: "cartex-infer-task/v0",
    repoName: basename(repoRoot) || "repository",
    units,
    unitEdges,
    candidateExternals,
    docs: prioritizedDocs,
    instructions: INFER_TASK_INSTRUCTIONS,
  };
}

function docPriority(path: string): number {
  const lower = path.toLowerCase();
  const depth = path.split("/").length;
  if (depth === 1 && /^(architecture|readme|glossary|agents|claude|contributing)\.md$/.test(lower)) return 0;
  if (lower.startsWith("docs/") && !lower.includes("/examples/")) return 1;
  if (/^packages\/[^/]+\/readme\.md$/.test(lower)) return 2;
  if (/^apps\/[^/]+\/readme\.md$/.test(lower) || /^apps\/dotcom\/[^/]+\/readme\.md$/.test(lower)) return 3;
  if (lower.includes("/examples/") || lower.startsWith("templates/")) return 6;
  if (lower.endsWith("/readme.md") && depth <= 3) return 4;
  return 5;
}
