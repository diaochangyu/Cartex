// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState, HistoryListResult, HistorySnapshotResult } from "@cartex/core";
import { CartexCanvasApp, MockHostBridge, computeElkLayout, transformCanvasView } from "../src/index.ts";

vi.mock("@xyflow/react", () => ({
  ReactFlow: ({
    nodes,
    edges,
    nodesDraggable,
    onNodeClick,
    children,
  }: {
    nodes: { id: string; data?: { model?: { isParent?: boolean; node?: { name: string } }; onToggleCollapse?: (id: string) => void } }[];
    edges: { id: string; source: string; target: string; label?: string }[];
    nodesDraggable?: boolean;
    onNodeClick?: (_ev: unknown, node: { id: string }) => void;
    children?: React.ReactNode;
  }) => (
    <div data-testid="rf-mock" data-draggable={String(nodesDraggable ?? true)}>
      {nodes.map((n) => (
        <div key={n.id} data-testid={`node-${n.id}`} onClick={(ev) => onNodeClick?.(ev, n)}>
          <span>{n.data?.model?.node?.name ?? n.id}</span>
          {n.data?.model?.isParent ? (
            <button type="button" data-testid={`collapse-${n.id}`} onClick={() => n.data?.onToggleCollapse?.(n.id)}>
              toggle
            </button>
          ) : null}
        </div>
      ))}
      {edges.map((e) => (
        <div key={e.id} data-testid={`edge-${e.id}`}>
          {e.source}→{e.target} {e.label ?? ""}
        </div>
      ))}
      {children}
    </div>
  ),
  Background: () => null,
  Controls: () => null,
  MiniMap: () => null,
  Handle: () => null,
  MarkerType: { ArrowClosed: "arrowclosed" },
  Position: { Top: "top", Bottom: "bottom", Left: "left", Right: "right" },
  useNodesState: <T,>(initial: T[]) => {
    const [nodes, setNodes] = React.useState(initial);
    return [nodes, setNodes, () => {}] as const;
  },
  useReactFlow: () => ({
    getNode: () => undefined,
    fitView: () => {},
    setCenter: () => {},
  }),
}));

afterEach(() => cleanup());

