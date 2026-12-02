// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState, UpdateCheckResult, UpgradeResult, WorkspaceOption } from "@cartex/core";
import { CartexCanvasApp } from "../src/App.tsx";
import type { HostBridge } from "../src/bridge/types.ts";
import { formatWorkspaceCapsuleLabel, groupAndFilterWorkspaces } from "../src/components/WorkspacePicker.tsx";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makeBaseState(overrides: Partial<CanvasState> = {}): CanvasState {
  return {
    version: 1,
    cartexVersion: "0.1.5",
    repoRoot: "/home/orcaadmin/orca/workspaces/planar-mosaic/feat-align",
    uninitialized: false,
    system: {
      schema: "cartex/v0",
      name: "Planar Mosaic",
      summary: "Demo",
      docs: [],
      axes: {},
      rules: [],
      principles: [],
    },
    nodes: [
      {
        id: "core",
        kind: "module",
        name: "Core",
        summary: "Core module",
        maturity: "verified",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: ["src/**"],
        public: ["src/index.ts"],
        docs: [],
        interfaces: [],
        criteria: [],
      },
    ],
    edges: [],
    milestones: [],
    notes: [],
    alignment: {
      edges: [],
      misaligned: [],
      shouldBeStale: [],
      misalignedDraft: [],
      staleResolved: [],
      unrecorded: [],
    },
    coverage: {},
    proposals: [],
    layout: { nodes: { core: { x: 20, y: 20 } } },
    issues: [],
    ...overrides,
  };
}

function makeBridge(state: CanvasState, extra: Partial<HostBridge> = {}): HostBridge {
  return {
    mode: "web",
    readOnly: false,
    connect: vi.fn(async () => {}),
    getCapabilities: () => ({ message: true, updateModelContext: true }),
    getState: vi.fn(async () => ({ changed: true as const, version: state.version, state })),
    switchWorkspace: vi.fn(async () => ({ changed: true as const, version: state.version + 1, state })),
    setWorkspacePinned: vi.fn(async () => ({ changed: true as const, version: state.version + 1, state })),
    refreshWorkspaces: vi.fn(async () => ({ changed: true as const, version: state.version + 1, state })),
    reviewProposal: vi.fn(async () => ({
      proposal: {} as never,
      stalePropagated: [],
      message: "ok",
    })),
    setMaturity: vi.fn(async () => ({
      nodeId: "core",
      previousMaturity: "draft" as const,
      nextMaturity: "locked" as const,
      alignedEdges: [],
      stalePropagated: [],
      warnings: [],
    })),
    confirmCriterion: vi.fn(async () => ({ nodeId: "core", criterionId: "c1", confirmed: true })),
    updateNote: vi.fn(async () => ({ note: {} as never })),
    saveLayout: vi.fn(async () => ({
      version: state.version + 1,
      layout: state.layout,
      scope: "personal" as const,
      hasPersonalLayoutOverride: true,
    })),
    markReviewed: vi.fn(async () => ({ entityKind: "node" as const, id: "core", reviewed: true })),
    updateModelContext: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    openFile: vi.fn(async () => {}),
    onFocus: () => () => {},
    onStatePush: () => () => {},
    ...extra,
  };
}

describe("P13a Hub 分组搜索与底栏消歧 [AC:canvas-4]", () => {
  it("按 group 分组并支持按分支/项目名搜索，胶囊显示 <group>/<name> 消歧 [AC:canvas-4]", () => {
    const workspaces: WorkspaceOption[] = [
      { repoRoot: "/w/proj-a/main", name: "main", group: "proj-a", isMainRepo: true, branch: "main", initialized: true, active: true },
      { repoRoot: "/w/proj-a/feat-1", name: "feat-1", group: "proj-a", branch: "feat/one", initialized: false, active: false },
      { repoRoot: "/w/proj-b/main", name: "main", group: "proj-b", branch: "main", initialized: false, active: false },
      { repoRoot: "/p/standalone", name: "standalone", branch: "dev", initialized: false, active: false },
    ];
    expect(formatWorkspaceCapsuleLabel(workspaces[0], "main")).toBe("proj-a/main");
    expect(formatWorkspaceCapsuleLabel(workspaces[3], "standalone")).toBe("standalone");

    const allGroups = groupAndFilterWorkspaces(workspaces, "");
    expect(allGroups.map((g) => g.label)).toEqual(["proj-a", "proj-b", "主仓库"]);

    const filtered = groupAndFilterWorkspaces(workspaces, "feat/one");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.items.map((i) => i.name)).toEqual(["feat-1"]);
  });

  it("工作区超过 6 个时在弹层显示置顶搜索框并过滤列表 [AC:canvas-4]", async () => {
    const workspaces: WorkspaceOption[] = Array.from({ length: 8 }, (_, i) => ({
      repoRoot: `/home/orcaadmin/orca/workspaces/proj-${i < 4 ? "alpha" : "beta"}/wt-${i}`,
      name: `wt-${i}`,
      group: i < 4 ? "proj-alpha" : "proj-beta",
      branch: `branch-${i}`,
      initialized: i === 0,
      active: i === 0,
    }));
    const state = makeBaseState({
      repoRoot: workspaces[0]!.repoRoot,
      availableWorkspaces: workspaces,
    });
    const bridge = makeBridge(state);

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={60_000} />);
    const capsule = await screen.findByRole("button", { name: "切换或锁定工作区" });
    expect(capsule.textContent).toContain("proj-alpha/wt-0");
    expect(capsule.textContent).toContain("(8)");

    fireEvent.click(capsule);
    const searchInput = await screen.findByRole("searchbox", { name: "搜索项目或 worktree" });
    fireEvent.change(searchInput, { target: { value: "branch-7" } });
    expect(screen.getByText("wt-7")).toBeTruthy();
    expect(screen.queryByText("wt-1")).toBeNull();
  });
});

