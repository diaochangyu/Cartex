// Antigravity 原生插件目录结构与清单校验工具（遵循 plugin/SKILL.md 与 agy-customizations/docs/hooks.md）。
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, normalize } from "node:path";
import type { PluginValidationResult } from "./types.ts";

export const PLUGIN_BUNDLE_REL_DIR = "dist/plugin";
export const CLAUDE_PLUGIN_BUNDLE_REL_DIR = "dist/claude-plugin";

/** Antigravity plugin.json 严格允许的顶层字段集合（未知字段会被宿主静默丢弃）。 */
export const PLUGIN_ALLOWED_FIELDS = new Set<string>([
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

function readJsonFile(path: string, errors: string[], label: string): Record<string, unknown> | null {
  if (!existsSync(path) || !statSync(path).isFile()) {
    errors.push(`缺少必需文件：${label}`);
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(`${label} 必须是 JSON 对象`);
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    errors.push(`${label} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** 校验构建后的 Antigravity 插件目录（如 `packages/agy-plugin/dist/plugin/`）是否满足全部规范。 */
export function validatePluginBundle(pluginDir: string): PluginValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
    return { valid: false, errors: [`插件目录不存在：${pluginDir}`], warnings };
  }

  // 1. plugin.json
  const manifest = readJsonFile(join(pluginDir, "plugin.json"), errors, "plugin.json");
  if (manifest) {
    for (const key of Object.keys(manifest)) {
      if (!PLUGIN_ALLOWED_FIELDS.has(key)) {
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

  // 2. mcp_config.json
  const mcpConfig = readJsonFile(join(pluginDir, "mcp_config.json"), errors, "mcp_config.json");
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

  // 3. 根目录 hooks.json（原生插件必须位于插件根目录）
  const hooksJson = readJsonFile(join(pluginDir, "hooks.json"), errors, "hooks.json");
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
        if (Array.isArray(entry.PostInvocation) && entry.PostInvocation.length > 0) {
          hasPostInvocation = true;
        }
        if (Array.isArray(entry.Stop) && entry.Stop.length > 0) hasStop = true;
      }
      if (!hasSessionStart) errors.push(`hooks.json 缺少 SessionStart 处理器`);
      if (!hasPreToolUse) errors.push(`hooks.json 缺少 PreToolUse 处理器`);
      if (!hasPostInvocation) errors.push(`hooks.json 缺少 PostInvocation 处理器`);
      if (!hasStop) errors.push(`hooks.json 缺少 Stop 处理器`);
    }
  }

  // 4. rules/AGENTS.md（无 YAML frontmatter）
  const rulesPath = join(pluginDir, "rules", "AGENTS.md");
  if (!existsSync(rulesPath) || !statSync(rulesPath).isFile()) {
    errors.push(`缺少必需文件：rules/AGENTS.md`);
  } else {
    const rulesText = readFileSync(rulesPath, "utf8");
    if (rulesText.trimStart().startsWith("---")) {
      errors.push(`rules/AGENTS.md 不得包含 YAML frontmatter（Antigravity 插件常驻规则应为纯 Markdown）`);
    }
  }

  // 5. skills/cartex/SKILL.md（含 YAML frontmatter）
  const skillPath = join(pluginDir, "skills", "cartex", "SKILL.md");
  if (!existsSync(skillPath) || !statSync(skillPath).isFile()) {
    errors.push(`缺少必需文件：skills/cartex/SKILL.md`);
  } else {
    const skillText = readFileSync(skillPath, "utf8");
    if (!skillText.startsWith("---\n") || !skillText.includes("\nname: cartex\n")) {
      errors.push(`skills/cartex/SKILL.md 必须包含 name: cartex 的 YAML frontmatter`);
    }
  }

  // 6. bin/ 打包产物与运行时 package.json（ADR-0018 #4）
  for (const rel of ["bin/hook.mjs", "bin/server.mjs", "bin/launch-server.mjs", "bin/canvas.html"]) {
    const full = join(pluginDir, rel);
    if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size === 0) {
      errors.push(`缺少非空打包产物：${rel}`);
    }
  }

  const runtimePkg = readJsonFile(join(pluginDir, "package.json"), errors, "package.json");
  if (runtimePkg) {
    const deps = runtimePkg.dependencies as Record<string, unknown> | undefined;
    if (!deps || typeof deps["oxc-parser"] !== "string") {
      errors.push(`dist/plugin/package.json 必须声明运行时依赖 oxc-parser（ADR-0018 #4）`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/** 校验构建后的 Claude Code 原生插件目录（`packages/agy-plugin/dist/claude-plugin/`）。 */
export function validateClaudePluginBundle(pluginDir: string): PluginValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
    return { valid: false, errors: [`Claude 插件目录不存在：${pluginDir}`], warnings };
  }

  const manifest = readJsonFile(join(pluginDir, ".claude-plugin", "plugin.json"), errors, ".claude-plugin/plugin.json");
  if (manifest) {
    if (typeof manifest.name !== "string" || !KEBAB_CASE_RE.test(manifest.name)) {
      errors.push(`.claude-plugin/plugin.json 的 name 必须是小写 kebab-case 字符串`);
    }
    if (typeof manifest.description !== "string" || manifest.description.trim().length === 0) {
      errors.push(`.claude-plugin/plugin.json 缺少非空 description`);
    }
  }

  const mcpJson = readJsonFile(join(pluginDir, ".mcp.json"), errors, ".mcp.json");
  if (mcpJson) {
    const servers = mcpJson.mcpServers as Record<string, unknown> | undefined;
    const cartex = servers?.cartex as Record<string, unknown> | undefined;
    const args = cartex?.args;
    if (!cartex || cartex.command !== "node" || !Array.isArray(args)) {
      errors.push(`.mcp.json 必须声明 mcpServers.cartex (command: "node", args: [...])`);
    } else if (!args.some((a) => typeof a === "string" && a.includes("${CLAUDE_PLUGIN_ROOT}") && a.endsWith("bin/launch-server.mjs"))) {
      errors.push(`.mcp.json 的 args 必须通过 \${CLAUDE_PLUGIN_ROOT}/bin/launch-server.mjs 启动`);
    }
  }

  const hooksJson = readJsonFile(join(pluginDir, "hooks", "hooks.json"), errors, "hooks/hooks.json");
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

  const runtimePkg = readJsonFile(join(pluginDir, "package.json"), errors, "package.json");
  if (runtimePkg) {
    const deps = runtimePkg.dependencies as Record<string, unknown> | undefined;
    if (!deps || typeof deps["oxc-parser"] !== "string") {
      errors.push(`dist/claude-plugin/package.json 必须声明运行时依赖 oxc-parser`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
