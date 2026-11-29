// 文件清单：Git 跟踪的与未被忽略的源码文件；不在 Git 仓库中时退回到遍历目录。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

export const isSourceFile = (file: string) =>
  !file.startsWith(".cartex/") && SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext));

export const isDocFile = (file: string) =>
  !file.startsWith(".cartex/") && !file.includes("/fixtures/") && /\.(?:md|mdx)$/i.test(file);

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
    if (f === "node_modules" || f === "dist" || f.startsWith(".")) return [];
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
