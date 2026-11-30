// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CanvasState } from "@cartex/core";
import { EdgeInspector } from "../src/components/EdgeInspector.tsx";
import { Inspector } from "../src/components/Inspector.tsx";
import { NotePanel } from "../src/components/NotePanel.tsx";
import { ProposalPanel } from "../src/components/ProposalPanel.tsx";
import { CartexCanvasApp, MockHostBridge } from "../src/index.ts";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => cleanup());

function makeGovernanceState(): CanvasState {
  return {
    version: 10,
    repoRoot: "/workspace/demo",
    system: {
      schema: "cartex/v0",
      name: "Cartex",
      summary: "架构地图",
      docs: [],
      axes: {},
      rules: [],
      principles: ["原则一"],
    },
    nodes: [
      {
        id: "svc",
        kind: "module",
        name: "Service",
        summary: "服务模块",
        maturity: "draft",
        origin: "ai",
        reviewed: false,
        axes: {},
        paths: ["src/svc/**"],
        public: ["src/svc/index.ts"],
        docs: [],
        interfaces: [{ id: "api", level: "L2", summary: "服务接口", contract: "contracts/svc/api.ts" }],
        criteria: [{ id: "svc-1", text: "行为正确", confirmed: false }],
      },
    ],
    edges: [],
    milestones: [],
    notes: [
      {
        id: "n-1",
        target: { node: "svc" },
        status: "open",
        author: "ai",
        title: "待讨论",
        body: "是否拆分子模块？",
      },
    ],
    alignment: { edges: [], misaligned: [], shouldBeStale: [], misalignedDraft: [], staleResolved: [], unrecorded: [] },
    coverage: {},
    proposals: [
      {
        id: "prop-pending-1",
        createdAt: "2026-11-29T00:00:00.000Z",
        author: "ai",
        reason: "修改接口与描述",
        zone: "locked",
        status: "pending",
        ops: [
          { op: "update_node", id: "svc", patch: { summary: "v2" } },
          { op: "write_contract", path: "contracts/svc/api.ts", content: "export type A = 2;\n" },
        ],
        baseHashes: {},
      },
      {
        id: "prop-applied-1",
        createdAt: "2026-11-29T00:01:00.000Z",
        author: "ai",
        reason: "draft 调整",
        zone: "draft",
        status: "applied",
        ops: [{ op: "update_node", id: "svc", patch: { summary: "draft" } }],
        baseHashes: {},
      },
    ],
    layout: {},
    issues: [],
  };
}