function makeState(overrides: Partial<CanvasState> = {}): CanvasState {
  return {
    version: 1,
    repoRoot: "/repo",
    headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    system: {
      schema: "cartex/v0",
      name: "Demo",
      summary: "Demo system",
      docs: [],
      axes: {},
      rules: [],
      principles: ["Keep boundaries clean"],
    },
    nodes: [
      {
        id: "group",
        kind: "module",
        name: "Group",
        summary: "Container",
        maturity: "draft",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: [],
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
      {
        id: "core",
        kind: "module",
        name: "Core",
        summary: "Core module",
        parent: "group",
        maturity: "locked",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: ["src/core/**"],
        public: ["src/core/index.ts"],
        docs: [],
        interfaces: [{ id: "api", level: "L2", summary: "API", contract: "contracts/core/api.ts" }],
        criteria: [{ id: "c1", text: "must pass", confirmed: true }],
      },
    ],
    edges: [],
    milestones: [],
    notes: [],
    alignment: { edges: [], misaligned: [], shouldBeStale: [], misalignedDraft: [], staleResolved: [], unrecorded: [] },
    coverage: {},
    proposals: [
      {
        id: "prop-20261130-abc123",
        createdAt: "2026-11-30T10:00:00Z",
        author: "ai",
        reason: "Add new feature",
        zone: "locked",
        status: "pending",
        ops: [{ op: "update_node", id: "core", patch: { summary: "Updated" } }],
        baseHashes: {},
      },
    ],
    layout: {},
    issues: [],
    hasPersonalLayoutOverride: true,
    ...overrides,
  };
}

describe("P9 Timeline playback, readOnly lock, auto-refresh & ProposalPanel UX", () => {
  it("[AC:canvas-4] enters timeline, locks write entry points, anchors selectedSha on new headSha, and restores live mode on exit", async () => {
    const live = makeState();
    const bridge = new MockHostBridge(live);

    const shaOld = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const shaNew = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const shaNext = "cccccccccccccccccccccccccccccccccccccccc";

    const list: HistoryListResult = {
      commits: [
        { sha: shaNew, shortSha: "bbbbbbb", subject: "frame 2: remove legacy", author: "dev", date: "2026-11-30T10:00:00Z" },
        { sha: shaOld, shortSha: "aaaaaaa", subject: "frame 1: init", author: "dev", date: "2026-11-29T10:00:00Z" },
      ],
      headSha: shaNew,
    };

    const snapNew: HistorySnapshotResult = {
      ok: true,
      commit: list.commits[0]!,
      prevSha: shaOld,
      state: makeState({ version: 0, headSha: shaNew }),
      diff: {
        fromSha: shaOld,
        toSha: shaNew,
        nodes: [
          { id: "core", name: "Core", kind: "modified", previousMaturity: "draft", nextMaturity: "locked", changedFields: ["maturity"] },
          { id: "legacy", name: "Legacy", kind: "removed", previousMaturity: "draft", changedFields: [] },
        ],
        edges: [
          { id: "group--depends--core", from: "group", to: "core", edgeKind: "depends", kind: "removed", changedFields: [] },
        ],
        rulesChanged: false,
        renames: [],
        summary: { addedNodes: 0, removedNodes: 1, modifiedNodes: 1, addedEdges: 0, removedEdges: 1, modifiedEdges: 0 },
      },
    };

    const snapOld: HistorySnapshotResult = {
      ok: true,
      commit: list.commits[1]!,
      prevSha: null,
      state: makeState({ version: 0, headSha: shaOld }),
      diff: {
        fromSha: null,
        toSha: shaOld,
        nodes: [{ id: "core", name: "Core", kind: "added", nextMaturity: "draft", changedFields: [] }],
        edges: [],
        rulesChanged: false,
        renames: [],
        summary: { addedNodes: 1, removedNodes: 0, modifiedNodes: 0, addedEdges: 0, removedEdges: 0, modifiedEdges: 0 },
      },
    };

    bridge.setHistoryData(list, { [shaNew]: snapNew, [shaOld]: snapOld });

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByTestId("rf-mock")).toBeTruthy());

    // 打开时间轴
    fireEvent.click(screen.getByRole("button", { name: /时间轴/ }));
    await waitFor(() => expect(screen.getByText("历史只读")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("bbbbbbb")).toBeTruthy());

    // 1. 画布拖拽已锁死（nodesDraggable=false），且对账/提议模式按钮禁用
    expect(screen.getByTestId("rf-mock").getAttribute("data-draggable")).toBe("false");
    expect((screen.getByRole("button", { name: /^对账/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getAllByRole("button", { name: /^提议/ })[0] as HTMLButtonElement).disabled).toBe(true);

    // 2. 删除节点以 `- legacy` 徽章展示，未注入画布节点列表
    expect(screen.getAllByText("- legacy").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("node-legacy")).toBeNull();

    // 3. 历史态折叠父容器仅内存生效，不调用 saveLayout
    const saveCallsBefore = bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length;
    fireEvent.click(screen.getByTestId("collapse-group"));
    expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_save_layout").length).toBe(saveCallsBefore);

    // 4. 步进到较早帧（shaOld）
    fireEvent.click(screen.getByRole("button", { name: /上一帧/ }));
    await waitFor(() => expect(screen.getByText("aaaaaaa")).toBeTruthy());

    // 5. 后台推送新 headSha（模拟 git commit），不打断当前 shaOld 回放，并展示「有新提交」提示
    bridge.setHistoryData(
      {
        commits: [
          { sha: shaNext, shortSha: "ccccccc", subject: "frame 3: new commit", author: "dev", date: "2026-11-30T11:00:00Z" },
          ...list.commits,
        ],
        headSha: shaNext,
      },
      { [shaNew]: snapNew, [shaOld]: snapOld },
    );
    bridge.pushExternalState(makeState({ version: 2, headSha: shaNext }));
    await waitFor(() => expect(screen.getByText("有新提交")).toBeTruthy());
    // 仍稳稳停在 aaaaaaa 帧，未被拉回最新
    expect(screen.getByText("aaaaaaa")).toBeTruthy();

    // 6. 点击「返回最新（HEAD）」恢复可写态
    fireEvent.click(screen.getByRole("button", { name: /返回最新/ }));
    await waitFor(() => expect(screen.queryByText("历史只读")).toBeNull());
    expect(screen.getByTestId("rf-mock").getAttribute("data-draggable")).toBe("true");
  });

  it("[AC:canvas-4] transforms history diff into history-added/modified highlights and history-removed dashed edge", async () => {
    const state = makeState({
      nodes: [
        {
          id: "a",
          kind: "module",
          name: "A",
          summary: "A",
          maturity: "draft",
          origin: "human",
          reviewed: true,
          axes: {},
          paths: [],
          public: [],
          docs: [],
          interfaces: [],
          criteria: [],
        },
        {
          id: "b",
          kind: "module",
          name: "B",
          summary: "B",
          maturity: "locked",
          origin: "human",
          reviewed: true,
          axes: {},
          paths: [],
          public: [],
          docs: [],
          interfaces: [],
          criteria: [],
        },
      ],
      edges: [],
    });
    const layout = await computeElkLayout(state.nodes, state.edges, {}, new Set(), true);
    const view = transformCanvasView(state, layout, {
      mode: "overview",
      selectedNodeId: null,
      axisFilter: "",
      collapsedIds: new Set(),
      historyDiff: {
        fromSha: "1111111",
        toSha: "2222222",
        nodes: [
          { id: "a", name: "A", kind: "added", nextMaturity: "draft", changedFields: [] },
          { id: "b", name: "B", kind: "modified", previousMaturity: "draft", nextMaturity: "locked", changedFields: ["maturity"] },
        ],
        edges: [
          { id: "a--depends--b", from: "a", to: "b", edgeKind: "depends", kind: "removed", changedFields: [] },
        ],
        rulesChanged: false,
        renames: [],
        summary: { addedNodes: 1, removedNodes: 0, modifiedNodes: 1, addedEdges: 0, removedEdges: 1, modifiedEdges: 0 },
      },
    });
    expect(view.nodes.find((n) => n.id === "a")?.highlight).toBe("history-added");
    expect(view.nodes.find((n) => n.id === "b")?.highlight).toBe("history-modified");
    const removedEdge = view.edges.find((e) => e.kind === "history-removed");
    expect(removedEdge).toBeDefined();
    expect(removedEdge?.dashed).toBe(true);
    expect(removedEdge?.from).toBe("a");
    expect(removedEdge?.to).toBe("b");
  });

  it("[AC:canvas-4] refreshes on focus, supports realityStale rescan button, shared/reset layout, and ProposalPanel auto-notify AI toggle", async () => {
    const state = makeState({
      realityStale: true,
      reconcile: {
        diffs: [],
        counts: { violation: 0, hint: 0, info: 0 },
        coverage: { totalFiles: 2, unownedFiles: 0, ownedRatio: 1 },
        observability: { observable: 0, unobservable: 0, observableRatio: 1 },
        blockedFromVerified: [],
      },
    });
    const bridge = new MockHostBridge(state);

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByTestId("rf-mock")).toBeTruthy());

    // 1. focus 事件触发立即轮询
    const getStateBefore = bridge.toolCalls.filter((c) => c.name === "cartex_app_get_state").length;
    fireEvent(window, new Event("focus"));
    await waitFor(() =>
      expect(bridge.toolCalls.filter((c) => c.name === "cartex_app_get_state").length).toBeGreaterThan(getStateBefore),
    );

    // 2. 切到对账模式并点击「代码已变更 · 🔄 重新扫描」
    fireEvent.click(screen.getByRole("button", { name: /^对账/ }));
    const rescanBtn = await screen.findByRole("button", { name: /代码已变更/ });
    fireEvent.click(rescanBtn);
    await waitFor(() => expect(bridge.toolCalls.some((c) => c.name === "cartex_app_refresh_reality")).toBe(true));

    // 3. 保存为共享布局 & 重置为共享布局
    fireEvent.click(screen.getByRole("button", { name: /保存为共享布局/ }));
    await waitFor(() =>
      expect(
        bridge.toolCalls.some(
          (c) => c.name === "cartex_app_save_layout" && (c.input as { scope?: string }).scope === "shared",
        ),
      ).toBe(true),
    );

    // 4. ProposalPanel 批准后自动通知 AI 继续（默认勾选）
    fireEvent.click(screen.getAllByRole("button", { name: /提议\(1\)/ })[0]!);
    const autoNotifyCheckbox = (await screen.findByLabelText(/批准后自动通知 AI 继续/)) as HTMLInputElement;
    expect(autoNotifyCheckbox.checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "全部批准" }));
    await waitFor(() =>
      expect(
        bridge.actions.some(
          (a) =>
            a.kind === "sendMessage" &&
            typeof a.payload.text === "string" &&
            a.payload.text.includes("我已在 Cartex 画布批准提议 prop-20261130-abc123，请继续后续工作。"),
        ),
      ).toBe(true),
    );
  });

  it("[AC:canvas-4] triggers in-place cartex_app_verify from Toolbar and Inspector", async () => {
    const baseState = makeState();
    const firstMod = baseState.nodes.find((n) => n.kind === "module");
    if (firstMod && firstMod.kind === "module") {
      firstMod.maturity = "locked";
      firstMod.verify_cmd = "pnpm test";
    }
    const bridge = new MockHostBridge(baseState);

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByTestId("rf-mock")).toBeTruthy());

    // 1. 顶栏点击全仓验真
    fireEvent.click(screen.getByRole("button", { name: "▶ 验真" }));
    await waitFor(() =>
      expect(
        bridge.toolCalls.some(
          (c) => c.name === "cartex_app_verify" && (c.input as { nodeId?: string }).nodeId === undefined,
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.getByText(/全仓探针验真通过/)).toBeTruthy());

    // 2. 选中节点并在 Inspector 中点击单节点验真
    if (firstMod) {
      fireEvent.click(screen.getByTestId(`node-${firstMod.id}`));
      const nodeVerifyBtn = await screen.findByRole("button", { name: "▶ 运行探针验真" });
      fireEvent.click(nodeVerifyBtn);
      await waitFor(() =>
        expect(
          bridge.toolCalls.some(
            (c) => c.name === "cartex_app_verify" && (c.input as { nodeId?: string }).nodeId === firstMod.id,
          ),
        ).toBe(true),
      );
    }
  });

  it("[AC:canvas-4] supports single and batch Submit-to-AI actions for notes", async () => {
    const state = makeState({
      notes: [
        { id: "n1", target: { system: true }, status: "open", author: "human", title: "规则一", body: "请检查边界" },
        { id: "n2", target: { system: true }, status: "open", author: "human", title: "规则二", body: "请补全单测" },
      ],
    });
    const bridge = new MockHostBridge(state);

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByTestId("rf-mock")).toBeTruthy());

    // 1. 切到批注收件箱，验证批量提交 2 条 open 批注给 AI
    fireEvent.click(screen.getAllByRole("button", { name: /批注\(2\)/ })[0]!);
    const batchBtn = await screen.findByRole("button", { name: /批量提交给 AI \(2\)/ });
    fireEvent.click(batchBtn);
    await waitFor(() =>
      expect(
        bridge.actions.some(
          (a) =>
            a.kind === "sendMessage" &&
            typeof a.payload.text === "string" &&
            a.payload.text.includes("n1") &&
            a.payload.text.includes("n2"),
        ),
      ).toBe(true),
    );

    // 2. 新建单条批注并点击「▶ 保存并交给 AI」
    const textarea = screen.getByPlaceholderText(/写一条系统级全局批注/);
    fireEvent.change(textarea, { target: { value: "单条立刻处理" } });
    fireEvent.click(screen.getByRole("button", { name: "▶ 保存并交给 AI" }));
    await waitFor(() =>
      expect(
        bridge.actions.some(
          (a) =>
            a.kind === "sendMessage" &&
            typeof a.payload.text === "string" &&
            a.payload.text.includes("单条立刻处理"),
        ),
      ).toBe(true),
    );
  });
});
