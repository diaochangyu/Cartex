// PreToolUse Hook（ADR-0007 / ADR-0003 纵深门禁）：
// 1. 拦截模型直接调用 *cartex_app_* 仅画布可调用工具；
// 2. 拦截写工具与命令行修改 .cartex/**（含 .cartex/.runtime/**），防止路径/软链/补丁/子命令绕过，同时放行只读命令；
// 3. 拦截写工具与命令行写入存在待审 locked 提议模块（或待审全局规则变更）所覆盖的源码文件。
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { CanonicalHookDecision, CanonicalHookInput } from "../spi.ts";
import {
  canonicalizePath,
  findCartexDir,
  findPendingLockedProposalGate,
  loadCartexSnapshot,
  matchesAnyPathPattern,
  matchOwnedModules,
  recordActiveWorkspace,
  resolveUninitializedWorkspace,
} from "./cartex-state.ts";
import { resolveWorkspaceRoot } from "./session-start.ts";

const WRITE_TOOL_SUFFIX_RE =
  /(?:^|[_./:-])(?:write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|create_file|delete_file|save_file|update_file|modify_file|remove_file|append_file|patch_file|apply_patch|str_replace_editor|str_replace_based_edit_tool|str_replace|replace_in_file|text_editor|write|edit|multiedit|multi_edit|notebookedit|notebook_edit|patch)$/;

const COMMAND_TOOL_SUFFIX_RE =
  /(?:^|[_./:-])(?:run_command|execute_command|exec_command|shell_command|run_terminal_cmd|run_shell|run_shell_command|local_shell|run_bash|bash|shell)$/;

const PATH_KEYS = [
  "Path",
  "path",
  "TargetFile",
  "targetFile",
  "target_file",
  "TargetPath",
  "targetPath",
  "target_path",
  "file_path",
  "filePath",
  "filepath",
  "filename",
  "fileName",
  "file",
  "File",
  "notebook_path",
  "notebookPath",
  "AbsolutePath",
  "absolutePath",
  "Destination",
  "destination",
];

const ARRAY_PATH_KEYS = ["paths", "Paths", "files", "Files"];
const PATCH_TEXT_KEYS = ["patch", "Patch", "patch_text", "patchText", "diff", "Diff", "input", "content"];
const COMMAND_KEYS = ["CommandLine", "commandLine", "command", "cmd", "script", "Script", "shell_command", "shellCommand"];

export function isWriteToolName(toolName: string): boolean {
  return WRITE_TOOL_SUFFIX_RE.test(toolName.trim().toLowerCase());
}

export function isCommandToolName(toolName: string): boolean {
  return COMMAND_TOOL_SUFFIX_RE.test(toolName.trim().toLowerCase());
}

const CARTEX_TOKEN_RE = /(?:^|[/\\'"`])\.cartex(?:$|[/\\'"`*?])|\.carte[*?]/;
const MUTATING_VERBS = new Set([
  "rm",
  "rmdir",
  "mv",
  "touch",
  "mkdir",
  "truncate",
  "dd",
  "chmod",
  "chown",
  "ln",
  "install",
  "tee",
  "patch",
  "rsync",
  "tar",
]);
const INLINE_INTERPRETERS = new Set(["node", "python", "python3", "ruby", "bun", "tsx", "perl"]);
const SUBSHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash"]);

function extractToolNameAndArgs(input: CanonicalHookInput): {
  toolName: string;
  toolArgs: Record<string, unknown>;
} {
  const toolName = (input.toolName ?? "").trim();
  const rawArgs = input.toolArgs;
  const toolArgs =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? rawArgs
      : {};
  return { toolName, toolArgs };
}

function extractPatchPaths(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const applyPatchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line) ??
      /^\*\*\*\s+Move to:\s+(.+)$/.exec(line);
    if (applyPatchMatch?.[1]) {
      out.push(applyPatchMatch[1].trim());
      continue;
    }
    const unifiedMatch = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)$/.exec(line);
    if (unifiedMatch?.[1] && unifiedMatch[1].trim() !== "/dev/null") {
      out.push(unifiedMatch[1].trim());
    }
  }
  return out;
}

