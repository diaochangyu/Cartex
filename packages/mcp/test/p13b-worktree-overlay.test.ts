// P13b 多 Worktree 并发叠加层与冲突雷达测试：
// 覆盖零锁 Git 扫描、-z 重命名解析、same-module 警告/错误、父子 worktree 祖先去重、
// 接口级契约波及、未初始化基线推荐、Hub 沙箱裁剪、单 worktree 短路与 HTTP 只读 Token 鉴权。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IntentStore, type ProjectWorktreeOverlayResult } from "@cartex/core";
import {
  APP_TOOL_NAMES,
  CartexRuntime,
  READONLY_APP_TOOL_NAMES,
  clearWorktreeOverlayCache,
  computeProjectWorktreeOverlay,
  executeAppTool,
  matchGlobPattern,
  parseStatusPorcelainZ,
  parseWorktreeListPorcelain,
  resolveContractRepoRelPaths,
  startWebCanvasServer,
} from "../src/index.ts";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Cartex Test",
      GIT_AUTHOR_EMAIL: "test@cartex.local",
      GIT_COMMITTER_NAME: "Cartex Test",
      GIT_COMMITTER_EMAIL: "test@cartex.local",
    },
  }).trim();
}

function createGitCartexRepo(parentDir: string, name = "demo-repo"): { repoRoot: string; cartexDir: string } {
  const repoRoot = join(parentDir, name);
  const cartexDir = join(repoRoot, ".cartex");
  mkdirSync(join(cartexDir, "nodes"), { recursive: true });
  mkdirSync(join(cartexDir, "edges"), { recursive: true });
  mkdirSync(join(cartexDir, "contracts", "base"), { recursive: true });
  mkdirSync(join(repoRoot, "src", "base"), { recursive: true });
  mkdirSync(join(repoRoot, "src", "svc"), { recursive: true });
  mkdirSync(join(repoRoot, "src", "ops"), { recursive: true });

  writeFileSync(
    join(cartexDir, "system.yaml"),
    `schema: cartex/v0
name: Demo
summary: 多 worktree 并发测试仓库
axes:
  layer:
    values: [foundation, service]
rules: []
principles: []
`,
  );

  writeFileSync(join(cartexDir, "contracts", "base", "api.ts"), "export interface BaseApi { v: 1 }\n");
  writeFileSync(join(cartexDir, "contracts", "base", "admin.ts"), "export interface AdminApi { v: 1 }\n");

  writeFileSync(
    join(cartexDir, "nodes", "base.yaml"),
    `kind: module
name: Base
summary: 基础模块
maturity: locked
origin: human
reviewed: true
axes: { layer: foundation }
paths: ["src/base/**"]
public: ["src/base/index.ts"]
interfaces:
  - { id: api, level: L2, contract: contracts/base/api.ts, summary: "公开 API" }
  - { id: admin, level: L2, contract: contracts/base/admin.ts, summary: "管理 API" }
criteria: []
`,
  );

  writeFileSync(
    join(cartexDir, "nodes", "svc.yaml"),
    `kind: module
name: Service
summary: API 消费模块
maturity: locked
origin: human
reviewed: true
axes: { layer: service }
paths: ["src/svc/**"]
public: ["src/svc/index.ts"]
interfaces: []
criteria: []
`,
  );

  writeFileSync(
    join(cartexDir, "nodes", "ops.yaml"),
    `kind: module
name: Ops
summary: Admin 消费模块
maturity: locked
origin: human
reviewed: true
axes: { layer: service }
paths: ["src/ops/**"]
public: ["src/ops/index.ts"]
interfaces: []
criteria: []
`,
  );

  writeFileSync(join(cartexDir, "edges", "svc--depends--base.yaml"), "via: call\nuses: [api]\norigin: human\nreviewed: true\n");
  writeFileSync(join(cartexDir, "edges", "ops--depends--base.yaml"), "via: call\nuses: [admin]\norigin: human\nreviewed: true\n");

  writeFileSync(join(repoRoot, "src", "base", "index.ts"), "export const BASE = 1;\n");
  writeFileSync(join(repoRoot, "src", "base", "a.ts"), "export const A = 1;\n");
  writeFileSync(join(repoRoot, "src", "base", "b.ts"), "export const B = 2;\n");
  writeFileSync(join(repoRoot, "src", "svc", "index.ts"), "export const SVC = 1;\n");
  writeFileSync(join(repoRoot, "src", "ops", "index.ts"), "export const OPS = 1;\n");

  new IntentStore(cartexDir, repoRoot).align("all-edges", "missing");

  git(repoRoot, ["init", "-b", "main"]);
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-m", "init"]);

  return { repoRoot, cartexDir };
}

