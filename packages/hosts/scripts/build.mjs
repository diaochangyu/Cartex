// 构建多宿主原生插件与共享 Hook 产物（ADR-0020）：
// 1. packages/hosts/dist/bin/hook.mjs（共享多宿主治理 Hook CLI）
// 2. packages/hosts/dist/antigravity-plugin/（Antigravity 原生插件）
// 3. packages/hosts/dist/claude-plugin/（Claude Code 原生插件）
// 所有规则与 Skill 文本均直接从 src/core/templates.ts 单一真相源生成。
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { CARTEX_RULES_MD, CARTEX_SKILL_MD } from "../src/core/templates.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");

const SHARED_BIN_DIR = join(PKG_ROOT, "dist", "bin");
const AGY_OUT_DIR = join(PKG_ROOT, "dist", "antigravity-plugin");
const AGY_BIN_DIR = join(AGY_OUT_DIR, "bin");
const CLAUDE_OUT_DIR = join(PKG_ROOT, "dist", "claude-plugin");
const CLAUDE_BIN_DIR = join(CLAUDE_OUT_DIR, "bin");

const MCP_PKG_DIR = join(REPO_ROOT, "packages", "mcp");
const MCP_SERVER_BUNDLE = join(MCP_PKG_DIR, "dist", "server.mjs");
const CANVAS_PKG_DIR = join(REPO_ROOT, "packages", "canvas");
const CANVAS_HTML_BUNDLE = join(CANVAS_PKG_DIR, "dist", "canvas.html");

const ROOT_PKG = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
const VERSION = ROOT_PKG.version;
if (!VERSION || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(VERSION)) {
  throw new Error(`根 package.json 版本号无效：${JSON.stringify(VERSION)}`);
}
const DESCRIPTION =
  "Shared architecture map for humans and AI agents: intent/reality reconciliation, proposal governance hooks, MCP tools, and interactive canvas.";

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

// 1. 构建上游 @cartex/mcp 与 @cartex/canvas
buildUpstreamBundle(MCP_SERVER_BUNDLE, "@cartex/mcp");
buildUpstreamBundle(CANVAS_HTML_BUNDLE, "@cartex/canvas");

// 2. 清空并重建输出目录
rmSync(SHARED_BIN_DIR, { recursive: true, force: true });
rmSync(AGY_OUT_DIR, { recursive: true, force: true });
rmSync(CLAUDE_OUT_DIR, { recursive: true, force: true });
mkdirSync(SHARED_BIN_DIR, { recursive: true });
mkdirSync(AGY_BIN_DIR, { recursive: true });
mkdirSync(CLAUDE_BIN_DIR, { recursive: true });

