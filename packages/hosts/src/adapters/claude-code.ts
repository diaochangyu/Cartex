// Claude Code HostAdapter：snake_case Hook 协议、hookSpecificOutput、项目配置与原生插件校验（ADR-0020）。
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

declare const __CARTEX_VERSION__: string | undefined;
const HOSTS_CARTEX_VERSION = typeof __CARTEX_VERSION__ === "string" ? __CARTEX_VERSION__ : undefined;
const HOSTS_CARTEX_GITHUB_REPO = "diaochangyu/Cartex";
import {
  normalizeCanonicalEvent,
  type CanonicalHookDecision,
  type CanonicalHookEvent,
  type CanonicalHookInput,
  type HostAdapter,
  type PluginValidationResult,
} from "../spi.ts";
import {
  detectInstalledCartexHook,
  mergeJsonFile,
  readJsonForValidation,
  writeGlobalAgentSkill,
  writeGlobalClaudeMcpJson,
  writeGlobalClaudeSkill,
  writeProjectAgentSkill,
  writeProjectMcpJson,
} from "./setup-helpers.ts";

export const CLAUDE_PLUGIN_BUNDLE_REL_DIR = "dist/claude-plugin";

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validateClaudePluginBundle(pluginDir: string): PluginValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
    return { valid: false, errors: [`Claude 插件目录不存在：${pluginDir}`], warnings };
  }

  const manifest = readJsonForValidation(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    errors,
    ".claude-plugin/plugin.json",
  );
  if (manifest) {
    if (typeof manifest.name !== "string" || !KEBAB_CASE_RE.test(manifest.name)) {
      errors.push(`.claude-plugin/plugin.json 的 name 必须是小写 kebab-case 字符串`);
    }
    if (typeof manifest.description !== "string" || manifest.description.trim().length === 0) {
      errors.push(`.claude-plugin/plugin.json 缺少非空 description`);
    }
  }

  const mcpJson = readJsonForValidation(join(pluginDir, ".mcp.json"), errors, ".mcp.json");
  if (mcpJson) {
    const servers = mcpJson.mcpServers as Record<string, unknown> | undefined;
    const cartex = servers?.cartex as Record<string, unknown> | undefined;
    const args = cartex?.args;
    if (!cartex || cartex.command !== "node" || !Array.isArray(args)) {
      errors.push(`.mcp.json 必须声明 mcpServers.cartex (command: "node", args: [...])`);
    } else if (
      !args.some((a) => typeof a === "string" && a.includes("${CLAUDE_PLUGIN_ROOT}") && a.endsWith("bin/launch-server.mjs"))
    ) {
      errors.push(`.mcp.json 的 args 必须通过 \${CLAUDE_PLUGIN_ROOT}/bin/launch-server.mjs 启动`);
    }
  }

  const hooksJson = readJsonForValidation(join(pluginDir, "hooks", "hooks.json"), errors, "hooks/hooks.json");
  if (hooksJson) {
    const hooksObj = hooksJson.hooks as Record<string, unknown> | undefined;
    if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) {
      errors.push(`hooks/hooks.json 顶层必须包含 hooks 对象`);
    } else {
      const serialized = JSON.stringify(hooksObj);
      if (!Array.isArray(hooksObj.SessionStart) || hooksObj.SessionStart.length === 0) {
        errors.push(`hooks/hooks.json 缺少 SessionStart`);
      }
      if (!Array.isArray(hooksObj.PreToolUse) || hooksObj.PreToolUse.length === 0) {
        errors.push(`hooks/hooks.json 缺少 PreToolUse`);
      }
      if (!serialized.includes("${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs")) {
        errors.push(`hooks/hooks.json 命令必须使用 \${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs`);
      }
    }
  }

  const skillPath = join(pluginDir, "skills", "cartex", "SKILL.md");
  if (!existsSync(skillPath) || !statSync(skillPath).isFile()) {
    errors.push(`缺少必需文件：skills/cartex/SKILL.md`);
  }

  for (const rel of ["bin/hook.mjs", "bin/server.mjs", "bin/launch-server.mjs", "bin/canvas.html"]) {
    const full = join(pluginDir, rel);
    if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size === 0) {
      errors.push(`缺少非空打包产物：${rel}`);
    }
  }

  const runtimePkg = readJsonForValidation(join(pluginDir, "package.json"), errors, "package.json");
  if (runtimePkg) {
    const deps = runtimePkg.dependencies as Record<string, unknown> | undefined;
    if (!deps || typeof deps["oxc-parser"] !== "string") {
      errors.push(`dist/claude-plugin/package.json 必须声明运行时依赖 oxc-parser`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export const claudeCodeAdapter: HostAdapter = {
  id: "claude-code",
  aliases: ["claude"],
  displayName: "Claude Code",
  supportsMcpApps: false,
  hooks: {
    // 默认不写全局 ~/.cache/cartex/active-workspace.json，防 Orca 多 worktree 串台（ADR-0019 #4）
    supportsWorkspacePointer: false,
    matchesPayload(raw) {
      return (
        typeof raw.hook_event_name === "string" ||
        typeof raw.tool_name === "string" ||
        "tool_input" in raw ||
        "stop_hook_active" in raw
      );
    },
    parseHookInput(eventArg, raw): CanonicalHookInput {
      const event = normalizeCanonicalEvent(
        eventArg && eventArg.trim().length > 0
          ? eventArg
          : typeof raw.hook_event_name === "string"
            ? raw.hook_event_name
            : "PreToolUse",
      );
      const rawArgs = raw.tool_input;
      const toolArgs =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : undefined;
      return {
        event,
        hostId: "claude-code",
        allowWorkspacePointer: false,
        ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
        ...(typeof raw.session_id === "string" ? { conversationId: raw.session_id } : {}),
        ...(typeof raw.transcript_path === "string" ? { transcriptPath: raw.transcript_path } : {}),
        ...(typeof raw.tool_name === "string" ? { toolName: raw.tool_name } : {}),
        ...(toolArgs !== undefined ? { toolArgs } : {}),
        ...(typeof raw.stop_hook_active === "boolean" ? { continuationActive: raw.stop_hook_active } : {}),
      };
    },
    formatHookOutput(event: CanonicalHookEvent, decision: CanonicalHookDecision): Record<string, unknown> {
      switch (event) {
        case "before_tool":
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision:
                decision.action === "deny" ? "deny" : decision.action === "ask" ? "ask" : "allow",
              ...(decision.reason ? { permissionDecisionReason: decision.reason } : {}),
            },
          };
        case "session_start":
          if (!decision.modelContext) return {};
          return {
            hookSpecificOutput: {
              hookEventName: "SessionStart",
              additionalContext: decision.modelContext,
            },
          };
        case "stop":
          if (decision.action === "continue") {
            return { decision: "block", ...(decision.reason ? { reason: decision.reason } : {}) };
          }
          return {};
        case "after_turn":
          return {};
      }
    },
  },
  setup: {
    applyProjectSetup(ctx) {
      writeProjectMcpJson(ctx);
      writeProjectAgentSkill(ctx);
      const hookCmd = detectInstalledCartexHook(ctx.repoRoot);
      if (hookCmd) {
        const settingsRel = ".claude/settings.json";
        const action = mergeJsonFile(
          join(ctx.repoRoot, settingsRel),
          (prev) => {
            const prevHooks =
              prev.hooks && typeof prev.hooks === "object" && !Array.isArray(prev.hooks)
                ? (prev.hooks as Record<string, unknown>)
                : {};
            return {
              ...prev,
              hooks: {
                ...prevHooks,
                SessionStart: [
                  {
                    hooks: [{ type: "command", command: `${hookCmd} --host=claude session-start`, timeout: 10 }],
                  },
                ],
                PreToolUse: [
                  {
                    matcher: "*",
                    hooks: [{ type: "command", command: `${hookCmd} --host=claude pre-tool-use`, timeout: 10 }],
                  },
                ],
              },
            };
          },
          ctx.dryRun,
        );
        ctx.record(settingsRel, action);
      } else {
        const installHint = HOSTS_CARTEX_VERSION
          ? `\`npm i -g https://github.com/${HOSTS_CARTEX_GITHUB_REPO}/releases/download/v${HOSTS_CARTEX_VERSION}/cartex-${HOSTS_CARTEX_VERSION}.tgz\``
          : `GitHub Releases（https://github.com/${HOSTS_CARTEX_GITHUB_REPO}/releases/latest）`;
        ctx.addNote(
          `Claude Code Hooks 未写入 .claude/settings.json（未检测到本地或全局安装的 cartex-hook）。建议先安装 Release 包（${installHint}）或安装 \`cartex-claude-plugin\` 后重跑 \`cartex setup --target claude\`。`,
        );
      }
    },
    applyGlobalSetup(ctx) {
      const homeDir = ctx.homeDir;
      if (!homeDir) return;
      writeGlobalClaudeMcpJson(ctx, homeDir);
      writeGlobalClaudeSkill(ctx, homeDir);
      writeGlobalAgentSkill(ctx, homeDir);
      const hookCmd = detectInstalledCartexHook();
      if (hookCmd) {
        const settingsRel = "~/.claude/settings.json";
        const upsertHookList = (prevList: unknown, entry: Record<string, unknown>) => {
          const list = Array.isArray(prevList) ? [...prevList] : [];
          const hasCartex = list.some((item) => JSON.stringify(item).includes("cartex-hook"));
          return hasCartex ? list : [...list, entry];
        };
        const action = mergeJsonFile(
          join(homeDir, ".claude", "settings.json"),
          (prev) => {
            const prevHooks =
              prev.hooks && typeof prev.hooks === "object" && !Array.isArray(prev.hooks)
                ? (prev.hooks as Record<string, unknown>)
                : {};
            return {
              ...prev,
              hooks: {
                ...prevHooks,
                SessionStart: upsertHookList(prevHooks.SessionStart, {
                  hooks: [{ type: "command", command: `${hookCmd} --host=claude session-start`, timeout: 10 }],
                }),
                PreToolUse: upsertHookList(prevHooks.PreToolUse, {
                  matcher: "*",
                  hooks: [{ type: "command", command: `${hookCmd} --host=claude pre-tool-use`, timeout: 10 }],
                }),
              },
            };
          },
          ctx.dryRun,
        );
        ctx.record(settingsRel, action);
      } else {
        ctx.addNote(
          "未检测到全局 cartex-hook，暂未写入 ~/.claude/settings.json 的 Hooks；全局安装 Release 包后重跑 `cartex setup --global --target claude` 即可启用。",
        );
      }
    },
  },
  bundle: {
    bundleRelDir: CLAUDE_PLUGIN_BUNDLE_REL_DIR,
    validateBundle: validateClaudePluginBundle,
  },
};