describe("HostBridge & human governance panels", () => {
  it("[AC:canvas-3] supports incremental version polling, focus events, context capsule, messaging, and openFile", async () => {
    const bridge = new MockHostBridge(makeGovernanceState());
    const r1 = await bridge.getState();
    expect(r1.changed).toBe(true);
    const r2 = await bridge.getState(10);
    expect(r2.changed).toBe(false);

    let focused: string | null = null;
    const unsub = bridge.onFocus((id) => {
      focused = id;
    });
    bridge.emitFocus("svc", "impact");
    expect(focused).toBe("svc");
    unsub();

    const state = bridge.currentState;
    render(<Inspector state={state} node={state.nodes[0]!} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />);

    fireEvent.click(screen.getByText("附为上下文胶囊"));
    fireEvent.click(screen.getByText("发到本会话"));
    fireEvent.click(screen.getByText("派发新会话"));
    fireEvent.click(screen.getByText("src/svc/index.ts"));

    await waitFor(() => expect(bridge.actions.length).toBe(4));
    expect(bridge.actions.map((a) => a.kind)).toEqual(["updateModelContext", "sendMessage", "sendMessage", "openFile"]);
    expect(bridge.actions[0]?.payload.resourceUri).toBe("file:///workspace/demo/.cartex/nodes/svc.yaml");
    expect(bridge.actions[2]?.payload.target).toBe("new");
    expect(bridge.actions[3]?.payload.filePath).toBe("/workspace/demo/src/svc/index.ts");
  });

  it("[AC:canvas-4] invokes all governance app-tools: maturity, criteria, markReviewed, proposals (detail/approve/partial/revert), notes (reply/close), layout", async () => {
    const bridge = new MockHostBridge(makeGovernanceState());
    const state = bridge.currentState;

    // 1. Inspector：确认条款、标记已阅、锁定
    const { unmount } = render(
      <Inspector state={state} node={state.nodes[0]!} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByText("标记已阅"));
    fireEvent.click(screen.getByText("锁定"));
    await waitFor(() => expect(bridge.toolCalls.length).toBe(3));
    expect(bridge.toolCalls.map((c) => c.name)).toEqual([
      "cartex_app_confirm_criterion",
      "cartex_app_mark_reviewed",
      "cartex_app_set_maturity",
    ]);
    unmount();

    // 2. ProposalPanel：展示 op 详情（BUG-3）、部分批准 pending 提议 & 一键撤回 applied 提议
    const pRender = render(
      <ProposalPanel proposals={state.proposals} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    expect(screen.getByText(/write_contract contracts\/svc\/api\.ts/)).toBeDefined();
    fireEvent.click(screen.getByText(/部分批准/));
    fireEvent.click(screen.getByText("一键撤回"));
    await waitFor(() =>
      expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_review_proposal").length).toBe(2),
    );
    pRender.unmount();

    // 3. NotePanel：回复批注（BUG-7）与关闭批注
    render(
      <NotePanel
        notes={state.notes}
        selectedNodeId="svc"
        repoRoot="/workspace/demo"
        bridge={bridge}
        onRefresh={async () => {}}
        onError={() => {}}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText("回复内容…"), { target: { value: "同意拆分" } });
    fireEvent.click(screen.getByText("回复"));
    fireEvent.click(screen.getByText("关闭"));
    await waitFor(() => expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_update_note").length).toBe(2));

    // 4. 保存 layout.json
    const saved = await bridge.saveLayout({ nodes: { svc: { x: 100, y: 200 } } });
    expect((saved.layout as { nodes: { svc: { x: number } } }).nodes.svc.x).toBe(100);
  });

  it("[AC:canvas-3] [AC:canvas-4] mounts full CartexCanvasApp with Toolbar, CanvasView, and focusRequest sync", async () => {
    const initial = makeGovernanceState();
    initial.focusRequest = { seq: 1, focus: "svc", mode: "proposals" };
    const bridge = new MockHostBridge(initial);

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByText("Cartex")).toBeDefined());
    expect(screen.getByText("自动布局")).toBeDefined();
    // focusRequest 自动选中 svc 并在画布节点与详情面板同时渲染
    expect(screen.getAllByText("svc").length).toBeGreaterThanOrEqual(2);
  });

  it("[AC:canvas-4] EdgeInspector annotates real/diff edges safely and Inspector creates { system: true } global notes inline", async () => {
    const state = makeGovernanceState();
    const bridge = new MockHostBridge(state);

    // 1. Inspector 空选态内联创建系统级全局批注
    const sysRender = render(
      <Inspector state={state} node={null} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    fireEvent.click(screen.getByText("+ 添加批注"));
    fireEvent.change(screen.getByPlaceholderText("输入批注内容…"), { target: { value: "全局架构约定" } });
    fireEvent.click(screen.getByText("提交批注"));
    await waitFor(() =>
      expect(
        bridge.toolCalls.some(
          (c) => c.name === "cartex_app_update_note" && ((c.input as { target?: { system?: boolean } })?.target?.system === true),
        ),
      ).toBe(true),
    );
    sysRender.unmount();

    // 2. EdgeInspector 对虚拟 diff 边安全回退至 consumer 节点（绝不提交 diff-... 给服务端）
    const diffEdge = {
      id: "diff-diff-violation-svc-core-0",
      from: "svc",
      to: "core",
      label: "未声明依赖",
      kind: "diff-violation" as const,
      aggregated: false,
      misaligned: false,
      highlighted: true,
      dashed: true,
      dimmed: false,
      openNoteCount: 0,
      underlyingEdges: [],
      diff: {
        kind: "undeclared-dependency" as const,
        severity: "violation" as const,
        consumer: "svc",
        provider: "core",
        blocksVerified: true,
        proposable: false,
        message: "svc 未声明依赖 core",
      },
    };
    const edgeRender = render(
      <EdgeInspector state={state} edge={diffEdge} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    fireEvent.click(screen.getByText("+ 添加批注"));
    fireEvent.change(screen.getByPlaceholderText("输入批注内容…"), { target: { value: "需要补声明" } });
    fireEvent.click(screen.getByText("提交批注"));
    await waitFor(() =>
      expect(
        bridge.toolCalls.some(
          (c) => c.name === "cartex_app_update_note" && ((c.input as { target?: { node?: string } })?.target?.node === "svc"),
        ),
      ).toBe(true),
    );
    edgeRender.unmount();
  });
});
