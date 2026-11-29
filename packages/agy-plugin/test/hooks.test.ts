import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  dispatchHook,
  handlePreToolUse,
  handleSessionStart,
  handleStop,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha12(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 12);
}

function createFixtureRepo(options?: {
  withPendingLockedProposal?: boolean;
  withAppliedDraftProposal?: boolean;
  misalignedEdge?: boolean;
  coreMaturity?: "locked" | "verified" | "stale" | "draft";
}): string {
  const repo = makeTempDir("cartex-agy-hook-");
  const cartex = join(repo, ".cartex");
  mkdirSync(join(cartex, "nodes"), { recursive: true });
  mkdirSync(join(cartex, "edges"), { recursive: true });
  mkdirSync(join(cartex, ".runtime", "proposals"), { recursive: true });
  mkdirSync(join(repo, "packages", "core", "src"), { recursive: true });
  mkdirSync(join(repo, "packages", "app", "src"), { recursive: true });

  writeFileSync(
    join(cartex, "system.yaml"),
    [
      "schema: cartex/v0",
      "name: DemoSystem",
      "summary: 测试系统",
      "rules:",
      "  - id: r1",
      '    forbid: { from: "core", to: ["app"] }',
      "principles:",
      "  - 不直接编辑 .cartex/",
      "  - 变更后运行探针",
      "",
    ].join("\n"),
    "utf8",
  );

  const coreMaturity = options?.coreMaturity ?? "locked";
  writeFileSync(
    join(cartex, "nodes", "core.yaml"),
    [
      "kind: module",
      "name: Core",
      "summary: 核心模块",
      `maturity: ${coreMaturity}`,
      "origin: human",
      "reviewed: true",
      'paths: ["packages/core/src/**"]',
      'public: ["packages/core/src/index.ts"]',
      "interfaces:",
      '  - { id: api, level: L0, summary: "Core API v2" }',
      "criteria: []",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(cartex, "nodes", "app.yaml"),
    [
      "kind: module",
      "name: App",
      "summary: 应用模块",
      "maturity: draft",
      "origin: human",
      "reviewed: true",
      'paths: ["packages/app/src/**"]',
      'public: ["packages/app/src/index.ts"]',
      "interfaces: []",
      "criteria: []",
      "",
    ].join("\n"),
    "utf8",
  );

  const expectedFp = options?.misalignedEdge ? "000000000000" : sha12("Core API v2");
  writeFileSync(
    join(cartex, "edges", "app--depends--core.yaml"),
    [
      "via: call",
      "uses:",
      "  - api",
      "origin: human",
      "reviewed: true",
      "aligned:",
      `  api: ${expectedFp}`,
      "",
    ].join("\n"),
    "utf8",
  );

  if (options?.withPendingLockedProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-locked-1.json"),
      JSON.stringify(
        {
          id: "prop-locked-1",
          createdAt: "2026-11-30T00:00:00.000Z",
          author: "ai",
          reason: "修改 core 对外接口",
          zone: "locked",
          status: "pending",
          ops: [{ op: "update_node", id: "core", patch: { summary: "更新摘要" } }],
          baseHashes: {},
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  if (options?.withAppliedDraftProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-draft-1.json"),
      JSON.stringify(
        {
          id: "prop-draft-1",
          createdAt: "2026-11-30T00:00:00.000Z",
          author: "ai",
          reason: "更新 app 草稿",
          zone: "draft",
          status: "applied",
          ops: [{ op: "update_node", id: "app", patch: { summary: "新摘要" } }],
          baseHashes: {},
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  return repo;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionStart & Stop Hooks [AC:agy-plugin-1]", () => {
  it("[AC:agy-plugin-1] SessionStart 从 workspacePaths[0] 注入紧凑架构上下文，不依赖进程 cwd", () => {
    const repo = createFixtureRepo({
      withPendingLockedProposal: true,
      withAppliedDraftProposal: true,
      misalignedEdge: true,
    });
    const out = handleSessionStart({
      workspacePaths: [repo],
      cwd: "/nonexistent/unrelated/dir",
      hookEventName: "SessionStart",
    });

    const msg = out.injectSteps?.[0]?.systemMessage.systemMessage ?? "";
    expect(msg).toContain("DemoSystem");
    expect(msg).toContain("原则 2 条，规则 1 条");
    expect(msg).toContain("待审提议 1 条");
    expect(msg).toContain("未对齐依赖 1 条");
    expect(msg).toContain("cartex_slice");
    expect(msg).toContain("cartex_propose");
  });

  it("[AC:agy-plugin-1] SessionStart 在无 .cartex/ 仓库中提示使用 cartex infer", () => {
    const emptyRepo = makeTempDir("cartex-empty-repo-");
    const out = handleSessionStart({ workspacePaths: [emptyRepo] });
    const msg = out.injectSteps?.[0]?.systemMessage.systemMessage ?? "";
    expect(msg).toContain("cartex infer");
  });

  it("[AC:agy-plugin-1] Stop 首行检查 continuationActive === true 立即放行防死循环", () => {
    const repo = createFixtureRepo({ withPendingLockedProposal: true, coreMaturity: "locked" });
    const out = handleStop({
      workspacePaths: [repo],
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(out).toEqual({ decision: "allow" });
  });

  it("[AC:agy-plugin-1] Stop 在存在未验证 locked 模块或待审提议时做温和收尾提醒且不阻断停止", () => {
    const repo = createFixtureRepo({ withPendingLockedProposal: true, coreMaturity: "locked" });
    const out = handleStop({
      workspacePaths: [repo],
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(out.decision).toBe("allow");
    expect(out.reason).toContain("未验真的 locked 模块（core）");
    expect(out.reason).toContain("待审批 locked 提议（prop-locked-1）");
  });

  it("[AC:agy-plugin-1] Stop 在全部模块已验证且无待审提议时静默放行", () => {
    const repo = createFixtureRepo({ coreMaturity: "verified" });
    const out = handleStop({
      workspacePaths: [repo],
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(out).toEqual({ decision: "allow" });
  });
});

describe("PreToolUse 纵深门禁 [AC:agy-plugin-2]", () => {
  it("[AC:agy-plugin-2] 拦截写工具直接编辑 .cartex/** 与 .cartex/.runtime/**", () => {
    const repo = createFixtureRepo();

    const r1 = handlePreToolUse({
      workspacePaths: [repo],
      toolCall: { name: "write_file", args: { Path: join(repo, ".cartex/nodes/core.yaml") } },
    });
    expect(r1.decision).toBe("deny");
    expect(r1.reason).toContain("cartex_propose");

    const r2 = handlePreToolUse({
      workspacePaths: [repo],
      toolName: "edit_file",
      toolInput: { path: ".cartex/.runtime/proposals/prop-locked-1.json" },
    });
    expect(r2.decision).toBe("deny");
    expect(r2.reason).toContain(".cartex/.runtime/");

    const r3 = handlePreToolUse({
      workspacePaths: [repo],
      toolName: "replace_file_content",
      toolInput: { TargetFile: join(repo, ".cartex/.runtime/reality.json") },
    });
    expect(r3.decision).toBe("deny");
  });

  it("[AC:agy-plugin-2] 拦截 run_command 修改 .cartex/ 但放行只读命令与官方 cartex CLI", () => {
    const repo = createFixtureRepo();

    for (const badCmd of [
      "echo 'name: Hacked' > .cartex/system.yaml",
      "rm -rf .cartex/.runtime/proposals",
      "sed -i '' 's/locked/draft/' .cartex/nodes/core.yaml",
      "mv .cartex/nodes/core.yaml /tmp/core.yaml",
    ]) {
      const res = handlePreToolUse({
        workspacePaths: [repo],
        toolCall: { name: "run_command", args: { CommandLine: badCmd } },
      });
      expect(res.decision, badCmd).toBe("deny");
    }

    for (const safeCmd of [
      "pnpm exec cartex validate .cartex",
      "pnpm exec cartex scan",
      "cat .cartex/system.yaml",
      "git diff .cartex",
      "pnpm -r test",
    ]) {
      const res = handlePreToolUse({
        workspacePaths: [repo],
        toolCall: { name: "run_command", args: { CommandLine: safeCmd } },
      });
      expect(res.decision, safeCmd).toBe("allow");
    }
  });

  it("[AC:agy-plugin-2] 拦截模型直接调用任意 *cartex_app_* 工具", () => {
    for (const tool of [
      "cartex_app_set_maturity",
      "mcp_cartex_cartex_app_review_proposal",
      "cartex__cartex_app_get_state",
    ]) {
      const res = dispatchHook("PreToolUse", {
        toolCall: { name: tool, args: {} },
      });
      expect(res).toMatchObject({ decision: "deny" });
    }
  });

  it("[AC:agy-plugin-2] 拦截存在待审 locked 提议的模块源码写入，放行正常业务代码", () => {
    const repo = createFixtureRepo({ withPendingLockedProposal: true, coreMaturity: "locked" });

    // 归属 locked 模块 core（存在 pending locked 提议）→ 必须阻塞
    const blocked = handlePreToolUse({
      workspacePaths: [repo],
      toolCall: {
        name: "edit_file",
        args: { Path: join(repo, "packages/core/src/index.ts") },
      },
    });
    expect(blocked.decision).toBe("deny");
    expect(blocked.reason).toContain("core");
    expect(blocked.reason).toContain("prop-locked-1");

    // 归属 draft 模块 app（无待审 locked 提议）→ 放行
    const allowedDraft = handlePreToolUse({
      workspacePaths: [repo],
      toolCall: {
        name: "write_file",
        args: { Path: join(repo, "packages/app/src/main.ts") },
      },
    });
    expect(allowedDraft.decision).toBe("allow");

    // 无待审提议的 locked 模块 → 放行
    const cleanRepo = createFixtureRepo({ withPendingLockedProposal: false, coreMaturity: "locked" });
    const allowedClean = handlePreToolUse({
      workspacePaths: [cleanRepo],
      toolCall: {
        name: "edit_file",
        args: { Path: join(cleanRepo, "packages/core/src/index.ts") },
      },
    });
    expect(allowedClean.decision).toBe("allow");
  });
});
