// L1 结构正确性（100% 确定性）：校验零错误、认领覆盖率与零冲突、非空 paths、可观测依赖精确一致、文档与锚点有效。
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import picomatch from "picomatch";
import {
  isObservable,
  markdownHasAnchor,
  reconcile,
  validateDir,
  type DocLink,
  type DroppedDocLink,
  type EvalL1Report,
  type NodeId,
} from "@cartex/core";
import { listSourceFiles, scan } from "@cartex/probes";

function checkDocLink(repoRoot: string, owner: string, d: DocLink): DroppedDocLink | null {
  const clean = normalize(d.path).replace(/\\/g, "/");
  if (d.path.startsWith("/") || clean.startsWith("../") || clean === "..") {
    return { owner, path: d.path, ...(d.anchor ? { anchor: d.anchor } : {}), reason: "非仓库内相对路径" };
  }
  const full = join(repoRoot, clean);
  if (!existsSync(full) || !statSync(full).isFile()) {
    return { owner, path: clean, ...(d.anchor ? { anchor: d.anchor } : {}), reason: "文件不存在" };
  }
  if (d.anchor !== undefined && /\.(?:md|mdx)$/i.test(clean)) {
    const text = readFileSync(full, "utf8");
    if (!markdownHasAnchor(text, d.anchor)) {
      return { owner, path: clean, anchor: d.anchor, reason: "Markdown 标题锚点不存在" };
    }
  }
  return null;
}

export function evaluateL1(repoRoot: string, cartexDir: string): EvalL1Report {
  const root = resolve(repoRoot);
  const dir = resolve(cartexDir);
  const v = validateDir(dir, { repoRoot: root });
  const validateErrorCount = v.issues.filter((i) => i.severity === "error").length;
  const validateOk = validateErrorCount === 0;

  const sources = listSourceFiles(root);
  const reality = scan(root, v.graph, { files: sources });
  const rec = reconcile(v.graph, reality);
  const claimConflicts = (reality.claimConflicts ?? []).length;

  // 检查每个叶子模块的 paths 至少匹配 1 个真实源码文件
  const parentIds = new Set<NodeId>();
  for (const n of v.graph.nodes.values()) if (n.kind === "module" && n.parent) parentIds.add(n.parent);
  const emptyPathModules: NodeId[] = [];
  for (const n of v.graph.nodes.values()) {
    if (n.kind !== "module" || parentIds.has(n.id)) continue;
    if (!n.paths.length) {
      emptyPathModules.push(n.id);
      continue;
    }
    const matcher = picomatch(n.paths, { dot: true });
    if (!sources.some((f) => matcher(f))) emptyPathModules.push(n.id);
  }
  emptyPathModules.sort();

  // 可观测依赖的精确率与召回率
  const observableIntent = [...v.graph.edges.values()].filter((e) => e.kind === "depends" && isObservable(v.graph, e));
  const intentPairs = new Set(observableIntent.map((e) => `${e.from}->${e.to}`));
  const realityPairs = new Set(reality.dependencies.map((d) => `${d.from}->${d.to}`));
  let tp = 0;
  for (const p of intentPairs) if (realityPairs.has(p)) tp++;
  const edgePrecision = intentPairs.size === 0 ? 1 : tp / intentPairs.size;
  const edgeRecall = realityPairs.size === 0 ? 1 : tp / realityPairs.size;
  const undeclaredCount = rec.diffs.filter((d) => d.kind === "undeclared-dependency").length;
  const unrealizedObservableCount = rec.diffs.filter((d) => d.kind === "unrealized-dependency").length;

  // 文档链接与标题锚点有效率
  const allLinks: { owner: string; link: DocLink }[] = v.graph.system.docs.map((link) => ({ owner: "system", link }));
  for (const n of v.graph.nodes.values()) {
    if (n.kind === "module") for (const link of n.docs) allLinks.push({ owner: n.id, link });
  }
  const brokenDocLinks: DroppedDocLink[] = [];
  for (const { owner, link } of allLinks) {
    const broken = checkDocLink(root, owner, link);
    if (broken) brokenDocLinks.push(broken);
  }
  const totalDocLinks = allLinks.length;
  const validDocLinks = totalDocLinks - brokenDocLinks.length;
  const docLinkValidRatio = totalDocLinks === 0 ? 1 : validDocLinks / totalDocLinks;

  const passed =
    validateOk &&
    claimConflicts === 0 &&
    emptyPathModules.length === 0 &&
    undeclaredCount === 0 &&
    unrealizedObservableCount === 0 &&
    brokenDocLinks.length === 0;

  return {
    validateOk,
    validateErrorCount,
    claimConflicts,
    ownedRatio: rec.coverage.ownedRatio,
    emptyPathModules,
    undeclaredCount,
    unrealizedObservableCount,
    edgePrecision,
    edgeRecall,
    totalDocLinks,
    validDocLinks,
    docLinkValidRatio,
    brokenDocLinks,
    passed,
  };
}
