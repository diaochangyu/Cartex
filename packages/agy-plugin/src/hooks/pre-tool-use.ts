// PreToolUse Hook（ADR-0007 / ADR-0003 纵深门禁）：
// 1. 拦截直接写入或命令行修改 .cartex/**（含 .cartex/.runtime/**）；
// 2. 拦截模型直接调用 *cartex_app_* 仅画布可调用工具；
// 3. 拦截对存在待审 locked 提议模块所认领源码文件的写入。
import { isAbsolute, normalize, relative, resolve } from "node:path";
import type { PreToolUseInput, PreToolUseOutput } from "../types.ts";
import {
  findCartexDir,
  findPendingLockedProposalTargets,
  loadCartexSnapshot,
  matchOwnedModules,
} from "./cartex-state.ts";
import { resolveWorkspaceRoot } from "./session-start.ts";

const WRITE_TOOL_NAMES = new Set<string>([
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "create_file",
  "delete_file",
  "patch_file",
  "apply_patch",
]);

const COMMAND_TOOL_NAMES = new Set<string>([
  "run_command",
  "execute_command",
  "bash",
  "shell",
]);

const PATH_KEYS = [
  "Path",
  "path",
  "TargetFile",
  "targetFile",
  "file_path",
  "filePath",
  "AbsolutePath",
  "absolutePath",
  "Destination",
  "destination",
];

const COMMAND_KEYS = ["CommandLine", "commandLine", "command", "cmd"];

function extractToolNameAndArgs(input: PreToolUseInput): {
  toolName: string;
  toolArgs: Record<string, unknown>;
} {
  const toolName = (input.toolCall?.name ?? input.toolName ?? "").trim();
  const rawArgs = input.toolCall?.args ?? input.toolInput;
  const toolArgs =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? rawArgs
      : {};
  return { toolName, toolArgs };
}

function extractTargetPaths(toolArgs: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of PATH_KEYS) {
    const val = toolArgs[key];
    if (typeof val === "string" && val.trim().length > 0) {
      out.push(val.trim());
    }
  }
  return out;
}

