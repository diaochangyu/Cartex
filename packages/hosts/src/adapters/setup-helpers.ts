// 多宿主项目配置生成的共用幂等文件工具（严禁写入 .js/.ts/.mjs 源码文件，ADR-0019 / ADR-0020）。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostSetupContext } from "../spi.ts";
import { CARTEX_SKILL_MD } from "../core/templates.ts";

export const STDIO_MCP_SERVER_ENTRY = {
  command: "cartex",
  args: ["mcp", "--dir", "."],
} as const;

/** 用户级全局注册不固定 --dir，启动时自动绑定当前项目/worktree 并支持动态 MCP roots。 */
export const GLOBAL_STDIO_MCP_SERVER_ENTRY = {
  command: "cartex",
  args: ["mcp"],
} as const;

export function resolveStdioMcpServerEntry(repoRoot: string): { command: string; args: readonly string[] } {
  const localBin = join(repoRoot, "node_modules", ".bin", "cartex");
  if (existsSync(localBin)) {
    return { command: "./node_modules/.bin/cartex", args: ["mcp", "--dir", "."] };
  }
  return STDIO_MCP_SERVER_ENTRY;
}

export function mergeJsonFile(
  fullPath: string,
  updater: (prev: Record<string, unknown>) => Record<string, unknown>,
  dryRun: boolean,
): "create" | "update" | "unchanged" {
  const existed = existsSync(fullPath);
  let prev: Record<string, unknown> = {};
  let prevRaw = "";
  if (existed) {
    prevRaw = readFileSync(fullPath, "utf8");
    try {
      const parsed = JSON.parse(prevRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        prev = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error(`现有配置文件不是合法 JSON，拒绝覆盖：${fullPath}`);
    }
  }
  const next = updater(prev);
  const nextRaw = `${JSON.stringify(next, null, 2)}\n`;
  if (existed && prevRaw === nextRaw) return "unchanged";
  if (!dryRun) {
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, nextRaw, "utf8");
  }
  return existed ? "update" : "create";
}

export function writeTextIfChanged(fullPath: string, content: string, dryRun: boolean): "create" | "update" | "unchanged" {
  const existed = existsSync(fullPath);
  if (existed && readFileSync(fullPath, "utf8") === content) return "unchanged";
  if (!dryRun) {
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
  return existed ? "update" : "create";
}

export function writeProjectMcpJson(ctx: HostSetupContext): void {
  const rel = ".mcp.json";
  const entry = resolveStdioMcpServerEntry(ctx.repoRoot);
  const action = mergeJsonFile(
    join(ctx.repoRoot, rel),
    (prev) => {
      const prevServers =
        prev.mcpServers && typeof prev.mcpServers === "object" && !Array.isArray(prev.mcpServers)
          ? (prev.mcpServers as Record<string, unknown>)
          : {};
      return { ...prev, mcpServers: { ...prevServers, cartex: entry } };
    },
    ctx.dryRun,
  );
  ctx.record(rel, action);
}

export function writeProjectAgentSkill(ctx: HostSetupContext): void {
  const rel = ".agents/skills/cartex/SKILL.md";
  ctx.record(rel, writeTextIfChanged(join(ctx.repoRoot, rel), CARTEX_SKILL_MD, ctx.dryRun));
}

export function writeGlobalAgentSkill(ctx: HostSetupContext, homeDir: string): void {
  const rel = "~/.agents/skills/cartex/SKILL.md";
  ctx.record(rel, writeTextIfChanged(join(homeDir, ".agents", "skills", "cartex", "SKILL.md"), CARTEX_SKILL_MD, ctx.dryRun));
}

export function writeGlobalClaudeSkill(ctx: HostSetupContext, homeDir: string): void {
  const rel = "~/.claude/skills/cartex/SKILL.md";
  ctx.record(rel, writeTextIfChanged(join(homeDir, ".claude", "skills", "cartex", "SKILL.md"), CARTEX_SKILL_MD, ctx.dryRun));
}

export function writeGlobalClaudeMcpJson(ctx: HostSetupContext, homeDir: string): void {
  const rel = "~/.claude.json";
  const action = mergeJsonFile(
    join(homeDir, ".claude.json"),
    (prev) => {
      const prevServers =
        prev.mcpServers && typeof prev.mcpServers === "object" && !Array.isArray(prev.mcpServers)
          ? (prev.mcpServers as Record<string, unknown>)
          : {};
      return { ...prev, mcpServers: { ...prevServers, cartex: GLOBAL_STDIO_MCP_SERVER_ENTRY } };
    },
    ctx.dryRun,
  );
  ctx.record(rel, action);
}

/** 区块级幂等合并 TOML 中的 `[mcp_servers.cartex]`（同时支持项目级与用户全局 ~/.codex/config.toml）。 */
function mergeCodexConfigTomlFile(
  fullPath: string,
  entry: { command: string; args: readonly string[] },
  dryRun: boolean,
): "create" | "update" | "unchanged" {
  const block = [
    "[mcp_servers.cartex]",
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]`,
  ].join("\n");

  const existed = existsSync(fullPath);
  const prevRaw = existed ? readFileSync(fullPath, "utf8") : "";
  const sectionRe = /^\[mcp_servers\.cartex\][^\r\n]*(?:\r?\n|$)[\s\S]*?(?=^\[|(?![\s\S]))/m;
  let nextRaw: string;
  if (sectionRe.test(prevRaw)) {
    nextRaw = prevRaw.replace(sectionRe, `${block}\n\n`).replace(/\n{3,}$/, "\n").replace(/\n\n$/, "\n");
  } else if (prevRaw.trim().length === 0) {
    nextRaw = `${block}\n`;
  } else {
    nextRaw = `${prevRaw.trimEnd()}\n\n${block}\n`;
  }
  const action: "create" | "update" | "unchanged" =
    existed && prevRaw === nextRaw ? "unchanged" : existed ? "update" : "create";
  if (action !== "unchanged" && !dryRun) {
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, nextRaw, "utf8");
  }
  return action;
}

/** 区块级幂等合并 `.codex/config.toml` 中的 `[mcp_servers.cartex]`（用 (?![\s\S]) 匹配全文末尾）。 */
export function writeCodexConfigToml(ctx: HostSetupContext): void {
  const rel = ".codex/config.toml";
  const action = mergeCodexConfigTomlFile(join(ctx.repoRoot, rel), resolveStdioMcpServerEntry(ctx.repoRoot), ctx.dryRun);
  ctx.record(rel, action);
}

export function writeGlobalCodexConfigToml(ctx: HostSetupContext, homeDir: string): void {
  const rel = "~/.codex/config.toml";
  const action = mergeCodexConfigTomlFile(join(homeDir, ".codex", "config.toml"), GLOBAL_STDIO_MCP_SERVER_ENTRY, ctx.dryRun);
  ctx.record(rel, action);
}

export function detectInstalledCartexHook(repoRoot?: string): string | null {
  if (repoRoot) {
    const localBin = join(repoRoot, "node_modules", ".bin", "cartex-hook");
    if (existsSync(localBin)) return "./node_modules/.bin/cartex-hook";
  }
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const resolved = execFileSync(cmd, ["cartex-hook"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (resolved) return "cartex-hook";
  } catch {
    // not globally installed
  }
  return null;
}

export function readJsonForValidation(
  filePath: string,
  errors: string[],
  label: string,
): Record<string, unknown> | null {
  if (!existsSync(filePath)) {
    errors.push(`缺少必需文件：${label}`);
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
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
