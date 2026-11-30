#!/usr/bin/env node
// Cartex MCP Server 入口：默认 stdio，支持 --transport=http（Streamable HTTP，赋能 ChatGPT 桌面版，ADR-0019）。
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { AppToolsMode } from "@cartex/core";
import { startHttpMcpServer } from "./http-mcp.ts";
import { createCartexMcpServer } from "./server.ts";
import { findExistingCartexDir, readActiveWorkspaceFile } from "./state.ts";

function readFlag(name: string): string | undefined {
  const prefix = `--${name}=`;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]!;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}` && i + 1 < process.argv.length) return process.argv[i + 1];
  }
  return undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/**
 * 仅在显式传入 `--data-dir` 或存在非空 `CARTEX_DATA_DIR` / `PLUGIN_DATA`（AGY 全局插件模式）时启用活跃工作区指针；
 * 避免普通 stdio / Orca 多 worktree 并发会话共读 `~/.cache/cartex/active-workspace.json` 发生跨会话劫持（ADR-0019）。
 */
function resolveExplicitDataDir(): string | undefined {
  const raw = readFlag("data-dir") ?? process.env.CARTEX_DATA_DIR ?? process.env.PLUGIN_DATA;
  if (raw && raw.trim() && !raw.includes("${PLUGIN_DATA}")) return raw.trim();
  return undefined;
}

function parseAppToolsMode(raw: string | undefined): AppToolsMode {
  if (raw === "enabled" || raw === "disabled" || raw === "auto") return raw;
  return "auto";
}

const explicitDir = readFlag("dir") ?? process.env.CARTEX_DIR;
const cwdCartexDir = explicitDir === undefined ? findExistingCartexDir(process.cwd()) : null;
const dataDir = explicitDir === undefined ? resolveExplicitDataDir() : undefined;
const activeWorkspaceFile = dataDir ? join(dataDir, "active-workspace.json") : undefined;
const bridged =
  explicitDir === undefined && cwdCartexDir === null && activeWorkspaceFile
    ? readActiveWorkspaceFile(activeWorkspaceFile)
    : null;
const dir = explicitDir ?? cwdCartexDir ?? bridged?.cartexDir ?? process.cwd();
const transport = (readFlag("transport") ?? process.env.CARTEX_MCP_TRANSPORT ?? "stdio").toLowerCase();

if (transport === "http") {
  const portRaw = readFlag("port") ?? process.env.CARTEX_HTTP_PORT;
  const port = portRaw !== undefined ? Number(portRaw) : 3847;
  const token = readFlag("token") ?? process.env.CARTEX_HTTP_TOKEN;
  const allowUnauthenticated = hasFlag("allow-unauthenticated");
  const handle = await startHttpMcpServer({
    cartexDir: dir,
    ...(bridged?.repoRoot !== undefined ? { repoRoot: bridged.repoRoot } : {}),
    port: Number.isFinite(port) && port >= 0 ? port : 3847,
    ...(token !== undefined ? { token } : {}),
    allowUnauthenticated,
  });

  process.stderr.write(`Cartex Streamable HTTP MCP Server listening on ${handle.endpointUrl}\n`);
  if (handle.authToken) {
    process.stderr.write(`Authorization: Bearer ${handle.authToken}\n`);
  } else {
    process.stderr.write("WARNING: Running without Bearer token (--allow-unauthenticated). Do NOT expose via public tunnel!\n");
  }
  process.stderr.write("Human governance canvas (local-only, isolated port): run `npx cartex serve`\n");

  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} else {
  const allowDynamicRoots = explicitDir === undefined;
  const canvasHtmlPath = readFlag("canvas-html") ?? process.env.CARTEX_CANVAS_HTML;
  const appToolsMode = parseAppToolsMode(readFlag("app-tools") ?? process.env.CARTEX_APP_TOOLS);
  const openBrowserOnCanvas = hasFlag("open-browser");

  const instance = createCartexMcpServer({
    cartexDir: dir,
    ...(bridged?.repoRoot !== undefined ? { repoRoot: bridged.repoRoot } : {}),
    allowDynamicRoots,
    ...(activeWorkspaceFile !== undefined ? { activeWorkspaceFile } : {}),
    ...(canvasHtmlPath !== undefined ? { canvasHtmlPath } : {}),
    appToolsMode,
    openBrowserOnCanvas,
  });

  const shutdown = () => {
    void instance.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await instance.server.connect(new StdioServerTransport());
}
