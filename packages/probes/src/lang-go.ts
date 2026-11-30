// Go 同步词法/导入探针（纯 TS O(N) 状态机，零 WASM）：
// 支持无转义反引号原始字符串、// 与 /* */ 注释、import (...) 块、go.mod（module/replace/require 最长前缀外部包归并）、go.work、确定性目录代表文件。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { FileEdge, PackageImport, WorkspacePackageInfo } from "@cartex/core";
import type { ImportRef, ParseResult } from "./parse.ts";
import type { LanguageProbe, ProbeResolveResult } from "./language-probe.ts";

type GoTokenKind = "ident" | "string" | "punct";

interface GoToken {
  kind: GoTokenKind;
  value: string;
  line: number;
}

const GO_IDENT_START = /[A-Za-z_]/;
const GO_IDENT_CONT = /[A-Za-z0-9_]/;

/** 检测文件头部是否声明了 `//go:build ignore` 或 `// +build ignore`。 */
export function hasGoBuildIgnore(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith("package ")) break;
    if (/^\/\/go:build\s+ignore\b/.test(t) || /^\/\/\s*\+build\s+ignore\b/.test(t)) return true;
  }
  return false;
}

/** O(N) Go 词法扫描器：严格处理反引号无转义原始字符串、双引号转义字符串、字符字面量、// 与 /* *\/ 注释。 */
function tokenizeGo(text: string): GoToken[] {
  const tokens: GoToken[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;

  while (i < n) {
    const ch = text[i]!;

    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // 行注释
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }

    // 块注释
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n) {
        if (text[i] === "*" && text[i + 1] === "/") {
          i += 2;
          break;
        }
        if (text[i] === "\n") line++;
        i++;
      }
      continue;
    }

    // 反引号原始字符串：反斜杠绝不转义闭合反引号
    if (ch === "`") {
      const startLine = line;
      i++;
      const start = i;
      while (i < n && text[i] !== "`") {
        if (text[i] === "\n") line++;
        i++;
      }
      const val = text.slice(start, i);
      if (i < n && text[i] === "`") i++;
      tokens.push({ kind: "string", value: val, line: startLine });
      continue;
    }

    // 双引号字符串
    if (ch === '"') {
      const startLine = line;
      i++;
      const start = i;
      while (i < n) {
        const c = text[i]!;
        if (c === "\\") {
          i += Math.min(2, n - i);
          continue;
        }
        if (c === '"') {
          const val = text.slice(start, i);
          i++;
          tokens.push({ kind: "string", value: val, line: startLine });
          break;
        }
        if (c === "\n") {
          // 未闭合字符串容错
          break;
        }
        i++;
      }
      continue;
    }

    // 字符字面量（rune）
    if (ch === "'") {
      i++;
      while (i < n) {
        const c = text[i]!;
        if (c === "\\") {
          i += Math.min(2, n - i);
          continue;
        }
        if (c === "'") {
          i++;
          break;
        }
        if (c === "\n") break;
        i++;
      }
      continue;
    }

    // 标识符
    if (GO_IDENT_START.test(ch)) {
      const start = i;
      while (i < n && GO_IDENT_CONT.test(text[i]!)) i++;
      tokens.push({ kind: "ident", value: text.slice(start, i), line });
      continue;
    }

    if (ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === ";" || ch === ".") {
      tokens.push({ kind: "punct", value: ch, line });
    }
    i++;
  }

  return tokens;
}

export function parseGoImports(text: string): ParseResult {
  const tokens = tokenizeGo(text);
  const imports: ImportRef[] = [];
  const exported = new Set<string>();
  let braceDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === "{") braceDepth++;
      else if (tok.value === "}" && braceDepth > 0) braceDepth--;
      continue;
    }

    if (braceDepth !== 0) continue;

    // 解析 import 声明（仅顶层）
    if (tok.kind === "ident" && tok.value === "import") {
      const next = tokens[i + 1];
      if (!next) continue;

      if (next.kind === "punct" && next.value === "(") {
        i += 2;
        while (i < tokens.length) {
          const cur = tokens[i]!;
          if (cur.kind === "punct" && cur.value === ")") break;
          if (cur.kind === "string" && cur.value) {
            imports.push({ specifier: cur.value, line: cur.line, kind: "import", typeOnly: false });
          }
          i++;
        }
        continue;
      }

      if (next.kind === "string" && next.value) {
        imports.push({ specifier: next.value, line: next.line, kind: "import", typeOnly: false });
        i++;
        continue;
      }

      // `import alias "pkg"` 或 `import . "pkg"` 或 `import _ "pkg"`
      const afterAlias = tokens[i + 2];
      if (
        (next.kind === "ident" || (next.kind === "punct" && next.value === ".")) &&
        afterAlias?.kind === "string" &&
        afterAlias.value
      ) {
        imports.push({ specifier: afterAlias.value, line: afterAlias.line, kind: "import", typeOnly: false });
        i += 2;
        continue;
      }
    }

    // 提取大写首字母顶层导出符号：func / type / var / const
    if (tok.kind === "ident" && (tok.value === "func" || tok.value === "type" || tok.value === "var" || tok.value === "const")) {
      const next = tokens[i + 1];
      if (next?.kind === "ident" && /^[A-Z]/.test(next.value)) {
        exported.add(next.value);
      }
    }
  }

  return { imports, exportedNames: [...exported].sort(), errors: [] };
}

