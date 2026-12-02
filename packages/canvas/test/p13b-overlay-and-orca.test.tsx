// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState, ProjectWorktreeOverlayResult } from "@cartex/core";
import { CartexCanvasApp } from "../src/App.tsx";
import {
  OrcaBridgeError,
  OrcaHostBridge,
  isOrcaPanelEnvironment,
  type HostBridge,
  type OrcaAgentStatusChangedEvent,
  type OrcaHostContext,
  type OrcaWindowApi,
} from "../src/bridge/index.ts";
import { OrcaRemoteHubModal } from "../src/components/OrcaRemoteHubModal.tsx";
import { WorktreeOverlayBar } from "../src/components/WorktreeOverlayBar.tsx";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as Window & { orca?: OrcaWindowApi }).orca;
  delete document.documentElement.dataset.theme;
});

function makeSampleOverlay(overrides: Partial<ProjectWorktreeOverlayResult> = {}): ProjectWorktreeOverlayResult {
  return {
    projectKey: "cartex",
    projectName: "Cartex",
    baselineRepoRoot: "/repo/cartex/main",
    baselineBranch: "main",
    baselineInitialized: true,
    activeRepoRoot: "/repo/cartex/main",
    worktrees: [
      {
        repoRoot: "/repo/cartex/main",
        name: "main",
        branch: "main",
        isMainRepo: true,
        initialized: true,
        changedFiles: ["packages/core/src/index.ts"],
        touchedNodes: ["core"],
        touchedContracts: [{ nodeId: "core", interfaceIds: ["schema"], touchedPublic: true }],
        dirtyCount: 1,
        aheadCount: 2,
      },
      {
        repoRoot: "/repo/cartex/feat-orca",
        name: "feat-orca",
        branch: "feat/orca",
        initialized: true,
        changedFiles: ["packages/core/src/index.ts", "packages/canvas/src/App.tsx"],
        touchedNodes: ["core", "canvas"],
        touchedContracts: [],
        dirtyCount: 3,
        aheadCount: 1,
        agentState: "working",
        agentName: "Claude",
      },
    ],
    conflicts: [
      {
        kind: "same-module",
        severity: "error",
        nodeId: "core",
        worktrees: ["/repo/cartex/main", "/repo/cartex/feat-orca"],
        overlappingFiles: ["packages/core/src/index.ts"],
        message: "main 与 feat/orca 同时修改了 core 模块的 packages/core/src/index.ts",
      },
      {
        kind: "contract-impact",
        severity: "warning",
        nodeId: "canvas",
        providerNodeId: "core",
        interfaceId: "schema",
        worktrees: ["/repo/cartex/main", "/repo/cartex/feat-orca"],
        message: "core#schema 契约变更可能波及下游 canvas",
      },
    ],
    scannedAt: "2026-12-02T03:00:00.000Z",
    ...overrides,
  };
}

function makeBaseState(overrides: Partial<CanvasState> = {}): CanvasState {
  return {
    version: 1,
    cartexVersion: "0.1.6",
    repoRoot: "/repo/cartex/main",
    uninitialized: false,
    system: {
      schema: "cartex/v0",
      name: "Cartex",
      summary: "Architecture Map",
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
        paths: ["packages/core/src/**"],
        public: ["packages/core/src/index.ts"],
        docs: [],
        interfaces: [{ id: "schema", level: "L2", summary: "Schema types" }],
        criteria: [],
      },
      {
        id: "canvas",
        kind: "module",
        name: "Canvas",
        summary: "Canvas UI",
        maturity: "locked",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: ["packages/canvas/src/**"],
        public: ["packages/canvas/src/index.ts"],
        docs: [],
        interfaces: [],
        criteria: [],
      },
    ],
    edges: [
      {
        id: "canvas--depends--core",
        kind: "depends",
        from: "canvas",
        to: "core",
        via: "call",
        uses: ["schema"],
        origin: "human",
        reviewed: true,
      },
    ],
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
    layout: {
      nodes: {
        core: { x: 20, y: 20 },
        canvas: { x: 260, y: 20 },
      },
    },
    issues: [],
    ...overrides,
  };
}