export function extractToolTargetPaths(toolArgs: Record<string, unknown>, isPatchTool: boolean): string[] {
  const out = new Set<string>();
  for (const key of PATH_KEYS) {
    const val = toolArgs[key];
    if (typeof val === "string" && val.trim().length > 0) {
      out.add(val.trim());
    }
  }
  for (const key of ARRAY_PATH_KEYS) {
    const val = toolArgs[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim().length > 0) out.add(item.trim());
      }
    }
  }
  if (isPatchTool || typeof toolArgs.patch === "string" || typeof toolArgs.diff === "string") {
    for (const key of PATCH_TEXT_KEYS) {
      const val = toolArgs[key];
      if (typeof val === "string" && val.length > 0) {
        for (const p of extractPatchPaths(val)) out.add(p);
      }
    }
  }
  return [...out];
}

export function extractToolCommandLine(toolArgs: Record<string, unknown>): string {
  for (const key of COMMAND_KEYS) {
    const val = toolArgs[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
    if (Array.isArray(val) && val.length > 0 && val.every((item) => typeof item === "string")) {
      const argv = val as string[];
      const head = argv[0]!.split("/").pop()?.toLowerCase() ?? "";
      if (SUBSHELL_BINARIES.has(head) && argv.length >= 3 && /^-[a-zA-Z]*c$/.test(argv[1]!)) {
        return argv[2]!.trim();
      }
      return argv
        .map((part) => (/[\s"'$`\\|&;<>()]/.test(part) ? JSON.stringify(part) : part))
        .join(" ")
        .trim();
    }
  }
  return "";
}

const CWD_KEYS = ["cwd", "Cwd", "workdir", "Workdir", "workingDirectory", "working_directory"];

function resolveBaseDir(input: { cwd?: string; workspacePaths?: string[] }, toolArgs?: Record<string, unknown>): string | undefined {
  if (toolArgs) {
    for (const key of CWD_KEYS) {
      const val = toolArgs[key];
      if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
  }
  if (typeof input.cwd === "string" && input.cwd.trim().length > 0) return input.cwd.trim();
  return resolveWorkspaceRoot(input);
}

/** 判断目标路径（含符号链接归约后）是否指向 `.cartex` 或其任意子路径（含 `.cartex/.runtime/**`）。 */
export function isTargetInsideCartex(
  targetPath: string,
  baseDir?: string,
  cartexDir?: string,
): boolean {
  const rawResolved = isAbsolute(targetPath)
    ? resolve(targetPath)
    : baseDir
      ? resolve(baseDir, targetPath)
      : normalize(targetPath);
  const canonical = isAbsolute(rawResolved) ? canonicalizePath(rawResolved) : rawResolved;

  if (cartexDir) {
    const canonicalCartex = canonicalizePath(cartexDir);
    const rel = relative(canonicalCartex, canonical).replace(/\\/g, "/");
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return true;
    }
  }

  for (const candidate of [rawResolved, canonical]) {
    const segments = candidate.replace(/\\/g, "/").split("/");
    if (segments.includes(".cartex")) return true;
  }
  return false;
}

/** 将 shell 命令按未加引号的 `;`、`&&`、`||`、`|`、`\n` 拆分为子句。 */
function splitShellSegments(commandLine: string): string[] {
  const folded = commandLine.replace(/\\\r?\n/g, " ");
  const segments: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const next = folded[i + 1];
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        i++;
        continue;
      }
      if (ch === ";" || ch === "\n" || (ch === "|" && next !== "|")) {
        // 保留 `>|` noclobber 重定向，不把 `>|` 当成管道分隔符
        if (ch === "|" && cur.endsWith(">")) {
          cur += ch;
          continue;
        }
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/** 对单个子句做轻量 shell 词法切分（去除外层引号，识别重定向目标）。 */
function tokenizeSegment(segment: string): { tokens: string[]; redirectTargets: string[] } {
  const tokens: string[] = [];
  const redirectTargets: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let pendingRedirect = false;

  const flush = () => {
    if (!cur) return;
    if (pendingRedirect) {
      redirectTargets.push(cur);
      pendingRedirect = false;
    } else {
      tokens.push(cur);
    }
    cur = "";
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (/\s/.test(ch)) {
        flush();
        continue;
      }
      // 识别重定向操作符：>, >>, >|, 1>, 2>, &>, &>>（含 `(echo x)>.cartex/...`）
      if (ch === ">") {
        // 如果当前 token 是纯数字 fd（如 `1`、`2`）或 `&`，不把 fd 当成普通参数
        if (/^(?:\d+|&)$/.test(cur)) {
          cur = "";
        } else {
          flush();
        }
        const next = segment[i + 1];
        if (next === ">" || next === "|") i++;
        pendingRedirect = true;
        continue;
      }
      if (ch === "(" || ch === ")") {
        flush();
        continue;
      }
    }
    cur += ch;
  }
  flush();
  return { tokens, redirectTargets };
}

function commandHeadOf(tokens: string[]): { head: string; args: string[] } {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === "sudo" || t === "env" || t === "command") {
      idx++;
      continue;
    }
    break;
  }
  const rawHead = tokens[idx] ?? "";
  const head = rawHead.split("/").pop()?.toLowerCase() ?? "";
  return { head, args: tokens.slice(idx + 1) };
}

function tokenReferencesCartex(token: string): boolean {
  return CARTEX_TOKEN_RE.test(token);
}

/**
 * 提取 shell 命令中的命令替换子句（`$(...)` 与反引号 `` `...` ``）。
 * 单引号内不展开命令替换；双引号内和无引号处均会展开。
 */
function extractCommandSubstitutions(commandLine: string): string[] {
  const subs: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;

    // $(...) 平衡括号提取
    if (ch === "$" && commandLine[i + 1] === "(") {
      let depth = 1;
      let subInSingle = false;
      let subInDouble = false;
      let subEscaped = false;
      const start = i + 2;
      let j = start;
      for (; j < commandLine.length && depth > 0; j++) {
        const c = commandLine[j]!;
        if (subEscaped) {
          subEscaped = false;
          continue;
        }
        if (c === "\\" && !subInSingle) {
          subEscaped = true;
          continue;
        }
        if (c === "'" && !subInDouble) {
          subInSingle = !subInSingle;
          continue;
        }
        if (c === '"' && !subInSingle) {
          subInDouble = !subInDouble;
          continue;
        }
        if (!subInSingle && !subInDouble) {
          if (c === "(") depth++;
          else if (c === ")") depth--;
        }
      }
      if (depth === 0) {
        const inner = commandLine.slice(start, j - 1).trim();
        if (inner) subs.push(inner);
        i = j - 1;
      }
      continue;
    }

    // 反引号 `...` 提取
    if (ch === "`") {
      let inner = "";
      let j = i + 1;
      for (; j < commandLine.length; j++) {
        const c = commandLine[j]!;
        if (c === "\\" && j + 1 < commandLine.length) {
          const next = commandLine[j + 1]!;
          if (next === "`" || next === "$" || next === "\\") {
            inner += next;
            j++;
            continue;
          }
        }
        if (c === "`") break;
        inner += c;
      }
      if (j < commandLine.length && inner.trim()) {
        subs.push(inner.trim());
        i = j;
      }
    }
  }

  return subs;
}

function qualifyTarget(target: string, currentCwd: string): string {
  if (!currentCwd || isAbsolute(target)) return target;
  return isAbsolute(currentCwd) ? resolve(currentCwd, target) : normalize(join(currentCwd, target));
}

function stepCwd(currentCwd: string, dest: string, initialCwd: string): string {
  if (!dest || dest === "~") return initialCwd;
  if (isAbsolute(dest)) return resolve(dest);
  if (!currentCwd) return normalize(dest);
  return isAbsolute(currentCwd) ? resolve(currentCwd, dest) : normalize(join(currentCwd, dest));
}

export interface CommandAnalysis {
  mutatesCartex: boolean;
  writtenTargets: string[];
}

/** 分析 shell 命令：判断是否篡改 `.cartex/`，并提取可能写入的文件路径供待审提议门禁检查。 */
export function analyzeShellCommand(commandLine: string, initialCwd = "", depth = 0): CommandAnalysis {
  const folded = commandLine.replace(/\\\r?\n/g, " ");
  const writtenTargets: string[] = [];
  let mutatesCartex = false;

  // 纵深拦截：禁止 AI 通过命令行直接访问本地 Web 画布人权写接口或携带 X-Cartex-Token（ADR-0019）
  if (/\/api\/app\/cartex_app_/i.test(commandLine) || /x-cartex-token/i.test(commandLine)) {
    return { mutatesCartex: true, writtenTargets };
  }

  // 0. 递归分析命令替换 $(...) 与反引号 `...`（防 echo $(rm -rf .cartex) 绕过）
  if (depth < 4) {
    for (const sub of extractCommandSubstitutions(folded)) {
      const subRes = analyzeShellCommand(sub, initialCwd, depth + 1);
      if (subRes.mutatesCartex) mutatesCartex = true;
      writtenTargets.push(...subRes.writtenTargets);
    }
  }

  // 1. 跨行脚本/Heredoc/内联解释器整体检查（防止多行 heredoc 或 `-e`/`-c` 绕过）
  if (CARTEX_TOKEN_RE.test(commandLine)) {
    const hasInlineRunner =
      /\b(?:python3?|node|ruby|bun|tsx|perl)\b[\s\S]*(?:-e\b|--eval\b|-c\b|<<)/.test(folded) ||
      /\b(?:sh|bash|zsh)\b[\s\S]*-c\b/.test(folded);
    const hasMutationHint =
      /(?:write|append|rmSync|rmdir|unlink|rename|mkdir|shutil\.|open\s*\([^)]*['"][wax]|>\s*\S|>>\s*\S|\b(?:rm|mv|cp|sed|touch|tee)\b)/.test(
        commandLine,
      );
    if (hasInlineRunner && hasMutationHint) {
      mutatesCartex = true;
    }
  }

  // 2. 逐子句词法分析（追踪真实 currentCwd、重定向、命令首词动词，不把 grep/rg 搜索参数误判为动词）
  const segments = splitShellSegments(commandLine);
  let currentCwd = initialCwd;
  let inCartexCwd = tokenReferencesCartex(currentCwd);

  const pushTarget = (t: string) => {
    writtenTargets.push(qualifyTarget(t, currentCwd));
  };

  for (const seg of segments) {
    const { tokens, redirectTargets } = tokenizeSegment(seg);
    for (const target of redirectTargets) {
      pushTarget(target);
      if (inCartexCwd || tokenReferencesCartex(target)) {
        mutatesCartex = true;
      }
    }

    const { head, args } = commandHeadOf(tokens);
    if (!head) continue;

    if (head === "cd") {
      const dest = args.find((a) => !a.startsWith("-")) ?? "";
      currentCwd = stepCwd(currentCwd, dest, initialCwd);
      inCartexCwd = tokenReferencesCartex(currentCwd) || tokenReferencesCartex(dest);
      continue;
    }

    const anyArgCartex = args.some(tokenReferencesCartex);
    const nonFlagArgs = args.filter((a) => !a.startsWith("-"));

    if (MUTATING_VERBS.has(head)) {
      if (inCartexCwd || anyArgCartex) {
        mutatesCartex = true;
      }
      if (head === "tee" || head === "touch" || head === "truncate" || head === "rm" || head === "mv") {
        for (const t of nonFlagArgs) pushTarget(t);
      } else if (head === "rsync" && nonFlagArgs.length >= 2) {
        pushTarget(nonFlagArgs[nonFlagArgs.length - 1]!);
      }
      continue;
    }

    if (head === "cp") {
      let dest: string | undefined;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-t" && args[i + 1]) dest = args[++i];
        else if (a.startsWith("--target-directory=")) dest = a.slice("--target-directory=".length);
      }
      if (!dest && nonFlagArgs.length >= 2) {
        dest = nonFlagArgs[nonFlagArgs.length - 1];
      }
      if (dest) {
        pushTarget(dest);
        if (tokenReferencesCartex(dest) || (inCartexCwd && !isAbsolute(dest))) {
          mutatesCartex = true;
        }
      }
      continue;
    }

    if (head === "sed" || head === "perl" || head === "yq") {
      const hasInPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || a === "--in-place" || a.startsWith("--in-place="));
      if (hasInPlace) {
        if (inCartexCwd || anyArgCartex) mutatesCartex = true;
        for (const t of nonFlagArgs) pushTarget(t);
      }
      continue;
    }

    if (head === "curl" || head === "wget") {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        let outTarget: string | undefined;
        if ((a === "-o" || a === "--output" || a === "-O") && args[i + 1]) {
          outTarget = args[++i];
        } else if (a.startsWith("--output=")) {
          outTarget = a.slice("--output=".length);
        }
        if (outTarget) {
          pushTarget(outTarget);
          if (inCartexCwd || tokenReferencesCartex(outTarget)) mutatesCartex = true;
        }
      }
      continue;
    }

    if (head === "git") {
      // 跳过 git 顶层选项（如 -C <dir>）找子命令
      let subCmd = "";
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-C" || a === "--git-dir" || a === "--work-tree") {
          i++;
          continue;
        }
        if (a.startsWith("-")) continue;
        subCmd = a.toLowerCase();
        break;
      }
      if (["apply", "checkout", "restore", "clean", "rm", "mv"].includes(subCmd)) {
        if (inCartexCwd || anyArgCartex) mutatesCartex = true;
      }
      continue;
    }

    if (head === "find") {
      const hasDelete = args.includes("-delete");
      const execIdx = args.indexOf("-exec");
      const execVerb = execIdx >= 0 ? (args[execIdx + 1]?.split("/").pop()?.toLowerCase() ?? "") : "";
      if ((hasDelete || MUTATING_VERBS.has(execVerb) || execVerb === "sed") && (inCartexCwd || anyArgCartex)) {
        mutatesCartex = true;
      }
      continue;
    }

    if (SUBSHELL_BINARIES.has(head)) {
      const cIdx = args.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));
      if (cIdx >= 0 && args[cIdx + 1]) {
        const inner = analyzeShellCommand(args[cIdx + 1]!, currentCwd, depth + 1);
        if (inner.mutatesCartex) mutatesCartex = true;
        writtenTargets.push(...inner.writtenTargets);
      }
      continue;
    }

    if (INLINE_INTERPRETERS.has(head) && (inCartexCwd || anyArgCartex)) {
      const isInline = args.some((a) => a === "-e" || a === "--eval" || a === "-c");
      if (isInline && /(?:write|append|rm|unlink|rename|mkdir|shutil|open\s*\([^)]*['"][wax])/.test(seg)) {
        mutatesCartex = true;
      }
    }
  }

  return { mutatesCartex, writtenTargets };
}

