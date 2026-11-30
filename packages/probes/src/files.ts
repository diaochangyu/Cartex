// 文件清单：Git 跟踪的与未被忽略的源码文件；不在 Git 仓库中时退回到遍历目录。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { findProbeForFile, getRegisteredExtensions } from "./language-probe.ts";

export const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".go",
  ".rs",
] as const;

/** 构建与框架自动生成的产物目录：不参与源码认领与扫描（保留测试文件、脚本、配置文件与手写 .d.ts）。 */
export const IGNORED_ARTIFACT_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".astro",
  ".vercel",
  "storybook-static",
  "__pycache__",
  ".venv",
  "venv",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".eggs",
  "vendor",
  "testdata",
  "target",
]);

function isInIgnoredArtifactDir(file: string): boolean {
  const parts = file.split("/");
  // 最后一段是文件名，只检查目录段
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (IGNORED_ARTIFACT_DIRS.has(part) || part.endsWith(".egg-info")) return true;
  }
  return false;
}

/** 识别多语言测试文件：测试文件仍参与认领与覆盖率计算，但在汇总模块级依赖与穿透时跳过。 */
export function isTestFile(file: string): boolean {
  if (/(?:^|\/)(?:__tests__|tests?)\//.test(file)) return true;
  if (/\.(?:test|spec)\.[^/]+$/i.test(file)) return true;
  if (/_test\.go$/i.test(file)) return true;
  if (/(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|conftest\.py)$/i.test(file)) return true;
  const probe = findProbeForFile(file);
  if (probe?.isTestFile?.(file)) return true;
  return false;
}

export const isSourceFile = (file: string) =>
  !file.startsWith(".cartex/") &&
  !isInIgnoredArtifactDir(file) &&
  !/(?:^|\/)next-env\.d\.ts$/.test(file) &&
  getRegisteredExtensions().some((ext) => file.endsWith(ext));

export const isDocFile = (file: string) =>
  !file.startsWith(".cartex/") &&
  !isInIgnoredArtifactDir(file) &&
  !file.includes("/fixtures/") &&
  /\.(?:md|mdx)$/i.test(file);

const toPosix = (p: string) => p.split(sep).join("/");

function gitFiles(root: string): string[] | null {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

function walk(root: string, dir = root): string[] {
  return readdirSync(dir).flatMap((f) => {
    if (IGNORED_ARTIFACT_DIRS.has(f) || f.startsWith(".") || f.endsWith(".egg-info")) return [];
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(root, p) : [toPosix(relative(root, p))];
  });
}

/** 仓库中的全部文件（相对仓库根目录、使用 `/`），已排序。 */
export function listFiles(root: string): string[] {
  const files = gitFiles(root) ?? walk(root);
  return files.filter((f) => existsSync(join(root, f)) && statSync(join(root, f)).isFile()).sort();
}

export function listSourceFiles(root: string): string[] {
  return listFiles(root).filter(isSourceFile);
}