describe("P13a 版本自检与一键升级交互（含 403 立即停止重连）[AC:canvas-4]", () => {
  it("发现新版时显示 ↑ 胶囊并支持 npm-global 一键升级；重连遇 403 立即停止并提示 [AC:canvas-4]", async () => {
    const updateInfo: UpdateCheckResult = {
      currentVersion: "0.1.5",
      latestVersion: "0.1.6",
      updateAvailable: true,
      releaseUrl: "https://github.com/diaochangyu/Cartex/releases/tag/v0.1.6",
      releaseNotes: "P13a test release",
      checkedAt: new Date().toISOString(),
      environment: {
        mode: "npm-global",
        entryPath: "/home/orcaadmin/.local/bin/cartex",
        realEntryPath: "/home/orcaadmin/.local/lib/node_modules/cartex/bin/cartex.mjs",
        npmPrefix: "/home/orcaadmin/.local",
        writable: true,
        systemdUnit: "cartex-hub.service",
        canAutoUpgrade: true,
        canAutoRestart: true,
      },
    };
    const upgradeResult: UpgradeResult = {
      ok: true,
      previousVersion: "0.1.5",
      targetVersion: "0.1.6",
      willRestart: true,
      message: "正在重启切换到 v0.1.6…",
      environment: updateInfo.environment,
    };

    const state = makeBaseState();
    let getStateCalls = 0;
    const bridge = makeBridge(state, {
      getState: vi.fn(async () => {
        getStateCalls++;
        if (getStateCalls === 1) {
          return { changed: true as const, version: 1, state };
        }
        const err = new Error("Invalid X-Cartex-Token") as Error & { status?: number };
        err.status = 403;
        throw err;
      }),
      checkUpdate: vi.fn(async () => updateInfo),
      upgrade: vi.fn(async () => upgradeResult),
    });

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={60_000} />);
    const verBtn = await screen.findByRole("button", { name: "发现 Cartex 新版本 v0.1.6" });
    expect(verBtn.textContent).toContain("↑ v0.1.6");

    fireEvent.click(verBtn);
    const upgBtn = await screen.findByRole("button", { name: "🚀 一键升级到 v0.1.6" });
    fireEvent.click(upgBtn);

    await waitFor(() => {
      expect(bridge.upgrade).toHaveBeenCalledWith("0.1.6");
    });

    // 重连轮询遇到 403 后立即停止并提示更换新链接
    await waitFor(
      () => {
        expect(screen.getByText("会话令牌已变更，请使用新链接打开。")).toBeTruthy();
      },
      { timeout: 4000 },
    );
  });

  it("非 npm-global（agy-plugin）隐藏一键升级按钮，改为显示诊断信息与复制命令 [AC:canvas-4]", async () => {
    const updateInfo: UpdateCheckResult = {
      currentVersion: "0.1.5",
      latestVersion: "0.1.6",
      updateAvailable: true,
      checkedAt: new Date().toISOString(),
      environment: {
        mode: "agy-plugin",
        entryPath: "/Users/me/.gemini/config/plugins/cartex/bin/server.mjs",
        realEntryPath: "/Users/me/.gemini/config/plugins/cartex/bin/server.mjs",
        writable: false,
        canAutoUpgrade: false,
        canAutoRestart: false,
        reason: "当前以 Antigravity 插件形态运行",
        manualCommand: "curl -fsSL https://example.com/plugin.tar.gz",
      },
    };
    const state = makeBaseState();
    const bridge = makeBridge(state, {
      checkUpdate: vi.fn(async () => updateInfo),
      upgrade: vi.fn(async () => ({
        ok: false,
        previousVersion: "0.1.5",
        willRestart: false,
        message: "unsupported",
        environment: updateInfo.environment,
      })),
    });

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={60_000} />);
    const verBtn = await screen.findByRole("button", { name: "发现 Cartex 新版本 v0.1.6" });
    await act(async () => {
      fireEvent.click(verBtn);
    });
    expect(screen.queryByRole("button", { name: /一键升级/ })).toBeNull();
    expect(screen.getByText(/部署体检：Antigravity 插件/)).toBeTruthy();
    expect(screen.getByText("curl -fsSL https://example.com/plugin.tar.gz")).toBeTruthy();

    // Esc 键可关闭版本升级浮层
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Cartex 版本与更新" })).toBeNull();
  });
});
