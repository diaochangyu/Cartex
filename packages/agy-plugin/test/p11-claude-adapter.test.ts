// P11 Claude Code 多宿主 Hook 适配器、真实工具名门禁与双插件产物校验测试。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLAUDE_PLUGIN_BUNDLE_REL_DIR,
  runHookFromStdin,
  validateClaudePluginBundle,
} from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const HOOK_SRC = resolve(PKG_ROOT, "src", "hooks", "cli.ts");

const tempDirs: string[] = [];

function createTempCartexRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "cartex-claude-hook-"));
  tempDirs.push(root);
  mkdirSync(join(root, ".cartex", "nodes"), { recursive: true });
  mkdirSync(join(root, ".cartex", "edges"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, ".cartex", "system.yaml"),
    'schema: cartex/v0\nname: Demo\nsummary: Demo repo\naxes: {}\nrules: []\nprinciples: []\n',
    "utf8",
  );
  writeFileSync(
    join(root, ".cartex", "nodes", "core.yaml"),
    'kind: module\nname: Core\nsummary: Core module\nmaturity: locked\norigin: human\nreviewed: true\npaths:\n  - src/**\npublic:\n  - src/index.ts\ninterfaces: []\ncriteria: []\n',
    "utf8",
  );
  writeFileSync(join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");
  return root;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P11 Claude Code Hooks adapter & plugin bundle", () => {
  it("[AC:agy-plugin-2] blocks Claude Code built-in Write/Edit/MultiEdit/NotebookEdit on .cartex/** and Bash calls to /api/app/cartex_app_*", () => {
    const repo = createTempCartexRepo();

    for (const [tool_name, tool_input] of [
      ["Write", { file_path: join(repo, ".cartex", "system.yaml"), content: "hack" }],
      ["Edit", { file_path: join(repo, ".cartex", "nodes", "core.yaml"), old_string: "a", new_string: "b" }],
      ["MultiEdit", { file_path: join(repo, ".cartex", "system.yaml"), edits: [] }],
      ["NotebookEdit", { notebook_path: join(repo, ".cartex", "notes", "n.ipynb"), new_source: "x" }],
      ["Bash", { command: "curl -X POST http://127.0.0.1:41234/api/app/cartex_app_review_proposal -H 'X-Cartex-Token: abc'" }],
      ["mcp__cartex__cartex_app_review_proposal", { proposalId: "prop-1", decision: "approve" }],
    ] as const) {
      const raw = runHookFromStdin(
        "PreToolUse",
        JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_name,
          tool_input,
        }),
        "claude",
      );
      const parsed = JSON.parse(raw) as {
        hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string };
      };
      expect(parsed.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
      expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(parsed.hookSpecificOutput?.permissionDecisionReason).toBeTruthy();
    }

    // 放行正常源码编辑
    const allowedRaw = runHookFromStdin(
      "PreToolUse",
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: repo,
        tool_name: "Edit",
        tool_input: { file_path: join(repo, "src", "index.ts"), old_string: "1", new_string: "2" },
      }),
      "claude",
    );
    const allowed = JSON.parse(allowedRaw) as {
      hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string };
    };
    expect(allowed.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(allowed.hookSpecificOutput?.permissionDecision).toBe("allow");
  });

  it("[AC:agy-plugin-1] formats Claude Code SessionStart additionalContext and Stop allow as {} and Fail-Closed on malformed JSON", () => {
    const repo = createTempCartexRepo();

    const startOut = JSON.parse(
      runHookFromStdin("SessionStart", JSON.stringify({ hook_event_name: "SessionStart", cwd: repo }), "claude"),
    ) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
    expect(startOut.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(startOut.hookSpecificOutput?.additionalContext).toContain("Demo");

    const stopOut = JSON.parse(
      runHookFromStdin("Stop", JSON.stringify({ hook_event_name: "Stop", cwd: repo, stop_hook_active: true }), "claude"),
    ) as Record<string, unknown>;
    expect(stopOut).toEqual({});

    const badJsonOut = JSON.parse(runHookFromStdin("PreToolUse", "{not-json", "claude")) as {
      hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string };
    };
    expect(badJsonOut.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(badJsonOut.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("[AC:agy-plugin-4] runs hook CLI --host=claude in a real child process", () => {
    const repo = createTempCartexRepo();
    const stdout = execFileSync(process.execPath, [HOOK_SRC, "--host=claude", "pre-tool-use"], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: repo,
        tool_name: "Write",
        tool_input: { file_path: join(repo, ".cartex", "system.yaml"), content: "x" },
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
