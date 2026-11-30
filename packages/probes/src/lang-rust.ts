// Rust 同步词法/导入探针（纯 TS O(N) 状态机，零 WASM）：
// 支持生命周期 'a、嵌套 /* /* */ */、r#"..."#、#[cfg(test)] 块/单句/外联模块、Rust 2018 非 mod.rs 寻址与 #[path]、
// mod foo; 产出 FileEdge、use 嵌套花括号、Cargo.toml workspace members/exclude、-→_ 与 [dependencies] 重命名表。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import picomatch from "picomatch";
import type { FileEdge, PackageImport, WorkspacePackageInfo } from "@cartex/core";
import type { ImportRef, ParseResult } from "./parse.ts";
import type { LanguageProbe, ProbeResolveResult } from "./language-probe.ts";

const RUST_BUILTINS = new Set(["std", "core", "alloc", "proc_macro", "test"]);

type RustTokenKind = "ident" | "string" | "punct" | "attr";

interface RustToken {
  kind: RustTokenKind;
  value: string;
  line: number;
}

const RUST_IDENT_START = /[A-Za-z_]/;
const RUST_IDENT_CONT = /[A-Za-z0-9_]/;

/**
 * O(N) Rust 词法扫描器：
 * - 嵌套块注释 `/* /* ... *\/ *\/`
 * - 任意 `#` 数原始字符串 `r#"..."#` / `br#"..."#` / `cr#"..."#`
 * - 生命周期 `'a` / `'static` 绝不误判为字符/字符串起点
 * - 完整捕获 `#[...]` 外层属性（含嵌套括号与字符串）
 */
function tokenizeRust(text: string): RustToken[] {
  const tokens: RustToken[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < n; k++) {
      if (text[i] === "\n") line++;
      i++;
    }
  };

  while (i < n) {
    const ch = text[i]!;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }

    // 行注释
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }

    // 嵌套块注释 /* /* ... */ */
    if (ch === "/" && text[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          advance();
        }
      }
      continue;
    }

    // 原始字符串 r"..." / r#"..."# / br#"..."# / cr#"..."#
    let rawPrefixLen = 0;
    if (ch === "r" && (text[i + 1] === '"' || text[i + 1] === "#")) {
      rawPrefixLen = 1;
    } else if ((ch === "b" || ch === "c") && text[i + 1] === "r" && (text[i + 2] === '"' || text[i + 2] === "#")) {
      rawPrefixLen = 2;
    }
    if (rawPrefixLen > 0) {
      let j = i + rawPrefixLen;
      let hashes = 0;
      while (j < n && text[j] === "#") {
        hashes++;
        j++;
      }
      if (j < n && text[j] === '"') {
        const startLine = line;
        i = j + 1;
        const contentStart = i;
        const closing = `"${"#".repeat(hashes)}`;
        while (i < n) {
          if (text[i] === '"' && text.startsWith(closing, i)) {
            const val = text.slice(contentStart, i);
            i += closing.length;
            tokens.push({ kind: "string", value: val, line: startLine });
            break;
          }
          advance();
        }
        continue;
      }
    }

    // 字节/C 普通字符串 b"..." / c"..." 与普通字符串 "..."
    if (ch === '"' || ((ch === "b" || ch === "c") && text[i + 1] === '"')) {
      const startLine = line;
      i += ch === '"' ? 1 : 2;
      const contentStart = i;
      while (i < n) {
        const c = text[i]!;
        if (c === "\\") {
          advance(Math.min(2, n - i));
          continue;
        }
        if (c === '"') {
          const val = text.slice(contentStart, i);
          i++;
          tokens.push({ kind: "string", value: val, line: startLine });
          break;
        }
        advance();
      }
      continue;
    }

    // 字节字符字面量 b'x' / b'\n'
    if (ch === "b" && text[i + 1] === "'") {
      i += 2;
      if (i < n && text[i] === "\\") {
        i += 2;
        while (i < n && text[i] !== "'" && text[i] !== "\n") i++;
        if (i < n && text[i] === "'") i++;
      } else if (i + 1 < n && text[i + 1] === "'") {
        i += 2;
      }
      continue;
    }

    // 字符字面量 vs 生命周期 `'a` / `'static` / `'_`
    if (ch === "'") {
      const next = text[i + 1];
      if (next === "\\") {
        // 转义字符字面量 `'\n'`, `'\x7f'`, `'\u{1234}'`（限制最大扫描长度防畸形源码吞后续）
        let j = i + 2;
        let steps = 0;
        while (j < n && steps < 16 && text[j] !== "'" && text[j] !== "\n") {
          j++;
          steps++;
        }
        if (j < n && text[j] === "'") {
          i = j + 1;
          continue;
        }
      } else if (next !== undefined && next !== "\n" && next !== "'" && text[i + 2] === "'") {
        // 单字符字面量 `'a'`
        i += 3;
        continue;
      }
      // 生命周期 `'ident`：直接跳过，绝不进入字符串状态
      i++;
      while (i < n && RUST_IDENT_CONT.test(text[i]!)) i++;
      continue;
    }

    // 属性 `#[...]` 或 `#![...]`
    if (ch === "#" && (text[i + 1] === "[" || (text[i + 1] === "!" && text[i + 2] === "["))) {
      const startLine = line;
      const isInner = text[i + 1] === "!";
      i += isInner ? 3 : 2;
      const bodyStart = i;
      let depth = 1;
      while (i < n && depth > 0) {
        const c = text[i]!;
        if (c === '"') {
          i++;
          while (i < n) {
            if (text[i] === "\\") {
              advance(Math.min(2, n - i));
              continue;
            }
            if (text[i] === '"') {
              i++;
              break;
            }
            advance();
          }
          continue;
        }
        if (c === "[") depth++;
        else if (c === "]") {
          depth--;
          if (depth === 0) break;
        }
        advance();
      }
      const body = text.slice(bodyStart, i).trim();
      if (i < n && text[i] === "]") i++;
      if (!isInner) {
        tokens.push({ kind: "attr", value: body, line: startLine });
      }
      continue;
    }

    // `::` 双冒号
    if (ch === ":" && text[i + 1] === ":") {
      tokens.push({ kind: "punct", value: "::", line });
      i += 2;
      continue;
    }

    // 标识符（含原始标识符 `r#type`）
    if (ch === "r" && text[i + 1] === "#" && text[i + 2] && RUST_IDENT_START.test(text[i + 2]!)) {
      const start = i + 2;
      i = start;
      while (i < n && RUST_IDENT_CONT.test(text[i]!)) i++;
      tokens.push({ kind: "ident", value: text.slice(start, i), line });
      continue;
    }
    if (RUST_IDENT_START.test(ch)) {
      const start = i;
      while (i < n && RUST_IDENT_CONT.test(text[i]!)) i++;
      tokens.push({ kind: "ident", value: text.slice(start, i), line });
      continue;
    }

    if (ch === "{" || ch === "}" || ch === "(" || ch === ")" || ch === ";" || ch === "," || ch === "*") {
      tokens.push({ kind: "punct", value: ch, line });
    }
    i++;
  }

  return tokens;
}

