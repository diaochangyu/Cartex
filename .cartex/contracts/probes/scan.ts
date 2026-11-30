// probes#scan（L2 契约）：多语言 LanguageProbe SPI、确定性文件级扫描 scanFileGraph、文件认领 claimFiles 与模块级现实图汇总 scan。
import type { FileGraph, IntentGraph, RealityGraph } from "../../../packages/core/src/index.ts";
import type { Claims, LanguageProbe, ParseResult, ScanOptions } from "../../../packages/probes/src/index.ts";

export type { LanguageProbe };

export interface ProbesScanContract {
  scanFileGraph(repoRoot: string, options?: ScanOptions): FileGraph;
  scan(repoRoot: string, intent: IntentGraph, options?: ScanOptions): RealityGraph;
  claimFiles(intent: IntentGraph, files: readonly string[]): Claims;
  parseImports(file: string, text: string): ParseResult;
  isTestFile(file: string): boolean;
  registerLanguageProbe(probe: LanguageProbe): void;
  writeRealitySnapshot(cartexDir: string, reality: RealityGraph): string;
}