function extractCommandLine(toolArgs: Record<string, unknown>): string {
  for (const key of COMMAND_KEYS) {
    const val = toolArgs[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

/** 判断目标路径是否指向 `.cartex` 或其任意子路径（含 `.cartex/.runtime/**`）。 */
export function isTargetInsideCartex(
  targetPath: string,
  workspaceRoot?: string,
  cartexDir?: string,
): boolean {
  const resolved = isAbsolute(targetPath)
    ? resolve(targetPath)
    : workspaceRoot
      ? resolve(workspaceRoot, targetPath)
      : normalize(targetPath);

  if (cartexDir) {
    const rel = relative(resolve(cartexDir), resolve(resolved)).replace(/\\/g, "/");
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return true;
    }
  }

  const segments = resolved.replace(/\\/g, "/").split("/");
  return segments.includes(".cartex");
}

/** 判断 shell 命令是否试图写入、删除或篡改 `.cartex/`（放行只读命令与官方 `cartex` CLI 命令）。 */
export function isCommandMutatingCartex(commandLine: string): boolean {
  if (!commandLine.includes(".cartex")) return false;

  // 重定向写入到 .cartex（如 `> .cartex/...`、`>> .cartex/...`、`1>.cartex/...`）
  if (/(?:^|[\s;&|])(?:\d?>>?)\s*['"]?[^\s;&|'"]*\.cartex\b/.test(commandLine)) {
    return true;
  }
  // tee 写入 .cartex
  if (/\btee\b[^;&|\n]*\.cartex\b/.test(commandLine)) {
    return true;
  }
  // 常见文件变更命令（rm / mv / cp / touch / mkdir / rmdir / truncate / dd / chmod / chown / ln / install）
  if (
    /\b(?:rm|mv|cp|touch|mkdir|rmdir|truncate|dd|chmod|chown|ln|install)\b[^;&|\n]*\.cartex\b/.test(
      commandLine,
    )
  ) {
    return true;
  }
  // sed -i / perl -i 原地编辑 .cartex
  if (/\b(?:sed|perl)\b[^;&|\n]*-[a-zA-Z]*i[^;&|\n]*\.cartex\b/.test(commandLine)) {
    return true;
  }
  // git checkout / restore / clean / rm / mv 修改 .cartex
  if (/\bgit\s+(?:checkout|restore|clean|rm|mv)\b[^;&|\n]*\.cartex\b/.test(commandLine)) {
    return true;
  }
  // find .cartex -delete / -exec rm
  if (/\bfind\b[^;&|\n]*\.cartex\b[^;&|\n]*(?:-delete|-exec\s+rm\b)/.test(commandLine)) {
    return true;
  }
  // node / python / ruby 内联脚本写入或删除 .cartex
  if (
    /\b(?:node|python|python3|ruby)\b[^;&|\n]*(?:-e|-c)\b[^;&|\n]*\.cartex\b/.test(commandLine) &&
    /(?:write|append|rm|unlink|rename|mkdir|open\s*\([^)]*['"][wa])/.test(commandLine)
  ) {
    return true;
  }

  return false;
}

export function handlePreToolUse(input: PreToolUseInput): PreToolUseOutput {
  const { toolName, toolArgs } = extractToolNameAndArgs(input);
  const normalizedName = toolName.toLowerCase();

  // 门禁 1：禁止模型直接调用 *cartex_app_*（ADR-0003 / ADR-0009 跨宿主纵深防线）
  if (normalizedName.includes("cartex_app_")) {
    return {
      decision: "deny",
      reason: `禁止模型直接调用仅画布可调用工具（${toolName}）。提议审批、锁定/解冻、条款确认与批注关闭必须由人在 Cartex 画布中操作（ADR-0003 / ADR-0009）。`,
    };
  }

  const workspaceRoot = resolveWorkspaceRoot(input);
  const loc = findCartexDir(workspaceRoot);

  // 门禁 2：拦截命令行直接修改 .cartex/**（含 .cartex/.runtime/**）
  if (COMMAND_TOOL_NAMES.has(normalizedName)) {
    const cmd = extractCommandLine(toolArgs);
    if (cmd && isCommandMutatingCartex(cmd)) {
      return {
        decision: "deny",
        reason:
          "禁止通过命令行直接修改或删除 .cartex/（含 .cartex/.runtime/）。请改用 cartex_propose / cartex_note / cartex_verify 等 MCP 工具（ADR-0007）。",
      };
    }
    return { decision: "allow" };
  }

  // 门禁 3：拦截写工具直写 .cartex/** 与有待审 locked 提议模块的代码写入
  if (WRITE_TOOL_NAMES.has(normalizedName)) {
    const targets = extractTargetPaths(toolArgs);
    for (const target of targets) {
      if (isTargetInsideCartex(target, workspaceRoot, loc?.cartexDir)) {
        return {
          decision: "deny",
          reason: `禁止直接编辑 .cartex/ 文件（${target}，含 .cartex/.runtime/）。请使用 cartex_propose / cartex_note / cartex_verify 等 MCP 工具维护意图图（ADR-0007）。`,
        };
      }
    }

    if (loc && targets.length > 0) {
      const snapshot = loadCartexSnapshot(loc.cartexDir);
      const pendingTargets = findPendingLockedProposalTargets(snapshot);
      if (pendingTargets.size > 0) {
        for (const target of targets) {
          const absTarget = isAbsolute(target)
            ? resolve(target)
            : workspaceRoot
              ? resolve(workspaceRoot, target)
              : resolve(loc.repoRoot, target);
          const owners = matchOwnedModules(loc.repoRoot, absTarget, snapshot.nodes.values());
          for (const owner of owners) {
            const proposalIds = pendingTargets.get(owner.id);
            if (proposalIds && proposalIds.length > 0) {
              const relFile = relative(loc.repoRoot, absTarget).replace(/\\/g, "/");
              return {
                decision: "deny",
                reason: `文件 ${relFile} 归属模块 ${owner.id}（${owner.maturity}），该模块存在待审 locked 提议（${proposalIds.join(", ")}）。请先由人在 Cartex 画布批准或驳回提议后再写入代码（ADR-0007）。`,
              };
            }
          }
        }
      }
    }
  }

  return { decision: "allow" };
}