function makeTestBridge(state: CanvasState, extra: Partial<HostBridge> = {}): HostBridge {
  return {
    mode: "web",
    kind: "web",
    readOnly: false,
    connect: vi.fn(async () => {}),
    getCapabilities: () => ({ message: true, updateModelContext: true }),
    getState: vi.fn(async () => ({ changed: true as const, version: state.version, state })),
    switchWorkspace: vi.fn(async (repoRoot: string) => ({
      changed: true as const,
      version: state.version + 1,
      state: { ...state, repoRoot, uninitialized: false },
    })),
    setWorkspacePinned: vi.fn(async () => ({ changed: true as const, version: state.version + 1, state })),
    refreshWorkspaces: vi.fn(async () => ({ changed: true as const, version: state.version + 1, state })),
    getWorktreeOverlay: vi.fn(async () => makeSampleOverlay()),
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

describe("P13b OrcaHostBridge RPC、错误码与事件订阅 [AC:canvas-3]", () => {
  it("检测环境、转发 cartex.tool / openFile / sendToAgent / configureRemoteHub 并映射 OrcaBridgeError [AC:canvas-3]", async () => {
    expect(isOrcaPanelEnvironment()).toBe(false);

    const pluginHandlers = new Map<string, (payload: unknown) => void>();
    const themeHandlers: Array<(payload: { colorScheme: "light" | "dark" }) => void> = [];
    const disposeSpy = vi.fn();
    const openExternalSpy = vi.fn(async () => ({ opened: true }));

    const requestSpy = vi.fn(async (name: string, input?: unknown) => {
      if (name === "cartex.context") {
        const ctx: OrcaHostContext = {
          workspaceId: "ws-1",
          workspaceName: "main",
          workspacePath: "/repo/cartex/main",
          branch: "main",
          hostId: "ssh-dev",
          isRemote: true,
          hubConfigured: true,
          localCliFound: true,
          workspacePinned: false,
          agentStates: {},
        };
        return ctx;
      }
      if (name === "cartex.tool") {
        const payload = input as { tool: string; args?: Record<string, unknown> };
        if (payload.tool === "cartex_app_get_worktree_overlay") {
          return { ok: true, data: makeSampleOverlay() };
        }
        if (payload.tool === "cartex_app_get_state") {
          return {
            ok: false,
            error: "远程主机 ssh-dev 尚未配置 Cartex Hub",
            code: "remote_hub_unconfigured",
            hostId: "ssh-dev",
            workspacePath: "/repo/cartex/main",
          };
        }
      }
      if (name === "cartex.openFile") return { ok: true };
      if (name === "cartex.sendToAgent") return { ok: true, method: "terminal" };
      if (name === "cartex.configureRemoteHub") return { ok: true, hubUrl: "https://hub.example.com" };
      if (name === "cartex.testRemoteHub") return { ok: true, version: "0.1.6" };
      if (name === "cartex.focusWorkspace") return { ok: true, switched: true };
      return { ok: true };
    });

    (window as Window & { orca?: OrcaWindowApi }).orca = {
      plugin: {
        request: requestSpy,
        on: (event, handler) => {
          pluginHandlers.set(event, handler);
          return { dispose: disposeSpy };
        },
      },
      on: (_event, handler) => {
        themeHandlers.push(handler);
        return { dispose: disposeSpy };
      },
      shell: { openExternal: openExternalSpy },
    };

    expect(isOrcaPanelEnvironment()).toBe(true);

    const bridge = new OrcaHostBridge();
    const ctxCb = vi.fn();
    const agentCb = vi.fn();
    const invCb = vi.fn();
    const themeCb = vi.fn();
    const noticeCb = vi.fn();

    bridge.onOrcaContextChange(ctxCb);
    bridge.onOrcaAgentStatus(agentCb);
    bridge.onOverlayInvalidated(invCb);
    bridge.onThemeChange(themeCb);
    bridge.onNotice(noticeCb);

    await bridge.connect();
    expect(ctxCb).toHaveBeenCalledTimes(1);

    // 1. cartex.tool 成功转发
    const overlay = await bridge.getWorktreeOverlay(true);
    expect(overlay.worktrees).toHaveLength(2);
    expect(requestSpy).toHaveBeenCalledWith(
      "cartex.tool",
      { tool: "cartex_app_get_worktree_overlay", args: { force: true } },
      undefined,
    );

    // 2. cartex.tool 错误码映射为 OrcaBridgeError
    await expect(bridge.getState()).rejects.toMatchObject({
      name: "OrcaBridgeError",
      code: "remote_hub_unconfigured",
      hostId: "ssh-dev",
      workspacePath: "/repo/cartex/main",
    });

    // 3. openFile（剥离 file:// 前缀）与 openLink（外部 URL）
    await bridge.openFile("file:///repo/cartex/main/packages/core/src/index.ts");
    expect(requestSpy).toHaveBeenCalledWith("cartex.openFile", {
      filePath: "/repo/cartex/main/packages/core/src/index.ts",
      workspacePath: "/repo/cartex/main",
    });
    await bridge.openLink("https://cartex.dev/docs");
    expect(openExternalSpy).toHaveBeenCalledWith("https://cartex.dev/docs");

    // 4. sendMessage -> cartex.sendToAgent
    await bridge.sendMessage("请检查 core 契约", "current");
    expect(requestSpy).toHaveBeenCalledWith("cartex.sendToAgent", {
      prompt: "请检查 core 契约",
      target: "current",
      workspacePath: "/repo/cartex/main",
    });
    expect(noticeCb).toHaveBeenCalledWith(expect.stringContaining("Orca Agent"));

    // 5. configureRemoteHub / testRemoteHub / focusWorkspace
    const cfgRes = await bridge.configureRemoteHub({
      hostId: "ssh-dev",
      hubUrl: "https://hub.example.com",
      token: "secret",
    });
    expect(cfgRes.ok).toBe(true);
    expect(requestSpy).toHaveBeenCalledWith("cartex.configureRemoteHub", {
      hostId: "ssh-dev",
      hubUrl: "https://hub.example.com",
      token: "secret",
    });

    const testRes = await bridge.testRemoteHub({ hostId: "ssh-dev", hubUrl: "https://hub.example.com" });
    expect(testRes.version).toBe("0.1.6");

    const focusRes = await bridge.focusWorkspace("/repo/cartex/feat-orca");
    expect(focusRes.switched).toBe(true);

    // 6. 主题同步与 Worker 推送事件
    themeHandlers[0]?.({ colorScheme: "light" });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(themeCb).toHaveBeenCalledWith("light");

    pluginHandlers.get("cartex.agentStatusChanged")?.({
      agentStates: { "/repo/cartex/feat-orca": { state: "working", agentName: "Codex" } },
    });
    expect(agentCb).toHaveBeenCalledTimes(1);

    pluginHandlers.get("cartex.overlayInvalidated")?.({ reason: "agent.done" });
    expect(invCb).toHaveBeenCalledWith({ reason: "agent.done" });

    // 7. disconnect 清理全部 disposable
    bridge.disconnect();
    expect(disposeSpy).toHaveBeenCalledTimes(4);
  });
});

describe("P13b WorktreeOverlayBar 单行并发全貌栏 [AC:canvas-4]", () => {
  it("Worktree 少于 2 个或处于历史模式时完全隐藏 [AC:canvas-4]", () => {
    const single = makeSampleOverlay({ worktrees: [makeSampleOverlay().worktrees[0]!] });
    const { container: c1 } = render(
      <WorktreeOverlayBar
        overlay={single}
        selectedWorktrees={new Set()}
        conflictFilterActive={false}
        onToggleWorktree={() => {}}
        onClearSelection={() => {}}
        onToggleConflictFilter={() => {}}
        onRefresh={() => {}}
      />,
    );
    expect(c1.firstChild).toBeNull();

    const { container: c2 } = render(
      <WorktreeOverlayBar
        overlay={makeSampleOverlay()}
        isHistoryMode
        selectedWorktrees={new Set()}
        conflictFilterActive={false}
        onToggleWorktree={() => {}}
        onClearSelection={() => {}}
        onToggleConflictFilter={() => {}}
        onRefresh={() => {}}
      />,
    );
    expect(c2.firstChild).toBeNull();
  });

  it(">=2 worktrees 时渲染全貌胶囊、冲突筛选、Worktree 芯片、切至主干基线与钻取按钮 [AC:canvas-4]", () => {
    const overlay = makeSampleOverlay({ activeRepoRoot: "/repo/cartex/feat-orca" });
    const onToggleWorktree = vi.fn();
    const onToggleConflictFilter = vi.fn();
    const onSwitchToBaseline = vi.fn();
    const onDrillIntoWorktree = vi.fn();
    const onRefresh = vi.fn();

    render(
      <WorktreeOverlayBar
        overlay={overlay}
        selectedWorktrees={new Set(["/repo/cartex/main"])}
        conflictFilterActive={false}
        onToggleWorktree={onToggleWorktree}
        onClearSelection={() => {}}
        onToggleConflictFilter={onToggleConflictFilter}
        onSwitchToBaseline={onSwitchToBaseline}
        onDrillIntoWorktree={onDrillIntoWorktree}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByText("🌐 全貌(2)")).toBeTruthy();

    const conflictBtn = screen.getByRole("button", { name: /⚔ 2/ });
    fireEvent.click(conflictBtn);
    expect(onToggleConflictFilter).toHaveBeenCalledTimes(1);

    const baselineBtn = screen.getByRole("button", { name: "切至主干基线" });
    fireEvent.click(baselineBtn);
    expect(onSwitchToBaseline).toHaveBeenCalledWith("/repo/cartex/main");

    const wtChip = screen.getByRole("button", { name: /feat\/orca/ });
    fireEvent.click(wtChip);
    expect(onToggleWorktree).toHaveBeenCalledWith("/repo/cartex/feat-orca");

    // 单选非当前 worktree 时渲染钻取按钮
    const drillBtn = screen.getByRole("button", { name: /🔬 钻取/ });
    fireEvent.click(drillBtn);
    expect(onDrillIntoWorktree).toHaveBeenCalledWith("/repo/cartex/main");

    // 手动强制刷新
    const refreshBtn = screen.getByRole("button", { name: "刷新并发全貌" });
    fireEvent.click(refreshBtn);
    expect(onRefresh).toHaveBeenCalledWith(true);
  });
});

describe("P13b OrcaRemoteHubModal 表单校验、测速与保存 [AC:canvas-4]", () => {
  it("校验非法 URL，支持测试连接、保存并连接与清除配置 [AC:canvas-4]", async () => {
    const onTest = vi.fn(async () => ({ ok: true, version: "0.1.6" }));
    const onSave = vi.fn(async () => ({ ok: true, hubUrl: "https://hub.cartex.dev" }));
    const onRetry = vi.fn();
    const onClose = vi.fn();

    render(
      <OrcaRemoteHubModal
        mode="remote_hub"
        hostId="ssh-prod-1"
        onTest={onTest}
        onSave={onSave}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );

    expect(screen.getByText("ssh-prod-1")).toBeTruthy();

    // 空 URL 校验拦截
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    expect(screen.getByText(/请输入远程 Cartex Hub 地址/)).toBeTruthy();
    expect(onTest).not.toHaveBeenCalled();

    // 填入非法协议 URL 校验拦截
    const urlInput = screen.getByLabelText("Hub URL");
    fireEvent.change(urlInput, { target: { value: "ftp://bad.host" } });
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    expect(screen.getByText(/http:\/\/ 或 https:\/\//)).toBeTruthy();
    expect(onTest).not.toHaveBeenCalled();

    // 合法 URL 测试连接
    fireEvent.change(urlInput, { target: { value: "https://hub.cartex.dev" } });
    fireEvent.change(screen.getByLabelText("访问令牌"), { target: { value: "tok-123" } });
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));

    await waitFor(() => {
      expect(onTest).toHaveBeenCalledWith({
        hostId: "ssh-prod-1",
        hubUrl: "https://hub.cartex.dev",
        token: "tok-123",
      });
      expect(screen.getByText(/连接成功（Cartex v0.1.6）/)).toBeTruthy();
    });

    // 保存并连接
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        hostId: "ssh-prod-1",
        hubUrl: "https://hub.cartex.dev",
        token: "tok-123",
      });
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    // 清除配置
    fireEvent.click(screen.getByRole("button", { name: "清除配置" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        hostId: "ssh-prod-1",
        hubUrl: "",
        clear: true,
      });
    });
  });

  it("local_cli_missing 模式展示安装命令与 cartexBinPath 提示 [AC:canvas-4]", () => {
    const onRetry = vi.fn();
    render(<OrcaRemoteHubModal mode="local_cli_missing" inline onRetry={onRetry} />);
    expect(screen.getByText(/npm i -g https:\/\/github\.com\/diaochangyu\/Cartex\/releases\/download\/v/)).toBeTruthy();
    expect(screen.getByText("cartexBinPath")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /重试检测并连接/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("P13b App 端到端集成：惰性叠加层、基线引导、冲突雷达与 Orca 报错恢复 [AC:canvas-4]", () => {
  it("2 秒轮询绝不调用 getWorktreeOverlay；Orca agentStatusChanged 客户端合并不触发后端请求 [AC:canvas-4]", async () => {
    let emitAgentStatus: ((ev: OrcaAgentStatusChangedEvent) => void) | null = null;
    const state = makeBaseState();
    const getWorktreeOverlay = vi.fn(async () => makeSampleOverlay());
    const getState = vi.fn(async (sinceVersion?: number) =>
      sinceVersion === state.version
        ? { changed: false as const, version: state.version }
        : { changed: true as const, version: state.version, state },
    );

    const bridge = makeTestBridge(state, {
      mode: "orca",
      kind: "orca",
      getState,
      getWorktreeOverlay,
      onOrcaAgentStatus: (cb) => {
        emitAgentStatus = cb;
        return () => {
          emitAgentStatus = null;
        };
      },
    });

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={50} />);

    await waitFor(() => {
      expect(screen.getByText("🌐 全貌(2)")).toBeTruthy();
    });
    expect(getWorktreeOverlay).toHaveBeenCalledTimes(1);

    // 等待若干轮 50ms getState 轮询，确认不会顺带调用 getWorktreeOverlay
    await new Promise((r) => setTimeout(r, 180));
    expect(getState.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(getWorktreeOverlay).toHaveBeenCalledTimes(1);

    // 推送 agentStatusChanged 仅在客户端合并，不触发额外 getWorktreeOverlay 请求
    act(() => {
      emitAgentStatus?.({
        agentStates: { "/repo/cartex/main": { state: "blocked", agentName: "Codex" } },
      });
    });
    expect(getWorktreeOverlay).toHaveBeenCalledTimes(1);

    // Inspector 项目摘要渲染并发动态与冲突雷达，并可向 Agent 发送冲突提醒
    expect(screen.getByText("并发动态与冲突雷达")).toBeTruthy();
    const alertBtns = screen.getAllByRole("button", { name: "📨 发送冲突提醒给 Agent" });
    fireEvent.click(alertBtns[0]!);
    expect(bridge.sendMessage).toHaveBeenCalledWith(expect.stringContaining("[Cartex 冲突提醒]"), "current");
  });

  it("未初始化工作区若同项目基线已建图，展示一键切换至项目基线 CTA [AC:canvas-4]", async () => {
    const uninitState = makeBaseState({
      repoRoot: "/repo/cartex/feat-uninit",
      uninitialized: true,
      nodes: [],
      edges: [],
    });
    const overlay = makeSampleOverlay({
      activeRepoRoot: "/repo/cartex/feat-uninit",
      baselineRepoRoot: "/repo/cartex/main",
      baselineInitialized: true,
    });
    const switchWorkspace = vi.fn(async () => ({
      changed: true as const,
      version: 2,
      state: makeBaseState(),
    }));
    const bridge = makeTestBridge(uninitState, {
      getWorktreeOverlay: vi.fn(async () => overlay),
      switchWorkspace,
    });

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={60_000} />);

    const cta = await screen.findByRole("button", {
      name: /切换到项目基线（main）查看并发全貌/,
    });
    fireEvent.click(cta);
    await waitFor(() => {
      expect(switchWorkspace).toHaveBeenCalledWith("/repo/cartex/main");
    });
  });

  it("OrcaHostBridge 抛出 remote_hub_unconfigured 时首屏展示远程 Hub 配置卡片 [AC:canvas-3]", async () => {
    const state = makeBaseState();
    const bridge = makeTestBridge(state, {
      mode: "orca",
      kind: "orca",
      getState: vi.fn(async () => {
        throw new OrcaBridgeError("远程主机 ssh-west 未配置 Cartex Hub", {
          code: "remote_hub_unconfigured",
          hostId: "ssh-west",
        });
      }),
      configureRemoteHub: vi.fn(async () => ({ ok: true })),
      testRemoteHub: vi.fn(async () => ({ ok: true, version: "0.1.6" })),
    });

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={60_000} />);

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "配置远程 Cartex Hub" })).toBeTruthy();
      expect(screen.getByText("ssh-west")).toBeTruthy();
    });
  });
});

