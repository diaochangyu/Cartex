#!/usr/bin/env node
// Cartex stdio MCP Server 入口（亦为 esbuild 单文件分发打包入口，见 ADR-0011）。
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCartexMcpServer } from "./server.ts";
import { findExistingCartexDir } from "./state.ts";

function readFlag(name: string): string | undefined {
  const prefix = `--${name}=`;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]!;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}` && i + 1 < process.argv.length) return process.argv[i + 1];
  }
  return undefined;
}

const explicitDir = readFlag("dir") ?? process.env.CARTEX_DIR;
const cwdCartexDir = explicitDir === undefined ? findExistingCartexDir(process.cwd()) : null;
const dir = explicitDir ?? cwdCartexDir ?? process.cwd();
const allowDynamicRoots = explicitDir === undefined && cwdCartexDir === null;
const canvasHtmlPath = readFlag("canvas-html") ?? process.env.CARTEX_CANVAS_HTML;

const { server } = createCartexMcpServer({
  cartexDir: dir,
  allowDynamicRoots,
  ...(canvasHtmlPath !== undefined ? { canvasHtmlPath } : {}),
});

await server.connect(new StdioServerTransport());
