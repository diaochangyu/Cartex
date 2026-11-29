// 构建完整的 Antigravity 原生插件产物目录：packages/agy-plugin/dist/plugin/
// 默认无条件重编上游 @cartex/mcp 与 @cartex/canvas，避免陈旧产物缓存陷阱（传 --skip-upstream 可跳过）。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");
const ASSETS_DIR = join(PKG_ROOT, "assets");
const OUT_DIR = join(PKG_ROOT, "dist", "plugin");
const BIN_DIR = join(OUT_DIR, "bin");

const MCP_PKG_DIR = join(REPO_ROOT, "packages", "mcp");
const MCP_SERVER_BUNDLE = join(MCP_PKG_DIR, "dist", "server.mjs");
const CANVAS_PKG_DIR = join(REPO_ROOT, "packages", "canvas");
const CANVAS_HTML_BUNDLE = join(CANVAS_PKG_DIR, "dist", "canvas.html");

const skipUpstream = process.argv.includes("--skip-upstream");

function buildUpstreamBundle(bundlePath, workspaceFilter) {
  if (skipUpstream && existsSync(bundlePath) && statSync(bundlePath).isFile()) return;
  console.log(`Building upstream dependency ${workspaceFilter}...`);
  execFileSync("pnpm", ["--filter", workspaceFilter, "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (!existsSync(bundlePath)) {
    throw new Error(`上游构建产物缺失：${bundlePath}`);
  }
}

// 1. 构建上游 packages/mcp 与 packages/canvas 产物
buildUpstreamBundle(MCP_SERVER_BUNDLE, "@cartex/mcp");
buildUpstreamBundle(CANVAS_HTML_BUNDLE, "@cartex/canvas");

// 2. 清空并重建 dist/plugin/
rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(BIN_DIR, { recursive: true });

// 3. 用 esbuild 将 Hook CLI 打成单文件 dist/plugin/bin/hook.mjs（零外部运行时依赖）
await build({
  entryPoints: [join(PKG_ROOT, "src", "hooks", "cli.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: join(BIN_DIR, "hook.mjs"),
  banner: {
    js: "import { createRequire as __cartexHookCreateRequire } from 'node:module'; const require = __cartexHookCreateRequire(import.meta.url);",
  },
});

// 4. 复制 MCP Server 单文件产物与同级 canvas.html（供 loadCanvasHtml 基于 import.meta.url 自动加载）
cpSync(MCP_SERVER_BUNDLE, join(BIN_DIR, "server.mjs"));
cpSync(CANVAS_HTML_BUNDLE, join(BIN_DIR, "canvas.html"));

// 5. 复制原生插件清单与资源文件（plugin.json、mcp_config.json、根目录 hooks.json、rules/、skills/）
cpSync(ASSETS_DIR, OUT_DIR, { recursive: true });

// 6. 生成 dist/plugin/package.json（声明 oxc-parser 运行时原生依赖，见 ADR-0018 #4）
const mcpPkg = JSON.parse(readFileSync(join(MCP_PKG_DIR, "package.json"), "utf8"));
const pluginManifest = JSON.parse(readFileSync(join(ASSETS_DIR, "plugin.json"), "utf8"));
const oxcParserVersion = mcpPkg?.dependencies?.["oxc-parser"] ?? "^0.160.0";

const runtimePkg = {
  name: "cartex-agy-plugin",
  version: pluginManifest.version ?? "0.1.0",
  private: true,
  type: "module",
  description: pluginManifest.description ?? "Cartex Antigravity plugin runtime manifest",
  engines: {
    node: ">=22.18",
  },
  dependencies: {
    "oxc-parser": oxcParserVersion,
  },
};
writeFileSync(join(OUT_DIR, "package.json"), `${JSON.stringify(runtimePkg, null, 2)}\n`, "utf8");

console.log(`Built Antigravity plugin bundle at ${OUT_DIR}`);
