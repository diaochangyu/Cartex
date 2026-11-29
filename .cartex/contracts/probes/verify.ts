// probes#verify（L2 契约）：运行 verify_cmd 读取 JUnit XML，按 [AC:<条款ID>] 计算验收覆盖矩阵。
import type { CoverageMatrix, IntentGraph, ModuleNode, TestResult } from "../../../packages/core/src/index.ts";
import type { VerifyOptions } from "../../../packages/probes/src/index.ts";

export interface ProbesVerifyContract {
  verify(repoRoot: string, intent: IntentGraph, nodeId: string, options?: VerifyOptions): CoverageMatrix;
  parseJUnit(xml: string): TestResult[];
  buildCoverageMatrix(node: ModuleNode, tests: TestResult[], command: string, exitCode: number): CoverageMatrix;
  criteriaTags(name: string): string[];
  writeCoverageSnapshot(cartexDir: string, matrix: CoverageMatrix): string;
}