interface GoModInfo {
  /** go.mod 所在目录（POSIX 相对路径，根为 `""`）。 */
  dir: string;
  modulePath: string;
  replaces: { from: string; toLocalDir: string }[];
  requires: string[];
}

function stripGoLineComment(line: string): string {
  const idx = line.indexOf("//");
  return (idx >= 0 ? line.slice(0, idx) : line).trim();
}

function unquoteGoModToken(tok: string): string {
  if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("`") && tok.endsWith("`"))) {
    return tok.slice(1, -1);
  }
  return tok;
}

export function parseGoMod(text: string, modDir: string): GoModInfo | null {
  let modulePath = "";
  const replaces: { from: string; toLocalDir: string }[] = [];
  const requires = new Set<string>();

  let block: "require" | "replace" | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripGoLineComment(rawLine);
    if (!line) continue;

    if (block) {
      if (line === ")") {
        block = null;
        continue;
      }
      if (block === "require") {
        const parts = line.split(/\s+/);
        if (parts[0]) requires.add(unquoteGoModToken(parts[0]));
      } else if (block === "replace") {
        const arrow = line.indexOf("=>");
        if (arrow > 0) {
          const left = unquoteGoModToken(line.slice(0, arrow).trim().split(/\s+/)[0] ?? "");
          const right = unquoteGoModToken(line.slice(arrow + 2).trim().split(/\s+/)[0] ?? "");
          if (left && (right.startsWith(".") || right.startsWith("/"))) {
            const localDir = posix.normalize(modDir ? posix.join(modDir, right) : right);
            if (!localDir.startsWith("..")) {
              replaces.push({ from: left, toLocalDir: localDir === "." ? "" : localDir });
            }
          }
        }
      }
      continue;
    }

    if (line.startsWith("module ")) {
      modulePath = unquoteGoModToken(line.slice(7).trim().split(/\s+/)[0] ?? "");
      continue;
    }
    if (/^require\s*\($/.test(line)) {
      block = "require";
      continue;
    }
    if (/^replace\s*\($/.test(line)) {
      block = "replace";
      continue;
    }
    if (line.startsWith("require ")) {
      const parts = line.slice(8).trim().split(/\s+/);
      if (parts[0]) requires.add(unquoteGoModToken(parts[0]));
      continue;
    }
    if (line.startsWith("replace ")) {
      const rest = line.slice(8).trim();
      const arrow = rest.indexOf("=>");
      if (arrow > 0) {
        const left = unquoteGoModToken(rest.slice(0, arrow).trim().split(/\s+/)[0] ?? "");
        const right = unquoteGoModToken(rest.slice(arrow + 2).trim().split(/\s+/)[0] ?? "");
        if (left && (right.startsWith(".") || right.startsWith("/"))) {
          const localDir = posix.normalize(modDir ? posix.join(modDir, right) : right);
          if (!localDir.startsWith("..")) {
            replaces.push({ from: left, toLocalDir: localDir === "." ? "" : localDir });
          }
        }
      }
    }
  }

  if (!modulePath) return null;
  return { dir: modDir, modulePath, replaces, requires: [...requires] };
}

function parseGoWorkDirs(text: string): string[] {
  const dirs: string[] = [];
  let inUse = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripGoLineComment(rawLine);
    if (!line) continue;
    if (inUse) {
      if (line === ")") {
        inUse = false;
        continue;
      }
      const d = posix.normalize(unquoteGoModToken(line.split(/\s+/)[0] ?? ""));
      if (d && !d.startsWith("..")) dirs.push(d === "." ? "" : d);
      continue;
    }
    if (/^use\s*\($/.test(line)) {
      inUse = true;
      continue;
    }
    if (line.startsWith("use ")) {
      const d = posix.normalize(unquoteGoModToken(line.slice(4).trim().split(/\s+/)[0] ?? ""));
      if (d && !d.startsWith("..")) dirs.push(d === "." ? "" : d);
    }
  }
  return dirs;
}

const EXCLUDED_GO_MOD_RE = /(?:^|\/)(?:examples?|testdata|vendor|fixtures?|demos?)(?:\/|$)/i;

function collectGoModules(repoRoot: string, allFiles: readonly string[]): GoModInfo[] {
  const modDirs = new Set<string>();
  if (existsSync(join(repoRoot, "go.work"))) {
    try {
      for (const d of parseGoWorkDirs(readFileSync(join(repoRoot, "go.work"), "utf8"))) {
        modDirs.add(d);
      }
    } catch {
      // 忽略
    }
  }
  for (const f of allFiles) {
    if (f === "go.mod" || f.endsWith("/go.mod")) {
      const dir = f === "go.mod" ? "" : dirname(f);
      if (dir && EXCLUDED_GO_MOD_RE.test(dir)) continue;
      modDirs.add(dir);
    }
  }

  const mods: GoModInfo[] = [];
  for (const dir of [...modDirs].sort()) {
    const rel = dir ? `${dir}/go.mod` : "go.mod";
    const full = join(repoRoot, rel);
    if (!existsSync(full)) continue;
    try {
      const info = parseGoMod(readFileSync(full, "utf8"), dir);
      if (info) mods.push(info);
    } catch {
      // 忽略
    }
  }
  return mods;
}

function moduleBaseName(modPath: string): string {
  const segs = modPath.split("/").filter(Boolean);
  if (segs.length === 0) return "main";
  const last = segs[segs.length - 1]!;
  if (/^v\d+$/.test(last) && segs.length >= 2) return segs[segs.length - 2]!;
  return last;
}

interface GoResolveContext {
  modules: GoModInfo[];
  /** 所有外部 require 模块路径（按长度降序，支持最长前缀归并）。 */
  requiresByLenDesc: string[];
  /** 所有本地 replace 规则（按长度降序）。 */
  replacesByLenDesc: { from: string; toLocalDir: string }[];
  /** 目录（"" 表示根）→ 该目录内候选非测试 .go 文件列表。 */
  goFilesByDir: Map<string, string[]>;
  /** 缓存的目录确定性代表文件。 */
  repFileCache: Map<string, string | null>;
  rootPreferredName: string;
}

function pickGoRepresentativeFile(
  repoRoot: string,
  dir: string,
  ctx: GoResolveContext,
): string | null {
  if (ctx.repFileCache.has(dir)) return ctx.repFileCache.get(dir)!;
  const candidates = ctx.goFilesByDir.get(dir);
  if (!candidates || candidates.length === 0) {
    ctx.repFileCache.set(dir, null);
    return null;
  }

  const valid: string[] = [];
  for (const rel of candidates) {
    const base = posix.basename(rel);
    if (base.endsWith("_test.go") || base.startsWith("_")) continue;
    try {
      const head = readFileSync(join(repoRoot, rel), "utf8").slice(0, 512);
      if (hasGoBuildIgnore(head)) continue;
    } catch {
      continue;
    }
    valid.push(rel);
  }

  if (valid.length === 0) {
    ctx.repFileCache.set(dir, null);
    return null;
  }

  const pkgName = dir ? posix.basename(dir) : ctx.rootPreferredName;
  const preferred = dir ? `${dir}/${pkgName}.go` : `${pkgName}.go`;
  const docFile = dir ? `${dir}/doc.go` : "doc.go";
  const chosen =
    valid.find((f) => f === preferred) ??
    valid.find((f) => f === docFile) ??
    valid[0]!;

  ctx.repFileCache.set(dir, chosen);
  return chosen;
}

function matchPrefix(spec: string, prefix: string): string | null {
  if (spec === prefix) return "";
  if (spec.startsWith(`${prefix}/`)) return spec.slice(prefix.length + 1);
  return null;
}

function collapseExternalGoPackage(spec: string, requiresByLenDesc: readonly string[]): string {
  for (const req of requiresByLenDesc) {
    if (spec === req || spec.startsWith(`${req}/`)) return req;
  }
  const segs = spec.split("/");
  if (segs.length >= 3 && (segs[0] === "github.com" || segs[0] === "gitlab.com" || segs[0] === "golang.org")) {
    return segs.slice(0, 3).join("/");
  }
  return spec;
}

export const goProbe: LanguageProbe<GoResolveContext> = {
  id: "go",
  extensions: [".go"],
  isTestFile(file: string): boolean {
    return /_test\.go$/i.test(file);
  },
  discoverPackages(repoRoot: string, allFiles: readonly string[]): WorkspacePackageInfo[] {
    const mods = collectGoModules(repoRoot, allFiles);
    // 单根 go.mod 仓交给 skeleton 按 dir:root + 顶层目录划分（避免单包吞并全部子包）；
    // 多模块仓（如 go.work 或子目录含独立 go.mod）则输出非根子模块。
    const nonRoot = mods.filter((m) => m.dir !== "");
    if (nonRoot.length === 0) return [];
    return nonRoot.map((m) => {
      const goFiles = allFiles.filter(
        (f) => f.startsWith(`${m.dir}/`) && f.endsWith(".go") && !f.endsWith("_test.go"),
      );
      const entry =
        goFiles.find((f) => f === `${m.dir}/${moduleBaseName(m.modulePath)}.go`) ??
        goFiles.find((f) => f === `${m.dir}/doc.go`) ??
        goFiles.find((f) => dirname(f) === m.dir) ??
        goFiles[0];
      return {
        name: moduleBaseName(m.modulePath),
        dir: m.dir,
        ...(entry ? { entry } : {}),
      };
    });
  },
  createContext(repoRoot: string, allFiles: readonly string[]): GoResolveContext {
    const modules = collectGoModules(repoRoot, allFiles);
    modules.sort((a, b) => b.modulePath.length - a.modulePath.length || a.dir.localeCompare(b.dir));

    const reqSet = new Set<string>();
    const replaces: { from: string; toLocalDir: string }[] = [];
    for (const m of modules) {
      for (const r of m.requires) reqSet.add(r);
      for (const rep of m.replaces) replaces.push(rep);
    }
    const requiresByLenDesc = [...reqSet].sort((a, b) => b.length - a.length || a.localeCompare(b));
    replaces.sort((a, b) => b.from.length - a.from.length || a.from.localeCompare(b.from));

    const goFilesByDir = new Map<string, string[]>();
    for (const f of allFiles) {
      if (!f.endsWith(".go")) continue;
      const d = dirname(f);
      const key = d === "." ? "" : d;
      const arr = goFilesByDir.get(key) ?? [];
      arr.push(f);
      goFilesByDir.set(key, arr);
    }
    for (const arr of goFilesByDir.values()) arr.sort();

    const rootMod = modules.find((m) => m.dir === "");
    const rootPreferredName = rootMod ? moduleBaseName(rootMod.modulePath) : "main";

    return {
      modules,
      requiresByLenDesc,
      replacesByLenDesc: replaces,
      goFilesByDir,
      repFileCache: new Map(),
      rootPreferredName,
    };
  },
  parseFile(_file: string, text: string): ParseResult {
    return parseGoImports(text);
  },
  parseAndResolve(repoRoot: string, file: string, text: string, ctx: GoResolveContext): ProbeResolveResult {
    const { imports } = parseGoImports(text);
    const fileEdges: FileEdge[] = [];
    const packageImports: PackageImport[] = [];

    for (const imp of imports) {
      const spec = imp.specifier;
      if (!spec) continue;

      // 1. 本地 replace 优先
      let localTargetDir: string | null = null;
      for (const rep of ctx.replacesByLenDesc) {
        const sub = matchPrefix(spec, rep.from);
        if (sub !== null) {
          localTargetDir = sub ? (rep.toLocalDir ? `${rep.toLocalDir}/${sub}` : sub) : rep.toLocalDir;
          break;
        }
      }

      // 2. 本仓 go.mod 模块路径匹配（最长前缀）
      if (localTargetDir === null) {
        for (const mod of ctx.modules) {
          const sub = matchPrefix(spec, mod.modulePath);
          if (sub !== null) {
            localTargetDir = sub ? (mod.dir ? `${mod.dir}/${sub}` : sub) : mod.dir;
            break;
          }
        }
      }

      if (localTargetDir !== null) {
        const repFile = pickGoRepresentativeFile(repoRoot, localTargetDir, ctx);
        if (repFile && repFile !== file) {
          fileEdges.push({ from: file, to: repFile, line: imp.line, specifier: spec, typeOnly: false });
        }
        continue;
      }

      // 3. 标准库：首段不含 `.`（含 `C`、`unsafe`、`fmt`、`net/http` 等）
      const firstSeg = spec.split("/")[0] ?? "";
      if (!firstSeg.includes(".")) continue;

      // 4. 外部第三方包：按 go.mod require 最长前缀归并
      const pkgName = collapseExternalGoPackage(spec, ctx.requiresByLenDesc);
      packageImports.push({
        from: file,
        packageName: pkgName,
        line: imp.line,
        specifier: spec,
        typeOnly: false,
      });
    }

    return { fileEdges, packageImports };
  },
};
