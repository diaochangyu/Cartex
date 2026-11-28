// validate --base 用到的 Git 读取：列出基线中的节点文件内容。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CartexError } from "@cartex/core";

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

/** 基线 ref 中 `<cartexDir>/nodes/*.yaml` 的内容：节点 ID → 文本。 */
export function baseNodeFiles(cartexDir: string, ref: string): Map<string, string> {
  let top: string;
  try {
    top = git(cartexDir, ["rev-parse", "--show-toplevel"]).trim();
    git(cartexDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    throw new CartexError("git", `无法读取 Git 基线 ${ref}：${cartexDir} 不在 Git 仓库中，或 ref 不存在`);
  }
  // 统一成真实路径，避免 /var 与 /private/var 这类符号链接让相对路径跑到仓库之外
  const prefix = relative(realpathSync(top), join(realpathSync(cartexDir), "nodes")).split(sep).join("/");
  const out = new Map<string, string>();
  const names = git(top, ["ls-tree", "-r", "--name-only", ref, "--", `${prefix}/`]).split("\n").filter((f) => f.endsWith(".yaml"));
  for (const f of names) out.set(f.slice(prefix.length + 1, -".yaml".length), git(top, ["show", `${ref}:${f}`]));
  return out;
}

export function currentNodeFiles(cartexDir: string): Map<string, string> {
  const dir = join(cartexDir, "nodes");
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) if (f.endsWith(".yaml")) out.set(f.slice(0, -".yaml".length), readFileSync(join(dir, f), "utf8"));
  return out;
}
