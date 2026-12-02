// 构建多宿主原生插件与共享 Hook 产物（ADR-0020）：
// 1. packages/hosts/dist/bin/hook.mjs（共享多宿主治理 Hook CLI）
// 2. packages/hosts/dist/antigravity-plugin/（Antigravity 原生插件）
// 3. packages/hosts/dist/claude-plugin/（Claude Code 原生插件）
// 4. packages/hosts/dist/orca-plugin/（Orca Desktop 原生 trusted-worker 插件）
// 所有规则与 Skill 文本均直接从 src/core/templates.ts 单一真相源生成。
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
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
const ORCA_OUT_DIR = join(PKG_ROOT, "dist", "orca-plugin");
const ORCA_SRC_DIR = join(ORCA_OUT_DIR, "src");
const ORCA_PANEL_DIR = join(ORCA_OUT_DIR, "panel");
const ORCA_ASSETS_DIR = join(ORCA_OUT_DIR, "assets");

const MCP_PKG_DIR = join(REPO_ROOT, "packages", "mcp");
const MCP_SERVER_BUNDLE = join(MCP_PKG_DIR, "dist", "server.mjs");
const CANVAS_PKG_DIR = join(REPO_ROOT, "packages", "canvas");
const CANVAS_HTML_BUNDLE = join(CANVAS_PKG_DIR, "dist", "canvas.html");
const CANVAS_ORCA_PANEL_DIR = join(CANVAS_PKG_DIR, "dist", "orca-panel");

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
rmSync(ORCA_OUT_DIR, { recursive: true, force: true });
mkdirSync(SHARED_BIN_DIR, { recursive: true });
mkdirSync(AGY_BIN_DIR, { recursive: true });
mkdirSync(CLAUDE_BIN_DIR, { recursive: true });
mkdirSync(ORCA_SRC_DIR, { recursive: true });
mkdirSync(ORCA_PANEL_DIR, { recursive: true });
mkdirSync(ORCA_ASSETS_DIR, { recursive: true });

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

// 6. 组装 Orca Desktop 原生 trusted-worker 插件：dist/orca-plugin/
function generateCartexLayersPng(size = 128) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };

  const pixels = Buffer.alloc(size * size * 4);
  const setPixel = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (y * size + x) * 4;
    pixels[idx] = r;
    pixels[idx + 1] = g;
    pixels[idx + 2] = b;
    pixels[idx + 3] = a;
  };

  const radius = Math.round(size * 0.22);
  const cx = size / 2;
  const rx = size * 0.34;
  const ry = size * 0.14;
  const layers = [
    { cy: size * 0.67, color: [52, 211, 153] }, // emerald bottom
    { cy: size * 0.51, color: [129, 140, 248] }, // indigo middle
    { cy: size * 0.35, color: [56, 189, 248] }, // sky top
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Rounded square background (#0f172a -> #1e293b subtle gradient)
      const dx = Math.max(radius - x, 0, x - (size - 1 - radius));
      const dy = Math.max(radius - y, 0, y - (size - 1 - radius));
      if (dx * dx + dy * dy > radius * radius) {
        setPixel(x, y, 0, 0, 0, 0);
        continue;
      }
      const t = y / size;
      let r = Math.round(15 + t * 15);
      let g = Math.round(23 + t * 18);
      let b = Math.round(42 + t * 24);
      for (const layer of layers) {
        const nd = Math.abs(x - cx) / rx + Math.abs(y - layer.cy) / ry;
        if (nd <= 1.0) {
          const edge = nd > 0.86 ? 1.15 : 1.0;
          r = Math.min(255, Math.round(layer.color[0] * edge));
          g = Math.min(255, Math.round(layer.color[1] * edge));
          b = Math.min(255, Math.round(layer.color[2] * edge));
        }
      }
      setPixel(x, y, r, g, b, 255);
    }
  }

  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    raw[y * (1 + size * 4)] = 0; // filter type None
    pixels.copy(raw, y * (1 + size * 4) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw, { level: 9 })),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

