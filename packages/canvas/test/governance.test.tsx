// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CanvasState } from "@cartex/core";
import { Inspector } from "../src/components/Inspector.tsx";
import { NotePanel } from "../src/components/NotePanel.tsx";
import { ProposalPanel } from "../src/components/ProposalPanel.tsx";
import { MockHostBridge } from "../src/index.ts";

afterEach(() => cleanup());

function makeGovernanceState(): CanvasState {
  return {
    version: 10,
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
    expect(bridge.actions[2]?.payload.target).toBe("new");
  });

  it("[AC:canvas-4] invokes all governance app-tools: maturity, criteria, markReviewed, proposals (approve/partial/revert), notes, layout", async () => {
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

    // 2. ProposalPanel：部分批准 pending 提议 & 一键撤回 applied 提议
    const pRender = render(
      <ProposalPanel proposals={state.proposals} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    fireEvent.click(screen.getByText(/部分批准/));
    fireEvent.click(screen.getByText("一键撤回"));
    await waitFor(() =>
      expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_review_proposal").length).toBe(2),
    );
    pRender.unmount();

    // 3. NotePanel：关闭批注
    render(
      <NotePanel notes={state.notes} selectedNodeId="svc" bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    fireEvent.click(screen.getByText("关闭"));
    await waitFor(() => expect(bridge.toolCalls.some((c) => c.name === "cartex_app_update_note")).toBe(true));

    // 4. 保存 layout.json
    const saved = await bridge.saveLayout({ nodes: { svc: { x: 100, y: 200 } } });
    expect((saved.layout as { nodes: { svc: { x: number } } }).nodes.svc.x).toBe(100);
  });
});