describe("P13b 双产物构建与 Orca CSP 安全校验 [AC:canvas-5]", () => {
  it("dist/canvas.html 与 dist/orca-panel/{index.html,app.js,app.css} 同时存在且 index.html 零内联脚本 [AC:canvas-5]", () => {
    const canvasHtml = resolve(PKG_ROOT, "dist", "canvas.html");
    const orcaIndex = resolve(PKG_ROOT, "dist", "orca-panel", "index.html");
    const orcaJs = resolve(PKG_ROOT, "dist", "orca-panel", "app.js");
    const orcaCss = resolve(PKG_ROOT, "dist", "orca-panel", "app.css");

    expect(existsSync(canvasHtml)).toBe(true);
    expect(existsSync(orcaIndex)).toBe(true);
    expect(existsSync(orcaJs)).toBe(true);
    expect(existsSync(orcaCss)).toBe(true);

    const html = readFileSync(orcaIndex, "utf8");
    expect(html).toContain('<link rel="stylesheet" href="./app.css" />');
    expect(html).toContain('<script type="module" src="./app.js"></script>');

    // 检查不存在任何内联 <script>（不含 src 属性的 script 标签）或内联 <style>
    const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      expect(tag).toMatch(/\bsrc=/i);
    }
    expect(html).not.toMatch(/<style\b/i);
  });
});
