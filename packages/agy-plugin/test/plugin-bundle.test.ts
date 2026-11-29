import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PLUGIN_ALLOWED_FIELDS, validatePluginBundle } from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const DIST_PLUGIN_DIR = join(PKG_ROOT, "dist", "plugin");
const HOOK_BIN = join(DIST_PLUGIN_DIR, "bin", "hook.mjs");
const INSTALL_SCRIPT = join(PKG_ROOT, "scripts", "install.mjs");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runBundledHook(eventArg: string, payload: Record<string, unknown>): Record<string, unknown> {
  // 模拟 Antigravity 运行 Hook 时的真实环境：cwd 为 hooks.json 所在的插件根目录，而非目标仓库
  const stdout = execFileSync(process.execPath, ["./bin/hook.mjs", eventArg], {
    cwd: DIST_PLUGIN_DIR,
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

beforeAll(() => {
  if (!existsSync(HOOK_BIN)) {
    execFileSync(process.execPath, [join(PKG_ROOT, "scripts", "build.mjs")], {
      cwd: PKG_ROOT,
      stdio: "inherit",
    });
  }
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity 原生插件产物与安装脚本 [AC:agy-plugin-3]", () => {
  it("[AC:agy-plugin-3] dist/plugin/ 完整通过插件结构校验且严格符合 Antigravity 规范", () => {
    const res = validatePluginBundle(DIST_PLUGIN_DIR);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);

    const manifest = JSON.parse(readFileSync(join(DIST_PLUGIN_DIR, "plugin.json"), "utf8")) as Record<
      string,
      unknown
    >;
    for (const key of Object.keys(manifest)) {
      expect(PLUGIN_ALLOWED_FIELDS.has(key)).toBe(true);
    }
    expect(manifest.name).toBe("cartex");
    expect(manifest.displayName).toBe("Cartex");
    expect(Array.isArray(manifest.suggestedPrompts)).toBe(true);
    expect((manifest.suggestedPrompts as string[]).length).toBe(3);

    const hooks = JSON.parse(readFileSync(join(DIST_PLUGIN_DIR, "hooks.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(hooks["cartex-governance"]).toBeTruthy();

    const rules = readFileSync(join(DIST_PLUGIN_DIR, "rules", "AGENTS.md"), "utf8");
    expect(rules.trimStart().startsWith("---")).toBe(false);
  });

  it("[AC:agy-plugin-3] install.mjs --target 按需安装到指定目录并通过校验", () => {
    const targetDir = join(makeTempDir("cartex-install-"), "plugins", "cartex");
    execFileSync(process.execPath, [INSTALL_SCRIPT, "--target", targetDir], {
      cwd: PKG_ROOT,
      encoding: "utf8",
    });
    const res = validatePluginBundle(targetDir);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it("[AC:agy-plugin-3] validatePluginBundle 拒绝未知顶层字段与带 frontmatter 的 rules/AGENTS.md", () => {
    const badDir = makeTempDir("cartex-bad-plugin-");
    writeFileSync(
      join(badDir, "plugin.json"),
      JSON.stringify({ name: "cartex", description: "bad", unknownField: true }),
      "utf8",
    );
    mkdirSync(join(badDir, "rules"), { recursive: true });
    writeFileSync(join(badDir, "rules", "AGENTS.md"), "---\ntrigger: always_on\n---\n# Bad\n", "utf8");

    const res = validatePluginBundle(badDir);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("unknownField"))).toBe(true);
    expect(res.errors.some((e) => e.includes("frontmatter"))).toBe(true);
  });
});

describe("打包后 bin/hook.mjs 真实子进程端到端验证 [AC:agy-plugin-4]", () => {
  it("[AC:agy-plugin-4] 子进程执行 SessionStart / PreToolUse / Stop 覆盖全链路门禁", () => {
    const repo = makeTempDir("cartex-e2e-repo-");
    const cartex = join(repo, ".cartex");
    mkdirSync(join(cartex, "nodes"), { recursive: true });
    mkdirSync(join(cartex, ".runtime", "proposals"), { recursive: true });
    mkdirSync(join(repo, "src", "core"), { recursive: true });
    mkdirSync(join(repo, "src", "app"), { recursive: true });

    writeFileSync(
      join(cartex, "system.yaml"),
      "schema: cartex/v0\nname: E2ESystem\nsummary: 端到端测试\nrules: []\nprinciples:\n  - 原则1\n",
      "utf8",
    );
    writeFileSync(
      join(cartex, "nodes", "core.yaml"),
      [
        "kind: module",
        "name: Core",
        "summary: 核心",
        "maturity: locked",
        "origin: human",
        "reviewed: true",
        'paths: ["src/core/**"]',
        'public: ["src/core/index.ts"]',
        "interfaces: []",
        "criteria: []",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(cartex, ".runtime", "proposals", "p-e2e.json"),
      JSON.stringify({
        id: "p-e2e",
        zone: "locked",
        status: "pending",
        reason: "修改 core 边界",
        ops: [{ op: "update_node", id: "core", patch: { summary: "x" } }],
      }),
      "utf8",
    );

    // 1. SessionStart（cwd 为插件目录，workspacePaths 指向目标仓库）
    const startOut = runBundledHook("session-start", {
      workspacePaths: [repo],
      hookEventName: "SessionStart",
    });
    const steps = startOut.injectSteps as { systemMessage: { systemMessage: string } }[];
    expect(steps[0]?.systemMessage.systemMessage).toContain("E2ESystem");
    expect(steps[0]?.systemMessage.systemMessage).toContain("待审提议 1 条");

    // 2. PreToolUse：拦截直写 .cartex/ 与 .cartex/.runtime/
    const denyCartex = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: { name: "write_file", args: { Path: join(repo, ".cartex/system.yaml") } },
    });
    expect(denyCartex.decision).toBe("deny");

    const denyRuntime = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: { name: "run_command", args: { CommandLine: "rm -rf .cartex/.runtime/proposals" } },
    });
    expect(denyRuntime.decision).toBe("deny");

    // 3. PreToolUse：拦截 *cartex_app_*
    const denyAppTool = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: { name: "cartex_app_review_proposal", args: { proposalId: "p-e2e" } },
    });
    expect(denyAppTool.decision).toBe("deny");

    // 4. PreToolUse：拦截存在待审 locked 提议模块的代码写入
    const denyLockedWrite = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: { name: "edit_file", args: { Path: join(repo, "src/core/index.ts") } },
    });
    expect(denyLockedWrite.decision).toBe("deny");
    expect(String(denyLockedWrite.reason)).toContain("p-e2e");

    // 5. PreToolUse：放行正常业务代码
    const allowNormal = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: { name: "write_file", args: { Path: join(repo, "src/app/feature.ts") } },
    });
    expect(allowNormal.decision).toBe("allow");

    // 6. Stop：continuationActive=true 立即放行，false 时温和提醒
    const stopLoopGuard = runBundledHook("stop", {
      workspacePaths: [repo],
      continuationActive: true,
    });
    expect(stopLoopGuard).toEqual({ decision: "allow" });

    const stopReminder = runBundledHook("stop", {
      workspacePaths: [repo],
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(stopReminder.decision).toBe("allow");
    expect(String(stopReminder.reason)).toContain("p-e2e");
  });
});
