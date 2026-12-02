// @cartex/hosts 双原生插件构建产物校验、负例测试、install.mjs 隔离安装 + 真实 stdio MCP 握手与子进程 hook.mjs 测试。
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  AGY_PLUGIN_BUNDLE_REL_DIR,
  CLAUDE_PLUGIN_BUNDLE_REL_DIR,
  validateAntigravityPluginBundle,
  validateClaudePluginBundle,
} from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");
const BUILD_SCRIPT = join(PKG_ROOT, "scripts", "build.mjs");
const INSTALL_SCRIPT = join(PKG_ROOT, "scripts", "install.mjs");
const AGY_BUNDLE_DIR = resolve(PKG_ROOT, AGY_PLUGIN_BUNDLE_REL_DIR);
const CLAUDE_BUNDLE_DIR = resolve(PKG_ROOT, CLAUDE_PLUGIN_BUNDLE_REL_DIR);
const HOOK_BIN = resolve(PKG_ROOT, "dist", "bin", "hook.mjs");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function smokeTestInstalledMcpServer(
  installedPluginDir: string,
  targetRepoRoot: string,
): Promise<{ toolNames: string[]; systemName: string }> {
  const serverBin = join(installedPluginDir, "bin", "server.mjs");
  const child = spawn(process.execPath, [serverBin, "--app-tools=enabled"], {
    cwd: tmpdir(),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.method === "string" && msg.method === "roots/list" && msg.id !== undefined) {
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { roots: [{ uri: pathToFileURL(targetRepoRoot).href, name: "cartex" }] },
          })}\n`,
        );
      } else if (typeof msg.id === "number" && pending.has(msg.id)) {
        const cb = pending.get(msg.id)!;
        pending.delete(msg.id);
        cb(msg);
      }
    }
  });

  const sendReq = (id: number, method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => rejectReq(new Error(`timeout on ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveReq(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    await sendReq(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: "hosts-test", version: "1.0.0" },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const toolsRes = await sendReq(2, "tools/list", {});
    const tools = ((toolsRes.result as { tools?: { name: string }[] })?.tools ?? []).map((t) => t.name);
    const overviewRes = await sendReq(3, "tools/call", { name: "cartex_overview", arguments: {} });
    const structured = (overviewRes.result as { structuredContent?: { system?: { name?: string } } })?.structuredContent;
    return { toolNames: tools, systemName: structured?.system?.name ?? "" };
  } finally {
    child.kill("SIGTERM");
  }
}

