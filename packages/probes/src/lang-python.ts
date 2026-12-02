// Python 同步词法/导入探针（纯 TS O(N) 状态机，零 WASM）：
// 支持三引号/原始/f-string、# 注释、跨行括号、if TYPE_CHECKING、src-layout、子模块优先探测、禁 Py3 隐式相对导入、305 项标准库仓内优先。
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { FileEdge, PackageImport, WorkspacePackageInfo } from "@cartex/core";
import type { ImportRef, ParseResult } from "./parse.ts";
import type { LanguageProbe, ProbeResolveResult } from "./language-probe.ts";

/** Python 3.13+ 完整标准库模块集合（`sys.stdlib_module_names`，约 305 项）。 */
export const PYTHON_STDLIB = new Set<string>([
  "__future__", "_abc", "_aix_support", "_android_support", "_apple_support", "_ast", "_asyncio",
  "_bisect", "_blake2", "_bz2", "_codecs", "_codecs_cn", "_codecs_hk", "_codecs_iso2022",
  "_codecs_jp", "_codecs_kr", "_codecs_tw", "_collections", "_collections_abc", "_colorize",
  "_compat_pickle", "_compression", "_contextvars", "_csv", "_ctypes", "_curses", "_curses_panel",
  "_datetime", "_dbm", "_decimal", "_elementtree", "_frozen_importlib", "_frozen_importlib_external",
  "_functools", "_gdbm", "_hashlib", "_heapq", "_imp", "_interpchannels", "_interpqueues",
  "_interpreters", "_io", "_ios_support", "_json", "_locale", "_lsprof", "_lzma", "_markupbase",
  "_md5", "_msi", "_multibytecodec", "_multiprocessing", "_opcode", "_opcode_metadata", "_operator",
  "_osx_support", "_overlapped", "_pickle", "_posixshmem", "_posixsubprocess", "_py_abc",
  "_pydatetime", "_pydecimal", "_pyio", "_pylong", "_pyrepl", "_queue", "_random", "_scproxy",
  "_sha1", "_sha2", "_sha3", "_signal", "_sitebuiltins", "_socket", "_sqlite3", "_sre", "_ssl",
  "_stat", "_statistics", "_string", "_strptime", "_struct", "_suggestions", "_symtable",
  "_sysconfig", "_thread", "_threading_local", "_tkinter", "_tokenize", "_tracemalloc", "_typing",
  "_uuid", "_warnings", "_weakref", "_weakrefset", "_winapi", "_wmi", "_zoneinfo",
  "abc", "aifc", "antigravity", "argparse", "array", "ast", "asynchat", "asyncio", "asyncore",
  "atexit", "audioop", "base64", "bdb", "binascii", "binhex", "bisect", "builtins", "bz2",
  "cProfile", "calendar", "cgi", "cgitb", "chunk", "cmath", "cmd", "code", "codecs", "codeop",
  "collections", "colorsys", "compileall", "concurrent", "configparser", "contextlib", "contextvars",
  "copy", "copyreg", "crypt", "csv", "ctypes", "curses", "dataclasses", "datetime", "dbm",
  "decimal", "difflib", "dis", "distutils", "doctest", "email", "encodings", "ensurepip", "enum",
  "errno", "faulthandler", "fcntl", "filecmp", "fileinput", "fnmatch", "formatter", "fractions",
  "ftplib", "functools", "gc", "genericpath", "getopt", "getpass", "gettext", "glob", "graphlib",
  "grp", "gzip", "hashlib", "heapq", "hmac", "html", "http", "idlelib", "imaplib", "imghdr",
  "imp", "importlib", "inspect", "io", "ipaddress", "itertools", "json", "keyword", "lib2to3",
  "linecache", "locale", "logging", "lzma", "mailbox", "mailcap", "marshal", "math", "mimetypes",
  "mmap", "modulefinder", "msilib", "msvcrt", "multiprocessing", "netrc", "nis", "nntplib",
  "nt", "ntpath", "nturl2path", "numbers", "opcode", "operator", "optparse", "os", "ossaudiodev",
  "parser", "pathlib", "pdb", "pickle", "pickletools", "pipes", "pkgutil", "platform", "plistlib",
  "poplib", "posix", "posixpath", "pprint", "profile", "pstats", "pty", "pwd", "py_compile",
  "pyclbr", "pydoc", "pydoc_data", "pyexpat", "queue", "quopri", "random", "re", "readline",
  "reprlib", "resource", "rlcompleter", "runpy", "sched", "secrets", "select", "selectors",
  "shelve", "shlex", "shutil", "signal", "site", "smtpd", "smtplib", "sndhdr", "socket",
  "socketserver", "spwd", "sqlite3", "sre_compile", "sre_constants", "sre_parse", "ssl", "stat",
  "statistics", "string", "stringprep", "struct", "subprocess", "sunau", "symbol", "symtable",
  "sys", "sysconfig", "syslog", "tabnanny", "tarfile", "telnetlib", "tempfile", "termios", "test",
  "textwrap", "this", "threading", "time", "timeit", "tkinter", "token", "tokenize", "tomllib",
  "trace", "traceback", "tracemalloc", "tty", "turtle", "turtledemo", "types", "typing",
  "unicodedata", "unittest", "urllib", "uu", "uuid", "venv", "warnings", "wave", "weakref",
  "webbrowser", "winreg", "winsound", "wsgiref", "xdrlib", "xml", "xmlrpc", "zipapp", "zipfile",
  "zipimport", "zlib", "zoneinfo",
]);

