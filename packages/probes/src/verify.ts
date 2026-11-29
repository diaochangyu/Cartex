// verify：运行 verify_cmd，读取 JUnit XML，按 [AC:<条款ID>] 计算验收覆盖矩阵（ADR-0006、ADR-0015）。
// 不修改任何成熟度：是否把节点设为 verified 由后续阶段的传播与审批机制决定。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { CartexError, type CoverageMatrix, type CriterionCoverage, type IntentGraph, type ModuleNode, type TestResult } from "@cartex/core";

const TAG = /\[AC:([a-z0-9]+(?:-[a-z0-9]+)*)\]/g;

export function criteriaTags(name: string): string[] {
  return [...new Set([...name.matchAll(TAG)].map((m) => m[1]!))];
}

type XmlNode = Record<string, unknown>;

function collectTestcases(node: unknown, out: XmlNode[]): void {
  if (Array.isArray(node)) {
    for (const n of node) collectTestcases(n, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const [k, v] of Object.entries(node as XmlNode)) {
    if (k === "testcase") for (const tc of Array.isArray(v) ? v : [v]) out.push((tc ?? {}) as XmlNode);
    else if (typeof v === "object") collectTestcases(v, out);
  }
}

/** 解析 JUnit XML；failure / error 视为失败，skipped 视为跳过。 */
export function parseJUnit(xml: string): TestResult[] {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", allowBooleanAttributes: true });
  const doc = parser.parse(xml) as unknown;
  const cases: XmlNode[] = [];
  collectTestcases(doc, cases);
  return cases.map((tc) => {
    const name = String(tc.name ?? "");
    const status = "failure" in tc || "error" in tc ? "failed" : "skipped" in tc ? "skipped" : "passed";
    return { name, ...(tc.classname !== undefined ? { classname: String(tc.classname) } : {}), status, criteria: criteriaTags(name) };
  });
}

export function buildCoverageMatrix(node: ModuleNode, tests: TestResult[], command: string, exitCode: number): CoverageMatrix {
  const known = new Set(node.criteria.map((c) => c.id));
  const criteria: CriterionCoverage[] = node.criteria.map((c) => {
    const linked = tests.filter((t) => t.criteria.includes(c.id)).map((t) => ({ name: t.name, status: t.status }));
    const status = linked.some((t) => t.status === "passed") ? "covered" : linked.length ? "failing" : "uncovered";
    return { criterion: c.id, confirmed: c.confirmed, status, tests: linked };
  });
  const unknownTags = tests.flatMap((t) => t.criteria.filter((c) => !known.has(c)).map((criterion) => ({ test: t.name, criterion })));
  return {
    node: node.id,
    command,
    exitCode,
    tests,
    criteria,
    unknownTags,
    complete: exitCode === 0 && criteria.every((c) => c.status === "covered"),
  };
}

export interface VerifyOptions {
  /** JUnit XML 的存放目录，默认 `<repoRoot>/.cartex/.runtime/verify`。 */
  outDir?: string;
  /** verify_cmd 执行超时（毫秒），默认 120000（2 分钟），防止挂死阻塞 stdio。 */
  timeoutMs?: number;
}

/** 运行模块的 verify_cmd。命令通过环境变量 CARTEX_JUNIT 得知 JUnit XML 应写到哪里。 */
export function verify(repoRoot: string, intent: IntentGraph, nodeId: string, options: VerifyOptions = {}): CoverageMatrix {
  const node = intent.nodes.get(nodeId);
  if (!node || node.kind !== "module") throw new CartexError("not-found", `模块 ${nodeId} 不存在`);
  if (!node.verify_cmd) throw new CartexError("no-verify-cmd", `模块 ${nodeId} 没有声明 verify_cmd`);
  const outDir = resolve(options.outDir ?? join(repoRoot, ".cartex/.runtime/verify"));
  mkdirSync(outDir, { recursive: true });
  const junit = join(outDir, `${nodeId}.xml`);
  rmSync(junit, { force: true });
  const r = spawnSync(node.verify_cmd, {
    cwd: repoRoot,
    shell: true,
    encoding: "utf8",
    env: { ...process.env, CARTEX_JUNIT: junit },
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs ?? 120_000,
  });
  if (!existsSync(junit)) {
    const tail = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim().split("\n").slice(-10).join("\n");
    throw new CartexError("no-junit", `${nodeId} 的 verify_cmd 没有把 JUnit XML 写到 $CARTEX_JUNIT（${junit}），退出码 ${r.status}\n${tail}`);
  }
  return buildCoverageMatrix(node, parseJUnit(readFileSync(junit, "utf8")), node.verify_cmd, r.status ?? 1);
}