/** 判断 shell 命令是否试图写入、删除或篡改 `.cartex/`（放行只读命令与官方 `cartex` CLI 命令）。 */
export function isCommandMutatingCartex(commandLine: string): boolean {
  return analyzeShellCommand(commandLine).mutatesCartex;
}

function checkTargetsAgainstPendingProposals(
  targets: readonly string[],
  baseDir: string | undefined,
  primaryLoc: { cartexDir: string; repoRoot: string } | null,
): CanonicalHookDecision | null {
  for (const target of targets) {
    const absTarget = isAbsolute(target)
      ? canonicalizePath(target)
      : baseDir
        ? canonicalizePath(resolve(baseDir, target))
        : primaryLoc
          ? canonicalizePath(resolve(primaryLoc.repoRoot, target))
          : null;
    if (!absTarget) continue;

    // 多根工作区 / 子仓库回退定位：若目标不在主 loc 下，从目标文件所在目录向上查找 .cartex/
    let loc = primaryLoc;
    if (loc) {
      const relCheck = relative(canonicalizePath(loc.repoRoot), absTarget).replace(/\\/g, "/");
      if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
        loc = findCartexDir(dirname(absTarget));
      }
    } else {
      loc = findCartexDir(dirname(absTarget));
    }
    if (!loc) continue;

    const snapshot = loadCartexSnapshot(loc.cartexDir);
    const gate = findPendingLockedProposalGate(snapshot);
    if (gate.targets.length === 0 && gate.systemProposalIds.length === 0) continue;

    const relFile = relative(canonicalizePath(loc.repoRoot), absTarget).replace(/\\/g, "/");
    if (!relFile || relFile.startsWith("..") || isAbsolute(relFile)) continue;

    // 1. 待审模块提议阻塞（含 locked/verified/stale 及存在 locked 区提议的 draft/新建模块）
    for (const blocked of gate.targets) {
      if (blocked.paths.length > 0 && matchesAnyPathPattern(relFile, blocked.paths)) {
        return {
          action: "deny",
          reason: `文件 ${relFile} 归属模块 ${blocked.nodeId}（${blocked.maturity}），该模块存在待审 locked 提议（${blocked.proposalIds.join(", ")}）。请先由人在 Cartex 画布批准或驳回提议后再写入代码（ADR-0007）。`,
        };
      }
    }

    // 2. 待审全局系统规则变更（update_system）：阻塞已认领模块源码写入，防止在规则放宽获批前写入违规代码
    if (gate.systemProposalIds.length > 0) {
      const owners = matchOwnedModules(loc.repoRoot, absTarget, snapshot.nodes.values());
      if (owners.length > 0) {
        return {
          action: "deny",
          reason: `文件 ${relFile} 归属模块 ${owners[0]!.id}，当前存在待审全局规则提议（${gate.systemProposalIds.join(", ")}）。请先由人在 Cartex 画布审批后再修改代码（ADR-0007）。`,
        };
      }
    }
  }
  return null;
}