// 3. 打包共享多宿主 Hook CLI：dist/bin/hook.mjs（严格保持零原生依赖，绝不允许打入 oxc-parser）
const SHARED_HOOK_BUNDLE = join(SHARED_BIN_DIR, "hook.mjs");
await build({
  entryPoints: [join(PKG_ROOT, "src", "core", "cli.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: SHARED_HOOK_BUNDLE,
  define: {
    __CARTEX_VERSION__: JSON.stringify(VERSION),
  },
  banner: {
    js: "import { createRequire as __cartexHookCreateRequire } from 'node:module'; const require = __cartexHookCreateRequire(import.meta.url);",
  },
});
chmodSync(SHARED_HOOK_BUNDLE, 0o755);
const hookText = readFileSync(SHARED_HOOK_BUNDLE, "utf8");
if (hookText.includes("@oxc-parser/binding") || hookText.includes("binding-wasm32")) {
  throw new Error("构建失败：hook.mjs 意外打入了 oxc-parser 原生绑定，违反零原生依赖轻量门禁要求");
}
if (Buffer.byteLength(hookText, "utf8") > 600 * 1024) {
  throw new Error(`构建失败：hook.mjs 体积异常过大（${Buffer.byteLength(hookText, "utf8")} B > 600 KiB）`);
}

const mcpPkg = JSON.parse(readFileSync(join(MCP_PKG_DIR, "package.json"), "utf8"));
const oxcParserVersion = mcpPkg?.dependencies?.["oxc-parser"] ?? "^0.160.0";

// 4. 组装 Antigravity 原生插件：dist/antigravity-plugin/
cpSync(SHARED_HOOK_BUNDLE, join(AGY_BIN_DIR, "hook.mjs"));
cpSync(MCP_SERVER_BUNDLE, join(AGY_BIN_DIR, "server.mjs"));
cpSync(CANVAS_HTML_BUNDLE, join(AGY_BIN_DIR, "canvas.html"));
writeFileSync(join(AGY_BIN_DIR, "launch-server.mjs"), LAUNCH_SERVER_SOURCE, { encoding: "utf8", mode: 0o755 });

writeFileSync(
  join(AGY_OUT_DIR, "plugin.json"),
  `${JSON.stringify(
    {
      name: "cartex",
      displayName: "Cartex",
      version: VERSION,
      description: DESCRIPTION,
      suggestedPrompts: [
        "Show me the Cartex architecture overview and highlight any misaligned or stale modules",
        "Get the Cartex context slice for a module before I modify its implementation",
        "Run Cartex verification on locked modules and open the architecture canvas",
      ],
    },
    null,
    2,
  )}\n`,
  "utf8",
);

writeFileSync(
  join(AGY_OUT_DIR, "mcp_config.json"),
  `${JSON.stringify(
    {
      mcpServers: {
        cartex: {
          command: "node",
          args: ["${PLUGIN_ROOT}/bin/launch-server.mjs", "--app-tools=enabled", "--data-dir=${PLUGIN_DATA}"],
        },
      },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

writeFileSync(
  join(AGY_OUT_DIR, "hooks.json"),
  `${JSON.stringify(
    {
      "cartex-governance": {
        SessionStart: [{ type: "command", command: "node ./bin/hook.mjs --host=antigravity session-start", timeout: 10 }],
        PreToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: "node ./bin/hook.mjs --host=antigravity pre-tool-use", timeout: 10 }],
          },
        ],
        PostInvocation: [{ type: "command", command: "node ./bin/hook.mjs --host=antigravity post-invocation", timeout: 10 }],
        Stop: [{ type: "command", command: "node ./bin/hook.mjs --host=antigravity stop", timeout: 10 }],
      },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

mkdirSync(join(AGY_OUT_DIR, "rules"), { recursive: true });
writeFileSync(join(AGY_OUT_DIR, "rules", "AGENTS.md"), CARTEX_RULES_MD, "utf8");
mkdirSync(join(AGY_OUT_DIR, "skills", "cartex"), { recursive: true });
writeFileSync(join(AGY_OUT_DIR, "skills", "cartex", "SKILL.md"), CARTEX_SKILL_MD, "utf8");

writeFileSync(
  join(AGY_OUT_DIR, "package.json"),
  `${JSON.stringify(
    {
      name: "cartex-agy-plugin",
      version: VERSION,
      private: true,
      type: "module",
      license: "MIT",
      description: "Cartex Antigravity plugin runtime manifest",
      engines: { node: ">=22.18" },
      dependencies: { "oxc-parser": oxcParserVersion },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

// 5. 组装 Claude Code 原生插件：dist/claude-plugin/
cpSync(SHARED_HOOK_BUNDLE, join(CLAUDE_BIN_DIR, "hook.mjs"));
cpSync(MCP_SERVER_BUNDLE, join(CLAUDE_BIN_DIR, "server.mjs"));
cpSync(CANVAS_HTML_BUNDLE, join(CLAUDE_BIN_DIR, "canvas.html"));
writeFileSync(join(CLAUDE_BIN_DIR, "launch-server.mjs"), LAUNCH_SERVER_SOURCE, { encoding: "utf8", mode: 0o755 });

mkdirSync(join(CLAUDE_OUT_DIR, ".claude-plugin"), { recursive: true });
writeFileSync(
  join(CLAUDE_OUT_DIR, ".claude-plugin", "plugin.json"),
  `${JSON.stringify({ name: "cartex", version: VERSION, description: DESCRIPTION, license: "MIT" }, null, 2)}\n`,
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

mkdirSync(join(CLAUDE_OUT_DIR, "skills", "cartex"), { recursive: true });
writeFileSync(join(CLAUDE_OUT_DIR, "skills", "cartex", "SKILL.md"), CARTEX_SKILL_MD, "utf8");

writeFileSync(
  join(CLAUDE_OUT_DIR, "package.json"),
  `${JSON.stringify(
    {
      name: "cartex-claude-plugin",
      version: VERSION,
      private: true,
      type: "module",
      license: "MIT",
      description: "Cartex Claude Code plugin runtime manifest",
      engines: { node: ">=22.18" },
      dependencies: { "oxc-parser": oxcParserVersion },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

console.log(`Built Antigravity plugin bundle at ${AGY_OUT_DIR}`);
console.log(`Built Claude Code plugin bundle at ${CLAUDE_OUT_DIR}`);
