// Antigravity HostAdapter：camelCase Hook 协议、PostInvocation 内联提醒与原生插件校验（ADR-0020）。
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, normalize } from "node:path";
import {
  normalizeCanonicalEvent,
  type CanonicalHookDecision,
  type CanonicalHookEvent,
  type CanonicalHookInput,
  type HostAdapter,
  type PluginValidationResult,
} from "../spi.ts";
import { readJsonForValidation } from "./setup-helpers.ts";

export const AGY_PLUGIN_BUNDLE_REL_DIR = "dist/antigravity-plugin";

export const AGY_PLUGIN_ALLOWED_FIELDS = new Set<string>([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_LOGO_EXTS = new Set([".png", ".svg", ".jpg", ".jpeg", ".webp"]);

export function validateAntigravityPluginBundle(pluginDir: string): PluginValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
    return { valid: false, errors: [`插件目录不存在：${pluginDir}`], warnings };
  }

  const manifest = readJsonForValidation(join(pluginDir, "plugin.json"), errors, "plugin.json");
  if (manifest) {
    for (const key of Object.keys(manifest)) {
      if (!AGY_PLUGIN_ALLOWED_FIELDS.has(key)) {
        errors.push(`plugin.json 包含规范不允许的顶层字段：${key}`);
      }
    }
    if (typeof manifest.name !== "string" || !KEBAB_CASE_RE.test(manifest.name)) {
      errors.push(`plugin.json 的 name 必须是小写 kebab-case 字符串`);
    }
    if (typeof manifest.description !== "string" || manifest.description.trim().length === 0) {
      errors.push(`plugin.json 缺少非空 description`);
    }
    if (manifest.logo !== undefined) {
      if (
        typeof manifest.logo !== "string" ||
        manifest.logo.trim().length === 0 ||
        /^https?:\/\//i.test(manifest.logo) ||
        isAbsolute(manifest.logo) ||
        normalize(manifest.logo).replace(/\\/g, "/").startsWith("..") ||
        !ALLOWED_LOGO_EXTS.has(extname(manifest.logo).toLowerCase())
      ) {
        errors.push(`plugin.json 的 logo 必须是插件内相对图片路径（.png/.svg/.jpg/.jpeg/.webp）`);
      } else {
        const logoFull = join(pluginDir, manifest.logo);
        if (!existsSync(logoFull) || !statSync(logoFull).isFile()) {
          errors.push(`plugin.json 声明的 logo 文件不存在：${manifest.logo}`);
        }
      }
    }
    if (manifest.suggestedPrompts !== undefined) {
      if (
        !Array.isArray(manifest.suggestedPrompts) ||
        manifest.suggestedPrompts.length === 0 ||
        manifest.suggestedPrompts.length > 3 ||
        manifest.suggestedPrompts.some((p) => typeof p !== "string" || p.trim().length === 0)
      ) {
        errors.push(`plugin.json 的 suggestedPrompts 必须是 1~3 条非空字符串`);
      }
    }
  }

  const mcpConfig = readJsonForValidation(join(pluginDir, "mcp_config.json"), errors, "mcp_config.json");
  if (mcpConfig) {
    const servers = mcpConfig.mcpServers as Record<string, unknown> | undefined;
    if (!servers || typeof servers !== "object" || Array.isArray(servers) || !servers.cartex) {
      errors.push(`mcp_config.json 必须声明 mcpServers.cartex`);
    } else {
      const cartexServer = servers.cartex as Record<string, unknown>;
      if (cartexServer.command !== "node") {
        errors.push(`mcp_config.json 的 mcpServers.cartex.command 必须为 "node"`);
      }
      const args = cartexServer.args;
      if (
        !Array.isArray(args) ||
        args.length === 0 ||
        !args.some((a) => typeof a === "string" && (a.endsWith("bin/server.mjs") || a.endsWith("bin/launch-server.mjs")))
      ) {
        errors.push(`mcp_config.json 的 mcpServers.cartex.args 必须包含指向 bin/server.mjs 或 bin/launch-server.mjs 的参数`);
      }
    }
  }

  const hooksJson = readJsonForValidation(join(pluginDir, "hooks.json"), errors, "hooks.json");
  if (hooksJson) {
    const hookNames = Object.keys(hooksJson);
    if (hookNames.length === 0) {
      errors.push(`hooks.json 至少需要声明一个具名 Hook`);
    } else {
      let hasSessionStart = false;
      let hasPreToolUse = false;
      let hasPostInvocation = false;
      let hasStop = false;
      for (const name of hookNames) {
        const entry = hooksJson[name] as Record<string, unknown> | undefined;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (Array.isArray(entry.SessionStart) && entry.SessionStart.length > 0) hasSessionStart = true;
        if (Array.isArray(entry.PreToolUse) && entry.PreToolUse.length > 0) {
          hasPreToolUse = true;
          for (const group of entry.PreToolUse as Record<string, unknown>[]) {
            if (typeof group.matcher !== "string" || !Array.isArray(group.hooks)) {
              errors.push(`hooks.json 的 PreToolUse 条目必须使用 { matcher, hooks } 分组格式`);
            }
          }
        }
        if (Array.isArray(entry.PostInvocation) && entry.PostInvocation.length > 0) hasPostInvocation = true;
        if (Array.isArray(entry.Stop) && entry.Stop.length > 0) hasStop = true;
      }
      if (!hasSessionStart) errors.push(`hooks.json 缺少 SessionStart 处理器`);
      if (!hasPreToolUse) errors.push(`hooks.json 缺少 PreToolUse 处理器`);
      if (!hasPostInvocation) errors.push(`hooks.json 缺少 PostInvocation 处理器`);
      if (!hasStop) errors.push(`hooks.json 缺少 Stop 处理器`);
    }
  }

  const rulesPath = join(pluginDir, "rules", "AGENTS.md");
  if (!existsSync(rulesPath) || !statSync(rulesPath).isFile()) {
    errors.push(`缺少必需文件：rules/AGENTS.md`);
  } else if (readFileSync(rulesPath, "utf8").trimStart().startsWith("---")) {
    errors.push(`rules/AGENTS.md 不得包含 YAML frontmatter（Antigravity 插件常驻规则应为纯 Markdown）`);
  }

  const skillPath = join(pluginDir, "skills", "cartex", "SKILL.md");
  if (!existsSync(skillPath) || !statSync(skillPath).isFile()) {
    errors.push(`缺少必需文件：skills/cartex/SKILL.md`);
  } else {
    const skillText = readFileSync(skillPath, "utf8");
    if (!skillText.startsWith("---\n") || !skillText.includes("\nname: cartex\n")) {
      errors.push(`skills/cartex/SKILL.md 必须包含 name: cartex 的 YAML frontmatter`);
    }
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
      errors.push(`package.json 必须声明运行时依赖 oxc-parser（ADR-0018 #4）`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export const antigravityAdapter: HostAdapter = {
  id: "antigravity",
  aliases: ["agy"],
  displayName: "Antigravity",
  supportsMcpApps: true,
  hooks: {
    supportsWorkspacePointer: true,
    matchesPayload(raw) {
      return (
        typeof raw.hookEventName === "string" ||
        typeof raw.toolCall === "object" ||
        typeof raw.toolName === "string" ||
        Array.isArray(raw.workspacePaths) ||
        "continuationActive" in raw
      );
    },
    parseHookInput(eventArg, raw): CanonicalHookInput {
      const event = normalizeCanonicalEvent(
        eventArg && eventArg.trim().length > 0
          ? eventArg
          : typeof raw.hookEventName === "string"
            ? raw.hookEventName
            : "PreToolUse",
      );
      const toolCall =
        raw.toolCall && typeof raw.toolCall === "object" && !Array.isArray(raw.toolCall)
          ? (raw.toolCall as { name?: unknown; args?: unknown })
          : undefined;
      const toolName =
        typeof toolCall?.name === "string"
          ? toolCall.name
          : typeof raw.toolName === "string"
            ? raw.toolName
            : undefined;
      const rawArgs = toolCall?.args ?? raw.toolInput;
      const toolArgs =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : undefined;
      const workspacePaths = Array.isArray(raw.workspacePaths)
        ? raw.workspacePaths.filter((p): p is string => typeof p === "string")
        : undefined;
      return {
        event,
        hostId: "antigravity",
        allowWorkspacePointer: true,
        ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
        ...(workspacePaths ? { workspacePaths } : {}),
        ...(typeof raw.conversationId === "string" ? { conversationId: raw.conversationId } : {}),
        ...(typeof raw.transcriptPath === "string" ? { transcriptPath: raw.transcriptPath } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
        ...(toolArgs !== undefined ? { toolArgs } : {}),
        ...(typeof raw.continuationActive === "boolean" ? { continuationActive: raw.continuationActive } : {}),
      };
    },
    formatHookOutput(event: CanonicalHookEvent, decision: CanonicalHookDecision): Record<string, unknown> {
      switch (event) {
        case "session_start":
          return decision.modelContext
            ? { injectSteps: [{ systemMessage: { systemMessage: decision.modelContext } }] }
            : {};
        case "before_tool":
          return {
            decision: decision.action,
            ...(decision.reason ? { reason: decision.reason } : {}),
          };
        case "after_turn":
          return decision.userNoticeMarkdown
            ? {
                injectSteps: [
                  {
                    systemMessage: {
                      systemMessage: "",
                      metadata: { user_markdown: decision.userNoticeMarkdown },
                    },
                  },
                ],
              }
            : {};
        case "stop":
          return {
            decision: decision.action === "continue" ? "continue" : "allow",
            ...(decision.reason ? { reason: decision.reason } : {}),
          };
      }
    },
  },
  bundle: {
    bundleRelDir: AGY_PLUGIN_BUNDLE_REL_DIR,
    validateBundle: validateAntigravityPluginBundle,
  },
};
