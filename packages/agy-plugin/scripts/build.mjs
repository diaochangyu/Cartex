// 构建双原生插件产物目录：
// 1. packages/agy-plugin/dist/plugin/（Antigravity 原生插件）
// 2. packages/agy-plugin/dist/claude-plugin/（Claude Code 原生插件）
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
const CLAUDE_OUT_DIR = join(PKG_ROOT, "dist", "claude-plugin");
const CLAUDE_BIN_DIR = join(CLAUDE_OUT_DIR, "bin");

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

// 零外部依赖的自举启动器：检测 oxc-parser，缺失时静默安装（严禁污染 MCP stdio stdout），再启动 server.mjs
const LAUNCH_SERVER_SOURCE = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "..");

let hasOxc = false;
try {
  import.meta.resolve("oxc-parser");
  hasOxc = true;
} catch {
  hasOxc = false;
}

if (!hasOxc) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  process.stderr.write("[cartex] Installing runtime dependency (oxc-parser) in plugin directory...\\n");
  execFileSync(npmCmd, ["install", "--omit=dev", "--no-package-lock", "--no-audit", "--no-fund"], {
    cwd: PLUGIN_ROOT,
    stdio: ["ignore", process.stderr, process.stderr],
  });
}

await import("./server.mjs");
`;

// 1. 构建上游 packages/mcp 与 packages/canvas 产物
buildUpstreamBundle(MCP_SERVER_BUNDLE, "@cartex/mcp");
buildUpstreamBundle(CANVAS_HTML_BUNDLE, "@cartex/canvas");

// 2. 清空并重建 dist/plugin/ 与 dist/claude-plugin/
rmSync(OUT_DIR, { recursive: true, force: true });
rmSync(CLAUDE_OUT_DIR, { recursive: true, force: true });
mkdirSync(BIN_DIR, { recursive: true });
mkdirSync(CLAUDE_BIN_DIR, { recursive: true });

// 3. 用 esbuild 将多宿主 Hook CLI 打成单文件 dist/plugin/bin/hook.mjs（零外部运行时依赖）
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

// 4. 复制 MCP Server 单文件产物、canvas.html 与自举启动器 launch-server.mjs
cpSync(MCP_SERVER_BUNDLE, join(BIN_DIR, "server.mjs"));
cpSync(CANVAS_HTML_BUNDLE, join(BIN_DIR, "canvas.html"));
writeFileSync(join(BIN_DIR, "launch-server.mjs"), LAUNCH_SERVER_SOURCE, { encoding: "utf8", mode: 0o755 });

// 5. 复制 Antigravity 插件清单与资源文件
cpSync(ASSETS_DIR, OUT_DIR, { recursive: true });

// 6. 生成 dist/plugin/package.json（声明 oxc-parser 运行时原生依赖）
const mcpPkg = JSON.parse(readFileSync(join(MCP_PKG_DIR, "package.json"), "utf8"));
const pluginManifest = JSON.parse(readFileSync(join(ASSETS_DIR, "plugin.json"), "utf8"));
const oxcParserVersion = mcpPkg?.dependencies?.["oxc-parser"] ?? "^0.160.0";

const agyRuntimePkg = {
  name: "cartex-agy-plugin",
  version: pluginManifest.version ?? "0.1.0",
  private: true,
  type: "module",
  license: "MIT",
  description: pluginManifest.description ?? "Cartex Antigravity plugin runtime manifest",
  engines: {
    node: ">=22.18",
  },
  dependencies: {
    "oxc-parser": oxcParserVersion,
  },
};
writeFileSync(join(OUT_DIR, "package.json"), `${JSON.stringify(agyRuntimePkg, null, 2)}\n`, "utf8");

// 7. 构建 Claude Code 原生插件目录 dist/claude-plugin/
cpSync(join(BIN_DIR, "hook.mjs"), join(CLAUDE_BIN_DIR, "hook.mjs"));
cpSync(MCP_SERVER_BUNDLE, join(CLAUDE_BIN_DIR, "server.mjs"));
cpSync(CANVAS_HTML_BUNDLE, join(CLAUDE_BIN_DIR, "canvas.html"));
writeFileSync(join(CLAUDE_BIN_DIR, "launch-server.mjs"), LAUNCH_SERVER_SOURCE, { encoding: "utf8", mode: 0o755 });

mkdirSync(join(CLAUDE_OUT_DIR, ".claude-plugin"), { recursive: true });
writeFileSync(
  join(CLAUDE_OUT_DIR, ".claude-plugin", "plugin.json"),
  `${JSON.stringify(
    {
      name: "cartex",
      version: pluginManifest.version ?? "0.1.0",
      description: pluginManifest.description,
      license: "MIT",
    },
    null,
    2,
  )}\n`,
  "utf8",
);

writeFileSync(
  join(CLAUDE_OUT_DIR, ".mcp.json"),
  `${JSON.stringify(
    {
      mcpServers: {
        cartex: {
          command: "node",
          args: ["${CLAUDE_PLUGIN_ROOT}/bin/launch-server.mjs", "--app-tools=auto"],
        },
      },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

mkdirSync(join(CLAUDE_OUT_DIR, "hooks"), { recursive: true });
writeFileSync(
  join(CLAUDE_OUT_DIR, "hooks", "hooks.json"),
  `${JSON.stringify(
    {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs" --host=claude session-start',
                timeout: 10,
              },
            ],
          },
        ],
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs" --host=claude pre-tool-use',
                timeout: 10,
              },
            ],
          },
        ],
      },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

cpSync(join(ASSETS_DIR, "skills"), join(CLAUDE_OUT_DIR, "skills"), { recursive: true });

const claudeRuntimePkg = {
  name: "cartex-claude-plugin",
  version: pluginManifest.version ?? "0.1.0",
  private: true,
  type: "module",
  license: "MIT",
  description: "Cartex Claude Code plugin runtime manifest",
  engines: {
    node: ">=22.18",
  },
  dependencies: {
    "oxc-parser": oxcParserVersion,
  },
};
writeFileSync(join(CLAUDE_OUT_DIR, "package.json"), `${JSON.stringify(claudeRuntimePkg, null, 2)}\n`, "utf8");

console.log(`Built Antigravity plugin bundle at ${OUT_DIR}`);
console.log(`Built Claude Code plugin bundle at ${CLAUDE_OUT_DIR}`);
