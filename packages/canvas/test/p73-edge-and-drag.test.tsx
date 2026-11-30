// @vitest-environment jsdom
import React, { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState } from "@cartex/core";

const fitViewMock = vi.fn();

vi.mock("@xyflow/react", () => {
  return {
    Background: () => null,
    Controls: () => <div className="react-flow__controls" />,
    MiniMap: () => null,
    Handle: () => null,
    MarkerType: { ArrowClosed: "arrowclosed" },
    Position: { Top: "top", Bottom: "bottom", Left: "left", Right: "right" },
    useNodesState: (initial: unknown[]) => {
      const [nodes, setNodes] = useState(initial);
      return [nodes, setNodes, () => {}];
    },
    useReactFlow: () => ({
      fitView: fitViewMock,
      setCenter: vi.fn(),
      getNode: (id: string) => ({ id, position: { x: 0, y: 0 }, width: 160, height: 60 }),
      getInternalNode: () => undefined,
    }),
    ReactFlow: ({
      nodes,
      edges,
      nodeDragThreshold,
      onNodeContextMenu,
      onEdgeContextMenu,
      onPaneContextMenu,
      onPaneClick,
      onEdgeClick,
      onNodeDragStop,
      children,
    }: {
      nodes: { id: string; position: { x: number; y: number } }[];
      edges: { id: string; label?: string }[];
      nodeDragThreshold?: number;
      onNodeContextMenu?: (ev: React.MouseEvent, node: { id: string }) => void;
      onEdgeContextMenu?: (ev: React.MouseEvent, edge: { id: string }) => void;
      onPaneContextMenu?: (ev: React.MouseEvent) => void;
      onPaneClick?: (ev: React.MouseEvent) => void;
      onEdgeClick?: (ev: React.MouseEvent, edge: { id: string }) => void;
      onNodeDragStop?: (ev: React.MouseEvent, node: { id: string; position: { x: number; y: number } }) => void;
      children?: React.ReactNode;
    }) => (
      <div
        data-testid="mock-rf"
        data-drag-threshold={String(nodeDragThreshold ?? "")}
        onClick={(ev) => onPaneClick?.(ev)}
        onContextMenu={(ev) => onPaneContextMenu?.(ev)}
      >
        {nodes.map((n) => (
          <div
            key={n.id}
            data-testid={`mock-node-${n.id}`}
            onContextMenu={(ev) => onNodeContextMenu?.(ev, n)}
            onDoubleClick={(ev) => onNodeDragStop?.(ev, { id: n.id, position: { x: 420, y: 260 } })}
          >
            {n.id}
          </div>
        ))}
        {edges.map((e) => (
          <div
            key={e.id}
            data-testid={`mock-edge-${e.id}`}
            data-edge-label={e.label ?? ""}
            onClick={(ev) => {
              ev.stopPropagation();
              onEdgeClick?.(ev, e);
            }}
            onContextMenu={(ev) => onEdgeContextMenu?.(ev, e)}
          >
            {e.label ?? ""}
          </div>
        ))}
        {children}
      </div>
    ),
  };
});

import { CartexCanvasApp, MockHostBridge } from "../src/index.ts";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => {
  cleanup();
  fitViewMock.mockClear();
});

