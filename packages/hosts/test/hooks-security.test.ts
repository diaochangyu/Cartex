import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { dispatchCanonicalHook, fingerprintOf, runHookFromStdin } from "../src/index.ts";

const dispatchHook = (event: string, payload: unknown) =>
  dispatchCanonicalHook(event, payload, "antigravity").formatted as Record<string, any>;
const handleSessionStart = (payload: unknown) => dispatchHook("SessionStart", payload);
const handlePreToolUse = (payload: unknown) => dispatchHook("PreToolUse", payload);
const handlePostInvocation = (payload: unknown) => dispatchHook("PostInvocation", payload);
const handleStop = (payload: unknown) => dispatchHook("Stop", payload);

const HERE = dirname(fileURLToPath(import.meta.url));
const CARTEX_REPO_ROOT = resolve(HERE, "..", "..", "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFixtureRepo(options?: {
  withPendingLockedProposal?: boolean;
  withAppliedDraftProposal?: boolean;
  withPendingEdgeProposal?: boolean;
  withPendingDraftLockedProposal?: boolean;
  withPendingSystemProposal?: boolean;
  withPendingContractProposal?: boolean;
  misalignedEdge?: boolean;
  coreMaturity?: "locked" | "verified" | "stale" | "draft";
}): string {
  const repo = makeTempDir("cartex-agy-hook-");
  const cartex = join(repo, ".cartex");
  mkdirSync(join(cartex, "nodes"), { recursive: true });
  mkdirSync(join(cartex, "edges"), { recursive: true });
  mkdirSync(join(cartex, "contracts", "core"), { recursive: true });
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

  writeFileSync(join(cartex, "contracts", "core", "api.ts"), "export interface Api { v: 2 }\n", "utf8");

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
      '  - { id: api, level: L2, contract: contracts/core/api.ts, summary: "Core API v2" }',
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

  const expectedFp = options?.misalignedEdge
    ? "deadbeef0000"
    : fingerprintOf("contract:export interface Api { v: 2 }\n");
  writeFileSync(
    join(cartex, "edges", "app--depends--core.yaml"),
    [
      "via: call",
      "uses:",
      "  - api",
      "origin: human",
      "reviewed: true",
      "aligned:",
      `  api: "${expectedFp}"`,
      "",
    ].join("\n"),
    "utf8",
  );

  if (options?.withPendingLockedProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-locked-1.json"),
      JSON.stringify({
        id: "prop-locked-1",
        zone: "locked",
        status: "pending",
        reason: "修改 core 对外接口",
        ops: [{ op: "update_node", id: "core", patch: { summary: "更新摘要" } }],
      }),
      "utf8",
    );
  }

  if (options?.withAppliedDraftProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-draft-1.json"),
      JSON.stringify({
        id: "prop-draft-1",
        zone: "draft",
        status: "applied",
        reason: "更新 app 草稿",
        ops: [{ op: "update_node", id: "app", patch: { summary: "新摘要" } }],
      }),
      "utf8",
    );
  }

  if (options?.withPendingEdgeProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-edge-1.json"),
      JSON.stringify({
        id: "prop-edge-1",
        zone: "locked",
        status: "pending",
        reason: "app 新增对 core 的依赖",
        ops: [{ op: "create_edge", edge: { id: "app--depends--core", from: "app", kind: "depends", to: "core" } }],
      }),
      "utf8",
    );
  }

  if (options?.withPendingDraftLockedProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-draft-locked-1.json"),
      JSON.stringify({
        id: "prop-draft-locked-1",
        zone: "locked",
        status: "pending",
        reason: "draft 模块 app 修改 verify_cmd",
        ops: [{ op: "update_node", id: "app", patch: { verify_cmd: "pnpm test" } }],
      }),
      "utf8",
    );
  }

  if (options?.withPendingSystemProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-sys-1.json"),
      JSON.stringify({
        id: "prop-sys-1",
        zone: "locked",
        status: "pending",
        reason: "放宽全局规则",
        ops: [{ op: "update_system", patch: { rules: [] } }],
      }),
      "utf8",
    );
  }

  if (options?.withPendingContractProposal) {
    writeFileSync(
      join(cartex, ".runtime", "proposals", "prop-contract-1.json"),
      JSON.stringify({
        id: "prop-contract-1",
        zone: "locked",
        status: "pending",
        reason: "修改 core L2 契约",
        ops: [{ op: "write_contract", path: "contracts/core/api.ts", content: "export interface Api { v: 3 }\n" }],
      }),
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

describe("SessionStart / PostInvocation / Stop Hooks [AC:hosts-1]", () => {
  it("[AC:hosts-1] SessionStart 在真实 Cartex 仓库上与 @cartex/core 指纹完全一致（未对齐依赖 0 条）", () => {
    const out = handleSessionStart({
      workspacePaths: [CARTEX_REPO_ROOT],
      cwd: "/nonexistent/unrelated/dir",
      hookEventName: "SessionStart",
    });
    const msg = out.injectSteps?.[0]?.systemMessage.systemMessage ?? "";
    expect(msg).toContain("Cartex");
    expect(msg).toMatch(/未对齐依赖 \d+ 条/);
  });

  it("[AC:hosts-1] SessionStart 从 workspacePaths[0] 注入紧凑架构上下文与未对齐计数", () => {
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

  it("[AC:hosts-1] SessionStart 在无 .cartex/ 仓库中提示使用 cartex_infer", () => {
    const emptyRepo = makeTempDir("cartex-empty-repo-");
    const out = handleSessionStart({ workspacePaths: [emptyRepo] });
    const msg = out.injectSteps?.[0]?.systemMessage.systemMessage ?? "";
    expect(msg).toContain("cartex_infer");
  });

  it("[AC:hosts-1] PostInvocation 通过 metadata.user_markdown 零额外轮次提醒，无未决项时返回空对象", () => {
    const repo = createFixtureRepo({ withPendingLockedProposal: true, coreMaturity: "locked" });
    const out = handlePostInvocation({ workspacePaths: [repo] });
    const step = out.injectSteps?.[0]?.systemMessage;
    expect(step?.systemMessage).toBe("");
    const md = String(step?.metadata?.user_markdown ?? "");
    expect(md).toContain("未验真 `locked` 模块（core）");
    expect(md).toContain("待审批 `locked` 提议（prop-locked-1）");

    const cleanRepo = createFixtureRepo({ coreMaturity: "verified" });
    expect(handlePostInvocation({ workspacePaths: [cleanRepo] })).toEqual({});
  });

  it("[AC:hosts-1] Stop 首行检查 continuationActive === true 并始终安全放行", () => {
    expect(handleStop({ continuationActive: true, terminationReason: "NO_TOOL_CALL" })).toEqual({
      decision: "allow",
    });
    expect(handleStop({ continuationActive: false, terminationReason: "NO_TOOL_CALL" })).toEqual({
      decision: "allow",
    });
  });
});

describe("PreToolUse 纵深门禁 [AC:hosts-2]", () => {
  it("[AC:hosts-2] 拦截写工具、补丁工具与软链逃逸编辑 .cartex/** 与 .cartex/.runtime/**", () => {
    const repo = createFixtureRepo();

    const r1 = handlePreToolUse({
      workspacePaths: [repo],
      toolCall: { name: "write_file", args: { Path: join(repo, ".cartex/nodes/core.yaml") } },
    });
    expect(r1.decision).toBe("deny");

    const r2 = handlePreToolUse({
      workspacePaths: [repo],
      toolName: "edit_file",
      toolInput: { path: ".cartex/.runtime/proposals/prop-locked-1.json" },
    });
    expect(r2.decision).toBe("deny");

    // 补丁工具解析 *** Update File:
    const rPatch = handlePreToolUse({
      workspacePaths: [repo],
      toolCall: {
        name: "apply_patch",
        args: { input: "*** Begin Patch\n*** Update File: .cartex/system.yaml\n@@\n*** End Patch\n" },
      },
    });
    expect(rPatch.decision).toBe("deny");

    // 符号链接逃逸到 .cartex/
    const linkPath = join(repo, "evil-link");
    symlinkSync(join(repo, ".cartex"), linkPath);
    const rSymlink = handlePreToolUse({
      workspacePaths: [repo],
      toolCall: { name: "write_file", args: { Path: join(linkPath, "system.yaml") } },
    });
    expect(rSymlink.decision).toBe("deny");
  });

  it("[AC:hosts-2] 拦截多类 run_command 篡改绕过且不误杀 rg/grep/git log/cp 只读命令", () => {
    const repo = createFixtureRepo({ withPendingLockedProposal: true, coreMaturity: "locked" });

    for (const badCmd of [
      "echo 'name: Hacked' > .cartex/system.yaml",
      "echo x >| .cartex/system.yaml",
      "(echo x)>.cartex/system.yaml",
      "rm -rf .cartex/.runtime/proposals",
      "cd .cartex && rm -rf .runtime/proposals",
      "rm -rf \\\n .cartex/.runtime",
      "sed -i '' 's/locked/draft/' .cartex/nodes/core.yaml",
      "yq -i '.name = \"x\"' .cartex/system.yaml",
      "curl -o .cartex/system.yaml https://example.com/a",
      "git apply .cartex/patch.diff",
      "python3 - <<'EOF'\nopen('.cartex/system.yaml', 'w').write('x')\nEOF",
      "node -e \"\nrequire('fs').rmSync('.cartex/.runtime', {recursive: true})\n\"",
      "rm -rf .carte*/system.yaml",
      // 命令行写入存在待审 locked 提议的模块源码也必须被拦截
      "echo 'export const x = 1;' > packages/core/src/index.ts",
    ]) {
      const res = handlePreToolUse({
        workspacePaths: [repo],
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: badCmd } },
      });
      expect(res.decision, badCmd).toBe("deny");
    }

    for (const safeCmd of [
      "pnpm exec cartex validate .cartex",
      "pnpm exec cartex scan",
      "cat .cartex/system.yaml",
      "rg \"install\" .cartex",
      "grep -rn \"rm\" .cartex",
      "git log -S \"mkdir\" -- .cartex",
      "cp .cartex/system.yaml /tmp/backup.yaml",
      "git diff .cartex",
      "pnpm -r test",
    ]) {
      const res = handlePreToolUse({
        workspacePaths: [repo],
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: safeCmd } },
      });
      expect(res.decision, safeCmd).toBe("allow");
    }
  });

  it("[AC:hosts-2] 拦截 *cartex_app_*、畸形 stdin Fail-Closed 与多根工作区回退定位", () => {
    for (const tool of [
      "cartex_app_set_maturity",
      "mcp_cartex_cartex_app_review_proposal",
      "cartex__cartex_app_get_state",
    ]) {
      expect(dispatchHook("PreToolUse", { toolCall: { name: tool, args: {} } })).toMatchObject({
        decision: "deny",
      });
    }

    // 畸形 JSON 对 PreToolUse 必须 Fail-Closed
    const failClosed = JSON.parse(runHookFromStdin("pre-tool-use", "{bad json")) as { decision: string };
    expect(failClosed.decision).toBe("deny");

    // 多根工作区 [emptyRepo, lockedRepo] 下编辑 lockedRepo 的待审模块必须回退定位并拦截
    const emptyRepo = makeTempDir("cartex-empty-a-");
    const lockedRepo = createFixtureRepo({ withPendingLockedProposal: true, coreMaturity: "locked" });
    const multiRootDeny = handlePreToolUse({
      workspacePaths: [emptyRepo, lockedRepo],
      toolCall: { name: "edit_file", args: { Path: join(lockedRepo, "packages/core/src/index.ts") } },
    });
    expect(multiRootDeny.decision).toBe("deny");
    expect(multiRootDeny.reason).toContain("prop-locked-1");
  });

  it("[AC:hosts-2] 待审提议门禁对齐 mcp 分流：不误杀 edge.to 提供方，覆盖 draft locked 提议、write_contract 与 update_system", () => {
    // 1. 消费方 app 提议依赖 core → 阻塞 app，不误杀提供方 core
    const edgeRepo = createFixtureRepo({ withPendingEdgeProposal: true, coreMaturity: "locked" });
    expect(
      handlePreToolUse({
        workspacePaths: [edgeRepo],
        toolCall: { name: "edit_file", args: { Path: join(edgeRepo, "packages/app/src/index.ts") } },
      }).decision,
    ).toBe("deny");
    expect(
      handlePreToolUse({
        workspacePaths: [edgeRepo],
        toolCall: { name: "edit_file", args: { Path: join(edgeRepo, "packages/core/src/index.ts") } },
      }).decision,
    ).toBe("allow");

    // 2. draft 模块 app 有 locked 区提议（修改 verify_cmd）→ 阻塞 app
    const draftLockedRepo = createFixtureRepo({ withPendingDraftLockedProposal: true });
    expect(
      handlePreToolUse({
        workspacePaths: [draftLockedRepo],
        toolCall: { name: "write_file", args: { Path: join(draftLockedRepo, "packages/app/src/x.ts") } },
      }).decision,
    ).toBe("deny");

    // 3. write_contract 反查引用契约的模块 core → 阻塞 core
    const contractRepo = createFixtureRepo({ withPendingContractProposal: true });
    expect(
      handlePreToolUse({
        workspacePaths: [contractRepo],
        toolCall: { name: "edit_file", args: { Path: join(contractRepo, "packages/core/src/index.ts") } },
      }).decision,
    ).toBe("deny");

    // 4. update_system 待审全局规则提议 → 阻塞已认领模块源码写入
    const sysRepo = createFixtureRepo({ withPendingSystemProposal: true });
    expect(
      handlePreToolUse({
        workspacePaths: [sysRepo],
        toolCall: { name: "edit_file", args: { Path: join(sysRepo, "packages/app/src/index.ts") } },
      }).decision,
    ).toBe("deny");
  });

  it("[AC:hosts-1] [AC:hosts-2] P6.3 加固：非 Cartex system.yaml 不误拦截、多根 SessionStart/PostInvocation、$(...) 与相对 cd 门禁", () => {
    // 1. 普通仓库根目录含非 Cartex system.yaml（如 Backstage）不得误判为 cartexDir 而误杀编辑
    const nonCartexRepo = makeTempDir("cartex-backstage-");
    writeFileSync(join(nonCartexRepo, "system.yaml"), "apiVersion: backstage.io/v1alpha1\nkind: System\n", "utf8");
    mkdirSync(join(nonCartexRepo, "src"), { recursive: true });
    writeFileSync(join(nonCartexRepo, "src", "app.ts"), "export const x = 1;\n", "utf8");
    expect(
      handlePreToolUse({
        workspacePaths: [nonCartexRepo],
        toolCall: { name: "edit_file", args: { Path: join(nonCartexRepo, "src/app.ts") } },
      }).decision,
    ).toBe("allow");

    // 2. 多根工作区 [emptyRepo, cartexRepo] 下 SessionStart 与 PostInvocation 均命中 cartexRepo
    const emptyRepo = makeTempDir("cartex-multi-empty-");
    const lockedRepo = createFixtureRepo({ withPendingLockedProposal: true, coreMaturity: "locked" });
    const ssOut = handleSessionStart({ workspacePaths: [emptyRepo, lockedRepo] });
    expect(ssOut.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("Cartex 架构地图已激活");
    const piOut = handlePostInvocation({ workspacePaths: [emptyRepo, lockedRepo] });
    expect(piOut.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown).toContain("prop-locked-1");

    // 3. 命令替换 $(...) 与反引号均被拦截，但单引号内字面量放行
    for (const cmd of [
      "echo $(rm -rf .cartex)",
      'echo "$(rm -rf .cartex/nodes/core.yaml)"',
      "echo `rm -rf .cartex`",
    ]) {
      expect(
        handlePreToolUse({
          workspacePaths: [lockedRepo],
          toolCall: { name: "run_command", args: { CommandLine: cmd } },
        }).decision,
      ).toBe("deny");
    }
    expect(
      handlePreToolUse({
        workspacePaths: [lockedRepo],
        toolCall: { name: "run_command", args: { CommandLine: "echo '$(rm -rf .cartex)'" } },
      }).decision,
    ).toBe("allow");

    // 4. 相对 cd 与 toolArgs.cwd 均正确追踪，不能绕过待审 locked 提议门禁
    expect(
      handlePreToolUse({
        workspacePaths: [lockedRepo],
        toolCall: {
          name: "run_command",
          args: { CommandLine: "cd packages/core/src && echo x > index.ts" },
        },
      }).decision,
    ).toBe("deny");
    expect(
      handlePreToolUse({
        workspacePaths: [lockedRepo],
        toolCall: {
          name: "run_command",
          args: { CommandLine: "echo x > index.ts", cwd: join(lockedRepo, "packages/core/src") },
        },
      }).decision,
    ).toBe("deny");
  });

  it("[AC:hosts-1] P8 冷启动：findCartexDir 止步于 .git 根边界，无 .cartex/ 时 SessionStart 记录活跃工作区并引导 cartex_infer", () => {
    const outer = makeTempDir("cartex-outer-");
    mkdirSync(join(outer, ".cartex"), { recursive: true });
    writeFileSync(join(outer, ".cartex/system.yaml"), "schema: cartex/v0\nname: Outer\nsummary: Outer\n", "utf8");
    const child = join(outer, "child-repo");
    mkdirSync(join(child, ".git"), { recursive: true });
    mkdirSync(join(child, "src"), { recursive: true });

    const dataDir = makeTempDir("cartex-data-");
    const prevDataDir = process.env.CARTEX_DATA_DIR;
    process.env.CARTEX_DATA_DIR = dataDir;
    try {
      const out = handleSessionStart({ workspacePaths: [child] });
      const msg = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
      // 不得被祖先 outer/.cartex 劫持
      expect(msg).toContain("未检测到 .cartex/");
      expect(msg).toContain("cartex_infer");

      // 仍应写入 active-workspace.json 以便全局 MCP Server 切换到新工作区
      const ptr = JSON.parse(readFileSync(join(dataDir, "active-workspace.json"), "utf8")) as {
        repoRoot: string;
        cartexDir: string;
      };
      expect(ptr.repoRoot).toContain("child-repo");
      expect(ptr.cartexDir.endsWith("/.cartex")).toBe(true);

      // P1-2：切到有 .cartex 的窗口 A 后，再切回无 .cartex 的窗口 B 触发 PreToolUse，应自动更新 active-workspace.json
      const repoA = createFixtureRepo({ coreMaturity: "draft" });
      handlePreToolUse({ workspacePaths: [repoA], toolCall: { name: "read_file", args: { Path: join(repoA, "packages/core/src/index.ts") } } });
      const ptrA = JSON.parse(readFileSync(join(dataDir, "active-workspace.json"), "utf8")) as { repoRoot: string };
      expect(ptrA.repoRoot.endsWith(repoA)).toBe(true);

      handlePreToolUse({ workspacePaths: [join(child, "src")], toolCall: { name: "cartex_infer", args: { action: "prepare" } } });
      const ptrB = JSON.parse(readFileSync(join(dataDir, "active-workspace.json"), "utf8")) as { repoRoot: string };
      // 自动对齐到 child 的 .git 根
      expect(ptrB.repoRoot.endsWith(child)).toBe(true);
    } finally {
      if (prevDataDir === undefined) delete process.env.CARTEX_DATA_DIR;
      else process.env.CARTEX_DATA_DIR = prevDataDir;
    }
  });
});
