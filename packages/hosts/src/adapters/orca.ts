// Orca Desktop HostAdapter：项目/全局 MCP 配置生成与原生 trusted-worker 插件目录校验（ADR-0020）。
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { HostAdapter, PluginValidationResult } from "../spi.ts";
import { claudeCodeAdapter } from "./claude-code.ts";
import {
  readJsonForValidation,
  writeCodexConfigToml,
  writeGlobalAgentSkill,
  writeGlobalClaudeMcpJson,
  writeGlobalClaudeSkill,
  writeGlobalCodexConfigToml,
  writeProjectAgentSkill,
  writeProjectMcpJson,
} from "./setup-helpers.ts";

export const ORCA_PLUGIN_BUNDLE_REL_DIR = "dist/orca-plugin";

const ORCA_WORKER_MAX_BYTES = 500 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FORBIDDEN_NATIVE_MARKERS = [
  ["@oxc-parser", "binding"].join("/"),
  ["binding", "wasm32"].join("-"),
] as const;
const REQUIRED_ORCA_EVENTS = [
  "workspace.changed",
  "workspace.created",
  "workspace.removed",
  "agent.status.changed",
] as const;

function hasInlineScriptBody(html: string): boolean {
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (!/\bsrc\s*=/i.test(attrs) || body.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function validateOrcaPluginBundle(pluginDir: string): PluginValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
    return { valid: false, errors: [`Orca 插件目录不存在：${pluginDir}`], warnings };
  }

  const manifest = readJsonForValidation(
    join(pluginDir, "orca-plugin.json"),
    errors,
    "orca-plugin.json",
  );
  if (manifest) {
    if (manifest.manifestVersion !== 2) {
      errors.push("orca-plugin.json 的 manifestVersion 必须为 2");
    }
    if (manifest.pluginApi !== 1) {
      errors.push("orca-plugin.json 的 pluginApi 必须为 1");
    }
    if (typeof manifest.id !== "string" || manifest.id.trim().length === 0) {
      errors.push("orca-plugin.json 缺少非空 id");
    }
    if (typeof manifest.name !== "string" || manifest.name.trim().length === 0) {
      errors.push("orca-plugin.json 缺少非空 name");
    }
    if (typeof manifest.version !== "string" || manifest.version.trim().length === 0) {
      errors.push("orca-plugin.json 缺少非空 version");
    }
    if (manifest.execution !== "trusted-worker") {
      errors.push('orca-plugin.json 的 execution 必须为 "trusted-worker"');
    }
    if (manifest.main !== "src/worker.js") {
      errors.push('orca-plugin.json 的 main 必须为 "src/worker.js"');
    }
    if (
      !Array.isArray(manifest.capabilities) ||
      manifest.capabilities.length === 0 ||
      manifest.capabilities.some(
        (c) => !c || typeof c !== "object" || typeof (c as Record<string, unknown>).kind !== "string",
      )
    ) {
      errors.push('orca-plugin.json 的 capabilities 必须是非空 { kind: string }[] 数组');
    }

    const contributes =
      manifest.contributes && typeof manifest.contributes === "object" && !Array.isArray(manifest.contributes)
        ? (manifest.contributes as Record<string, unknown>)
        : null;
    if (!contributes) {
      errors.push("orca-plugin.json 缺少 contributes 对象");
    } else {
      const panels = contributes.panels;
      if (
        !Array.isArray(panels) ||
        panels.length === 0 ||
        !panels.some(
          (p) =>
            p &&
            typeof p === "object" &&
            (p as Record<string, unknown>).entry === "panel/index.html" &&
            typeof (p as Record<string, unknown>).id === "string",
        )
      ) {
        errors.push('orca-plugin.json 的 contributes.panels 必须声明 entry 为 "panel/index.html" 的面板');
      }

      const events = contributes.events;
      if (!Array.isArray(events)) {
        errors.push("orca-plugin.json 的 contributes.events 必须是数组");
      } else {
        const declared = new Set<string>();
        for (const ev of events) {
          if (ev && typeof ev === "object" && typeof (ev as Record<string, unknown>).on === "string") {
            declared.add((ev as Record<string, unknown>).on as string);
          } else {
            errors.push('orca-plugin.json 的 contributes.events 条目必须使用 { on: "<event>" } 格式');
          }
        }
        for (const reqEv of REQUIRED_ORCA_EVENTS) {
          if (!declared.has(reqEv)) {
            errors.push(`orca-plugin.json 的 contributes.events 缺少必需事件：${reqEv}`);
          }
        }
      }

      const hooks = contributes.hooks;
      if (!Array.isArray(hooks) || hooks.length === 0) {
        errors.push("orca-plugin.json 的 contributes.hooks 必须为非空数组");
      } else {
        for (const hook of hooks) {
          const rec = hook && typeof hook === "object" ? (hook as Record<string, unknown>) : null;
          if (!rec || typeof rec.event !== "string") {
            errors.push('orca-plugin.json 的 contributes.hooks 条目必须包含字符串 event 字段');
          } else if (rec.onError !== "pass" && rec.onError !== "deny") {
            errors.push(`orca-plugin.json 的 hook ${rec.event} 的 onError 必须为 "pass" 或 "deny"`);
          }
        }
      }

      const settings = contributes.settings;
      if (!Array.isArray(settings) || settings.length === 0) {
        errors.push("orca-plugin.json 的 contributes.settings 必须为非空数组");
      } else {
        for (const item of settings) {
          const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
          if (!rec || typeof rec.key !== "string" || rec.key.trim().length === 0) {
            errors.push("orca-plugin.json 的 contributes.settings 条目必须使用非空 key 字段（非 id）");
          }
          if (rec && "id" in rec) {
            errors.push(`orca-plugin.json 的 contributes.settings 条目禁止使用 id 字段（请使用 key）`);
          }
        }
      }
    }
  }

  // 校验 src/worker.js（零原生依赖与体积门禁）
  const workerPath = join(pluginDir, "src", "worker.js");
  if (!existsSync(workerPath) || !statSync(workerPath).isFile()) {
    errors.push("缺少必需文件：src/worker.js");
  } else {
    const workerSize = statSync(workerPath).size;
    if (workerSize === 0) {
      errors.push("src/worker.js 不得为空");
    } else if (workerSize >= ORCA_WORKER_MAX_BYTES) {
      errors.push(`src/worker.js 体积超限：${workerSize} B >= ${ORCA_WORKER_MAX_BYTES} B (500 KiB)`);
    }
    const workerText = readFileSync(workerPath, "utf8");
    if (FORBIDDEN_NATIVE_MARKERS.some((marker) => workerText.includes(marker))) {
      errors.push("src/worker.js 禁止包含 oxc-parser 原生绑定引用");
    }
    if (/\bprocess\.dlopen\b/.test(workerText) || /require\([^)]*\.node["']\)/.test(workerText)) {
      errors.push("src/worker.js 禁止包含原生 .node 二进制加载器");
    }
    if (!/\bexport\s+default\b/.test(workerText) && !/\bas\s+default\b/.test(workerText)) {
      errors.push("src/worker.js 必须使用 default export 导出 activate(orca)");
    }
  }

  // 校验 panel/{index.html,app.js,app.css}（无内联脚本，满足 Orca frame CSP）
  for (const rel of ["panel/index.html", "panel/app.js", "panel/app.css"]) {
    const full = join(pluginDir, rel);
    if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size === 0) {
      errors.push(`缺少非空面板文件：${rel}`);
    }
  }
  const panelHtmlPath = join(pluginDir, "panel", "index.html");
  if (existsSync(panelHtmlPath) && statSync(panelHtmlPath).isFile()) {
    const html = readFileSync(panelHtmlPath, "utf8");
    if (hasInlineScriptBody(html)) {
      errors.push("panel/index.html 禁止包含内联 <script> 代码体（必须通过外部 app.js 加载以满足 CSP）");
    }
  }

  // 校验 assets/icon.png（PNG 魔数 + 尺寸 >= 128×128）
  const iconPath = join(pluginDir, "assets", "icon.png");
  if (!existsSync(iconPath) || !statSync(iconPath).isFile()) {
    errors.push("缺少必需图标文件：assets/icon.png");
  } else {
    const buf = readFileSync(iconPath);
    if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
      errors.push("assets/icon.png 必须是合法 PNG 文件");
    } else {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width < 128 || height < 128) {
        errors.push(`assets/icon.png 尺寸至少为 128×128（当前 ${width}×${height}）`);
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export const orcaAdapter: HostAdapter = {
  id: "orca",
  displayName: "Orca",
  supportsMcpApps: false,
  setup: {
    applyProjectSetup(ctx) {
      writeProjectMcpJson(ctx);
      writeCodexConfigToml(ctx);
      writeProjectAgentSkill(ctx);
      ctx.addNote(
        'Orca 提示：.mcp.json、.codex/config.toml 与 .agents/skills/cartex/SKILL.md 会随 Git / worktree 自动继承。打开画布时可安装 Cartex Orca 原生插件，或运行 `cartex serve` 后用 `orca tab create --url "<url>" --split right --json` 打开。',
      );
    },
    applyGlobalSetup(ctx) {
      const homeDir = ctx.homeDir;
      if (!homeDir) return;
      // Orca 底层按 worktree 拉起 Codex 与 Claude Code；同时写入两套用户级全局配置即可一次覆盖本机全部项目与 worktree
      writeGlobalCodexConfigToml(ctx, homeDir);
      writeGlobalAgentSkill(ctx, homeDir);
      if (claudeCodeAdapter.setup?.applyGlobalSetup) {
        claudeCodeAdapter.setup.applyGlobalSetup(ctx);
      } else {
        writeGlobalClaudeMcpJson(ctx, homeDir);
        writeGlobalClaudeSkill(ctx, homeDir);
      }
      ctx.addNote(
        'Orca 全局安装完成：本机在 Orca 中打开的任意项目与 worktree（Codex / Claude Code）都将自动加载 Cartex MCP 与 Skill。需要打开交互画布时可使用 Cartex Orca 原生插件，或运行 `cartex serve` 后用 `orca tab create --url "<url>" --split right --json` 分屏打开。',
      );
    },
  },
  bundle: {
    bundleRelDir: ORCA_PLUGIN_BUNDLE_REL_DIR,
    validateBundle: validateOrcaPluginBundle,
  },
};