function makeEdgeMenuState(): CanvasState {
  return {
    version: 30,
    repoRoot: "/workspace/edge-demo",
    system: {
      schema: "cartex/v0",
      name: "EdgeDemo",
      summary: "边右键与标签测试",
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
        summary: "核心模块",
        maturity: "verified",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: ["packages/core/**"],
        public: [],
        docs: [],
        interfaces: [{ id: "api", level: "L2", summary: "API" }],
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
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
      {
        id: "app-sub1",
        kind: "module",
        name: "AppSub1",
        summary: "子模块 1",
        parent: "app",
        maturity: "draft",
        origin: "ai",
        reviewed: false,
        axes: {},
        paths: ["packages/app/sub1/**"],
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
      {
        id: "app-sub2",
        kind: "module",
        name: "AppSub2",
        summary: "子模块 2",
        parent: "app",
        maturity: "draft",
        origin: "ai",
        reviewed: false,
        axes: {},
        paths: ["packages/app/sub2/**"],
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
    ],
    edges: [
      {
        id: "app-sub1--depends--core",
        kind: "depends",
        from: "app-sub1",
        to: "core",
        via: "call",
        uses: ["api"],
        origin: "ai",
        reviewed: false,
      },
      {
        id: "app-sub2--depends--core",
        kind: "depends",
        from: "app-sub2",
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
    reconcile: {
      diffs: [
        {
          kind: "undeclared-dependency",
          severity: "violation",
          consumer: "app",
          provider: "core",
          blocksVerified: true,
          proposable: false,
          message: "未声明依赖",
        },
      ],
      coverage: { totalFiles: 2, unownedFiles: 0, ownedRatio: 1 },
      observability: { observable: 2, unobservable: 0, observableRatio: 1 },
      blockedFromVerified: ["app"],
      counts: { info: 0, hint: 0, violation: 1 },
    },
    coverage: {},
    proposals: [],
    layout: { collapsed: ["app"] },
    issues: [],
  };
}

describe("P7.3 edge context menu (agg:* / diff-*), Aa edge labels, drag threshold & undo no-op guard", () => {
  it("handles agg:* serial markReviewed and diff-* virtual edge fallback without markReviewed", async () => {
    const bridge = new MockHostBridge(makeEdgeMenuState());
    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByTestId("mock-rf")).toBeDefined());

    // 验证 nodeDragThreshold=8
    expect(screen.getByTestId("mock-rf").getAttribute("data-drag-threshold")).toBe("8");

    // 1. 右键折叠汇总边 agg:app-->core（底层有 2 条未阅真实边）
    const aggEl = screen.getByTestId("mock-edge-agg:app-->core");
    fireEvent.contextMenu(aggEl, { clientX: 200, clientY: 160 });
    expect(screen.getByText("💬 批注此依赖")).toBeDefined();
    fireEvent.click(screen.getByText("✓ 全部标为已阅 (2)"));

    await waitFor(() =>
      expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_mark_reviewed").length).toBe(2),
    );
    const markedIds = bridge.toolCalls
      .filter((c) => c.name === "cartex_app_mark_reviewed")
      .map((c) => (c.input as { id: string }).id);
    // 严禁传 agg:*，必须串行传真实边 ID
    expect(markedIds).toEqual(["app-sub1--depends--core", "app-sub2--depends--core"]);

    // 2. 切到对账模式并右键 diff-* 虚拟边：绝不显示“标记已阅”，且批注安全降级到 consumer 节点 app
    fireEvent.click(screen.getByText("对账"));
    const diffEl = await screen.findByTestId("mock-edge-diff-diff-violation-app-core-0");
    fireEvent.contextMenu(diffEl, { clientX: 220, clientY: 180 });
    expect(screen.getByText("💬 批注此依赖")).toBeDefined();
    expect(screen.queryByText(/标记已阅|全部标为已阅/)).toBeNull();

    fireEvent.click(screen.getByText("💬 批注此依赖"));
    const textarea = await screen.findByPlaceholderText("输入批注内容…");
    fireEvent.change(textarea, { target: { value: "补声明依赖" } });
    fireEvent.click(screen.getByText("提交批注"));

    await waitFor(() =>
      expect(
        bridge.toolCalls.some(
          (c) =>
            c.name === "cartex_app_update_note" &&
            (c.input as { target?: { node?: string; edge?: string } })?.target?.node === "app" &&
            (c.input as { target?: { edge?: string } })?.target?.edge === undefined,
        ),
      ).toBe(true),
    );
  });

  it("toggles Aa edge labels (hidden in compact mode, shown in full mode) and guards no-op drag undo", async () => {
    const bridge = new MockHostBridge(makeEdgeMenuState());
    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByTestId("mock-edge-agg:app-->core")).toBeDefined());

    // 精简模式（默认）：常规边无常驻标签
    expect(screen.getByTestId("mock-edge-agg:app-->core").getAttribute("data-edge-label")).toBe("");

    // 打开 Aa：显示全部连线标签
    fireEvent.click(screen.getByLabelText("切换连线标签显示"));
    expect(screen.getByTestId("mock-edge-agg:app-->core").getAttribute("data-edge-label")).toContain("2 条汇总依赖");

    // 拖拽提交节点位置（mock 中双击触发 onNodeDragStop(420, 260)）
    const undoBtn = screen.getByLabelText("撤销布局") as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);
    fireEvent.doubleClick(screen.getByTestId("mock-node-core"));
    await waitFor(() => expect(undoBtn.disabled).toBe(false));
    expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(1);

    // 再次提交相同坐标 (420, 260)：不压空步，不触发多余 saveLayout
    fireEvent.doubleClick(screen.getByTestId("mock-node-core"));
    expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(1);

    // 撤销恢复旧坐标
    fireEvent.click(undoBtn);
    await waitFor(() => expect(undoBtn.disabled).toBe(true));
    expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(2);

    // 连续点击两次自动布局：第二次坐标无变化不压空步
    fireEvent.click(screen.getByText("自动布局"));
    await waitFor(() => expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(3));
    fireEvent.click(screen.getByText("自动布局"));
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(3);
  });

  it("recenters via fitView after 32ms on 📌/× (with asymmetric overlay padding & edge endpoints) and ignores plain pane click", async () => {
    const bridge = new MockHostBridge(makeEdgeMenuState());
    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByTestId("mock-edge-agg:app-->core")).toBeDefined());
    fitViewMock.mockClear();

    // 1. 选中折叠汇总边 agg:app-->core 后点击 📌 取消固定为横屏浮层：32ms 后对可见两端 [app, core] 执行非对称 padding 居中
    fireEvent.click(screen.getByTestId("mock-edge-agg:app-->core"));
    fireEvent.click(screen.getByText("📌"));
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1));
    expect(fitViewMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nodes: [{ id: "app" }, { id: "core" }],
        duration: 220,
        padding: { top: "10%", right: "38%", bottom: "10%", left: "10%" },
      }),
    );

    // 2. 普通点击画布空白取消选中：不触发 recenter fitView
    fitViewMock.mockClear();
    fireEvent.click(screen.getByTestId("mock-rf"));
    await new Promise((r) => setTimeout(r, 60));
    expect(fitViewMock).not.toHaveBeenCalled();

    // 3. 重新打开面板并点击 × 关闭：32ms 后触发全图居中
    fireEvent.click(screen.getByText("详情"));
    fireEvent.click(screen.getByLabelText("收起面板回到全幅画布"));
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1));
    expect(fitViewMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        duration: 220,
        padding: 0.14,
      }),
    );
  });
});