function isCfgTestAttr(attrBody: string): boolean {
  const compact = attrBody.replace(/\s+/g, "");
  if (compact === "cfg(test)") return true;
  if (/^cfg\((?:all|any)\([^)]*\btest\b[^)]*\)\)$/.test(compact)) return true;
  return false;
}

function extractPathAttr(attrBody: string): string | null {
  const m = /^path\s*=\s*"([^"]+)"$/.exec(attrBody.trim());
  return m ? m[1]! : null;
}

/** 展开 `use` 语句中的嵌套花括号树为完整路径段数组，例如 `a::{self, b::{c, d as e}}` -> `[["a"], ["a","b","c"], ["a","b","d"]]`。 */
function expandUseTree(tokens: readonly RustToken[], startIdx: number): { paths: string[][]; nextIdx: number } {
  const paths: string[][] = [];
  let i = startIdx;

  const parseBranch = (prefix: string[]) => {
    const segs = [...prefix];
    // 跳过可选前导 `::`
    if (i < tokens.length && tokens[i]!.kind === "punct" && tokens[i]!.value === "::") {
      i++;
    }
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok.kind === "punct" && (tok.value === ";" || tok.value === "," || tok.value === "}")) {
        break;
      }
      if (tok.kind === "punct" && tok.value === "{") {
        i++; // skip `{`
        while (i < tokens.length) {
          if (tokens[i]!.kind === "punct" && tokens[i]!.value === "}") {
            i++;
            break;
          }
          if (tokens[i]!.kind === "punct" && tokens[i]!.value === ";") {
            // 未闭合花括号遇分号立即退出，留分号给外层消费（防畸形源码死循环）
            break;
          }
          if (tokens[i]!.kind === "punct" && tokens[i]!.value === ",") {
            i++;
            continue;
          }
          const prev = i;
          parseBranch(segs);
          if (i === prev) i++;
          if (i < tokens.length && tokens[i]!.kind === "punct" && tokens[i]!.value === ",") {
            i++;
          }
        }
        return;
      }
      if (tok.kind === "punct" && tok.value === "*") {
        i++;
        if (segs.length > 0) paths.push(segs);
        return;
      }
      if (tok.kind === "ident") {
        if (tok.value === "as") {
          // 跳过 `as alias`
          i += 2;
          break;
        }
        if (tok.value === "self" && segs.length > 0) {
          i++;
          // `use a::{self};` 等价于 `a`
          if (i < tokens.length && tokens[i]!.kind === "ident" && tokens[i]!.value === "as") {
            i += 2;
          }
          paths.push(segs);
          return;
        }
        segs.push(tok.value);
        i++;
        if (i < tokens.length && tokens[i]!.kind === "punct" && tokens[i]!.value === "::") {
          i++;
        }
        continue;
      }
      i++;
    }
    if (segs.length > 0) paths.push(segs);
  };

  parseBranch([]);
  while (i < tokens.length && !(tokens[i]!.kind === "punct" && tokens[i]!.value === ";")) i++;
  if (i < tokens.length && tokens[i]!.value === ";") i++;
  return { paths, nextIdx: i };
}

