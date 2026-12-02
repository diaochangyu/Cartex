// 构建单包 npm 分发目录（dist/npm/）与四套 Release 归档产物（dist/releases/）：
// 1. cartex-<version>.tgz（单包 CLI + MCP stdio/HTTP + Web 画布 + Hook CLI）
// 2. cartex-agy-plugin-v<version>.tar.gz（Antigravity 原生插件）
// 3. cartex-claude-plugin-v<version>.tar.gz（Claude Code 原生插件）
// 4. cartex-orca-plugin-v<version>.tar.gz（Orca Desktop 原生插件）
// 注意：应在 `pnpm -r build` 完成后顺序执行，避免与 @cartex/canvas / @cartex/hosts 构建产生并发竞态。
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(CLI_PKG_ROOT, "..", "..");

const ROOT_PKG = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
const VERSION = ROOT_PKG.version;
if (!VERSION || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(VERSION)) {
  throw new Error(`根 package.json 版本号无效：${JSON.stringify(VERSION)}`);
}
const DIST_NPM = join(REPO_ROOT, "dist", "npm");
const DIST_NPM_BIN = join(DIST_NPM, "bin");
const DIST_RELEASES = join(REPO_ROOT, "dist", "releases");

const CANVAS_HTML = join(REPO_ROOT, "packages", "canvas", "dist", "canvas.html");
const HOSTS_DIST = join(REPO_ROOT, "packages", "hosts", "dist");
const AGY_PLUGIN_DIR = join(HOSTS_DIST, "antigravity-plugin");
const CLAUDE_PLUGIN_DIR = join(HOSTS_DIST, "claude-plugin");
const ORCA_PLUGIN_DIR = join(HOSTS_DIST, "orca-plugin");
const HOOK_BUNDLE = join(HOSTS_DIST, "bin", "hook.mjs");
const MCP_PKG = JSON.parse(readFileSync(join(REPO_ROOT, "packages", "mcp", "package.json"), "utf8"));
const OXC_PARSER_VERSION = MCP_PKG?.dependencies?.["oxc-parser"] ?? "^0.160.0";

const skipUpstream = process.argv.includes("--skip-upstream");
if (!skipUpstream) {
  console.log("Building upstream workspace bundles (@cartex/canvas, @cartex/mcp, @cartex/hosts)...");
  execFileSync("pnpm", ["--filter", "@cartex/canvas", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  execFileSync("pnpm", ["--filter", "@cartex/hosts", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}

for (const req of [CANVAS_HTML, HOOK_BUNDLE, AGY_PLUGIN_DIR, CLAUDE_PLUGIN_DIR, ORCA_PLUGIN_DIR]) {
  if (!existsSync(req)) {
    throw new Error(`缺少上游构建产物：${req}（请先执行 pnpm -r build）`);
  }
}

// 1. 清理并重建 dist/npm/ 与 dist/releases/
rmSync(DIST_NPM, { recursive: true, force: true });
mkdirSync(DIST_NPM_BIN, { recursive: true });
mkdirSync(DIST_RELEASES, { recursive: true });

// 2. 用 esbuild 将 CLI（含 MCP stdio/HTTP + Web 画布服务）打包为单文件 dist/npm/bin/cartex.mjs
// 注意：packages/cli/bin/cartex.mjs 首行已含 #!/usr/bin/env node，banner 不重复写 shebang
await build({
  entryPoints: [join(CLI_PKG_ROOT, "bin", "cartex.mjs")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  external: ["oxc-parser"],
  outfile: join(DIST_NPM_BIN, "cartex.mjs"),
  banner: {
    js: "import { createRequire as __cartexCliCreateRequire } from 'node:module'; const require = __cartexCliCreateRequire(import.meta.url);",
  },
});
chmodSync(join(DIST_NPM_BIN, "cartex.mjs"), 0o755);

// 3. 复制同级 canvas.html 与多宿主 hook.mjs（零源码级反向依赖 agy-plugin）
cpSync(CANVAS_HTML, join(DIST_NPM_BIN, "canvas.html"));
cpSync(HOOK_BUNDLE, join(DIST_NPM_BIN, "hook.mjs"));
chmodSync(join(DIST_NPM_BIN, "hook.mjs"), 0o755);

// 4. 复制开源文档资产
for (const doc of ["LICENSE", "README.md", "README.zh-CN.md", "INSTALL.md"]) {
  const src = join(REPO_ROOT, doc);
  if (existsSync(src)) cpSync(src, join(DIST_NPM, doc));
}

// 5. 生成单包可发布 package.json
const npmPkg = {
  name: "cartex",
  version: VERSION,
  description:
    "Shared architecture map for humans and AI coding agents: intent vs. reality reconciliation, proposal governance, Time Machine, and interactive canvas.",
  license: "MIT",
  homepage: "https://github.com/diaochangyu/Cartex",
  repository: {
    type: "git",
    url: "https://github.com/diaochangyu/Cartex.git",
  },
  bugs: {
    url: "https://github.com/diaochangyu/Cartex/issues",
  },
  type: "module",
  engines: {
    node: ">=22.18",
  },
  bin: {
    cartex: "./bin/cartex.mjs",
    "cartex-hook": "./bin/hook.mjs",
  },
  files: ["bin/**", "LICENSE", "README.md", "README.zh-CN.md", "INSTALL.md"],
  keywords: [
    "architecture",
    "ai-agents",
    "mcp",
    "mcp-apps",
    "code-governance",
    "claude-code",
    "cursor",
    "codex",
    "antigravity",
    "orca",
  ],
  dependencies: {
    "oxc-parser": OXC_PARSER_VERSION,
  },
};
writeFileSync(join(DIST_NPM, "package.json"), `${JSON.stringify(npmPkg, null, 2)}\n`, "utf8");

// 6. 产出四套 Release 归档：cartex-<ver>.tgz + 三大宿主原生插件 .tar.gz
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
execFileSync(npmCmd, ["pack", "--pack-destination", DIST_RELEASES], {
  cwd: DIST_NPM,
  stdio: "inherit",
});

const agyArchive = join(DIST_RELEASES, `cartex-agy-plugin-v${VERSION}.tar.gz`);
const claudeArchive = join(DIST_RELEASES, `cartex-claude-plugin-v${VERSION}.tar.gz`);
const orcaArchive = join(DIST_RELEASES, `cartex-orca-plugin-v${VERSION}.tar.gz`);
execFileSync("tar", ["-czf", agyArchive, "-C", AGY_PLUGIN_DIR, "."], { stdio: "inherit" });
execFileSync("tar", ["-czf", claudeArchive, "-C", CLAUDE_PLUGIN_DIR, "."], { stdio: "inherit" });
execFileSync("tar", ["-czf", orcaArchive, "-C", ORCA_PLUGIN_DIR, "."], { stdio: "inherit" });

console.log(`Built single-package npm bundle at ${DIST_NPM}`);
console.log(`Built release archives in ${DIST_RELEASES}:`);
console.log(`  - cartex-${VERSION}.tgz`);
console.log(`  - cartex-agy-plugin-v${VERSION}.tar.gz`);
console.log(`  - cartex-claude-plugin-v${VERSION}.tar.gz`);
console.log(`  - cartex-orca-plugin-v${VERSION}.tar.gz`);
