#!/usr/bin/env node
// Cartex stdio MCP Server 入口（亦为 esbuild 单文件分发打包入口，见 ADR-0011）。
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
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

function resolveDataDir(): string | undefined {
  const raw = readFlag("data-dir") ?? process.env.CARTEX_DATA_DIR ?? process.env.PLUGIN_DATA;
  if (raw && raw.trim() && !raw.includes("${PLUGIN_DATA}")) return raw.trim();
  // 在测试进程中不隐式读取宿主全局缓存目录，避免污染单测隔离性
  if (process.env.VITEST) return undefined;
  return join(homedir(), ".cache", "cartex");
}

const explicitDir = readFlag("dir") ?? process.env.CARTEX_DIR;
const cwdCartexDir = explicitDir === undefined ? findExistingCartexDir(process.cwd()) : null;
const dataDir = explicitDir === undefined ? resolveDataDir() : undefined;
const activeWorkspaceFile = dataDir ? join(dataDir, "active-workspace.json") : undefined;
const bridged = explicitDir === undefined && cwdCartexDir === null && activeWorkspaceFile
  ? readActiveWorkspaceFile(activeWorkspaceFile)
  : null;
const dir = explicitDir ?? cwdCartexDir ?? bridged?.cartexDir ?? process.cwd();
// 未显式指定 --dir / CARTEX_DIR 时始终允许通过 MCP roots/list 与 roots/list_changed（及 Hooks 活跃工作区指针）动态发现和切换工作区。
const allowDynamicRoots = explicitDir === undefined;
const canvasHtmlPath = readFlag("canvas-html") ?? process.env.CARTEX_CANVAS_HTML;

const { server } = createCartexMcpServer({
  cartexDir: dir,
  ...(bridged?.repoRoot !== undefined ? { repoRoot: bridged.repoRoot } : {}),
  allowDynamicRoots,
  ...(activeWorkspaceFile !== undefined ? { activeWorkspaceFile } : {}),
  ...(canvasHtmlPath !== undefined ? { canvasHtmlPath } : {}),
});

await server.connect(new StdioServerTransport());