export function evaluateBeforeTool(input: CanonicalHookInput): CanonicalHookDecision {
  const { toolName, toolArgs } = extractToolNameAndArgs(input);
  const normalizedName = toolName.toLowerCase();

  // 门禁 1：禁止模型直接调用 *cartex_app_*（ADR-0003 / ADR-0009 跨宿主纵深防线）
  if (normalizedName.includes("cartex_app_")) {
    return {
      action: "deny",
      reason: `禁止模型直接调用仅画布可调用工具（${toolName}）。提议审批、锁定/解冻、条款确认与批注关闭必须由人在 Cartex 画布中操作（ADR-0003 / ADR-0009）。`,
    };
  }

  const baseDir = resolveBaseDir(input, toolArgs);
  const workspaceRoot = resolveWorkspaceRoot(input);
  const primaryLoc = findCartexDir(baseDir) ?? findCartexDir(workspaceRoot);
  if (input.allowWorkspacePointer) {
    if (primaryLoc) {
      recordActiveWorkspace(primaryLoc, { allowGlobalCache: true });
    } else {
      // 无 .cartex/ 的工作区：仅在显式调用 cartex_* 工具（如 cartex_infer 冷启动）时才允许覆盖已初始化项目指针，防后台无关项目抢占
      const uninit = resolveUninitializedWorkspace(workspaceRoot);
      if (uninit) {
        recordActiveWorkspace(uninit, {
          allowGlobalCache: true,
          allowOverwriteInitialized: normalizedName.includes("cartex_"),
        });
      }
    }
  }

  // 门禁 2：拦截命令行直接修改 .cartex/**（含 .cartex/.runtime/**）以及写入待审 locked 模块源码
  if (COMMAND_TOOL_SUFFIX_RE.test(normalizedName)) {
    const cmd = extractToolCommandLine(toolArgs);
    if (cmd) {
      const analysis = analyzeShellCommand(cmd, baseDir ?? "");
      if (analysis.mutatesCartex) {
        return {
          action: "deny",
          reason:
            "禁止通过命令行直接修改或删除 .cartex/（含 .cartex/.runtime/）。请改用 cartex_propose / cartex_note / cartex_verify 等 MCP 工具（ADR-0007）。",
        };
      }
      if (analysis.writtenTargets.length > 0) {
        const pendingDeny = checkTargetsAgainstPendingProposals(
          analysis.writtenTargets,
          baseDir,
          primaryLoc,
        );
        if (pendingDeny) return pendingDeny;
      }
    }
    return { action: "allow" };
  }

  // 门禁 3：拦截写工具直写 .cartex/**（含软链归约）与待审 locked 提议覆盖的源码写入
  if (WRITE_TOOL_SUFFIX_RE.test(normalizedName)) {
    // str_replace_editor / str_replace_based_edit_tool 的显式只读 view 子命令放行
    if (
      (normalizedName.endsWith("str_replace_editor") || normalizedName.endsWith("str_replace_based_edit_tool")) &&
      toolArgs.command === "view"
    ) {
      return { action: "allow" };
    }
    const isPatchTool = normalizedName.includes("patch");
    const targets = extractToolTargetPaths(toolArgs, isPatchTool);
    for (const target of targets) {
      if (isTargetInsideCartex(target, baseDir, primaryLoc?.cartexDir)) {
        return {
          action: "deny",
          reason: `禁止直接编辑 .cartex/ 文件（${target}，含 .cartex/.runtime/）。请使用 cartex_propose / cartex_note / cartex_verify 等 MCP 工具维护意图图（ADR-0007）。`,
        };
      }
    }

    if (targets.length > 0) {
      const pendingDeny = checkTargetsAgainstPendingProposals(targets, baseDir, primaryLoc);
      if (pendingDeny) return pendingDeny;
    }
  }

  return { action: "allow" };
}