export interface RustModDecl {
  name: string;
  line: number;
  customPath?: string;
  cfgTest: boolean;
}

export interface RustUseDecl {
  segments: string[];
  line: number;
}

export interface RustParsedFile {
  mods: RustModDecl[];
  uses: RustUseDecl[];
  exportedNames: string[];
  /** 本文件内定义的 enum/struct/trait/type/mod 及 use 引入的局部符号名，用于过滤 `use FastMatchResult::*;` 等非外部包路径。 */
  localSymbols: Set<string>;
}

export function parseRustDetailed(text: string): RustParsedFile {
  const tokens = tokenizeRust(text);
  const mods: RustModDecl[] = [];
  const uses: RustUseDecl[] = [];
  const exported = new Set<string>();
  const localSymbols = new Set<string>();

  let i = 0;
  let braceDepth = 0;
  let pendingCfgTest = false;
  let pendingPathAttr: string | null = null;

  const skipBalancedBlock = () => {
    let depth = 0;
    while (i < tokens.length) {
      const t = tokens[i]!;
      if (t.kind === "punct" && t.value === "{") {
        depth++;
        i++;
      } else if (t.kind === "punct" && t.value === "}") {
        depth--;
        i++;
        if (depth <= 0) return;
      } else {
        i++;
      }
    }
  };

  const skipCfgTestItem = () => {
    // 扫描到当前被 #[cfg(test)] 修饰的语句 `;` 或块 `{ ... }` 结束
    while (i < tokens.length) {
      const t = tokens[i]!;
      // 外联测试模块 `#[cfg(test)] mod helper;`：记录为 cfgTest: true 供上层屏蔽目标文件
      if (t.kind === "ident" && t.value === "mod") {
        const nameTok = tokens[i + 1];
        const afterTok = tokens[i + 2];
        if (nameTok?.kind === "ident" && afterTok?.kind === "punct" && afterTok.value === ";") {
          mods.push({
            name: nameTok.value,
            line: t.line,
            ...(pendingPathAttr ? { customPath: pendingPathAttr } : {}),
            cfgTest: true,
          });
          i += 3;
          return;
        }
      }
      if (t.kind === "punct" && t.value === ";") {
        i++;
        return;
      }
      if (t.kind === "punct" && t.value === "{") {
        skipBalancedBlock();
        return;
      }
      i++;
    }
  };

  while (i < tokens.length) {
    const tok = tokens[i]!;

    if (tok.kind === "attr") {
      if (isCfgTestAttr(tok.value)) pendingCfgTest = true;
      const p = extractPathAttr(tok.value);
      if (p) pendingPathAttr = p;
      i++;
      continue;
    }

    if (pendingCfgTest) {
      skipCfgTestItem();
      pendingCfgTest = false;
      pendingPathAttr = null;
      continue;
    }

    if (tok.kind === "punct") {
      if (tok.value === "{") braceDepth++;
      else if (tok.value === "}" && braceDepth > 0) braceDepth--;
      pendingPathAttr = null;
      i++;
      continue;
    }

    // 识别 `pub`（排除 `pub(crate)` / `pub(super)`）用于提取顶层导出符号
    let isPublic = false;
    if (tok.kind === "ident" && tok.value === "pub") {
      if (tokens[i + 1]?.kind === "punct" && tokens[i + 1]!.value === "(") {
        // 跳过 `pub(...)`
        i += 2;
        while (i < tokens.length && !(tokens[i]!.kind === "punct" && tokens[i]!.value === ")")) i++;
        if (i < tokens.length && tokens[i]!.value === ")") i++;
      } else {
        isPublic = true;
        i++;
      }
      if (i >= tokens.length) break;
    }

    const cur = tokens[i]!;

    // 跳过 `async` / `unsafe` / `const` 修饰符在 `pub` 之后
    if (isPublic && cur.kind === "ident" && (cur.value === "async" || cur.value === "unsafe")) {
      i++;
    }
    const itemTok = tokens[i];
    if (!itemTok) break;

    // `use ...;`
    if (itemTok.kind === "ident" && itemTok.value === "use") {
      const useLine = itemTok.line;
      const { paths, nextIdx } = expandUseTree(tokens, i + 1);
      for (const segs of paths) {
        uses.push({ segments: segs, line: useLine });
        if (segs.length > 0) {
          const last = segs[segs.length - 1]!;
          if (last !== "self" && last !== "super" && last !== "crate") {
            if (segs.length >= 2) localSymbols.add(last);
            if (isPublic && braceDepth === 0) exported.add(last);
          }
        }
      }
      pendingPathAttr = null;
      i = nextIdx;
      continue;
    }

    // `extern crate foo;`
    if (
      itemTok.kind === "ident" &&
      itemTok.value === "extern" &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 1]!.value === "crate" &&
      tokens[i + 2]?.kind === "ident"
    ) {
      uses.push({ segments: [tokens[i + 2]!.value], line: itemTok.line });
      pendingPathAttr = null;
      i += 3;
      continue;
    }

    // `mod foo;`（外联模块）或 `mod foo { ... }`（内联模块）
    if (itemTok.kind === "ident" && itemTok.value === "mod") {
      const nameTok = tokens[i + 1];
      const afterTok = tokens[i + 2];
      if (nameTok?.kind === "ident") {
        localSymbols.add(nameTok.value);
        if (isPublic && braceDepth === 0) exported.add(nameTok.value);
        if (afterTok?.kind === "punct" && afterTok.value === ";") {
          mods.push({
            name: nameTok.value,
            line: itemTok.line,
            ...(pendingPathAttr ? { customPath: pendingPathAttr } : {}),
            cfgTest: false,
          });
          pendingPathAttr = null;
          i += 3;
          continue;
        }
      }
      pendingPathAttr = null;
      i++;
      continue;
    }

    // 收集本文件定义的局部类型/枚举/trait/type 名（任意作用域）与顶层公开导出符号
    if (
      itemTok.kind === "ident" &&
      (itemTok.value === "fn" ||
        itemTok.value === "struct" ||
        itemTok.value === "enum" ||
        itemTok.value === "trait" ||
        itemTok.value === "type" ||
        itemTok.value === "const" ||
        itemTok.value === "static")
    ) {
      const nameTok = tokens[i + 1];
      if (nameTok?.kind === "ident") {
        if (
          itemTok.value === "enum" ||
          itemTok.value === "struct" ||
          itemTok.value === "trait" ||
          itemTok.value === "type"
        ) {
          localSymbols.add(nameTok.value);
        }
        if (isPublic && braceDepth === 0) exported.add(nameTok.value);
      }
    }

    pendingPathAttr = null;
    i++;
  }

  return { mods, uses, exportedNames: [...exported].sort(), localSymbols };
}