afterEach(() => {
  clearWorktreeOverlayCache();
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P13b Worktree Overlay 纯函数解析与匹配", () => {
  it("parseStatusPorcelainZ 严格处理 R/C 双 token 游标，不失步且保留源/目标路径", () => {
    const raw = [
      "M  src/base/a.ts",
      "R  src/base/renamed.ts",
      "src/base/original.ts",
      "C  src/svc/copied.ts",
      "src/svc/source.ts",
      "?? src/ops/new file.ts",
      "",
    ].join("\0");
    const parsed = parseStatusPorcelainZ(raw);
    expect(parsed.dirtyCount).toBe(4);
    expect(parsed.files).toEqual([
      "src/base/a.ts",
      "src/base/renamed.ts",
      "src/base/original.ts",
      "src/svc/copied.ts",
      "src/svc/source.ts",
      "src/ops/new file.ts",
    ]);
  });

  it("parseWorktreeListPorcelain 正确解析 normal / detached / bare / prunable", () => {
    const sha = "a".repeat(40);
    const raw = [
      "worktree /tmp/repo",
      `HEAD ${sha}`,
      "branch refs/heads/main",
      "",
      "worktree /tmp/repo-detached",
      `HEAD ${sha}`,
      "detached",
      "",
      "worktree /tmp/repo-bare",
      "bare",
      "",
      "worktree /tmp/repo-gone",
      `HEAD ${sha}`,
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n");
    const entries = parseWorktreeListPorcelain(raw);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ path: "/tmp/repo", branch: "main", bare: false, prunable: false });
    expect(entries[1]).toMatchObject({ path: "/tmp/repo-detached", branch: "@aaaaaaa", detached: true });
    expect(entries[2]?.bare).toBe(true);
    expect(entries[3]?.prunable).toBe(true);
  });

  it("matchGlobPattern 与 resolveContractRepoRelPaths 准确匹配公开入口与契约路径", () => {
    expect(matchGlobPattern("src/base/index.ts", "src/base/index.ts")).toBe(true);
    expect(matchGlobPattern("src/base/sub/x.ts", "src/base/**")).toBe(true);
    expect(matchGlobPattern("src/svc/index.ts", "src/base/**")).toBe(false);
    expect(matchGlobPattern("src/index.ts", "src/**/index.ts")).toBe(true);
    expect(resolveContractRepoRelPaths("contracts/base/api.ts")).toContain(".cartex/contracts/base/api.ts");
    expect(resolveContractRepoRelPaths("packages/core/src/schema.ts")).toContain("packages/core/src/schema.ts");
  });
});

