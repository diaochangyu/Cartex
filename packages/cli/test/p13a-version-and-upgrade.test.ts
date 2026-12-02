import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CARTEX_VERSION } from "@cartex/core";
import { run, type CliIO } from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");

function makeIO(cwd = REPO_ROOT): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      cwd,
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    },
  };
}

describe("P13a CLI 版本 SSoT 与 upgrade 命令 [AC:cli-1]", () => {
  it("根 package.json 版本号与 CARTEX_VERSION 保持单一真相源一致 [AC:cli-1]", () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
    expect(rootPkg.version).toBe(CARTEX_VERSION);
  });

  it("支持 --version / -v / --version --json 输出版本与环境信息 [AC:cli-1]", async () => {
    const a = makeIO();
    expect(await run(["--version"], a.io)).toBe(0);
    expect(a.out.join("")).toContain(`cartex v${CARTEX_VERSION}`);

    const b = makeIO();
    expect(await run(["-v"], b.io)).toBe(0);
    expect(b.out.join("")).toContain(`cartex v${CARTEX_VERSION}`);

    const c = makeIO();
    expect(await run(["--version", "--json"], c.io)).toBe(0);
    const parsed = JSON.parse(c.out.join("")) as { version: string; environment: { mode: string } };
    expect(parsed.version).toBe(CARTEX_VERSION);
    expect(typeof parsed.environment.mode).toBe("string");
  });

  it("cartex upgrade --check --json 尊重 CARTEX_NO_UPDATE_CHECK 并零报错返回 [AC:cli-1]", async () => {
    const prev = process.env.CARTEX_NO_UPDATE_CHECK;
    process.env.CARTEX_NO_UPDATE_CHECK = "1";
    try {
      const c = makeIO();
      expect(await run(["upgrade", "--check", "--json"], c.io)).toBe(0);
      const parsed = JSON.parse(c.out.join("")) as { currentVersion: string; disabled: boolean };
      expect(parsed.currentVersion).toBe(CARTEX_VERSION);
      expect(parsed.disabled).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.CARTEX_NO_UPDATE_CHECK;
      else process.env.CARTEX_NO_UPDATE_CHECK = prev;
    }
  });
});