beforeAll(() => {
  execFileSync(process.execPath, [BUILD_SCRIPT, "--skip-upstream"], { cwd: PKG_ROOT, stdio: "inherit" });
}, 30000);

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Dual native plugin bundles & child-process hook.mjs [AC:hosts-4]", () => {
  it("[AC:hosts-4] builds valid Antigravity and Claude Code plugin bundles and supports isolated --target install with real stdio MCP handshake", async () => {
    const agyRes = validateAntigravityPluginBundle(AGY_BUNDLE_DIR);
    expect(agyRes.errors).toEqual([]);
    expect(agyRes.valid).toBe(true);

    const claudeRes = validateClaudePluginBundle(CLAUDE_BUNDLE_DIR);
    expect(claudeRes.errors).toEqual([]);
    expect(claudeRes.valid).toBe(true);

    // 1. Antigravity 完整安装（含 oxc-parser）并实测 stdio MCP 握手与 roots/list 自动发现
    const agyTarget = join(makeTempDir("cartex-install-agy-"), "plugins", "cartex");
    execFileSync(process.execPath, [INSTALL_SCRIPT, "--host", "agy", "--target", agyTarget, "--no-build"], {
      cwd: PKG_ROOT,
      encoding: "utf8",
    });
    expect(validateAntigravityPluginBundle(agyTarget).valid).toBe(true);
    const { toolNames, systemName } = await smokeTestInstalledMcpServer(agyTarget, REPO_ROOT);
    expect(toolNames).toContain("cartex_overview");
    expect(toolNames).toContain("cartex_propose");
    expect(toolNames).toContain("cartex_verify");
    expect(systemName).toBe("Cartex");

    // 2. Claude Code 隔离安装，且 --scope global 严禁覆写 ~/.gemini/
    const claudeTarget = join(makeTempDir("cartex-install-claude-"), "claude-plugin");
    execFileSync(process.execPath, [INSTALL_SCRIPT, "--host", "claude", "--target", claudeTarget, "--no-build", "--skip-install"], {
      cwd: PKG_ROOT,
      encoding: "utf8",
    });
    expect(validateClaudePluginBundle(claudeTarget).valid).toBe(true);

    expect(() =>
      execFileSync(process.execPath, [INSTALL_SCRIPT, "--host", "claude", "--scope", "global", "--no-build", "--skip-install"], {
        cwd: PKG_ROOT,
        stdio: "pipe",
      }),
    ).toThrow();
  }, 20000);

  it("[AC:hosts-4] rejects invalid plugin bundles (unknown fields, external logo URL, bad mcp_config, frontmatter rules)", () => {
    const badDir = makeTempDir("cartex-bad-plugin-");
    writeFileSync(
      join(badDir, "plugin.json"),
      JSON.stringify({ name: "cartex", description: "bad", logo: "https://example.com/logo.png", unknownField: true }),
      "utf8",
    );
    writeFileSync(
      join(badDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { cartex: { command: "node", args: ["wrong.js"] } } }),
      "utf8",
    );
    mkdirSync(join(badDir, "rules"), { recursive: true });
    writeFileSync(join(badDir, "rules", "AGENTS.md"), "---\ntrigger: always_on\n---\n# Bad\n", "utf8");

    const res = validateAntigravityPluginBundle(badDir);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("unknownField"))).toBe(true);
    expect(res.errors.some((e) => e.includes("logo"))).toBe(true);
    expect(res.errors.some((e) => e.includes("bin/server.mjs"))).toBe(true);
    expect(res.errors.some((e) => e.includes("frontmatter"))).toBe(true);
  });

  it("[AC:hosts-4] executes bundled dist/bin/hook.mjs in child processes for both Antigravity (>80KB stdin) and Claude Code", () => {
    const bigPayload = JSON.stringify({
      hookEventName: "PreToolUse",
      cwd: REPO_ROOT,
      toolCall: {
        name: "write_file",
        args: { Path: join(REPO_ROOT, ".cartex", "system.yaml"), Content: "a".repeat(85_000) },
      },
    });
    const agyOut = JSON.parse(
      execFileSync(process.execPath, [HOOK_BIN, "--host=antigravity", "pre-tool-use"], {
        input: bigPayload,
        encoding: "utf8",
      }),
    ) as { decision?: string };
    expect(agyOut.decision).toBe("deny");

    const claudeOut = JSON.parse(
      execFileSync(process.execPath, [HOOK_BIN, "--host=claude", "pre-tool-use"], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: REPO_ROOT,
          tool_name: "Write",
          tool_input: { file_path: join(REPO_ROOT, ".cartex", "system.yaml"), content: "x" },
        }),
        encoding: "utf8",
      }),
    ) as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string } };
    expect(claudeOut.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(claudeOut.hookSpecificOutput?.permissionDecision).toBe("deny");

    // 零原生依赖隔离回归门禁：hook.mjs 必须 < 600 KiB、不含 oxc-parser 原生绑定，且拷贝到无 node_modules 的孤立目录仍能正常运行
    const hookSrc = readFileSync(HOOK_BIN, "utf8");
    expect(hookSrc).not.toContain("@oxc-parser/binding");
    expect(hookSrc).not.toContain("binding-wasm32");
    expect(Buffer.byteLength(hookSrc, "utf8")).toBeLessThan(600 * 1024);

    const isolatedDir = makeTempDir("cartex-hook-isolated-");
    const isolatedHook = join(isolatedDir, "hook.mjs");
    cpSync(HOOK_BIN, isolatedHook);
    const isolatedOut = JSON.parse(
      execFileSync(process.execPath, [isolatedHook, "--host=antigravity", "pre-tool-use"], {
        cwd: isolatedDir,
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          cwd: isolatedDir,
          toolCall: { name: "read_file", args: { Path: join(isolatedDir, "README.md") } },
        }),
        encoding: "utf8",
      }),
    ) as { decision?: string };
    expect(isolatedOut.decision).toBe("allow");
  });
});
