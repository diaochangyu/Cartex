// @cartex/probes 的对外入口：现实探针。只依赖 @cartex/core。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoverageMatrix, RealityGraph } from "@cartex/core";

export { scan, scanFileGraph, claimFiles, type Claims, type ScanOptions } from "./scan.ts";
export { verify, parseJUnit, buildCoverageMatrix, criteriaTags, type VerifyOptions } from "./verify.ts";
export { parseImports, type ImportRef, type ParseResult } from "./parse.ts";
export { isDocFile, isSourceFile, isTestFile, listFiles, listSourceFiles, SOURCE_EXTENSIONS } from "./files.ts";
export { stripJsonc, parseJsonc, findNearestTsConfig, matchTsConfigPaths, type ResolvedTsConfig, type TsConfigCache } from "./tsconfig.ts";
export { createResolveContext, discoverWorkspacePackages, resolvePath, resolveSpecifier, type ResolveContext } from "./resolve.ts";

/** 把现实图快照写入 `.cartex/.runtime/reality.json`（数据节点 reality-snapshot）。 */
export function writeRealitySnapshot(cartexDir: string, reality: RealityGraph): string {
  const dir = join(cartexDir, ".runtime");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "reality.json");
  writeFileSync(file, `${JSON.stringify(reality, null, 2)}\n`);
  return file;
}

/** 把覆盖矩阵写入 `.cartex/.runtime/verify/<node>.json`。 */
export function writeCoverageSnapshot(cartexDir: string, matrix: CoverageMatrix): string {
  const dir = join(cartexDir, ".runtime", "verify");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${matrix.node}.json`);
  writeFileSync(file, `${JSON.stringify(matrix, null, 2)}\n`);
  return file;
}
