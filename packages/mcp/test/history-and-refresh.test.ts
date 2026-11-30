import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { HistoryListResult, HistorySnapshotResult } from "@cartex/core";
import {
  CartexRuntime,
  createCartexMcpServer,
  listCartexHistory,
  loadCartexSnapshot,
  mergeLayouts,
  readGitHeadSha,
} from "../src/index.ts";
import { createFixtureRepo } from "./helpers.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const REPO_CARTEX = join(REPO_ROOT, ".cartex");

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): void {
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@cartex.dev");
  git(dir, "config", "user.name", "Cartex Test");
}

describe("P9 Layout personal/shared slot merge & anti-dirty-disk", () => {
  it("[AC:mcp-2] saves personal layout to .runtime/ui-state.json, merges slots with layout.json, and supports shared + resetPersonal", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    // 预置共享 layout.json
    writeFileSync(
      join(fixture.cartexDir, "layout.json"),
      JSON.stringify({ nodes: { base: { x: 10, y: 20 }, svc: { x: 100, y: 20 } }, collapsed: [] }, null, 2),
    );

    const { server, runtime } = createCartexMcpServer({
      cartexDir: fixture.cartexDir,
      repoRoot: fixture.repoRoot,
      appToolsMode: "enabled",
    });
    const client = new Client({ name: "layout-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanups.push(() => {
      void client.close();
      void server.close();
    });

    // 默认 personal 写入 .runtime/ui-state.json，不修改 .cartex/layout.json
    const personalRes = await client.callTool({
      name: "cartex_app_save_layout",
      arguments: { layout: { nodes: { base: { x: 99, y: 88 } } } },
    });
    expect(personalRes.isError).toBeFalsy();
    expect(existsSync(join(fixture.cartexDir, ".runtime", "ui-state.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(fixture.cartexDir, "layout.json"), "utf8")).nodes.base).toEqual({ x: 10, y: 20 });

    // 槽位合并：personal 覆盖 base，但共享 layout.json 的 svc 仍保留可见！
    const merged = runtime.readLayout() as { nodes: Record<string, { x: number; y: number }> };
    expect(merged.nodes.base).toEqual({ x: 99, y: 88 });
    expect(merged.nodes.svc).toEqual({ x: 100, y: 20 });
    expect(runtime.hasPersonalLayoutOverride()).toBe(true);

    // 单元测试 mergeLayouts 纯函数对 nodesDown 同理生效
    const slotMerged = mergeLayouts(
      { nodes: { a: { x: 1, y: 1 } }, nodesDown: { b: { x: 2, y: 2 } } },
      { nodes: { c: { x: 3, y: 3 } } },
    ) as { nodes: Record<string, unknown>; nodesDown: Record<string, unknown> };
    expect(slotMerged.nodes).toEqual({ a: { x: 1, y: 1 }, c: { x: 3, y: 3 } });
    expect(slotMerged.nodesDown).toEqual({ b: { x: 2, y: 2 } });

    // resetPersonal 删除 ui-state.json 恢复共享布局
    const resetRes = await client.callTool({
      name: "cartex_app_save_layout",
      arguments: { resetPersonal: true },
    });
    expect(resetRes.isError).toBeFalsy();
    expect(existsSync(join(fixture.cartexDir, ".runtime", "ui-state.json"))).toBe(false);
    expect((runtime.readLayout() as { nodes: Record<string, { x: number; y: number }> }).nodes.base).toEqual({ x: 10, y: 20 });

    // scope: "shared" 写入 layout.json 并清理 ui-state.json
    await client.callTool({ name: "cartex_app_save_layout", arguments: { layout: { nodes: { base: { x: 55, y: 66 } } } } });
    const sharedRes = await client.callTool({
      name: "cartex_app_save_layout",
      arguments: { layout: { nodes: { base: { x: 77, y: 88 } } }, scope: "shared" },
    });
    expect(sharedRes.isError).toBeFalsy();
    expect(existsSync(join(fixture.cartexDir, ".runtime", "ui-state.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(fixture.cartexDir, "layout.json"), "utf8")).nodes.base).toEqual({ x: 77, y: 88 });
  });
});

describe("P9 Git history engine & 4-frame evolution + real repo 24+ commits replay", () => {
  it("[AC:mcp-2] replays 4-frame refactoring evolution, excludes pure layout commits, detects shallow boundary, and caches snapshots", () => {
    const dir = mkdtempSync(join(tmpdir(), "cartex-hist-4frame-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    initGitRepo(dir);

    const cartex = join(dir, ".cartex");
    mkdirSync(join(cartex, "nodes"), { recursive: true });
    mkdirSync(join(cartex, "edges"), { recursive: true });
    mkdirSync(join(cartex, "contracts", "core"), { recursive: true });

    // Frame 1: infer 初稿
    writeFileSync(
      join(cartex, "system.yaml"),
      `schema: cartex/v0\nname: Evo\nsummary: Evolution test\n`,
    );
    writeFileSync(
      join(cartex, "nodes", "core.yaml"),
      `kind: module\nname: Core\nsummary: Core module\nmaturity: draft\norigin: inferred\npaths:\n  - src/core/**\ninterfaces:\n  - id: api\n    level: L2\n    summary: Core API\n    contract: contracts/core/api.ts\n`,
    );
    writeFileSync(join(cartex, "contracts", "core", "api.ts"), "export type V = 1;\n");
    writeFileSync(
      join(cartex, "nodes", "legacy.yaml"),
      `kind: module\nname: Legacy\nsummary: Legacy worker\nmaturity: draft\norigin: inferred\npaths:\n  - src/legacy/**\n`,
    );
    git(dir, "add", ".");
    git(dir, "commit", "-m", "frame 1: initial infer draft");
    const sha1 = git(dir, "rev-parse", "HEAD");

    // 纯 layout.json 提交（应被时间轴排除）
    writeFileSync(join(cartex, "layout.json"), JSON.stringify({ nodes: { core: { x: 10, y: 10 } } }));
    git(dir, "add", ".");
    git(dir, "commit", "-m", "chore: layout only");

    // Frame 2: 拆分纯容器 app-group + 子模块 web
    writeFileSync(
      join(cartex, "nodes", "app-group.yaml"),
      `kind: module\nname: App Group\nsummary: Pure container\nmaturity: draft\norigin: human\n`,
    );
    writeFileSync(
      join(cartex, "nodes", "web.yaml"),
      `kind: module\nname: Web\nsummary: Web app\nparent: app-group\nmaturity: draft\norigin: human\npaths:\n  - src/web/**\n`,
    );
    writeFileSync(
      join(cartex, "edges", "web--depends--core.yaml"),
      `via: call\nuses:\n  - api\norigin: human\n`,
    );
    git(dir, "add", ".");
    git(dir, "commit", "-m", "frame 2: add pure container and web");
    const sha2 = git(dir, "rev-parse", "HEAD");

    // Frame 3: 升级 core 为 locked + 改契约文件 + 加规则
    writeFileSync(
      join(cartex, "system.yaml"),
      `schema: cartex/v0\nname: Evo\nsummary: Evolution test\nrules:\n  - id: no-core-to-web\n    forbid:\n      from: core\n      to: web\n`,
    );
    writeFileSync(
      join(cartex, "nodes", "core.yaml"),
      `kind: module\nname: Core\nsummary: Core module\nmaturity: locked\norigin: inferred\nreviewed: true\npaths:\n  - src/core/**\ninterfaces:\n  - id: api\n    level: L2\n    summary: Core API\n    contract: contracts/core/api.ts\n`,
    );
    writeFileSync(join(cartex, "contracts", "core", "api.ts"), "export type V = 2;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "frame 3: lock core and bump contract");
    const sha3 = git(dir, "rev-parse", "HEAD");

    // Frame 4: 删除 legacy 模块
    rmSync(join(cartex, "nodes", "legacy.yaml"));
    git(dir, "add", ".");
    git(dir, "commit", "-m", "frame 4: remove legacy module");
    const sha4 = git(dir, "rev-parse", "HEAD");

    // 列出历史：4 帧（纯 layout.json 提交已被排除）
    const list = listCartexHistory(dir, cartex, 50);
    expect(list.commits.map((c) => c.sha)).toEqual([sha4, sha3, sha2, sha1]);
    expect(list.headSha).toBe(sha4);

    // 验证 limit+1 窗口前驱 oldestPrevSha
    const limited = listCartexHistory(dir, cartex, 2);
    expect(limited.commits.map((c) => c.sha)).toEqual([sha4, sha3]);
    expect(limited.oldestPrevSha).toBe(sha2);

    // 逐帧快照与 Diff 校验
    const runtime = new CartexRuntime(cartex, dir);
    const snap1 = loadCartexSnapshot(dir, cartex, sha1, null, runtime.historyCache);
    expect(snap1.ok).toBe(true);
    if (snap1.ok) {
      expect(snap1.diff?.summary.addedNodes).toBe(2);
      expect(snap1.needsAutoLayout).toBe(true);
      expect(snap1.state.reality).toBeUndefined();
    }

    const snap2 = loadCartexSnapshot(dir, cartex, sha2, sha1, runtime.historyCache);
    expect(snap2.ok).toBe(true);
    if (snap2.ok) {
      expect(snap2.diff?.summary.addedNodes).toBe(2);
      expect(snap2.diff?.summary.addedEdges).toBe(1);
    }

    const snap3 = loadCartexSnapshot(dir, cartex, sha3, sha2, runtime.historyCache);
    expect(snap3.ok).toBe(true);
    if (snap3.ok) {
      expect(snap3.diff?.rulesChanged).toBe(true);
      const coreDiff = snap3.diff?.nodes.find((n) => n.id === "core");
      expect(coreDiff?.previousMaturity).toBe("draft");
      expect(coreDiff?.nextMaturity).toBe("locked");
      expect(coreDiff?.changedFields).toContain("contract");
    }

    const snap4 = loadCartexSnapshot(dir, cartex, sha4, sha3, runtime.historyCache);
    expect(snap4.ok).toBe(true);
    if (snap4.ok) {
      expect(snap4.diff?.summary.removedNodes).toBe(1);
      expect(snap4.diff?.nodes.find((n) => n.id === "legacy")?.kind).toBe("removed");
    }

    // 缓存命中与 retarget 清空
    expect(runtime.historyCache.size).toBe(4);
    const otherDir = mkdtempSync(join(tmpdir(), "cartex-other-"));
    cleanups.push(() => rmSync(otherDir, { recursive: true, force: true }));
    runtime.retarget(join(otherDir, ".cartex"), otherDir);
    expect(runtime.historyCache.size).toBe(0);

    // 浅克隆边界检测：最老边界帧有被裁剪的父提交，严禁伪造全量 +added diff（diff 必须为 undefined）
    const shallowDir = mkdtempSync(join(tmpdir(), "cartex-shallow-"));
    cleanups.push(() => rmSync(shallowDir, { recursive: true, force: true }));
    git(shallowDir, "clone", "--depth=2", `file://${dir}`, ".");
    const shallowCartex = join(shallowDir, ".cartex");
    const shallowList = listCartexHistory(shallowDir, shallowCartex, 50);
    expect(shallowList.shallowBoundary).toBe(true);
    expect(shallowList.commits.length).toBeLessThanOrEqual(2);
    const oldestShallow = shallowList.commits[shallowList.commits.length - 1]!;
    const boundarySnap = loadCartexSnapshot(shallowDir, shallowCartex, oldestShallow.sha, null);
    expect(boundarySnap.ok).toBe(true);
    if (boundarySnap.ok) {
      expect(boundarySnap.diff).toBeUndefined();
    }
  });

  it("[AC:mcp-2] replays ALL real .cartex/ commits in this repository with zero parse errors", () => {
    const history: HistoryListResult = listCartexHistory(REPO_ROOT, REPO_CARTEX, 100);
    expect(history.commits.length).toBeGreaterThanOrEqual(24);
    expect(history.headSha).toMatch(/^[0-9a-f]{40}$/);

    // 从最早提交到最新提交逐帧解析验证
    const chronological = [...history.commits].reverse();
    let prevSha: string | null = null;
    for (const commit of chronological) {
      const snap: HistorySnapshotResult = loadCartexSnapshot(REPO_ROOT, REPO_CARTEX, commit.sha, prevSha);
      expect(snap.ok, `commit ${commit.shortSha} (${commit.subject}) should parse cleanly`).toBe(true);
      if (snap.ok) {
        const parseErrors = snap.state.issues.filter((i) => i.code === "parse" || i.code === "schema");
        expect(parseErrors, `commit ${commit.shortSha} had parse/schema errors`).toEqual([]);
        expect(snap.state.nodes.length).toBeGreaterThan(0);
      }
      prevSha = commit.sha;
    }
  });
});

describe("P9 Auto-refresh: readGitHeadSha, active-workspace mtime override, and source auto-rescan", () => {
  it("[AC:mcp-2] reads HEAD SHA via pure FS including packed-refs and worktrees, and allows newer active-workspace.json to override roots", () => {
    const dir = mkdtempSync(join(tmpdir(), "cartex-head-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    initGitRepo(dir);
    writeFileSync(join(dir, "a.txt"), "hello\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "init");
    const head = git(dir, "rev-parse", "HEAD");
    expect(readGitHeadSha(dir)).toBe(head);

    // 打包 refs 为 packed-refs 并删除松散 ref 文件，验证纯 FS 仍能精确读出
    git(dir, "pack-refs", "--all");
    expect(readGitHeadSha(dir)).toBe(head);

    // active-workspace.json mtime 新于 roots 同步时间时允许切仓
    const f1 = createFixtureRepo();
    const f2 = createFixtureRepo();
    cleanups.push(f1.cleanup, f2.cleanup);
    const wsFile = join(dir, "active-workspace.json");
    const runtime = new CartexRuntime(f1.cartexDir, f1.repoRoot, undefined, wsFile);
    runtime.markRootsActive();

    writeFileSync(wsFile, JSON.stringify({ cartexDir: f2.cartexDir, repoRoot: f2.repoRoot }));
    const future = new Date(Date.now() + 5000);
    utimesSync(wsFile, future, future);

    expect(runtime.syncActiveWorkspace()).toBe(true);
    expect(runtime.cartexDir).toBe(resolve(f2.cartexDir));
  });

  it("[AC:mcp-2] auto-rescans small repo after debounce and flags realityStale on large repo until refresh tool runs", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    const { server, runtime } = createCartexMcpServer({
      cartexDir: fixture.cartexDir,
      repoRoot: fixture.repoRoot,
      appToolsMode: "enabled",
    });
    const client = new Client({ name: "refresh-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanups.push(() => {
      void client.close();
      void server.close();
    });

    // 1. 小仓自动防抖重扫（调短间隔与防抖窗口加速测试）
    runtime.configureAutoRescan({ sampleIntervalMs: 10, debounceMs: 50, maxAutoScanFiles: 500, maxAutoScanMs: 500 });
    await client.callTool({ name: "cartex_app_get_state", arguments: {} }); // 建立初始源码基线
    expect(existsSync(runtime.realityPath)).toBe(false);

    await new Promise((r) => setTimeout(r, 25));
    writeFileSync(join(fixture.repoRoot, "src", "app", "extra.ts"), "export const extra = 1;\n");
    await client.callTool({ name: "cartex_app_get_state", arguments: {} }); // 采样发现源码变更
    await new Promise((r) => setTimeout(r, 120)); // 等待防抖自动重扫完成
    expect(existsSync(runtime.realityPath)).toBe(true);
    expect(runtime.realityStale).toBe(false);

    // 2. 大仓阈值：设 maxAutoScanFiles = 1 → 源码变更后置 realityStale: true，点击刷新工具后清除
    runtime.configureAutoRescan({ sampleIntervalMs: 10, debounceMs: 50, maxAutoScanFiles: 1, maxAutoScanMs: 500 });
    await new Promise((r) => setTimeout(r, 25));
    writeFileSync(join(fixture.repoRoot, "src", "app", "extra2.ts"), "export const extra2 = 2;\n");
    const staleState = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
    expect((staleState.structuredContent as { state: { realityStale?: boolean } }).state.realityStale).toBe(true);

    const refreshRes = await client.callTool({ name: "cartex_app_refresh_reality", arguments: {} });
    expect(refreshRes.isError).toBeFalsy();
    expect(runtime.realityStale).toBe(false);
  });
});
