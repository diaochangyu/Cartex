#!/usr/bin/env node
// 按需将 packages/agy-plugin/dist/plugin/ 安装到指定目录（项目级或全局，默认不自动写入全局 ~/.gemini/config/plugins/）。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const DIST_PLUGIN_DIR = join(PKG_ROOT, "dist", "plugin");

function parseArgs(argv) {
  let scope = "project";
  let target;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--scope" && i + 1 < argv.length) {
      scope = argv[++i];
    } else if (arg.startsWith("--scope=")) {
      scope = arg.slice("--scope=".length);
    } else if (arg === "--target" && i + 1 < argv.length) {
      target = argv[++i];
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { scope, target, help };
}

function resolveInstallTarget({ scope, target }) {
  if (target) return resolve(target);
  if (scope === "project") return resolve(process.cwd(), ".agents", "plugins", "cartex");
  if (scope === "global") return join(homedir(), ".gemini", "config", "plugins", "cartex");
  throw new Error(`无效的 --scope 值：${scope}（仅支持 project 或 global）`);
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(
    "Usage: node scripts/install.mjs [--scope project|global] [--target <dir>]\n" +
      "  --scope project  安装到当前工作区 .agents/plugins/cartex（默认）\n" +
      "  --scope global   安装到全局 ~/.gemini/config/plugins/cartex\n" +
      "  --target <dir>   安装到自定义目标目录",
  );
  process.exit(0);
}

if (!existsSync(DIST_PLUGIN_DIR)) {
  execFileSync(process.execPath, [join(HERE, "build.mjs")], { stdio: "inherit" });
}

const destDir = resolveInstallTarget(args);
rmSync(destDir, { recursive: true, force: true });
mkdirSync(dirname(destDir), { recursive: true });
cpSync(DIST_PLUGIN_DIR, destDir, { recursive: true });

console.log(`Installed Cartex Antigravity plugin to ${destDir}`);
console.log(
  `Tip: 如在独立目录运行 MCP Server，请在 ${destDir} 中执行 \`pnpm install --prod\` 以安装 oxc-parser 原生绑定。`,
);