describe("P13b Worktree Overlay 真实 Git Worktree 集成测试", () => {
  it("支持多 worktree 并发扫描、git mv (-z R/C) 解析、same-module warning 与 error 精确区分 [AC:mcp-2]", async () => {
    const root = makeTempDir("cartex-p13b-multi-");
    const { repoRoot, cartexDir } = createGitCartexRepo(root, "main-repo");
    const wtA = join(root, "wt-a");
    const wtB = join(root, "wt-b");
    git(repoRoot, ["worktree", "add", "-b", "feat/a", wtA]);
    git(repoRoot, ["worktree", "add", "-b", "feat/b", wtB]);

    // 1. wt-a 与 wt-b 修改同一模块 base 的不同文件 -> same-module warning；且 wt-a 执行真实 git mv 测 R/C 状态机
    git(wtA, ["mv", "src/base/a.ts", "src/base/a-renamed.ts"]);
    writeFileSync(join(wtA, "src", "base", "extra.ts"), "export const EXTRA = 1;\n");
    writeFileSync(join(wtB, "src", "base", "b.ts"), "export const B = 222;\n");
    git(wtB, ["add", "src/base/b.ts"]);
    git(wtB, ["commit", "-m", "modify b in wt-b"]);

    const runtime = new CartexRuntime(cartexDir, repoRoot);
    const overlay1 = await computeProjectWorktreeOverlay(runtime, { force: true });

    expect(overlay1.activeRepoRoot).toBe(repoRoot);
    expect(overlay1.baselineRepoRoot).toBe(repoRoot);
    expect(overlay1.baselineInitialized).toBe(true);
    expect(overlay1.worktrees).toHaveLength(3);

    const itemA = overlay1.worktrees.find((w) => w.name === "wt-a");
    const itemB = overlay1.worktrees.find((w) => w.name === "wt-b");
    expect(itemA?.dirtyCount).toBe(2);
    expect(itemA?.changedFiles).toEqual(
      expect.arrayContaining(["src/base/a-renamed.ts", "src/base/a.ts", "src/base/extra.ts"]),
    );
    expect(itemA?.touchedNodes).toEqual(["base"]);
    expect(itemB?.aheadCount).toBe(1);
    expect(itemB?.dirtyCount).toBe(0);
    expect(itemB?.touchedNodes).toEqual(["base"]);

    const sameModWarn = overlay1.conflicts.find((c) => c.kind === "same-module" && c.nodeId === "base");
    expect(sameModWarn).toBeDefined();
    expect(sameModWarn?.severity).toBe("warning");
    expect(sameModWarn?.overlappingFiles).toBeUndefined();

    // 2. wt-a 也修改 src/base/b.ts -> 升级为 exact overlappingFiles error
    writeFileSync(join(wtA, "src", "base", "b.ts"), "export const B = 999;\n");
    const overlay2 = await computeProjectWorktreeOverlay(runtime, { force: true });
    const sameModErr = overlay2.conflicts.find((c) => c.kind === "same-module" && c.nodeId === "base");
    expect(sameModErr).toBeDefined();
    expect(sameModErr?.severity).toBe("error");
    expect(sameModErr?.overlappingFiles).toEqual(["src/base/b.ts"]);
  });

  it("父子 Worktree 祖先提交去重：继承自 wt-a 的提交不误报，wt-child 显式改重叠文件时准确报警 [AC:mcp-2]", async () => {
    const root = makeTempDir("cartex-p13b-parent-child-");
    const { repoRoot, cartexDir } = createGitCartexRepo(root, "main-repo");
    const wtA = join(root, "wt-a");
    const wtChild = join(root, "wt-child");

    git(repoRoot, ["worktree", "add", "-b", "feat/parent", wtA]);
    writeFileSync(join(wtA, "src", "base", "a.ts"), "export const A = 100;\n");
    git(wtA, ["add", "src/base/a.ts"]);
    git(wtA, ["commit", "-m", "parent edits base/a.ts"]);

    // 从 wt-a 的分支派生子 worktree wt-child
    git(repoRoot, ["worktree", "add", "-b", "feat/child", wtChild, "feat/parent"]);

    // 场景 A：wt-child 刚分叉处于相同 HEAD 且无重叠改动 -> 零误报
    const runtime = new CartexRuntime(cartexDir, repoRoot);
    const overlaySameHead = await computeProjectWorktreeOverlay(runtime, { force: true });
    expect(overlaySameHead.conflicts).toEqual([]);

    // 场景 B：wt-child 在另一模块 svc 提交新 commit（仍继承了 wt-a 对 base/a.ts 的提交）-> 零误报
    writeFileSync(join(wtChild, "src", "svc", "index.ts"), "export const SVC = 2;\n");
    git(wtChild, ["add", "src/svc/index.ts"]);
    git(wtChild, ["commit", "-m", "child edits svc only"]);

    const overlayNoOverlap = await computeProjectWorktreeOverlay(runtime, { force: true });
    expect(overlayNoOverlap.conflicts).toEqual([]);

    // 场景 C：wt-child 修改了与 wt-a 重叠的 src/base/a.ts -> 必须准确报 same-module error
    writeFileSync(join(wtChild, "src", "base", "a.ts"), "export const A = 200;\n");
    const overlayOverlap = await computeProjectWorktreeOverlay(runtime, { force: true });
    const conflict = overlayOverlap.conflicts.find((c) => c.kind === "same-module" && c.nodeId === "base");
    expect(conflict).toBeDefined();
    expect(conflict?.severity).toBe("error");
    expect(conflict?.overlappingFiles).toEqual(["src/base/a.ts"]);
  });

  it("契约影响雷达：精确按接口级 impact 仅预警受波及的下游消费方 worktree，不误报无关消费方 [AC:mcp-2]", async () => {
    const root = makeTempDir("cartex-p13b-contract-");
    const { repoRoot, cartexDir } = createGitCartexRepo(root, "main-repo");
    const wtProvider = join(root, "wt-provider");
    const wtSvc = join(root, "wt-svc");
    const wtOps = join(root, "wt-ops");

    git(repoRoot, ["worktree", "add", "-b", "feat/provider", wtProvider]);
    git(repoRoot, ["worktree", "add", "-b", "feat/svc", wtSvc]);
    git(repoRoot, ["worktree", "add", "-b", "feat/ops", wtOps]);

    // wt-provider 仅修改 base#api 的契约文件（不碰 base#admin）
    writeFileSync(join(wtProvider, ".cartex", "contracts", "base", "api.ts"), "export interface BaseApi { v: 2 }\n");
    // wt-svc 修改使用 base#api 的 svc 模块
    writeFileSync(join(wtSvc, "src", "svc", "index.ts"), "export const SVC = 42;\n");
    // wt-ops 修改使用 base#admin 的 ops 模块（与 base#api 无关）
    writeFileSync(join(wtOps, "src", "ops", "index.ts"), "export const OPS = 42;\n");

    const runtime = new CartexRuntime(cartexDir, repoRoot);
    const overlay = await computeProjectWorktreeOverlay(runtime, { force: true });

    const providerItem = overlay.worktrees.find((w) => w.name === "wt-provider");
    expect(providerItem?.touchedContracts).toEqual([
      { nodeId: "base", interfaceIds: ["api"], touchedPublic: false },
    ]);

    const contractConflicts = overlay.conflicts.filter((c) => c.kind === "contract-impact");
    expect(contractConflicts).toHaveLength(1);
    expect(contractConflicts[0]).toMatchObject({
      kind: "contract-impact",
      severity: "warning",
      nodeId: "svc",
      providerNodeId: "base",
      interfaceId: "api",
    });
    expect(contractConflicts.some((c) => c.nodeId === "ops")).toBe(false);
  });

  it("Hub 沙箱裁剪：位于 hubRoots 之外的 worktree 绝不泄露到结果与冲突中 [AC:mcp-2]", async () => {
    const outer = makeTempDir("cartex-p13b-sandbox-");
    const hubDir = join(outer, "hub");
    const outsideDir = join(outer, "outside");
    mkdirSync(hubDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const { repoRoot, cartexDir } = createGitCartexRepo(hubDir, "main-repo");
    const wtInside = join(hubDir, "wt-inside");
    const wtOutside = join(outsideDir, "wt-outside");

    git(repoRoot, ["worktree", "add", "-b", "feat/in", wtInside]);
    git(repoRoot, ["worktree", "add", "-b", "feat/out", wtOutside]);
    writeFileSync(join(wtInside, "src", "base", "a.ts"), "export const A = 10;\n");
    writeFileSync(join(wtOutside, "src", "base", "a.ts"), "export const A = 20;\n");

    const runtime = new CartexRuntime(cartexDir, repoRoot);
    runtime.setHubRoots([hubDir]);

    const overlay = await computeProjectWorktreeOverlay(runtime, { force: true });
    const names = overlay.worktrees.map((w) => w.name);
    expect(names).toContain("main-repo");
    expect(names).toContain("wt-inside");
    expect(names).not.toContain("wt-outside");
    expect(overlay.conflicts).toEqual([]);
  });

  it("单 Worktree 短路与非 Git 仓库优雅降级 [AC:mcp-2]", async () => {
    const root = makeTempDir("cartex-p13b-single-");
    const { repoRoot, cartexDir } = createGitCartexRepo(root, "solo-repo");
    // 写入未提交脏文件：若单 worktree 短路生效，则不会派生 git status，changedFiles 保持空数组
    writeFileSync(join(repoRoot, "src", "base", "a.ts"), "export const A = 999;\n");

    const runtime = new CartexRuntime(cartexDir, repoRoot);
    const soloOverlay = await computeProjectWorktreeOverlay(runtime, { force: true });
    expect(soloOverlay.worktrees).toHaveLength(1);
    expect(soloOverlay.worktrees[0]?.changedFiles).toEqual([]);
    expect(soloOverlay.worktrees[0]?.dirtyCount).toBe(0);
    expect(soloOverlay.conflicts).toEqual([]);

    const nonGitDir = makeTempDir("cartex-p13b-nongit-");
    const nonGitRuntime = new CartexRuntime(join(nonGitDir, ".cartex"), nonGitDir);
    const nonGitOverlay = await computeProjectWorktreeOverlay(nonGitRuntime, { force: true });
    expect(nonGitOverlay.worktrees).toEqual([]);
    expect(nonGitOverlay.conflicts).toEqual([]);
    expect(nonGitOverlay.activeRepoRoot).toBe(nonGitDir);
  });

  it("未初始化 active worktree 保留 changedFiles/dirtyCount 并推荐已初始化主仓作为 baseline [AC:mcp-2]", async () => {
    const root = makeTempDir("cartex-p13b-uninit-");
    const { repoRoot } = createGitCartexRepo(root, "main-repo");
    const wtUninit = join(root, "wt-uninit");
    git(repoRoot, ["worktree", "add", "-b", "feat/uninit", wtUninit]);
    rmSync(join(wtUninit, ".cartex"), { recursive: true, force: true });
    writeFileSync(join(wtUninit, "src", "base", "a.ts"), "export const A = 777;\n");

    const runtime = new CartexRuntime(join(wtUninit, ".cartex"), wtUninit);
    const overlay = await computeProjectWorktreeOverlay(runtime, { force: true });

    expect(overlay.activeRepoRoot).toBe(wtUninit);
    expect(overlay.baselineRepoRoot).not.toBe(wtUninit);
    expect(overlay.baselineInitialized).toBe(true);
    expect(overlay.conflicts).toEqual([]);

    const activeItem = overlay.worktrees.find((w) => w.repoRoot === wtUninit);
    expect(activeItem).toBeDefined();
    expect(activeItem?.initialized).toBe(false);
    expect(activeItem?.dirtyCount).toBeGreaterThan(0);
    expect(activeItem?.changedFiles).toContain("src/base/a.ts");
    expect(activeItem?.touchedNodes).toEqual([]);
    expect(activeItem?.touchedContracts).toEqual([]);
  });

  it("工具注册为 16 个 app-tools，且 HTTP 只读 Token 返回 200 并支持缓存与 force 刷新 [AC:mcp-2]", async () => {
    expect(APP_TOOL_NAMES).toHaveLength(16);
    expect(APP_TOOL_NAMES).toContain("cartex_app_get_worktree_overlay");
    expect(READONLY_APP_TOOL_NAMES.has("cartex_app_get_worktree_overlay")).toBe(true);

    const root = makeTempDir("cartex-p13b-http-");
    const { repoRoot, cartexDir } = createGitCartexRepo(root, "http-repo");
    const wtA = join(root, "wt-a");
    git(repoRoot, ["worktree", "add", "-b", "feat/http", wtA]);
    writeFileSync(join(wtA, "src", "base", "a.ts"), "export const A = 55;\n");

    const runtime = new CartexRuntime(cartexDir, repoRoot);

    // 验证 TTL 缓存命中与 force 刷新
    const r1 = await executeAppTool(runtime, "cartex_app_get_worktree_overlay", {});
    expect(r1.isError).toBeUndefined();
    const s1 = r1.structuredContent as unknown as ProjectWorktreeOverlayResult;
    const r2 = await executeAppTool(runtime, "cartex_app_get_worktree_overlay", {});
    const s2 = r2.structuredContent as unknown as ProjectWorktreeOverlayResult;
    expect(s2.scannedAt).toBe(s1.scannedAt);

    await new Promise((r) => setTimeout(r, 10));
    const r3 = await executeAppTool(runtime, "cartex_app_get_worktree_overlay", { force: true });
    const s3 = r3.structuredContent as unknown as ProjectWorktreeOverlayResult;
    expect(s3.scannedAt).not.toBe(s1.scannedAt);

    // 验证 Web Canvas HTTP 只读 Token 返回 200
    const server = await startWebCanvasServer(runtime);
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      const res = await fetch(`${origin}/api/app/cartex_app_get_worktree_overlay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "X-Cartex-Token": server.readToken,
        },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { structuredContent?: ProjectWorktreeOverlayResult };
      expect(payload.structuredContent?.worktrees).toHaveLength(2);
      expect(payload.structuredContent?.activeRepoRoot).toBe(repoRoot);
    } finally {
      await server.close();
    }
  });
});
