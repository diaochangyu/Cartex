#!/usr/bin/env node
// 按需将 packages/agy-plugin/dist/plugin/ 安装到指定目录（项目级或全局，默认不自动写入全局 ~/.gemini/config/plugins/）。
// 默认执行最新构建并在目标目录安装 oxc-parser 运行时依赖（保留已有 node_modules，传 --skip-install / --no-build 可按需跳过）。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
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
  let noBuild = false;
  let skipInstall = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--no-build") {
      noBuild = true;
    } else if (arg === "--skip-install") {
      skipInstall = true;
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
  return { scope, target, help, noBuild, skipInstall };
}

function resolveInstallTarget({ scope, target }) {
  if (target) return resolve(target);
  if (scope === "project") return resolve(process.env.INIT_CWD || process.cwd(), ".agents", "plugins", "cartex");
  if (scope === "global") return join(homedir(), ".gemini", "config", "plugins", "cartex");
  throw new Error(`无效的 --scope 值：${scope}（仅支持 project 或 global）`);
}

function installRuntimeDeps(destDir) {
  // 优先离线使用本机 pnpm store（快速且免外网），失败时回退在线 pnpm / npm
  try {
    execFileSync("pnpm", ["install", "--prod", "--ignore-workspace", "--offline"], {
      cwd: destDir,
      stdio: "inherit",
    });
    return;
  } catch {
    // 回退到在线 pnpm install
  }
  try {
    execFileSync("pnpm", ["install", "--prod", "--ignore-workspace"], {
      cwd: destDir,
      stdio: "inherit",
    });
    return;
  } catch {
    // 回退到 npm install
  }
  execFileSync("npm", ["install", "--omit=dev", "--no-package-lock"], {
    cwd: destDir,
    stdio: "inherit",
  });
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(
    "Usage: node scripts/install.mjs [--scope project|global] [--target <dir>] [--no-build] [--skip-install]\n" +
      "  --scope project  安装到当前工作区 .agents/plugins/cartex（默认）\n" +
      "  --scope global   安装到全局 ~/.gemini/config/plugins/cartex\n" +
      "  --target <dir>   安装到自定义目标目录\n" +
      "  --no-build       跳过重新构建（要求 dist/plugin/ 已存在）\n" +
      "  --skip-install   跳过在目标目录安装 oxc-parser 运行时依赖",
  );
  process.exit(0);
}

if (!args.noBuild || !existsSync(DIST_PLUGIN_DIR)) {
  execFileSync(process.execPath, [join(HERE, "build.mjs")], { stdio: "inherit" });
}

const destDir = resolveInstallTarget(args);
mkdirSync(destDir, { recursive: true });

// 覆盖插件托管文件但保留已有 node_modules，避免重复安装时清空依赖
for (const entry of readdirSync(DIST_PLUGIN_DIR)) {
  const src = join(DIST_PLUGIN_DIR, entry);
  const dst = join(destDir, entry);
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, { recursive: true });
}

if (!args.skipInstall) {
  installRuntimeDeps(destDir);
}

console.log(`Installed Cartex Antigravity plugin to ${destDir}`);
