import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CLAUDE_PLUGIN_BUNDLE_REL_DIR,
  PLUGIN_ALLOWED_FIELDS,
  validateClaudePluginBundle,
  validatePluginBundle,
} from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");
const DIST_PLUGIN_DIR = join(PKG_ROOT, "dist", "plugin");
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

/** 在独立安装目录启动 bin/server.mjs（不传 --dir），执行真实 stdio JSON-RPC initialize + roots/list + tools/list + cartex_overview 冒烟测试。 */
async function smokeTestInstalledMcpServer(
  installedDir: string,
  workspaceRoot: string,
): Promise<{ toolNames: string[]; systemName: string }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "CARTEX_DIR") cleanEnv[k] = v;
    }
    const child = spawn(process.execPath, ["./bin/server.mjs"], {
      cwd: installedDir,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    let buffer = "";
    let toolNames: string[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`MCP Server 启动超时；stderr:\n${stderr}`));
    }, 10000);

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) {
        rejectPromise(new Error(`MCP Server 异常退出（code=${code}）；stderr:\n${stderr}`));
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed) as {
          id?: number | string;
          method?: string;
          result?: {
            tools?: { name: string }[];
            structuredContent?: { system?: { name?: string } };
          };
        };
        if (msg.method === "roots/list" && msg.id !== undefined) {
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { roots: [{ uri: pathToFileURL(workspaceRoot).href, name: "cartex" }] },
            })}\n`,
          );
        } else if (msg.id === 1) {
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
          );
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`,
          );
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "cartex_overview", arguments: {} },
            })}\n`,
          );
        } else if (msg.id === 2) {
          toolNames = (msg.result?.tools ?? []).map((t) => t.name);
        } else if (msg.id === 3) {
          clearTimeout(timer);
          child.kill("SIGTERM");
          const systemName = msg.result?.structuredContent?.system?.name ?? "";
          resolvePromise({ toolNames, systemName });
        }
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: { roots: { listChanged: true } },
          clientInfo: { name: "cartex-test", version: "0.0.1" },
        },
      })}\n`,
    );
  });
}

beforeAll(() => {
  // 每次测试前无条件重编最新 hook.mjs 与插件清单（跳过上游重编以保持单测秒级）
  execFileSync(process.execPath, [join(PKG_ROOT, "scripts", "build.mjs"), "--skip-upstream"], {
    cwd: PKG_ROOT,
    stdio: "inherit",
  });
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
      Record<string, unknown>
    >;
    expect(hooks["cartex-governance"]?.PostInvocation).toBeTruthy();

    const rules = readFileSync(join(DIST_PLUGIN_DIR, "rules", "AGENTS.md"), "utf8");
    expect(rules.trimStart().startsWith("---")).toBe(false);
  });

  it("[AC:agy-plugin-3] install.mjs --target 安装到独立目录（含 oxc-parser）且 bin/server.mjs 可直接完成 MCP 握手", async () => {
    const targetDir = join(makeTempDir("cartex-install-"), "plugins", "cartex");
    execFileSync(process.execPath, [INSTALL_SCRIPT, "--target", targetDir, "--no-build"], {
      cwd: PKG_ROOT,
      encoding: "utf8",
    });
    const res = validatePluginBundle(targetDir);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);

    // 验证独立安装目录启动 bin/server.mjs 不传 --dir 也能通过 roots/list 命中仓库 .cartex/
    const { toolNames, systemName } = await smokeTestInstalledMcpServer(targetDir, REPO_ROOT);
    expect(toolNames).toContain("cartex_overview");
    expect(toolNames).toContain("cartex_propose");
    expect(toolNames).toContain("cartex_verify");
    expect(systemName).toBe("Cartex");
  }, 15000);

  it("[AC:agy-plugin-3] validatePluginBundle 拒绝未知字段、无效 logo、非法 mcp_config 与带 frontmatter 的 rules", () => {
    const badDir = makeTempDir("cartex-bad-plugin-");
    writeFileSync(
      join(badDir, "plugin.json"),
      JSON.stringify({
        name: "cartex",
        description: "bad",
        logo: "https://example.com/logo.png",
        unknownField: true,
      }),
      "utf8",
    );
    writeFileSync(
      join(badDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { cartex: { command: "node", args: ["wrong.js"] } } }),
      "utf8",
    );
    mkdirSync(join(badDir, "rules"), { recursive: true });
    writeFileSync(join(badDir, "rules", "AGENTS.md"), "---\ntrigger: always_on\n---\n# Bad\n", "utf8");

    const res = validatePluginBundle(badDir);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("unknownField"))).toBe(true);
    expect(res.errors.some((e) => e.includes("logo"))).toBe(true);
    expect(res.errors.some((e) => e.includes("bin/server.mjs"))).toBe(true);
    expect(res.errors.some((e) => e.includes("frontmatter"))).toBe(true);
  });

  it("[AC:agy-plugin-3] [AC:agy-plugin-4] 构建产物 dist/claude-plugin 通过 validateClaudePluginBundle 且 bin/hook.mjs --host=claude 正常拦截", () => {
    const claudeDir = resolve(PKG_ROOT, CLAUDE_PLUGIN_BUNDLE_REL_DIR);
    const res = validateClaudePluginBundle(claudeDir);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);

    const claudeHookBin = join(claudeDir, "bin", "hook.mjs");
    const stdout = execFileSync(process.execPath, [claudeHookBin, "--host=claude", "pre-tool-use"], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: REPO_ROOT,
        tool_name: "Write",
        tool_input: { file_path: join(REPO_ROOT, ".cartex", "system.yaml"), content: "x" },
      }),
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string };
    };
    expect(parsed.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny");
  });
});