const ORCA_WORKER_BUNDLE = join(ORCA_SRC_DIR, "worker.js");
await build({
  entryPoints: [join(PKG_ROOT, "src", "orca-plugin", "worker.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: ORCA_WORKER_BUNDLE,
  define: {
    __CARTEX_VERSION__: JSON.stringify(VERSION),
  },
  banner: {
    js: "import { createRequire as __cartexOrcaCreateRequire } from 'node:module'; const require = __cartexOrcaCreateRequire(import.meta.url);",
  },
});

const orcaWorkerText = readFileSync(ORCA_WORKER_BUNDLE, "utf8");
const orcaWorkerBytes = Buffer.byteLength(orcaWorkerText, "utf8");
if (
  orcaWorkerText.includes("@oxc-parser/binding") ||
  orcaWorkerText.includes("binding-wasm32") ||
  /\bprocess\.dlopen\b/.test(orcaWorkerText)
) {
  throw new Error("构建失败：dist/orca-plugin/src/worker.js 意外打入了原生绑定（@oxc-parser/binding / .node），违反零原生依赖门禁要求");
}
if (orcaWorkerBytes >= 500 * 1024) {
  throw new Error(`构建失败：dist/orca-plugin/src/worker.js 体积超限（${orcaWorkerBytes} B >= 500 KiB）`);
}

writeFileSync(join(ORCA_ASSETS_DIR, "icon.png"), generateCartexLayersPng(128));

writeFileSync(
  join(ORCA_OUT_DIR, "orca-plugin.json"),
  `${JSON.stringify(
    {
      manifestVersion: 2,
      pluginApi: 1,
      id: "cartex",
      name: "Cartex",
      version: VERSION,
      description: DESCRIPTION,
      engines: { orca: ">=1.4.248" },
      execution: "trusted-worker",
      main: "src/worker.js",
      icon: "assets/icon.png",
      capabilities: [
        { kind: "workspace:read" },
        { kind: "workspace:write" },
        { kind: "agent:read" },
        { kind: "agent:launch" },
        { kind: "terminal:send" },
        { kind: "storage:own" },
        { kind: "secrets:own" },
        { kind: "settings:own" },
      ],
      contributes: {
        panels: [
          {
            id: "canvas",
            title: "Cartex",
            icon: "layers",
            entry: "panel/index.html",
            ui: "html",
          },
        ],
        events: [
          { on: "workspace.changed" },
          { on: "workspace.created" },
          { on: "workspace.removed" },
          { on: "agent.status.changed" },
        ],
        hooks: [
          { event: "agent.tool.before", onError: "pass" },
          { event: "editor.save.before", onError: "pass" },
        ],
        settings: [
          {
            key: "cartexBinPath",
            type: "string",
            title: "Cartex CLI Path",
            description: "Optional absolute path to the cartex binary (auto-detected if blank).",
            default: "",
          },
          {
            key: "enableGovernanceHooks",
            type: "boolean",
            title: "Enable Cartex Governance Hooks",
            description:
              "Enforce Cartex architecture boundaries on agent tool calls and editor saves in Cartex-initialized repositories.",
            default: true,
          },
        ],
      },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

const orcaPanelRequired = ["index.html", "app.js", "app.css"];
const hasUpstreamOrcaPanel = orcaPanelRequired.every((f) => existsSync(join(CANVAS_ORCA_PANEL_DIR, f)));
if (hasUpstreamOrcaPanel) {
  cpSync(CANVAS_ORCA_PANEL_DIR, ORCA_PANEL_DIR, { recursive: true });
} else {
  console.warn(
    `[hosts/build] Warning: ${CANVAS_ORCA_PANEL_DIR} not found yet; writing CSP-safe placeholder panel files. Run \`pnpm --filter @cartex/canvas build\` and rebuild @cartex/hosts to bundle the full Orca canvas UI.`,
  );
  writeFileSync(
    join(ORCA_PANEL_DIR, "index.html"),
    `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <title>Cartex</title>\n    <link rel="stylesheet" href="./app.css" />\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="./app.js"></script>\n  </body>\n</html>\n`,
    "utf8",
  );
  writeFileSync(
    join(ORCA_PANEL_DIR, "app.js"),
    `const root = document.getElementById("root");\nif (root) {\n  root.textContent = "Cartex Orca panel assets are not built yet. Run pnpm --filter @cartex/canvas build.";\n}\n`,
    "utf8",
  );
  writeFileSync(
    join(ORCA_PANEL_DIR, "app.css"),
    `body {\n  margin: 0;\n  padding: 16px;\n  font: 13px system-ui, sans-serif;\n  color: var(--orca-foreground, #e2e8f0);\n  background: var(--orca-background, #0f172a);\n}\n`,
    "utf8",
  );
}

writeFileSync(
  join(ORCA_OUT_DIR, "README.md"),
  [
    `# Cartex for Orca Desktop (v${VERSION})`,
    "",
    DESCRIPTION,
    "",
    "## Features",
    "- Embedded Cartex architecture canvas in Orca's right sidebar",
    "- Dual-mode backend routing: automatic local `cartex serve` + per-host remote HTTPS Cartex Hub",
    "- Live workspace synchronization, worktree overlay invalidation, and agent status badges",
    "- Governance hooks (`agent.tool.before` & `editor.save.before`) protecting `.cartex/` and pending locked proposals",
    "",
    "## Development",
    "```bash",
    "orca plugin validate ./dist/orca-plugin",
    "orca plugin dev load ./dist/orca-plugin",
    "```",
    "",
  ].join("\n"),
  "utf8",
);

console.log(`Built Antigravity plugin bundle at ${AGY_OUT_DIR}`);
console.log(`Built Claude Code plugin bundle at ${CLAUDE_OUT_DIR}`);
console.log(`Built Orca plugin bundle at ${ORCA_OUT_DIR} (worker.js: ${(orcaWorkerBytes / 1024).toFixed(1)} KiB)`);
