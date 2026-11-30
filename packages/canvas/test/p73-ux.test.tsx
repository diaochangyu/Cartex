// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState } from "@cartex/core";
import { CanvasLegend } from "../src/components/CanvasLegend.tsx";
import { CanvasView } from "../src/components/CanvasView.tsx";
import { NodeSearchPopover } from "../src/components/NodeSearchPopover.tsx";
import { NODE_STATUS_META, NodeStatusIcon, type NodeStatusKey } from "../src/components/NodeStatusIcon.tsx";
import { CartexCanvasApp, MockHostBridge, type TransformedView } from "../src/index.ts";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => cleanup());

function makeP73State(overrides?: Partial<CanvasState>): CanvasState {
  return {
    version: 20,
    repoRoot: "/workspace/cartex-demo",
    system: {
      schema: "cartex/v0",
      name: "CartexDemo",
      summary: "测试架构图",
      docs: [],
      axes: {},
      rules: [],
      principles: ["原则 A"],
    },
    nodes: [
      {
        id: "core",
        kind: "module",
        name: "Core",
        summary: "核心模块",
        maturity: "verified",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: ["packages/core/**"],
        public: ["packages/core/src/index.ts"],
        docs: [],
        interfaces: [{ id: "api", level: "L2", summary: "核心接口" }],
        criteria: [],
      },
      {
        id: "app",
        kind: "module",
        name: "App",
        summary: "应用容器",
        maturity: "locked",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: ["packages/app/**"],
        public: ["packages/app/src/index.ts"],
        docs: [],
        interfaces: [],
        criteria: [],
      },
      {
        id: "app-sub",
        kind: "module",
        name: "AppSub",
        summary: "折叠子模块",
        parent: "app",
        maturity: "draft",
        origin: "ai",
        reviewed: false,
        axes: {},
        paths: ["packages/app/src/sub/**"],
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
    ],
    edges: [
      {
        id: "app--depends--core",
        kind: "depends",
        from: "app",
        to: "core",
        via: "call",
        uses: ["api"],
        origin: "ai",
        reviewed: false,
      },
      {
        id: "app-sub--depends--core",
        kind: "depends",
        from: "app-sub",
        to: "core",
        via: "call",
        uses: ["api"],
        origin: "ai",
        reviewed: false,
      },
    ],
    milestones: [],
    notes: [],
    alignment: { edges: [], misaligned: [], shouldBeStale: [], misalignedDraft: [], staleResolved: [], unrecorded: [] },
    coverage: {},
    proposals: [],
    layout: { collapsed: ["app"] },
    issues: [],
    ...overrides,
  };
}

describe("P7.3 UX enhancements", () => {
  it("NodeStatusIcon renders monochrome inline SVG with bilingual title & aria-label for all 8 statuses", () => {
    const allStatuses: NodeStatusKey[] = [
      "verified",
      "locked",
      "draft",
      "stale",
      "deprecated",
      "data",
      "external",
      "spike",
    ];
    const { container } = render(
      <div>
        {allStatuses.map((s) => (
          <NodeStatusIcon key={s} status={s} />
        ))}
      </div>,
    );

    const icons = container.querySelectorAll(".cx-status-icon");
    expect(icons.length).toBe(8);
    for (const s of allStatuses) {
      const meta = NODE_STATUS_META[s];
      const el = screen.getByRole("img", { name: meta.title });
      expect(el.getAttribute("title")).toBe(meta.title);
      expect(meta.title).toContain(meta.labelZh);
      expect(meta.title).toContain(meta.labelEn);
      const svg = el.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("stroke")).toBe("currentColor");
    }
  });

  it("CanvasLegend renders maturity SVG icons, node shapes, and edge semantics", () => {
    const onClose = vi.fn();
    render(<CanvasLegend onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: "画布图例" })).toBeDefined();
    expect(screen.getByText("成熟度状态（SVG 图标）")).toBeDefined();
    expect(screen.getByText("节点类型与形状")).toBeDefined();
    expect(screen.getByText("连线语义")).toBeDefined();
    fireEvent.click(screen.getByLabelText("关闭图例"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("NodeSearchPopover filters all nodes (including collapsed children) and respects IME isComposing", () => {
    const state = makeP73State();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<NodeSearchPopover nodes={state.nodes} onSelect={onSelect} onClose={onClose} />);

    const input = screen.getByLabelText("搜索节点 ID、名称或描述");
    fireEvent.change(input, { target: { value: "sub" } });
    expect(screen.getByText("AppSub")).toBeDefined();
    expect(screen.queryByText("Core")).toBeNull();

    // 输入法合成态 Enter 不触发选中
    const composingEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    Object.defineProperty(composingEvent, "isComposing", { value: true });
    input.dispatchEvent(composingEvent);
    expect(onSelect).not.toHaveBeenCalled();

    // 正常 Enter 触发选中并关闭
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("app-sub");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports layout undo/redo via buttons & shortcuts and resets history on repoChanged", async () => {
    const bridge = new MockHostBridge(makeP73State());
    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getAllByText("CartexDemo").length).toBeGreaterThanOrEqual(1));

    const undoBtn = screen.getByLabelText("撤销布局") as HTMLButtonElement;
    const redoBtn = screen.getByLabelText("重做布局") as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(true);

    // 触发一次自动布局：压入撤销栈
    fireEvent.click(screen.getByText("自动布局"));
    await waitFor(() => expect(undoBtn.disabled).toBe(false));
    expect(redoBtn.disabled).toBe(true);
    const saveCallsAfterAuto = bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length;
    expect(saveCallsAfterAuto).toBe(1);

    // Cmd/Ctrl + Z 撤销
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(undoBtn.disabled).toBe(true));
    expect(redoBtn.disabled).toBe(false);
    expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(2);

    // 点击重做按钮 ↷
    fireEvent.click(redoBtn);
    await waitFor(() => expect(redoBtn.disabled).toBe(true));
    expect(undoBtn.disabled).toBe(false);
    expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(3);

    // 切换仓库（repoChanged）：清空撤销/重做历史，关闭图例与搜索
    fireEvent.click(screen.getByLabelText("画布图例"));
    expect(screen.getByRole("dialog", { name: "画布图例" })).toBeDefined();

    act(() => {
      bridge.pushExternalState(
        makeP73State({
          version: 99,
          repoRoot: "/workspace/another-repo",
          layout: {},
        }),
      );
    });

    await waitFor(() => expect((screen.getByLabelText("撤销布局") as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByLabelText("重做布局") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("dialog", { name: "画布图例" })).toBeNull();
  });

  it("renders three-mode context banners (diff with/without reconcile, impact with draft directMisaligned, proposals)", async () => {
    const state = makeP73State({
      realityUpdatedAt: "2026-11-30T10:00:00.000Z",
      reconcile: {
        diffs: [
          {
            kind: "unrealized-dependency",
            severity: "hint",
            consumer: "app",
            provider: "core",
            edge: "app--depends--core",
            blocksVerified: false,
            proposable: false,
            message: "未落地",
          },
        ],
        coverage: { totalFiles: 10, unownedFiles: 1, ownedRatio: 0.9 },
        observability: { observable: 4, unobservable: 1, observableRatio: 0.8 },
        blockedFromVerified: [],
        counts: { info: 0, hint: 1, violation: 2 },
      },
      proposals: [
        {
          id: "p-1",
          createdAt: "2026-11-30T09:00:00.000Z",
          author: "ai",
          reason: "新增接口",
          zone: "locked",
          status: "pending",
          ops: [{ op: "update_node", id: "core", patch: { summary: "v2" } }],
          baseHashes: {},
        },
      ],
    });
    const bridge = new MockHostBridge(state);
    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getAllByText("CartexDemo").length).toBeGreaterThanOrEqual(1));

    // overview 默认不显示语境横幅
    expect(screen.queryByRole("status")).toBeNull();

    // 切到 diff 模式：显示代码实证 3/4、无法观测 1、违规 2、认领覆盖 90%、线型图例
    fireEvent.click(screen.getByText("对账"));
    const diffBanner = await screen.findByRole("status");
    expect(diffBanner.textContent).toContain("代码实证 3/4");
    expect(diffBanner.textContent).toContain("无法观测 1");
    expect(diffBanner.textContent).toContain("违规 2");
    expect(diffBanner.textContent).toContain("认领覆盖 90%");
    expect(diffBanner.textContent).toContain("扫描于");
    expect(diffBanner.textContent).toContain("━━ 代码已实证");

    // 切到 impact 模式（未选中节点时引导提示）
    fireEvent.click(screen.getByText("影响"));
    expect((await screen.findByRole("status")).textContent).toContain("点击画布中的任意节点");

    // 通过快搜选中 core：统计 directStale=1 (app) 与 directMisaligned=1 (app-sub draft)
    fireEvent.click(screen.getByLabelText("快速定位节点"));
    fireEvent.change(screen.getByLabelText("搜索节点 ID、名称或描述"), { target: { value: "core" } });
    fireEvent.keyDown(screen.getByLabelText("搜索节点 ID、名称或描述"), { key: "Enter" });
    await waitFor(() => {
      const impactBanner = screen.getByRole("status");
      expect(impactBanner.textContent).toContain("直接过期 1");
      expect(impactBanner.textContent).toContain("直接未对齐 1");
    });

    // 切到 proposals 模式：显示活跃提议数与一键打开按钮
    fireEvent.click(screen.getByText("提议"));
    const propBanner = await screen.findByRole("status");
    expect(propBanner.textContent).toContain("1 条活跃提议");
    expect(screen.getByText("打开提议面板")).toBeDefined();

    // 无 reconcile 时的 diff 引导横幅
    act(() => {
      const noRecState = makeP73State({ version: 25 });
      bridge.pushExternalState(noRecState);
    });
    fireEvent.click(screen.getByText("对账"));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("cartex scan");
    });
  });

  it("handles single-layer Esc priority (search > legend > contextMenu > unpinned panel) and / search shortcut", async () => {
    const bridge = new MockHostBridge(makeP73State());
    const { container } = render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getAllByText("CartexDemo").length).toBeGreaterThanOrEqual(1));

    // 1. 取消固定为浮层（以便验证最底层 Esc 关闭未固定面板）
    fireEvent.click(screen.getByText("📌"));
    expect(container.querySelector("aside.cx-drawer-right")).not.toBeNull();

    // 2. 打开图例
    fireEvent.click(screen.getByLabelText("画布图例"));
    expect(screen.getByRole("dialog", { name: "画布图例" })).toBeDefined();

    // 3. 按 `/` 打开快搜（验证不会把 `/` 写入输入框）
    fireEvent.keyDown(window, { key: "/" });
    const searchInput = screen.getByLabelText("搜索节点 ID、名称或描述") as HTMLInputElement;
    expect(searchInput.value).toBe("");

    // 第 1 次 Esc：只关快搜，图例与未固定面板仍在
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "快速定位节点" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "画布图例" })).toBeDefined();
    expect(container.querySelector("aside.cx-drawer-right")).not.toBeNull();

    // 第 2 次 Esc：只关图例，未固定面板仍在
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "画布图例" })).toBeNull();
    expect(container.querySelector("aside.cx-drawer-right")).not.toBeNull();

    // 第 3 次 Esc：关闭未固定面板
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector("aside.cx-drawer-right")).toBeNull();
  });

  it("opens context menus on real ReactFlow pane and node", async () => {
    const bridge = new MockHostBridge(makeP73State());
    const { container } = render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getAllByText("CartexDemo").length).toBeGreaterThanOrEqual(1));

    // 1. 右键画布空白处：显示全局批注 / 自动布局 / 居中全图
    const pane = container.querySelector(".react-flow__pane")!;
    fireEvent.contextMenu(pane, { clientX: 120, clientY: 120 });
    expect(screen.getByText("💬 添加全局批注")).toBeDefined();
    expect(screen.getByText("⊞ 自动布局")).toBeDefined();
    expect(screen.getByText("⊙ 居中全图")).toBeDefined();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    // 2. 右键节点：批注 / 查看影响范围 / 附为胶囊 / 打开定义文件
    const coreNodeEl = container.querySelector('[data-id="core"]')!;
    fireEvent.contextMenu(coreNodeEl, { clientX: 160, clientY: 140 });
    expect(screen.getByText("💬 批注此节点")).toBeDefined();
    expect(screen.getByText("🔍 查看影响范围")).toBeDefined();
    expect(screen.getByText("📄 打开定义文件")).toBeDefined();
    fireEvent.click(screen.getByText("📄 打开定义文件"));
    await waitFor(() =>
      expect(
        bridge.actions.some(
          (a) => a.kind === "openFile" && a.payload.filePath === "/workspace/cartex-demo/.cartex/nodes/core.yaml",
        ),
      ).toBe(true),
    );
  });

  it("toggles Aa edge label visibility and expands collapsed ancestors when selecting hidden child from search", async () => {
    const bridge = new MockHostBridge(makeP73State());
    const { container } = render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getAllByText("CartexDemo").length).toBeGreaterThanOrEqual(1));

    // Aa 开关切换 aria-pressed 状态
    const aaBtn = screen.getByLabelText("切换连线标签显示");
    expect(aaBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(aaBtn);
    expect(aaBtn.getAttribute("aria-pressed")).toBe("true");

    // 折叠态下 app-sub 不在画布 DOM 中；通过快搜选中 app-sub 后自动展开父节点 app 并呈现 app-sub
    expect(container.querySelector('[data-id="app-sub"]')).toBeNull();
    fireEvent.click(screen.getByLabelText("快速定位节点"));
    fireEvent.change(screen.getByLabelText("搜索节点 ID、名称或描述"), { target: { value: "app-sub" } });
    fireEvent.keyDown(screen.getByLabelText("搜索节点 ID、名称或描述"), { key: "Enter" });

    await waitFor(() => expect(container.querySelector('[data-id="app-sub"]')).not.toBeNull());
  });

  it("CanvasView passes Aa showAllEdgeLabels and renders nodeDragThreshold + context callbacks cleanly", () => {
    const view: TransformedView = {
      nodes: [
        {
          id: "a",
          node: makeP73State().nodes[0]!,
          x: 0,
          y: 0,
          width: 180,
          height: 60,
          isParent: false,
          isCollapsed: false,
          highlight: "none",
          misalignedCount: 0,
          staleCount: 0,
          subtreeViolationCount: 0,
          openNoteCount: 0,
          pendingProposalCount: 0,
        },
      ],
      edges: [],
    };
    const onToggleEdgeLabels = vi.fn();
    render(
      <CanvasView
        view={view}
        mode="overview"
        focusNodeId={null}
        focusSeq={0}
        showAllEdgeLabels={false}
        onToggleEdgeLabels={onToggleEdgeLabels}
        onSelectNode={() => {}}
        onToggleCollapse={() => {}}
        onNodePositionCommit={() => {}}
      />,
    );
    fireEvent.click(screen.getByLabelText("切换连线标签显示"));
    expect(onToggleEdgeLabels).toHaveBeenCalledTimes(1);
  });

  it("toggles search 🔍 and legend ? cleanly on second click (pointerdown + click) and closes legend on outside pointerdown", async () => {
    const bridge = new MockHostBridge(makeP73State());
    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getAllByText("CartexDemo").length).toBeGreaterThanOrEqual(1));

    // 1. 搜索按钮二次点击（真实 pointerdown + click 序列）能干净关闭，不会闪关重弹
    const searchBtn = screen.getByLabelText("快速定位节点");
    fireEvent.pointerDown(searchBtn);
    fireEvent.click(searchBtn);
    expect(screen.getByRole("dialog", { name: "快速定位节点" })).toBeDefined();

    fireEvent.pointerDown(searchBtn);
    fireEvent.click(searchBtn);
    expect(screen.queryByRole("dialog", { name: "快速定位节点" })).toBeNull();

    // 2. 图例按钮二次点击（pointerdown + click）能干净关闭
    const legendBtn = screen.getByLabelText("画布图例");
    fireEvent.pointerDown(legendBtn);
    fireEvent.click(legendBtn);
    expect(screen.getByRole("dialog", { name: "画布图例" })).toBeDefined();

    fireEvent.pointerDown(legendBtn);
    fireEvent.click(legendBtn);
    expect(screen.queryByRole("dialog", { name: "画布图例" })).toBeNull();

    // 3. 打开图例后点击外部（如顶栏品牌区）自动关闭
    fireEvent.click(legendBtn);
    expect(screen.getByRole("dialog", { name: "画布图例" })).toBeDefined();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "画布图例" })).toBeNull();
  });

  it("NodeSearchPopover wraps ArrowUp/ArrowDown strictly within visible 30 matches", () => {
    const baseNode = makeP73State().nodes[0]!;
    const manyNodes = Array.from({ length: 35 }, (_, i) => ({
      ...baseNode,
      id: `mod-${String(i).padStart(2, "0")}`,
      name: `Module ${String(i).padStart(2, "0")}`,
    }));
    const onSelect = vi.fn();
    render(<NodeSearchPopover nodes={manyNodes} onSelect={onSelect} onClose={() => {}} />);

    const input = screen.getByLabelText("搜索节点 ID、名称或描述");
    // 在 35 个匹配节点下，按一次 ArrowUp 应落在第 30 个可见项（索引 29 = mod-29），而非不可见的 mod-34
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("mod-29");
  });
});
