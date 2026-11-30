// LanguageProbe SPI：多语言同步词法/导入探针扩展点，内置 TS/JS（oxc-parser）并支持注册 Python/Go/Rust 及第三方探针。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FileEdge, NodeId, PackageImport, WorkspacePackageInfo } from "@cartex/core";
import { goProbe } from "./lang-go.ts";
import { pythonProbe } from "./lang-python.ts";
import { rustProbe } from "./lang-rust.ts";
import { parseTsJsImports, type ParseResult } from "./parse.ts";
import {
  createResolveContext,
  discoverWorkspacePackages,
  resolveSpecifier,
  type ResolveContext,
} from "./resolve.ts";

export interface ProbeResolveResult {
  fileEdges: FileEdge[];
  packageImports: PackageImport[];
}

/**
 * 语言探针 SPI（100% 同步，禁止引入 WASM 或异步初始化）。
 * 每种语言实现文件扩展名、测试文件判定、包/workspace 发现、单文件解析与导入目标解析。
 */
export interface LanguageProbe<TCtx = unknown> {
  readonly id: string;
  readonly extensions: readonly string[];
  /** 语言专属的测试文件判定（补充通用 `tests/`/`test/` 目录规则）。 */
  isTestFile?(file: string): boolean;
  /** 从仓库文件清单中发现该语言的 workspace / 包边界。 */
  discoverPackages?(repoRoot: string, allFiles: readonly string[]): WorkspacePackageInfo[];
  /** 单次 `scanFileGraph` 前构造可复用的语言级缓存上下文。 */
  createContext?(
    repoRoot: string,
    allFiles: readonly string[],
    packages: readonly WorkspacePackageInfo[],
  ): TCtx;
  /** 同步解析单个源码文件的导入与顶层导出符号。 */
  parseFile(file: string, text: string): ParseResult;
  /** 同步解析文件并将导入映射为文件级边与第三方包引用。 */
  parseAndResolve(
    repoRoot: string,
    file: string,
    text: string,
    ctx: TCtx,
  ): ProbeResolveResult;
}

interface TsJsContext {
  workspace: Map<string, WorkspacePackageInfo>;
  emptyExternals: Map<string, NodeId>;
  resolveCtx: ResolveContext;
}

export const tsJsProbe: LanguageProbe<TsJsContext> = {
  id: "ts-js",
  extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  isTestFile(file: string): boolean {
    return /\.(?:test|spec)\.[^/]+$/i.test(file);
  },
  discoverPackages(repoRoot: string, allFiles: readonly string[]): WorkspacePackageInfo[] {
    return [...discoverWorkspacePackages(repoRoot, allFiles).values()];
  },
  createContext(repoRoot: string, allFiles: readonly string[]): TsJsContext {
    return {
      workspace: discoverWorkspacePackages(repoRoot, allFiles),
      emptyExternals: new Map<string, NodeId>(),
      resolveCtx: createResolveContext(),
    };
  },
  parseFile(file: string, text: string): ParseResult {
    return parseTsJsImports(file, text);
  },
  parseAndResolve(repoRoot: string, file: string, text: string, ctx: TsJsContext): ProbeResolveResult {
    const { imports } = parseTsJsImports(file, text);
    const fileEdges: FileEdge[] = [];
    const packageImports: PackageImport[] = [];
    for (const imp of imports) {
      const r = resolveSpecifier(repoRoot, file, imp.specifier, ctx.workspace, ctx.emptyExternals, ctx.resolveCtx);
      if (r.type === "file") {
        fileEdges.push({ from: file, to: r.file, line: imp.line, specifier: imp.specifier, typeOnly: imp.typeOnly });
      } else if (r.type === "unmapped") {
        packageImports.push({
          from: file,
          packageName: r.packageName,
          line: imp.line,
          specifier: imp.specifier,
          typeOnly: imp.typeOnly,
        });
      }
    }
    return { fileEdges, packageImports };
  },
};

const probes: LanguageProbe<any>[] = [tsJsProbe, pythonProbe, goProbe, rustProbe];

/** 注册或覆盖一个语言探针（按 `probe.id` 去重，后注册者覆盖同 id 探针）。 */
export function registerLanguageProbe<TCtx = unknown>(probe: LanguageProbe<TCtx>): void {
  const idx = probes.findIndex((p) => p.id === probe.id);
  if (idx >= 0) probes[idx] = probe;
  else probes.push(probe);
}

/** 返回全部已注册的语言探针。 */
export function getLanguageProbes(): readonly LanguageProbe<any>[] {
  return probes;
}

/** 按文件扩展名查找匹配的语言探针（最长扩展名优先）。 */
export function findProbeForFile(file: string): LanguageProbe<any> | undefined {
  let best: LanguageProbe<any> | undefined;
  let bestLen = 0;
  for (const probe of probes) {
    for (const ext of probe.extensions) {
      if (file.endsWith(ext) && ext.length > bestLen) {
        best = probe;
        bestLen = ext.length;
      }
    }
  }
  return best;
}

/** 返回所有已注册探针声明的源码扩展名集合。 */
export function getRegisteredExtensions(): string[] {
  const set = new Set<string>();
  for (const p of probes) {
    for (const ext of p.extensions) set.add(ext);
  }
  return [...set];
}

/** 读取并安全解析仓库内文本文件，失败时返回 null。 */
export function safeReadText(repoRoot: string, relPath: string): string | null {
  try {
    return readFileSync(join(repoRoot, relPath), "utf8");
  } catch {
    return null;
  }
}
