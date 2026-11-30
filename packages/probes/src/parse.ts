// 解析单个文件的 import 与公开导出符号：TS/JS 走 oxc-parser，其余语言自动分派至已注册的 LanguageProbe。
import { parseSync } from "oxc-parser";
import { findProbeForFile } from "./language-probe.ts";

export interface ImportRef {
  specifier: string;
  line: number;
  kind: "import" | "export" | "dynamic" | "require";
  /** 只引用了类型（import type / export type）。类型依赖同样是架构依赖。 */
  typeOnly: boolean;
}

export interface ParseResult {
  imports: ImportRef[];
  exportedNames: string[];
  errors: string[];
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

type AnyNode = { type?: string; start?: number; [k: string]: unknown };

/** 在 AST 中找 `import("x")` 与 `require("x")`（参数必须是字符串字面量）。 */
function walkCalls(node: unknown, visit: (n: AnyNode) => void): void {
  if (Array.isArray(node)) {
    for (const n of node) walkCalls(n, visit);
    return;
  }
  if (!node || typeof node !== "object") return;
  const n = node as AnyNode;
  if (typeof n.type === "string") visit(n);
  for (const [k, v] of Object.entries(n)) {
    if (k === "parent" || k === "loc" || k === "range") continue;
    if (v && typeof v === "object") walkCalls(v, visit);
  }
}

const literalValue = (n: unknown): string | undefined => {
  const node = n as AnyNode | undefined;
  return node && node.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
};

export function parseTsJsImports(file: string, text: string): ParseResult {
  const r = parseSync(file, text);
  const imports: ImportRef[] = [];
  const exported = new Set<string>();
  for (const imp of r.module.staticImports) {
    imports.push({
      specifier: imp.moduleRequest.value,
      line: lineAt(text, imp.start),
      kind: "import",
      typeOnly: imp.entries.length > 0 && imp.entries.every((e) => e.isType),
    });
  }
  for (const exp of r.module.staticExports) {
    for (const e of exp.entries) {
      if (e.exportName.name) exported.add(e.exportName.name);
      else if (e.importName.kind === "All" || e.importName.kind === "AllButDefault") {
        if (e.moduleRequest?.value) exported.add(`* from ${e.moduleRequest.value}`);
      }
    }
    const withSource = exp.entries.filter((e) => e.moduleRequest);
    const first = withSource[0];
    if (!first?.moduleRequest) continue;
    imports.push({
      specifier: first.moduleRequest.value,
      line: lineAt(text, exp.start),
      kind: "export",
      typeOnly: withSource.every((e) => e.isType),
    });
  }
  walkCalls(r.program, (n) => {
    if (n.type === "ImportExpression") {
      const value = literalValue(n.source);
      if (value !== undefined) imports.push({ specifier: value, line: lineAt(text, n.start ?? 0), kind: "dynamic", typeOnly: false });
    } else if (n.type === "CallExpression") {
      const callee = n.callee as AnyNode | undefined;
      const args = n.arguments as unknown[] | undefined;
      const value = literalValue(args?.[0]);
      if (callee?.type === "Identifier" && callee.name === "require" && args?.length === 1 && value !== undefined) {
        imports.push({ specifier: value, line: lineAt(text, n.start ?? 0), kind: "require", typeOnly: false });
      }
    } else if (n.type === "TSImportType") {
      // `typeof import("x")` 类型位置的引用
      const arg = (n.source ?? n.argument) as AnyNode | undefined;
      const value = literalValue(arg?.literal ?? arg);
      if (value !== undefined) imports.push({ specifier: value, line: lineAt(text, n.start ?? 0), kind: "dynamic", typeOnly: true });
    }
  });
  imports.sort((a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier));
  return { imports, exportedNames: [...exported].sort(), errors: r.errors.map((e) => e.message) };
}

/** 同步解析单个源码文件的导入与顶层导出符号（支持 TS/JS、Python、Go、Rust 及自定义注册探针）。 */
export function parseImports(file: string, text: string): ParseResult {
  const probe = findProbeForFile(file);
  if (probe && probe.id !== "ts-js") {
    return probe.parseFile(file, text);
  }
  return parseTsJsImports(file, text);
}