describe("打包后 bin/hook.mjs 真实子进程端到端验证 [AC:agy-plugin-4]", () => {
  it("[AC:agy-plugin-4] 子进程执行 SessionStart / PreToolUse / PostInvocation / Stop（含 >80KB 大负载 stdin）", () => {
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

    // 1. SessionStart
    const startOut = runBundledHook("session-start", {
      workspacePaths: [repo],
      hookEventName: "SessionStart",
    });
    const steps = startOut.injectSteps as { systemMessage: { systemMessage: string } }[];
    expect(steps[0]?.systemMessage.systemMessage).toContain("E2ESystem");
    expect(steps[0]?.systemMessage.systemMessage).toContain("待审提议 1 条");

    // 2. PreToolUse：拦截 .cartex/ 与 >80KB 大负载写待审模块
    const denyCartex = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: { name: "write_file", args: { Path: join(repo, ".cartex/system.yaml") } },
    });
    expect(denyCartex.decision).toBe("deny");

    const denyLargePayload = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: {
        name: "write_file",
        args: { Path: join(repo, "src/core/index.ts"), Content: "a".repeat(90_000) },
      },
    });
    expect(denyLargePayload.decision).toBe("deny");
    expect(String(denyLargePayload.reason)).toContain("p-e2e");

    // 3. PreToolUse：放行正常业务代码
    const allowNormal = runBundledHook("pre-tool-use", {
      workspacePaths: [repo],
      toolCall: { name: "write_file", args: { Path: join(repo, "src/app/feature.ts") } },
    });
    expect(allowNormal.decision).toBe("allow");

    // 4. PostInvocation：零额外轮次 metadata.user_markdown 提醒
    const postOut = runBundledHook("post-invocation", { workspacePaths: [repo] });
    const postSteps = postOut.injectSteps as {
      systemMessage: { systemMessage: string; metadata?: { user_markdown?: string } };
    }[];
    expect(postSteps[0]?.systemMessage.systemMessage).toBe("");
    expect(postSteps[0]?.systemMessage.metadata?.user_markdown).toContain("p-e2e");

    // 5. Stop：continuationActive=true 与 false 均安全放行
    expect(runBundledHook("stop", { workspacePaths: [repo], continuationActive: true })).toEqual({
      decision: "allow",
    });
    expect(runBundledHook("stop", { workspacePaths: [repo], continuationActive: false })).toEqual({
      decision: "allow",
    });
  });
});
