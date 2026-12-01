#!/usr/bin/env node
// 按需将构建好的 Cartex 原生插件安装到指定目录（支持 --host agy|claude，默认不写入全局 ~/.gemini/config/plugins/）。
// 默认执行最新构建并在目标目录安装 oxc-parser 运行时依赖（保留已有 node_modules，pnpm --offline 优先回退）。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");

function parseArgs(argv) {
  let host = "agy";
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
    } else if (arg === "--host" && i + 1 < argv.length) {
      host = argv[++i].toLowerCase();
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length).toLowerCase();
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
  return { host, scope, target, help, noBuild, skipInstall };
}

function resolveInstallTarget({ host, scope, target }) {
  const isClaude = host === "claude" || host === "claude-code";
  const isAgy = host === "agy" || host === "antigravity";
  if (!isClaude && !isAgy) {
    throw new Error(`无效的 --host 值：${host}（仅支持 agy 或 claude）`);
  }
  if (target) return { isClaude, destDir: resolve(target) };
  const baseCwd = process.env.INIT_CWD || process.cwd();
  if (scope === "project" || scope === "workspace") {
    return {
      isClaude,
      destDir: isClaude ? resolve(baseCwd, ".claude", "plugins", "cartex") : resolve(baseCwd, ".agents", "plugins", "cartex"),
    };
  }
  if (scope === "global") {
    if (isClaude) {
      throw new Error("安装 Claude Code 插件请显式指定 --target <dir>（或使用默认项目级 .claude/plugins/cartex），禁止覆写 ~/.gemini/。");
    }
    return { isClaude: false, destDir: join(homedir(), ".gemini", "config", "plugins", "cartex") };
  }
  throw new Error(`无效的 --scope 值：${scope}（仅支持 project、workspace 或 global）`);
}

function installRuntimeDeps(destDir) {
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
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  execFileSync(npmCmd, ["install", "--omit=dev", "--no-package-lock", "--no-audit", "--no-fund"], {
    cwd: destDir,
    stdio: "inherit",
  });
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(
    "Usage: node scripts/install.mjs [--host agy|claude] [--scope project|workspace|global] [--target <dir>] [--no-build] [--skip-install]\n" +
      "  --host agy|claude  目标宿主插件（默认 agy）\n" +
      "  --scope project    安装到当前工作区 .agents/plugins/cartex 或 .claude/plugins/cartex（默认）\n" +
      "  --scope global     安装到全局 ~/.gemini/config/plugins/cartex（仅 agy）\n" +
      "  --target <dir>     安装到自定义目标目录\n" +
      "  --no-build         跳过重新构建\n" +
      "  --skip-install     跳过在目标目录安装 oxc-parser 运行时依赖",
  );
  process.exit(0);
}

const { isClaude, destDir } = resolveInstallTarget(args);
const distPluginDir = isClaude
  ? join(PKG_ROOT, "dist", "claude-plugin")
  : join(PKG_ROOT, "dist", "antigravity-plugin");

if (!args.noBuild || !existsSync(distPluginDir)) {
  execFileSync(process.execPath, [join(HERE, "build.mjs")], { cwd: PKG_ROOT, stdio: "inherit" });
}

mkdirSync(destDir, { recursive: true });

// 覆盖插件托管文件但保留已有 node_modules，避免重复安装时清空依赖
for (const entry of readdirSync(distPluginDir)) {
  const src = join(distPluginDir, entry);
  const dst = join(destDir, entry);
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, { recursive: true });
}

if (!args.skipInstall) {
  installRuntimeDeps(destDir);
}

console.log(`Installed Cartex ${isClaude ? "Claude Code" : "Antigravity"} plugin to ${destDir}`);
