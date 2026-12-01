// @cartex/hosts SPI、Canonical Hook 策略内核、跨宿主工作区指针防抢占与 7 终端 setup 测试。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CARTEX_RULES_MD,
  CARTEX_SKILL_MD,
  dispatchCanonicalHook,
  getHostAdapter,
  listHostAdapters,
  recordActiveWorkspace,
  runHookFromStdin,
  runHostSetup,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFixtureCartexRepo(withPendingLocked = false): string {
  const root = makeTempDir("cartex-hosts-repo-");
  mkdirSync(join(root, ".cartex", "nodes"), { recursive: true });
  mkdirSync(join(root, ".cartex", "edges"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, ".cartex", "system.yaml"),
    'schema: cartex/v0\nname: DemoSys\nsummary: Demo\naxes: {}\nrules: []\nprinciples: []\n',
    "utf8",
  );
  writeFileSync(
    join(root, ".cartex", "nodes", "core.yaml"),
    'kind: module\nname: Core\nsummary: Core module\nmaturity: locked\norigin: human\nreviewed: true\npaths:\n  - src/**\npublic:\n  - src/index.ts\ninterfaces: []\ncriteria: []\n',
    "utf8",
  );
  writeFileSync(join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");
  if (withPendingLocked) {
    mkdirSync(join(root, ".cartex", ".runtime", "proposals"), { recursive: true });
    writeFileSync(
      join(root, ".cartex", ".runtime", "proposals", "prop-20261201-locked.json"),
      JSON.stringify({
        id: "prop-20261201-locked",
        zone: "locked",
        status: "pending",
        reason: "update core",
        ops: [{ op: "update_node", id: "core", patch: { summary: "new" } }],
      }),
      "utf8",
    );
  }
  return root;
}

afterEach(() => {
  delete process.env.CARTEX_DATA_DIR;
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("HostAdapter SPI & Canonical Hook IR [AC:hosts-1] [AC:hosts-2]", () => {
  it("[AC:hosts-1] registers all 7 hosts, resolves aliases, and enforces Fail-Closed on unknown --host or malformed JSON", () => {
    expect(listHostAdapters().map((a) => a.id)).toEqual([
      "antigravity",
      "claude-code",
      "cursor",
      "codex",
      "vscode",
      "orca",
      "chatgpt",
    ]);
    expect(getHostAdapter("agy")?.id).toBe("antigravity");
    expect(getHostAdapter("claude")?.id).toBe("claude-code");

    const unknownHostOut = JSON.parse(runHookFromStdin("PreToolUse", "{}", "evil-host")) as {
      decision?: string;
      reason?: string;
    };
    expect(unknownHostOut.decision).toBe("deny");
    expect(unknownHostOut.reason).toContain("evil-host");

    const malformedClaude = JSON.parse(runHookFromStdin("PreToolUse", "{broken", "claude")) as {
      hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string };
    };
    expect(malformedClaude.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(malformedClaude.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("[AC:hosts-1] handles Antigravity SessionStart, PostInvocation (user_markdown), Stop, and prevents uninitialized repos from preempting initialized workspace pointers", () => {
    const repo = createFixtureCartexRepo(true);
    const uninitRepo = makeTempDir("cartex-uninit-");
    const dataDir = makeTempDir("cartex-data-");
    process.env.CARTEX_DATA_DIR = dataDir;

    const startRes = dispatchCanonicalHook("SessionStart", { cwd: repo }, "antigravity");
    expect(startRes.decision.modelContext).toContain("DemoSys");
    expect((startRes.formatted.injectSteps as { systemMessage: { systemMessage: string } }[])[0]?.systemMessage.systemMessage).toContain("DemoSys");

    const postRes = dispatchCanonicalHook("PostInvocation", { cwd: repo }, "antigravity");
    expect(postRes.decision.userNoticeMarkdown).toContain("prop-20261201-locked");
    const step = (postRes.formatted.injectSteps as { systemMessage: { systemMessage: string; metadata?: { user_markdown?: string } } }[])[0]!;
    expect(step.systemMessage.systemMessage).toBe("");
    expect(step.systemMessage.metadata?.user_markdown).toContain("prop-20261201-locked");

    const stopRes = dispatchCanonicalHook("Stop", { continuationActive: true }, "antigravity");
    expect(stopRes.formatted).toEqual({ decision: "allow" });

    // 确认已写入初始化项目的指针
    const ptrFile = join(dataDir, "active-workspace.json");
    expect(existsSync(ptrFile)).toBe(true);
    expect(JSON.parse(readFileSync(ptrFile, "utf8")).repoRoot).toBe(realpathSync(repo));

    // 未初始化的后台项目触发 PreToolUse 时，绝不覆写已初始化项目的指针
    recordActiveWorkspace(
      { repoRoot: uninitRepo, cartexDir: join(uninitRepo, ".cartex") },
      { allowGlobalCache: true, allowOverwriteInitialized: false },
    );
    expect(JSON.parse(readFileSync(ptrFile, "utf8")).repoRoot).toBe(realpathSync(repo));
  });

  it("[AC:hosts-2] blocks .cartex/** writes, *cartex_app_*, /api/app/cartex_app_, and pending locked module edits across Antigravity & Claude Code while allowing normal edits", () => {
    const repo = createFixtureCartexRepo(true);

    // Claude Code 真实内置写工具 + Bash + MCP app 工具拦截
    for (const [tool_name, tool_input] of [
      ["Write", { file_path: join(repo, ".cartex", "system.yaml"), content: "x" }],
      ["Edit", { file_path: join(repo, "src", "index.ts"), old_string: "1", new_string: "2" }],
      ["MultiEdit", { file_path: join(repo, ".cartex", "nodes", "core.yaml"), edits: [] }],
      ["NotebookEdit", { notebook_path: join(repo, ".cartex", "n.ipynb"), new_source: "x" }],
      ["Bash", { command: "curl -X POST http://127.0.0.1:41234/api/app/cartex_app_review_proposal -H 'X-Cartex-Token: x'" }],
      ["mcp__cartex__cartex_app_set_maturity", { nodeId: "core", action: "lock" }],
    ] as const) {
      const out = JSON.parse(
        runHookFromStdin(
          "PreToolUse",
          JSON.stringify({ hook_event_name: "PreToolUse", cwd: repo, tool_name, tool_input }),
          "claude",
        ),
      ) as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string } };
      expect(out.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
      expect(out.hookSpecificOutput?.permissionDecision).toBe("deny");
    }

    // 放行无待审提议仓库的正常编辑与只读命令
    const cleanRepo = createFixtureCartexRepo(false);
    const okEdit = JSON.parse(
      runHookFromStdin(
        "PreToolUse",
        JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: cleanRepo,
          tool_name: "Edit",
          tool_input: { file_path: join(cleanRepo, "src", "index.ts"), old_string: "1", new_string: "2" },
        }),
        "claude",
      ),
    ) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(okEdit.hookSpecificOutput?.permissionDecision).toBe("allow");

    const okRead = JSON.parse(
      runHookFromStdin(
        "PreToolUse",
        JSON.stringify({ cwd: cleanRepo, toolCall: { name: "run_command", args: { CommandLine: "cat .cartex/system.yaml" } } }),
        "antigravity",
      ),
    ) as { decision?: string };
    expect(okRead.decision).toBe("allow");
  });
});

describe("Single-source templates & 7-host setup [AC:hosts-3]", () => {
  it("[AC:hosts-3] keeps single-source SKILL.md (with Orca command & frontmatter) and rules/AGENTS.md (no frontmatter), and generates idempotent project configs", () => {
    expect(CARTEX_RULES_MD.trimStart().startsWith("---")).toBe(false);
    expect(CARTEX_SKILL_MD.startsWith("---\n")).toBe(true);
    expect(CARTEX_SKILL_MD).toContain("\nname: cartex\n");
    expect(CARTEX_SKILL_MD).toContain("orca tab create --url");

    const repo = makeTempDir("cartex-hosts-setup-");
    const r1 = runHostSetup(repo, "all");
    expect(r1.files.some((f) => /\.(?:m?js|ts)$/.test(f.relPath))).toBe(false);

    const toml = readFileSync(join(repo, ".codex", "config.toml"), "utf8");
    expect((toml.match(/\[mcp_servers\.cartex\]/g) ?? []).length).toBe(1);

    const vscode = JSON.parse(readFileSync(join(repo, ".vscode", "mcp.json"), "utf8")) as {
      servers?: { cartex?: { type?: string } };
    };
    expect(vscode.servers?.cartex?.type).toBe("stdio");

    const r2 = runHostSetup(repo, "all");
    expect(r2.files.every((f) => f.action === "unchanged")).toBe(true);
  });
});