export function parseRustImports(text: string): ParseResult {
  const { mods, uses, exportedNames } = parseRustDetailed(text);
  const imports: ImportRef[] = [];
  for (const m of mods) {
    if (!m.cfgTest) {
      imports.push({ specifier: `mod::${m.name}`, line: m.line, kind: "import", typeOnly: false });
    }
  }
  for (const u of uses) {
    imports.push({ specifier: u.segments.join("::"), line: u.line, kind: "import", typeOnly: false });
  }
  imports.sort((a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier));
  return { imports, exportedNames, errors: [] };
}

// ---------- Cargo.toml 轻量解析 ----------

interface ParsedCargoToml {
  isWorkspace: boolean;
  workspaceMembers: string[];
  workspaceExclude: string[];
  packageName?: string;
  description?: string;
  libName?: string;
  libPath?: string;
  binPaths: string[];
  /** Rust 导入标识符（下划线形式）→ 真实包名（Cargo.toml 中的 package 名称）。 */
  depRenames: Map<string, string>;
  /** 生产依赖包名集合（不含 dev-dependencies）。 */
  depPackages: Set<string>;
}

function parseTomlStringArray(raw: string): string[] {
  const out: string[] = [];
  for (const m of raw.matchAll(/["']([^"']+)["']/g)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

export function parseCargoToml(text: string): ParsedCargoToml {
  const result: ParsedCargoToml = {
    isWorkspace: false,
    workspaceMembers: [],
    workspaceExclude: [],
    binPaths: [],
    depRenames: new Map(),
    depPackages: new Set(),
  };

  let section = "";
  let collectingArrayKey: "members" | "exclude" | null = null;
  let arrayBuf = "";

  const flushArray = () => {
    if (!collectingArrayKey) return;
    const vals = parseTomlStringArray(arrayBuf);
    if (collectingArrayKey === "members") result.workspaceMembers.push(...vals);
    else result.workspaceExclude.push(...vals);
    collectingArrayKey = null;
    arrayBuf = "";
  };

  for (const rawLine of text.split(/\r?\n/)) {
    // 去掉行尾注释（简单忽略引号外 #）
    let line = "";
    let inQuote: string | null = null;
    for (let k = 0; k < rawLine.length; k++) {
      const c = rawLine[k]!;
      if (inQuote) {
        if (c === "\\" && inQuote === '"') {
          line += rawLine.slice(k, k + 2);
          k++;
          continue;
        }
        if (c === inQuote) inQuote = null;
        line += c;
      } else {
        if (c === '"' || c === "'") {
          inQuote = c;
          line += c;
        } else if (c === "#") {
          break;
        } else {
          line += c;
        }
      }
    }
    line = line.trim();
    if (!line) continue;

    if (collectingArrayKey) {
      arrayBuf += ` ${line}`;
      if (line.includes("]")) flushArray();
      continue;
    }

    const secMatch = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (secMatch) {
      section = secMatch[1]!.trim();
      if (section === "workspace") result.isWorkspace = true;
      continue;
    }

    if (section === "workspace") {
      const mMembers = /^members\s*=\s*(.*)$/.exec(line);
      if (mMembers) {
        if (mMembers[1]!.includes("]")) result.workspaceMembers.push(...parseTomlStringArray(mMembers[1]!));
        else {
          collectingArrayKey = "members";
          arrayBuf = mMembers[1]!;
        }
        continue;
      }
      const mExclude = /^exclude\s*=\s*(.*)$/.exec(line);
      if (mExclude) {
        if (mExclude[1]!.includes("]")) result.workspaceExclude.push(...parseTomlStringArray(mExclude[1]!));
        else {
          collectingArrayKey = "exclude";
          arrayBuf = mExclude[1]!;
        }
        continue;
      }
    } else if (section === "package") {
      const mName = /^name\s*=\s*["']([^"']+)["']/.exec(line);
      if (mName && !result.packageName) result.packageName = mName[1]!;
      const mDesc = /^description\s*=\s*["']([^"']+)["']/.exec(line);
      if (mDesc && !result.description) result.description = mDesc[1]!;
    } else if (section === "lib") {
      const mName = /^name\s*=\s*["']([^"']+)["']/.exec(line);
      if (mName) result.libName = mName[1]!;
      const mPath = /^path\s*=\s*["']([^"']+)["']/.exec(line);
      if (mPath) result.libPath = mPath[1]!.replace(/^\.\//, "");
    } else if (section === "bin") {
      const mPath = /^path\s*=\s*["']([^"']+)["']/.exec(line);
      if (mPath) result.binPaths.push(mPath[1]!.replace(/^\.\//, ""));
    } else if (
      section === "dependencies" ||
      section === "workspace.dependencies" ||
      /^target\.[^.]+\.dependencies$/.test(section) ||
      /^target\.['"][^'"]+['"]\.dependencies$/.test(section)
    ) {
      const eq = line.indexOf("=");
      if (eq > 0) {
        const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, "");
        const val = line.slice(eq + 1).trim();
        const mPkg = /\bpackage\s*=\s*["']([^"']+)["']/.exec(val);
        const actualPkg = mPkg ? mPkg[1]! : key;
        const rustIdent = key.replace(/-/g, "_");
        result.depRenames.set(rustIdent, actualPkg);
        result.depPackages.add(actualPkg);
      }
    } else if (/^dependencies\.([^.]+)$/.test(section)) {
      const key = section.slice("dependencies.".length).replace(/^["']|["']$/g, "");
      const mPkg = /^package\s*=\s*["']([^"']+)["']/.exec(line);
      if (mPkg) {
        result.depRenames.set(key.replace(/-/g, "_"), mPkg[1]!);
        result.depPackages.add(mPkg[1]!);
      } else {
        result.depPackages.add(key);
      }
    }
  }
  flushArray();
  return result;
}

interface RustCrateInfo {
  /** 包目录（相对 repoRoot，根包为 `"."`）。 */
  dir: string;
  packageName: string;
  /** Rust 代码中引用的 crate 标识符（`-` → `_`）。 */
  libIdent: string;
  entry?: string;
  srcRoot: string;
  description?: string;
  depRenames: Map<string, string>;
  depPackages: Set<string>;
}

const EXCLUDED_RUST_WORKSPACE_RE = /(?:^|\/)(?:examples?|benches|benchmarks?|fixtures?|templates?|demos?)(?:\/|$)/i;

function resolveCrateEntry(dir: string, parsed: ParsedCargoToml, fileSet: Set<string>): { entry?: string; srcRoot: string } {
  const prefix = dir === "." ? "" : `${dir}/`;
  if (parsed.libPath && fileSet.has(`${prefix}${parsed.libPath}`)) {
    const entry = `${prefix}${parsed.libPath}`;
    return { entry, srcRoot: dirname(entry) === "." ? "" : dirname(entry) };
  }
  if (fileSet.has(`${prefix}src/lib.rs`)) {
    return { entry: `${prefix}src/lib.rs`, srcRoot: `${prefix}src` };
  }
  for (const bp of parsed.binPaths) {
    if (fileSet.has(`${prefix}${bp}`)) {
      const entry = `${prefix}${bp}`;
      return { entry, srcRoot: dirname(entry) === "." ? "" : dirname(entry) };
    }
  }
  if (fileSet.has(`${prefix}src/main.rs`)) {
    return { entry: `${prefix}src/main.rs`, srcRoot: `${prefix}src` };
  }
  if (fileSet.has(`${prefix}crates/core/main.rs`)) {
    return { entry: `${prefix}crates/core/main.rs`, srcRoot: `${prefix}crates/core` };
  }
  return { srcRoot: `${prefix}src` };
}

function discoverRustCrates(repoRoot: string, allFiles: readonly string[]): RustCrateInfo[] {
  const rsFileSet = new Set(allFiles.filter((f) => f.endsWith(".rs")));
  if (rsFileSet.size === 0) return [];

  const cargoFiles = allFiles.filter((f) => f === "Cargo.toml" || f.endsWith("/Cargo.toml"));
  if (cargoFiles.length === 0) return [];

  const rootCargoPath = join(repoRoot, "Cargo.toml");
  let rootParsed: ParsedCargoToml | null = null;
  if (existsSync(rootCargoPath)) {
    try {
      rootParsed = parseCargoToml(readFileSync(rootCargoPath, "utf8"));
    } catch {
      rootParsed = null;
    }
  }

  const candidateDirs = new Set<string>();
  const allSubCargoDirs = cargoFiles
    .filter((f) => f !== "Cargo.toml")
    .map((f) => dirname(f))
    .filter((d) => !EXCLUDED_RUST_WORKSPACE_RE.test(d));

  if (rootParsed?.isWorkspace && rootParsed.workspaceMembers.length > 0) {
    const memberMatchers = rootParsed.workspaceMembers.map((m) => picomatch(m.replace(/^\.\//, "").replace(/\/+$/, "")));
    const excludeMatchers = rootParsed.workspaceExclude.map((e) => picomatch(e.replace(/^\.\//, "").replace(/\/+$/, "")));
    for (const dir of allSubCargoDirs) {
      if (excludeMatchers.some((ex) => ex(dir))) continue;
      if (memberMatchers.some((mm) => mm(dir))) candidateDirs.add(dir);
    }
    // 混合仓（如 ripgrep）：根 Cargo.toml 同时包含 [package] 与 [workspace]
    if (rootParsed.packageName) candidateDirs.add(".");
  } else {
    if (rootParsed?.packageName) candidateDirs.add(".");
    for (const dir of allSubCargoDirs) candidateDirs.add(dir);
  }

  const crates: RustCrateInfo[] = [];
  for (const dir of [...candidateDirs].sort()) {
    const relCargo = dir === "." ? "Cargo.toml" : `${dir}/Cargo.toml`;
    const fullCargo = join(repoRoot, relCargo);
    if (!existsSync(fullCargo)) continue;
    let parsed: ParsedCargoToml;
    try {
      parsed = parseCargoToml(readFileSync(fullCargo, "utf8"));
    } catch {
      continue;
    }
    if (!parsed.packageName) continue;
    const { entry, srcRoot } = resolveCrateEntry(dir, parsed, rsFileSet);
    const libIdent = (parsed.libName ?? parsed.packageName).replace(/-/g, "_");
    // 合并根 workspace.dependencies 的重命名映射
    const depRenames = new Map<string, string>(rootParsed?.depRenames ?? []);
    for (const [k, v] of parsed.depRenames) depRenames.set(k, v);
    const depPackages = new Set<string>(rootParsed?.depPackages ?? []);
    for (const p of parsed.depPackages) depPackages.add(p);

    crates.push({
      dir,
      packageName: parsed.packageName,
      libIdent,
      ...(entry ? { entry } : {}),
      srcRoot,
      ...(parsed.description ? { description: parsed.description } : {}),
      depRenames,
      depPackages,
    });
  }

  return crates;
}

/** Rust 2018 风格的 `mod foo;` 文件寻址（支持 `mod.rs`、非 `mod.rs` 同名子目录以及 `#[path = "..."]`）。 */
function resolveRustModFile(
  fileSet: Set<string>,
  fromFile: string,
  modName: string,
  customPath?: string,
): string | null {
  const dir = dirname(fromFile);
  const baseDir = dir === "." ? "" : dir;
  const fileName = posix.basename(fromFile);
  const stem = fileName.endsWith(".rs") ? fileName.slice(0, -3) : fileName;
  const isModRoot =
    fileName === "lib.rs" ||
    fileName === "main.rs" ||
    fileName === "mod.rs" ||
    /(?:^|\/)src\/bin\/[^/]+\.rs$/.test(fromFile);

  const joinRel = (a: string, b: string) => {
    const norm = posix.normalize(a ? `${a}/${b}` : b);
    return norm.startsWith("..") ? null : norm;
  };

  if (customPath) {
    const candidates: (string | null)[] = isModRoot
      ? [joinRel(baseDir, customPath)]
      : [joinRel(baseDir ? `${baseDir}/${stem}` : stem, customPath), joinRel(baseDir, customPath)];
    for (const c of candidates) {
      if (c && fileSet.has(c)) return c;
    }
    return null;
  }

  const candidates: (string | null)[] = isModRoot
    ? [joinRel(baseDir, `${modName}.rs`), joinRel(baseDir, `${modName}/mod.rs`)]
    : [
        joinRel(baseDir ? `${baseDir}/${stem}` : stem, `${modName}.rs`),
        joinRel(baseDir ? `${baseDir}/${stem}` : stem, `${modName}/mod.rs`),
        joinRel(baseDir, `${modName}.rs`),
        joinRel(baseDir, `${modName}/mod.rs`),
      ];

  for (const c of candidates) {
    if (c && fileSet.has(c)) return c;
  }
  return null;
}

function resolveRustPathSegments(fileSet: Set<string>, baseDir: string, segments: readonly string[]): string | null {
  if (segments.length === 0) return null;
  // 最长前缀匹配实际 .rs / mod.rs 文件（末尾段常为结构体/函数名而非文件名）
  for (let len = segments.length; len >= 1; len--) {
    const rel = segments.slice(0, len).join("/");
    const prefix = baseDir ? `${baseDir}/${rel}` : rel;
    if (fileSet.has(`${prefix}.rs`)) return `${prefix}.rs`;
    if (fileSet.has(`${prefix}/mod.rs`)) return `${prefix}/mod.rs`;
  }
  return null;
}

interface RustResolveContext {
  fileSet: Set<string>;
  crates: RustCrateInfo[];
  /** libIdent / packageName（含 `-` 与 `_` 形式）→ RustCrateInfo */
  crateByIdent: Map<string, RustCrateInfo>;
  /** 通过 `#[cfg(test)] mod helper;` 识别出的外联测试模块文件集合。 */
  cfgTestFiles: Set<string>;
}

function findOwningCrate(file: string, crates: readonly RustCrateInfo[]): RustCrateInfo | undefined {
  let best: RustCrateInfo | undefined;
  let bestLen = -1;
  for (const c of crates) {
    if (c.dir === ".") {
      if (bestLen < 0) {
        best = c;
        bestLen = 0;
      }
    } else if (file.startsWith(`${c.dir}/`) && c.dir.length > bestLen) {
      best = c;
      bestLen = c.dir.length;
    }
  }
  return best;
}

export const rustProbe: LanguageProbe<RustResolveContext> = {
  id: "rust",
  extensions: [".rs"],
  isTestFile(file: string): boolean {
    return /(?:^|\/)(?:tests|benches)\//.test(file);
  },
  discoverPackages(repoRoot: string, allFiles: readonly string[]): WorkspacePackageInfo[] {
    const crates = discoverRustCrates(repoRoot, allFiles);
    return crates.map((c) => ({
      name: c.packageName,
      dir: c.dir,
      ...(c.entry ? { entry: c.entry } : {}),
      ...(c.description ? { description: c.description } : {}),
    }));
  },
  createContext(repoRoot: string, allFiles: readonly string[]): RustResolveContext {
    const fileSet = new Set(allFiles.filter((f) => f.endsWith(".rs")));
    const crates = discoverRustCrates(repoRoot, allFiles);
    const crateByIdent = new Map<string, RustCrateInfo>();
    for (const c of crates) {
      crateByIdent.set(c.libIdent, c);
      crateByIdent.set(c.packageName, c);
      crateByIdent.set(c.packageName.replace(/-/g, "_"), c);
    }

    // 预扫描所有文件的外联 `#[cfg(test)] mod helper;`，确保外联测试模块无论扫描顺序均被屏蔽
    const cfgTestFiles = new Set<string>();
    for (const f of fileSet) {
      let text: string;
      try {
        text = readFileSync(join(repoRoot, f), "utf8");
      } catch {
        continue;
      }
      if (!text.includes("cfg") || !text.includes("test")) continue;
      const parsed = parseRustDetailed(text);
      for (const m of parsed.mods) {
        if (!m.cfgTest) continue;
        const target = resolveRustModFile(fileSet, f, m.name, m.customPath);
        if (target) cfgTestFiles.add(target);
      }
    }

    return { fileSet, crates, crateByIdent, cfgTestFiles };
  },
  parseFile(_file: string, text: string): ParseResult {
    return parseRustImports(text);
  },
  parseAndResolve(_repoRoot: string, file: string, text: string, ctx: RustResolveContext): ProbeResolveResult {
    if (ctx.cfgTestFiles.has(file)) {
      return { fileEdges: [], packageImports: [] };
    }

    const parsed = parseRustDetailed(text);
    const fileEdges: FileEdge[] = [];
    const packageImports: PackageImport[] = [];
    const crate = findOwningCrate(file, ctx.crates);

    // 1. `mod foo;` 本身产出 FileEdge（跳过 #[cfg(test)]）
    const localModTargets = new Map<string, string>();
    for (const m of parsed.mods) {
      if (m.cfgTest) continue;
      const target = resolveRustModFile(ctx.fileSet, file, m.name, m.customPath);
      if (target && target !== file) {
        localModTargets.set(m.name, target);
        fileEdges.push({
          from: file,
          to: target,
          line: m.line,
          specifier: `mod::${m.name}`,
          typeOnly: false,
        });
      }
    }

    // 2. `use` 与 `extern crate`
    const fileDir = dirname(file) === "." ? "" : dirname(file);
    const fileName = posix.basename(file);
    const fileStem = fileName.endsWith(".rs") ? fileName.slice(0, -3) : fileName;
    const isModRoot = fileName === "lib.rs" || fileName === "main.rs" || fileName === "mod.rs";
    const selfBaseDir = isModRoot ? fileDir : fileDir ? `${fileDir}/${fileStem}` : fileStem;

    for (const u of parsed.uses) {
      const segs = u.segments;
      if (segs.length === 0) continue;
      const head = segs[0]!;
      const specifier = segs.join("::");

      if (head === "crate") {
        const srcRoot = crate?.srcRoot ?? fileDir;
        const target = resolveRustPathSegments(ctx.fileSet, srcRoot, segs.slice(1)) ?? crate?.entry ?? null;
        if (target && target !== file) {
          fileEdges.push({ from: file, to: target, line: u.line, specifier, typeOnly: false });
        }
        continue;
      }

      if (head === "self") {
        const target = resolveRustPathSegments(ctx.fileSet, selfBaseDir, segs.slice(1));
        if (target && target !== file) {
          fileEdges.push({ from: file, to: target, line: u.line, specifier, typeOnly: false });
        }
        continue;
      }

      if (head === "super") {
        let upCount = 0;
        while (upCount < segs.length && segs[upCount] === "super") upCount++;
        let base = selfBaseDir;
        for (let k = 0; k < upCount; k++) {
          if (!base) break;
          const p = dirname(base);
          base = p === "." ? "" : p;
        }
        const target = resolveRustPathSegments(ctx.fileSet, base, segs.slice(upCount));
        if (target && target !== file) {
          fileEdges.push({ from: file, to: target, line: u.line, specifier, typeOnly: false });
        }
        continue;
      }

      if (RUST_BUILTINS.has(head)) continue;

      // 本地同级声明的 `mod <head>;` 优先，防误报为外部包
      const localMod = localModTargets.get(head);
      if (localMod) {
        if (localMod !== file) {
          fileEdges.push({ from: file, to: localMod, line: u.line, specifier, typeOnly: false });
        }
        continue;
      }

      // 查本 crate [dependencies] 重命名表（例如 memmap → memmap2）
      const renamedPkg = crate?.depRenames.get(head) ?? head;
      const wsCrate = ctx.crateByIdent.get(renamedPkg) ?? ctx.crateByIdent.get(renamedPkg.replace(/-/g, "_"));
      if (wsCrate) {
        if (wsCrate.entry && wsCrate.entry !== file) {
          fileEdges.push({ from: file, to: wsCrate.entry, line: u.line, specifier, typeOnly: false });
        }
        continue;
      }

      // 回退：检查是否是当前 crate srcRoot 下的本地模块（Rust 2015 / 局部路径）
      const localFallback =
        resolveRustPathSegments(ctx.fileSet, selfBaseDir, segs) ??
        (crate ? resolveRustPathSegments(ctx.fileSet, crate.srcRoot, segs) : null);
      if (localFallback && localFallback !== file) {
        fileEdges.push({ from: file, to: localFallback, line: u.line, specifier, typeOnly: false });
        continue;
      }

      // 跳过文件内定义的局部类型/枚举（如 `use FastMatchResult::*;`）或已知非依赖的 PascalCase 符号（如 `use Ordering::*;`）
      const isDeclaredDep = Boolean(
        crate &&
          (crate.depRenames.has(head) ||
            crate.depPackages.has(renamedPkg) ||
            crate.depPackages.has(renamedPkg.replace(/_/g, "-"))),
      );
      if (!isDeclaredDep && (parsed.localSymbols.has(head) || (crate && /^[A-Z]/.test(head)))) {
        continue;
      }

      // 规范化外部包名（若在 Cargo.toml [dependencies] 中出现则保留连字符形式）
      const canonicalPkg = crate?.depPackages.has(renamedPkg)
        ? renamedPkg
        : crate?.depPackages.has(renamedPkg.replace(/_/g, "-"))
          ? renamedPkg.replace(/_/g, "-")
          : renamedPkg;

      packageImports.push({
        from: file,
        packageName: canonicalPkg,
        line: u.line,
        specifier,
        typeOnly: false,
      });
    }

    return { fileEdges, packageImports };
  },
};
