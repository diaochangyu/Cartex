import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanFileGraph } from "../src/index.ts";
import { listFiles } from "../src/files.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("符号链接容错与安全边界 [AC:probes-1]", () => {
  it("非 Git 目录遍历跳过悬空软链、循环目录软链与越界文件软链，同时保留仓库内合法文件软链 [AC:probes-1]", () => {
    const outsideDir = makeTempDir("cartex-symlink-outside-");
    writeFileSync(join(outsideDir, "secret.ts"), "export const secret = 1;\n");

    const repo = makeTempDir("cartex-symlink-nongit-");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "real.ts"), "export const x = 1;\n");
    writeFileSync(join(repo, "README.md"), "# Demo\n");

    // 1. 悬空软链（指向不存在目标）
    symlinkSync(join(repo, "src", "missing.ts"), join(repo, "src", "broken.ts"));
    // 2. 循环目录软链
    symlinkSync(repo, join(repo, "src", "loop-dir"));
    // 3. 仓库内合法文件软链（应保留）
    symlinkSync("./real.ts", join(repo, "src", "alias.ts"));
    // 4. 指向仓库外的越界文件软链（应跳过）
    symlinkSync(join(outsideDir, "secret.ts"), join(repo, "src", "escape.ts"));

    const files = listFiles(repo);
    expect(files).toEqual(["README.md", "src/alias.ts", "src/real.ts"]);

    const fg = scanFileGraph(repo);
    expect(fg.sourceFiles).toEqual(["src/alias.ts", "src/real.ts"]);
    expect(fg.docFiles.map((d) => d.path)).toEqual(["README.md"]);
  });

  it("Git 仓库（gitFiles 路径）与 walk 语义完全一致，遇到已跟踪的悬空软链或越界软链不崩溃 [AC:probes-1]", () => {
    const outsideDir = makeTempDir("cartex-symlink-git-outside-");
    writeFileSync(join(outsideDir, "outside.ts"), "export const out = 2;\n");

    const repo = makeTempDir("cartex-symlink-git-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "app.ts"), "export const app = 1;\n");
    symlinkSync(join(repo, "src", "nonexistent.ts"), join(repo, "src", "dangling.ts"));
    symlinkSync("./app.ts", join(repo, "src", "app-link.ts"));
    symlinkSync(join(outsideDir, "outside.ts"), join(repo, "src", "escape.ts"));
    symlinkSync(repo, join(repo, "src", "loop-dir"));

    const files = listFiles(repo);
    expect(files).toEqual(["src/app-link.ts", "src/app.ts"]);

    const fg = scanFileGraph(repo);
    expect(fg.sourceFiles).toEqual(["src/app-link.ts", "src/app.ts"]);
  });
});
