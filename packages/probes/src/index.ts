// @cartex/probes 的对外入口：现实探针。只依赖 @cartex/core。
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoverageMatrix, RealityGraph } from "@cartex/core";

export { scan, scanFileGraph, claimFiles, type Claims, type ScanOptions } from "./scan.ts";
export { verify, parseJUnit, buildCoverageMatrix, criteriaTags, type VerifyOptions } from "./verify.ts";
export { parseImports, type ImportRef, type ParseResult } from "./parse.ts";
export { isDocFile, isSourceFile, isTestFile, listFiles, listSourceFiles, SOURCE_EXTENSIONS } from "./files.ts";
export {
  findProbeForFile,
  getLanguageProbes,
  registerLanguageProbe,
  tsJsProbe,
  type LanguageProbe,
  type ProbeResolveResult,
} from "./language-probe.ts";
export { pythonProbe, PYTHON_STDLIB } from "./lang-python.ts";
export { goProbe } from "./lang-go.ts";
export { rustProbe } from "./lang-rust.ts";
export { stripJsonc, parseJsonc, findNearestTsConfig, matchTsConfigPaths, type ResolvedTsConfig, type TsConfigCache } from "./tsconfig.ts";
export { createResolveContext, discoverWorkspacePackages, resolvePath, resolveSpecifier, type ResolveContext } from "./resolve.ts";

function atomicWriteJson(file: string, data: unknown): void {
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}

/** 把现实图快照原子写入 `.cartex/.runtime/reality.json`（数据节点 reality-snapshot）。 */
export function writeRealitySnapshot(cartexDir: string, reality: RealityGraph): string {
  const dir = join(cartexDir, ".runtime");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "reality.json");
  atomicWriteJson(file, reality);
  return file;
}

/** 把覆盖矩阵原子写入 `.cartex/.runtime/verify/<node>.json`。 */
export function writeCoverageSnapshot(cartexDir: string, matrix: CoverageMatrix): string {
  const dir = join(cartexDir, ".runtime", "verify");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${matrix.node}.json`);
  atomicWriteJson(file, matrix);
  return file;
}