interface PyImportDetail {
  kind: "import" | "from";
  /** 前导点号数（仅 `from` 导入有效，0 表示绝对导入）。 */
  dots: number;
  /** 模块路径（不含前导点号），例如 `pkg.sub`；`from . import x` 时为空串。 */
  module: string;
  /** `from ... import a, b` 中的原始导入名列表（不含 alias）。 */
  names: string[];
  line: number;
  typeOnly: boolean;
}

interface PyParsedFile {
  details: PyImportDetail[];
  exportedNames: string[];
}

type PyTokenKind = "ident" | "string" | "punct" | "newline";

interface PyToken {
  kind: PyTokenKind;
  value: string;
  line: number;
  col: number;
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_CONT = /[A-Za-z0-9_]/;
const STRING_PREFIXES = new Set(["r", "u", "b", "f", "fr", "rf", "rb", "br"]);

/** O(N) Python 词法扫描器：严格跳过注释、单/双/三引号字符串（含 raw/f-string）与反斜杠续行，保留缩进列号与逻辑行。 */
function tokenizePython(text: string): PyToken[] {
  const tokens: PyToken[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let col = 0;
  let parenDepth = 0;

  while (i < n) {
    const ch = text[i]!;

    // 换行
    if (ch === "\n") {
      if (parenDepth === 0) tokens.push({ kind: "newline", value: "\n", line, col });
      i++;
      line++;
      col = 0;
      continue;
    }
    if (ch === "\r") {
      i++;
      continue;
    }

    // 反斜杠显式续行
    if (ch === "\\") {
      if (i + 1 < n && text[i + 1] === "\n") {
        i += 2;
        line++;
        col = 0;
        continue;
      }
      if (i + 2 < n && text[i + 1] === "\r" && text[i + 2] === "\n") {
        i += 3;
        line++;
        col = 0;
        continue;
      }
      i++;
      col++;
      continue;
    }

    // 空白
    if (ch === " " || ch === "\t") {
      i++;
      col += ch === "\t" ? 4 : 1;
      continue;
    }

    // # 注释
    if (ch === "#") {
      while (i < n && text[i] !== "\n") {
        i++;
        col++;
      }
      continue;
    }

    // 字符串前缀（如 r"...", f"""...""", rb'...'）
    let strStart = i;
    let quoteIdx = -1;
    if (ch === '"' || ch === "'") {
      quoteIdx = i;
    } else if (IDENT_START.test(ch)) {
      const p1 = text[i]!.toLowerCase();
      const next1 = text[i + 1];
      const next2 = text[i + 2];
      if ((next1 === '"' || next1 === "'") && STRING_PREFIXES.has(p1)) {
        quoteIdx = i + 1;
      } else if (
        next1 &&
        (next2 === '"' || next2 === "'") &&
        STRING_PREFIXES.has((p1 + next1.toLowerCase()))
      ) {
        quoteIdx = i + 2;
      }
    }

    if (quoteIdx >= 0) {
      const startLine = line;
      const startCol = col;
      const q = text[quoteIdx]!;
      const isTriple = text[quoteIdx + 1] === q && text[quoteIdx + 2] === q;
      const delimLen = isTriple ? 3 : 1;
      col += quoteIdx - strStart + delimLen;
      i = quoteIdx + delimLen;
      const contentStart = i;
      while (i < n) {
        const c = text[i]!;
        if (c === "\\") {
          // 无论是否 raw string，Python 中反斜杠均会阻止紧随的引号闭合字符串
          if (i + 1 < n) {
            if (text[i + 1] === "\n") {
              line++;
              col = 0;
            } else {
              col += 2;
            }
            i += 2;
            continue;
          }
          i++;
          col++;
          break;
        }
        if (isTriple) {
          if (c === q && text[i + 1] === q && text[i + 2] === q) {
            const val = text.slice(contentStart, i);
            i += 3;
            col += 3;
            tokens.push({ kind: "string", value: val, line: startLine, col: startCol });
            break;
          }
          if (c === "\n") {
            line++;
            col = 0;
          } else {
            col++;
          }
          i++;
        } else {
          if (c === q) {
            const val = text.slice(contentStart, i);
            i++;
            col++;
            tokens.push({ kind: "string", value: val, line: startLine, col: startCol });
            break;
          }
          if (c === "\n") {
            // 未闭合单行字符串，容错退出避免跨行吞并后续导入
            break;
          }
          i++;
          col++;
        }
      }
      continue;
    }

    // 标识符
    if (IDENT_START.test(ch)) {
      const start = i;
      const startCol = col;
      while (i < n && IDENT_CONT.test(text[i]!)) {
        i++;
        col++;
      }
      tokens.push({ kind: "ident", value: text.slice(start, i), line, col: startCol });
      continue;
    }

    // 括号与标点
    if (ch === "(" || ch === "[" || ch === "{") {
      parenDepth++;
      tokens.push({ kind: "punct", value: ch, line, col });
      i++;
      col++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (parenDepth > 0) parenDepth--;
      tokens.push({ kind: "punct", value: ch, line, col });
      i++;
      col++;
      continue;
    }
    if (ch === "." || ch === "," || ch === ":" || ch === "*" || ch === "=" || ch === ";") {
      tokens.push({ kind: "punct", value: ch, line, col });
      i++;
      col++;
      continue;
    }

    i++;
    col++;
  }

  return tokens;
}

function splitLogicalStatements(tokens: PyToken[]): PyToken[][] {
  const stmts: PyToken[][] = [];
  let cur: PyToken[] = [];
  for (const tok of tokens) {
    if (tok.kind === "newline" || (tok.kind === "punct" && tok.value === ";")) {
      if (cur.length > 0) {
        stmts.push(cur);
        cur = [];
      }
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) stmts.push(cur);
  return stmts;
}

function isTypeCheckingGuard(stmt: PyToken[]): boolean {
  if (stmt[0]?.kind !== "ident" || stmt[0].value !== "if") return false;
  // 匹配 `if TYPE_CHECKING:` 或 `if typing.TYPE_CHECKING:` 或 `if t.TYPE_CHECKING:`
  let idx = 1;
  let sawTypeChecking = false;
  while (idx < stmt.length) {
    const t = stmt[idx]!;
    if (t.kind === "punct" && t.value === ":") return sawTypeChecking;
    if (t.kind === "ident" && t.value === "TYPE_CHECKING") sawTypeChecking = true;
    idx++;
  }
  return false;
}

export function parsePythonDetailed(text: string): PyParsedFile {
  const tokens = tokenizePython(text);
  const stmts = splitLogicalStatements(tokens);
  const details: PyImportDetail[] = [];
  let explicitAll: string[] | null = null;
  const topLevelDefs = new Set<string>();

  let typeCheckingIndent: number | null = null;

  for (const stmt of stmts) {
    const first = stmt[0]!;
    const indent = first.col;

    if (typeCheckingIndent !== null && indent <= typeCheckingIndent) {
      typeCheckingIndent = null;
    }

    if (isTypeCheckingGuard(stmt)) {
      typeCheckingIndent = indent;
      continue;
    }

    const inTypeChecking = typeCheckingIndent !== null && indent > typeCheckingIndent;

    // 顶层导出符号提取（__all__ 或 def / async def / class）
    if (indent === 0) {
      if (first.kind === "ident" && first.value === "__all__" && stmt[1]?.value === "=") {
        const names: string[] = [];
        for (let k = 2; k < stmt.length; k++) {
          if (stmt[k]!.kind === "string" && stmt[k]!.value) names.push(stmt[k]!.value);
        }
        if (names.length > 0) explicitAll = names;
      } else if (first.kind === "ident" && (first.value === "def" || first.value === "class")) {
        const name = stmt[1]?.kind === "ident" ? stmt[1].value : undefined;
        if (name && !name.startsWith("_")) topLevelDefs.add(name);
      } else if (
        first.kind === "ident" &&
        first.value === "async" &&
        stmt[1]?.kind === "ident" &&
        stmt[1].value === "def"
      ) {
        const name = stmt[2]?.kind === "ident" ? stmt[2].value : undefined;
        if (name && !name.startsWith("_")) topLevelDefs.add(name);
      }
    }

    // `import a, b.c as d`
    if (first.kind === "ident" && first.value === "import") {
      let idx = 1;
      while (idx < stmt.length) {
        const segs: string[] = [];
        while (idx < stmt.length && stmt[idx]!.kind === "ident") {
          segs.push(stmt[idx]!.value);
          idx++;
          if (idx < stmt.length && stmt[idx]!.kind === "punct" && stmt[idx]!.value === ".") {
            idx++;
          } else {
            break;
          }
        }
        if (segs.length > 0) {
          details.push({
            kind: "import",
            dots: 0,
            module: segs.join("."),
            names: [],
            line: first.line,
            typeOnly: inTypeChecking,
          });
        }
        // 跳过 `as alias` 直到逗号
        while (idx < stmt.length && !(stmt[idx]!.kind === "punct" && stmt[idx]!.value === ",")) {
          idx++;
        }
        if (idx < stmt.length && stmt[idx]!.value === ",") idx++;
      }
      continue;
    }

    // `from [..][pkg.sub] import (a, b as c)`
    if (first.kind === "ident" && first.value === "from") {
      let idx = 1;
      let dots = 0;
      while (idx < stmt.length && stmt[idx]!.kind === "punct" && stmt[idx]!.value === ".") {
        dots++;
        idx++;
      }
      const modSegs: string[] = [];
      while (idx < stmt.length && stmt[idx]!.kind === "ident" && stmt[idx]!.value !== "import") {
        modSegs.push(stmt[idx]!.value);
        idx++;
        if (idx < stmt.length && stmt[idx]!.kind === "punct" && stmt[idx]!.value === ".") {
          idx++;
        } else {
          break;
        }
      }
      if (idx < stmt.length && stmt[idx]!.kind === "ident" && stmt[idx]!.value === "import") {
        idx++;
        const names: string[] = [];
        while (idx < stmt.length) {
          const t = stmt[idx]!;
          if (t.kind === "punct" && (t.value === "(" || t.value === ")" || t.value === ",")) {
            idx++;
            continue;
          }
          if (t.kind === "punct" && t.value === "*") {
            names.push("*");
            idx++;
            continue;
          }
          if (t.kind === "ident") {
            names.push(t.value);
            idx++;
            // 跳过 `as alias`
            if (idx < stmt.length && stmt[idx]!.kind === "ident" && stmt[idx]!.value === "as") {
              idx += 2;
            }
            continue;
          }
          idx++;
        }
        if (dots > 0 || modSegs.length > 0) {
          details.push({
            kind: "from",
            dots,
            module: modSegs.join("."),
            names,
            line: first.line,
            typeOnly: inTypeChecking,
          });
        }
      }
    }
  }

  const exportedNames = [...new Set(explicitAll ?? [...topLevelDefs])].sort();
  return { details, exportedNames };
}

export function parsePythonImports(text: string): ParseResult {
  const { details, exportedNames } = parsePythonDetailed(text);
  const imports: ImportRef[] = details.map((d) => ({
    specifier: d.kind === "from" ? `${".".repeat(d.dots)}${d.module}` : d.module,
    line: d.line,
    kind: "import",
    typeOnly: d.typeOnly,
  }));
  return { imports, exportedNames, errors: [] };
}

interface PyProjectMeta {
  name?: string;
  description?: string;
  whereDirs: string[];
}

function parsePyProjectToml(text: string): PyProjectMeta {
  const meta: PyProjectMeta = { whereDirs: [] };
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      section = sec[1]!.trim();
      continue;
    }
    if (section === "project" || section === "tool.poetry") {
      const mName = /^name\s*=\s*["']([^"']+)["']/.exec(line);
      if (mName && !meta.name) meta.name = mName[1]!;
      const mDesc = /^description\s*=\s*["']([^"']+)["']/.exec(line);
      if (mDesc && !meta.description) meta.description = mDesc[1]!;
    } else if (section === "tool.setuptools.packages.find") {
      const mWhere = /^where\s*=\s*\[([^\]]+)\]/.exec(line);
      if (mWhere) {
        for (const q of mWhere[1]!.matchAll(/["']([^"']+)["']/g)) {
          if (q[1]) meta.whereDirs.push(q[1].replace(/^\.\//, "").replace(/\/+$/, ""));
        }
      }
    }
  }
  return meta;
}

function parseSetupCfg(text: string): PyProjectMeta {
  const meta: PyProjectMeta = { whereDirs: [] };
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/[#;].*$/, "").trim();
    if (!line) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      section = sec[1]!.trim();
      continue;
    }
    if (section === "metadata") {
      const mName = /^name\s*=\s*(.+)$/.exec(line);
      if (mName && !meta.name) meta.name = mName[1]!.trim();
      const mDesc = /^description\s*=\s*(.+)$/.exec(line);
      if (mDesc && !meta.description) meta.description = mDesc[1]!.trim();
    } else if (section === "options") {
      const mDir = /^package_dir\s*=\s*=\s*(\S+)/.exec(line);
      if (mDir) meta.whereDirs.push(mDir[1]!.replace(/^\.\//, "").replace(/\/+$/, ""));
    }
  }
  return meta;
}

const EXCLUDED_PY_PKG_DIRS = new Set([
  "tests",
  "test",
  "docs",
  "docs_src",
  "examples",
  "example",
  "scripts",
  "benchmarks",
  "bench",
  "fixtures",
  "migrations",
]);

function discoverPythonSourceRoots(repoRoot: string, allFiles: readonly string[]): string[] {
  const roots = new Set<string>([""]);
  const hasSrcInit = allFiles.some((f) => /^src\/[^/]+\/__init__\.py$/.test(f));
  if (hasSrcInit) roots.add("src");

  for (const f of allFiles) {
    if (f === "pyproject.toml" || f.endsWith("/pyproject.toml")) {
      const base = f === "pyproject.toml" ? "" : dirname(f);
      if (base && EXCLUDED_PY_PKG_DIRS.has(base.split("/")[0]!)) continue;
      try {
        const meta = parsePyProjectToml(readFileSync(join(repoRoot, f), "utf8"));
        if (base) roots.add(base);
        for (const w of meta.whereDirs) {
          const joined = base ? posix.join(base, w) : w;
          roots.add(joined === "." ? "" : joined);
        }
      } catch {
        // 忽略无法读取的配置
      }
    } else if (f === "setup.cfg" || f.endsWith("/setup.cfg")) {
      const base = f === "setup.cfg" ? "" : dirname(f);
      if (base && EXCLUDED_PY_PKG_DIRS.has(base.split("/")[0]!)) continue;
      try {
        const meta = parseSetupCfg(readFileSync(join(repoRoot, f), "utf8"));
        if (base) roots.add(base);
        for (const w of meta.whereDirs) {
          const joined = base ? posix.join(base, w) : w;
          roots.add(joined === "." ? "" : joined);
        }
      } catch {
        // 忽略
      }
    }
  }
  return [...roots].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function discoverPythonPackages(repoRoot: string, allFiles: readonly string[]): WorkspacePackageInfo[] {
  const pyFiles = allFiles.filter((f) => f.endsWith(".py") || f.endsWith(".pyi"));
  if (pyFiles.length === 0) return [];

  let rootMeta: PyProjectMeta | null = null;
  if (existsSync(join(repoRoot, "pyproject.toml"))) {
    try {
      rootMeta = parsePyProjectToml(readFileSync(join(repoRoot, "pyproject.toml"), "utf8"));
    } catch {
      rootMeta = null;
    }
  } else if (existsSync(join(repoRoot, "setup.cfg"))) {
    try {
      rootMeta = parseSetupCfg(readFileSync(join(repoRoot, "setup.cfg"), "utf8"));
    } catch {
      rootMeta = null;
    }
  }

  const packages = new Map<string, WorkspacePackageInfo>();

  // 1. 检查多包 monorepo（子目录含独立 pyproject.toml）
  for (const f of allFiles) {
    if (!f.endsWith("/pyproject.toml")) continue;
    const pkgDir = dirname(f);
    if (pkgDir.split("/").some((seg) => EXCLUDED_PY_PKG_DIRS.has(seg))) continue;
    try {
      const meta = parsePyProjectToml(readFileSync(join(repoRoot, f), "utf8"));
      const pkgName = meta.name ?? posix.basename(pkgDir);
      const entry =
        allFiles.find((x) => x === `${pkgDir}/__init__.py`) ??
        allFiles.find((x) => x.startsWith(`${pkgDir}/src/`) && x.endsWith("/__init__.py")) ??
        allFiles.find((x) => x.startsWith(`${pkgDir}/`) && x.endsWith("/__init__.py"));
      packages.set(pkgDir, {
        name: pkgName,
        dir: pkgDir,
        ...(entry ? { entry } : {}),
        ...(meta.description ? { description: meta.description } : {}),
      });
    } catch {
      // 忽略
    }
  }

  if (packages.size > 0) return [...packages.values()];

  // 2. 单包仓（src-layout 或 flat-layout）
  const searchRoots = new Set<string>(["", ...(rootMeta?.whereDirs ?? [])]);
  if (allFiles.some((f) => /^src\/[^/]+\/__init__\.py$/.test(f))) searchRoots.add("src");

  for (const sr of searchRoots) {
    const prefix = sr && sr !== "." ? `${sr}/` : "";
    for (const f of pyFiles) {
      if (!f.startsWith(prefix)) continue;
      const rest = f.slice(prefix.length);
      const m = /^([^/]+)\/__init__\.py$/.exec(rest);
      if (!m) continue;
      const pkgSeg = m[1]!;
      if (EXCLUDED_PY_PKG_DIRS.has(pkgSeg)) continue;
      const dir = prefix ? `${prefix}${pkgSeg}` : pkgSeg;
      if (!packages.has(dir)) {
        packages.set(dir, {
          name: pkgSeg,
          dir,
          entry: f,
          ...(rootMeta?.description ? { description: rootMeta.description } : {}),
        });
      }
    }
  }

  return [...packages.values()];
}

interface PythonResolveContext {
  fileSet: Set<string>;
  sourceRoots: string[];
}

function probePythonModule(fileSet: Set<string>, baseRelPath: string): string | null {
  const clean = baseRelPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return null;
  if (fileSet.has(`${clean}.py`)) return `${clean}.py`;
  if (fileSet.has(`${clean}.pyi`)) return `${clean}.pyi`;
  if (fileSet.has(`${clean}/__init__.py`)) return `${clean}/__init__.py`;
  if (fileSet.has(`${clean}/__init__.pyi`)) return `${clean}/__init__.pyi`;
  return null;
}

function resolveAbsoluteInRepo(
  fileSet: Set<string>,
  sourceRoots: readonly string[],
  modulePath: string,
  importedNames: readonly string[],
): string[] {
  const modSegs = modulePath ? modulePath.split(".") : [];
  if (modSegs.length === 0) return [];
  const modRel = modSegs.join("/");

  const resolved: string[] = [];
  // 1. 子模块优先探测：`from pkg import sub` 优先命中 `<root>/pkg/sub.py` / `__init__.py`
  if (importedNames.length > 0) {
    let anySubHit = false;
    let needFallback = false;
    for (const name of importedNames) {
      if (name === "*") {
        needFallback = true;
        continue;
      }
      let hit: string | null = null;
      for (const root of sourceRoots) {
        const base = root ? `${root}/${modRel}/${name}` : `${modRel}/${name}`;
        hit = probePythonModule(fileSet, base);
        if (hit) break;
      }
      if (hit) {
        anySubHit = true;
        resolved.push(hit);
      } else {
        needFallback = true;
      }
    }
    if (needFallback || !anySubHit) {
      for (const root of sourceRoots) {
        const base = root ? `${root}/${modRel}` : modRel;
        const hit = probePythonModule(fileSet, base);
        if (hit) {
          resolved.push(hit);
          break;
        }
      }
    }
    if (resolved.length > 0) return [...new Set(resolved)];
  }

  // 2. 直接模块探测，再向上回退父包（如 `import pkg.sub.symbol`）
  for (let len = modSegs.length; len >= 1; len--) {
    const rel = modSegs.slice(0, len).join("/");
    for (const root of sourceRoots) {
      const base = root ? `${root}/${rel}` : rel;
      const hit = probePythonModule(fileSet, base);
      if (hit) return [hit];
    }
  }
  return [];
}

function resolveRelativeInRepo(
  fileSet: Set<string>,
  fromFile: string,
  dots: number,
  modulePath: string,
  importedNames: readonly string[],
): string[] {
  let baseDir = dirname(fromFile);
  if (baseDir === ".") baseDir = "";
  for (let d = 1; d < dots; d++) {
    if (!baseDir) return []; // 越过仓库根
    const parent = dirname(baseDir);
    baseDir = parent === "." ? "" : parent;
  }

  const modRel = modulePath ? modulePath.split(".").join("/") : "";
  const fullBase = baseDir && modRel ? `${baseDir}/${modRel}` : baseDir || modRel;

  const resolved: string[] = [];
  if (importedNames.length > 0) {
    let needFallback = false;
    for (const name of importedNames) {
      if (name === "*") {
        needFallback = true;
        continue;
      }
      const target = fullBase ? `${fullBase}/${name}` : name;
      const hit = probePythonModule(fileSet, target);
      if (hit) resolved.push(hit);
      else needFallback = true;
    }
    if (needFallback || resolved.length === 0) {
      const fallback = fullBase
        ? probePythonModule(fileSet, fullBase)
        : fileSet.has("__init__.py")
          ? "__init__.py"
          : null;
      if (fallback) resolved.push(fallback);
    }
    return [...new Set(resolved)];
  }

  const direct = fullBase ? probePythonModule(fileSet, fullBase) : null;
  return direct ? [direct] : [];
}

export const pythonProbe: LanguageProbe<PythonResolveContext> = {
  id: "python",
  extensions: [".py", ".pyi"],
  isTestFile(file: string): boolean {
    return /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|conftest\.py)$/i.test(file);
  },
  discoverPackages(repoRoot: string, allFiles: readonly string[]): WorkspacePackageInfo[] {
    return discoverPythonPackages(repoRoot, allFiles);
  },
  createContext(repoRoot: string, allFiles: readonly string[]): PythonResolveContext {
    const fileSet = new Set(allFiles.filter((f) => f.endsWith(".py") || f.endsWith(".pyi")));
    const sourceRoots = discoverPythonSourceRoots(repoRoot, allFiles);
    return { fileSet, sourceRoots };
  },
  parseFile(_file: string, text: string): ParseResult {
    return parsePythonImports(text);
  },
  parseAndResolve(_repoRoot: string, file: string, text: string, ctx: PythonResolveContext): ProbeResolveResult {
    const { details } = parsePythonDetailed(text);
    const fileEdges: FileEdge[] = [];
    const packageImports: PackageImport[] = [];

    for (const d of details) {
      const specifier = d.kind === "from" ? `${".".repeat(d.dots)}${d.module}` : d.module;

      if (d.dots > 0) {
        const targets = resolveRelativeInRepo(ctx.fileSet, file, d.dots, d.module, d.names);
        for (const to of targets) {
          if (to !== file) {
            fileEdges.push({ from: file, to, line: d.line, specifier, typeOnly: d.typeOnly });
          }
        }
        continue;
      }

      const topPkg = d.module.split(".")[0];
      if (!topPkg) continue;

      // `__future__` 始终为内置
      if (topPkg === "__future__") continue;

      // 仓库自有包优先于 STDLIB（防止仓内 `test/` 等同名包被 STDLIB 误吞）；Python 3 严禁无点隐式相对导入
      const targets = resolveAbsoluteInRepo(ctx.fileSet, ctx.sourceRoots, d.module, d.names);
      if (targets.length > 0) {
        for (const to of targets) {
          if (to !== file) {
            fileEdges.push({ from: file, to, line: d.line, specifier, typeOnly: d.typeOnly });
          }
        }
        continue;
      }

      if (PYTHON_STDLIB.has(topPkg)) continue;

      packageImports.push({
        from: file,
        packageName: topPkg,
        line: d.line,
        specifier,
        typeOnly: d.typeOnly,
      });
    }

    return { fileEdges, packageImports };
  },
};

export function hasFile(repoRoot: string, rel: string): boolean {
  try {
    return statSync(join(repoRoot, rel)).isFile();
  } catch {
    return false;
  }
}
