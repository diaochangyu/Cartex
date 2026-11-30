// @vitest-environment jsdom
import React, { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState, NoteTarget } from "@cartex/core";
import { EdgeInspector } from "../src/components/EdgeInspector.tsx";
import { Inspector, toFileUri } from "../src/components/Inspector.tsx";
import { NotePanel, parseEdgeEnds } from "../src/components/NotePanel.tsx";
import { ProposalPanel } from "../src/components/ProposalPanel.tsx";
import { SelectionNotePopover } from "../src/components/SelectionNotePopover.tsx";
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

  it("[AC:canvas-4] EdgeInspector supports agg:* multi-edge selector, depends.flow, accesses.uses, and optional diff evidence line", async () => {
    const state = makeGovernanceState();
    const e1 = {
      id: "svc--depends--core",
      kind: "depends" as const,
      from: "svc",
      to: "core",
      via: "call" as const,
      flow: "both" as const,
      uses: ["api"],
      origin: "human" as const,
      reviewed: true,
    };
    const e2 = {
      id: "svc--accesses--db",
      kind: "accesses" as const,
      from: "svc",
      to: "db",
      mode: "read" as const,
      uses: ["schema"],
      origin: "human" as const,
      reviewed: true,
    };
    state.edges = [e1, e2];
    const bridge = new MockHostBridge(state);

    // 1. agg:* 汇总边选择第二条真实边提交批注
    const aggEdge = {
      id: "agg:svc:core",
      from: "svc",
      to: "core",
      label: "2 条依赖",
      kind: "depends" as const,
      aggregated: true,
      misaligned: false,
      highlighted: false,
      dashed: false,
      dimmed: false,
      openNoteCount: 0,
      underlyingEdges: [e1, e2],
    };
    const aggRender = render(
      <EdgeInspector state={state} edge={aggEdge} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    fireEvent.click(screen.getByText("+ 添加批注"));
    fireEvent.change(screen.getByLabelText("选择批注目标"), {
      target: { value: JSON.stringify({ edge: "svc--accesses--db" }) },
    });
    fireEvent.change(screen.getByPlaceholderText("输入批注内容…"), { target: { value: "针对 db 读访问的批注" } });
    fireEvent.click(screen.getByText("提交批注"));
    await waitFor(() =>
      expect(
        bridge.toolCalls.some(
          (c) =>
            c.name === "cartex_app_update_note" &&
            (c.input as { target?: { edge?: string } })?.target?.edge === "svc--accesses--db",
        ),
      ).toBe(true),
    );
    aggRender.unmount();

    // 2. 单条 depends.flow 与 accesses.uses 展示
    const singleDependsRender = render(
      <EdgeInspector
        state={state}
        edge={{ ...aggEdge, id: e1.id, aggregated: false, underlyingEdges: [e1] }}
        bridge={bridge}
        onRefresh={async () => {}}
        onError={() => {}}
      />,
    );
    expect(screen.getByText("flow: both")).toBeDefined();
    singleDependsRender.unmount();

    const singleAccessesRender = render(
      <EdgeInspector
        state={state}
        edge={{ ...aggEdge, id: e2.id, kind: "accesses", aggregated: false, underlyingEdges: [e2] }}
        bridge={bridge}
        onRefresh={async () => {}}
        onError={() => {}}
      />,
    );
    expect(screen.getByText("schema")).toBeDefined();
    singleAccessesRender.unmount();

    // 3. diff evidence 缺少 line 时不渲染 :undefined
    const diffNoLine = render(
      <EdgeInspector
        state={state}
        edge={{
          ...aggEdge,
          id: "diff-noline",
          kind: "diff-violation",
          aggregated: false,
          underlyingEdges: [],
          diff: {
            kind: "undeclared-dependency",
            severity: "violation",
            consumer: "svc",
            provider: "core",
            blocksVerified: true,
            proposable: false,
            message: "未声明依赖",
            evidence: [{ file: "src/svc/index.ts" }],
          },
        }}
        bridge={bridge}
        onRefresh={async () => {}}
        onError={() => {}}
      />,
    );
    expect(screen.getByText("src/svc/index.ts")).toBeDefined();
    expect(screen.queryByText(/undefined/)).toBeNull();
    diffNoLine.unmount();
  });

  it("SelectionNotePopover attributes target via data-note-target, ignores editable regions, and handles selectionchange debounce + fallback reset", async () => {
    vi.useFakeTimers();
    const annotated: { target: NoteTarget; quote: string }[] = [];

    function Harness({ fallback }: { fallback: NoteTarget }) {
      const ref = useRef<HTMLDivElement | null>(null);
      return (
        <div>
          <div ref={ref} data-testid="panel-scroll">
            <div data-note-target={JSON.stringify({ node: "svc", criterion: "svc-1" })}>
              <span data-testid="crit-text">验收条款正文内容</span>
            </div>
            <textarea data-testid="excluded-input" defaultValue="输入框文本" />
          </div>
          <SelectionNotePopover
            containerRef={ref}
            fallbackTarget={fallback}
            onAnnotateSelection={(target, quote) => annotated.push({ target, quote })}
          />
        </div>
      );
    }

    const { rerender } = render(<Harness fallback={{ node: "svc" }} />);
    const critNode = screen.getByTestId("crit-text").firstChild!;
    const inputEl = screen.getByTestId("excluded-input");

    const mockRect = { left: 120, top: 100, bottom: 120, width: 80, height: 20 };
    const mockSelection = (node: Node, text: string) => {
      const range = {
        commonAncestorContainer: node,
        getBoundingClientRect: () => mockRect,
      };
      vi.spyOn(window, "getSelection").mockReturnValue({
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: node,
        focusNode: node,
        toString: () => text,
        getRangeAt: () => range,
        removeAllRanges: vi.fn(),
      } as unknown as Selection);
    };

    // 1. 仅触发 selectionchange（模拟窄 iframe 拖选越界松手）防抖后弹出气泡并归属 criterion
    mockSelection(critNode, "验收条款正文");
    fireEvent(document, new Event("selectionchange"));
    expect(screen.queryByText("💬 批注选中内容")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByText("💬 批注选中内容")).toBeDefined();

    // 2. fallbackTarget 变化时自动清空残留气泡
    rerender(<Harness fallback={{ node: "other" }} />);
    expect(screen.queryByText("💬 批注选中内容")).toBeNull();

    // 3. 重新触发并点击气泡验证归属 criterion
    fireEvent.mouseUp(document);
    fireEvent.click(screen.getByText("💬 批注选中内容"));
    expect(annotated).toEqual([{ target: { node: "svc", criterion: "svc-1" }, quote: "验收条款正文" }]);

    // 4. 输入框内选区不弹气泡
    mockSelection(inputEl, "输入框文本");
    fireEvent.mouseUp(document);
    expect(screen.queryByText("💬 批注选中内容")).toBeNull();

    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("isolates InlineNotesSection draft state when switching Inspector key across nodes", () => {
    const state = makeGovernanceState();
    const nodeB = { ...state.nodes[0]!, id: "other", name: "Other" };
    state.nodes.push(nodeB);
    const bridge = new MockHostBridge(state);

    const { rerender } = render(
      <Inspector key="svc" state={state} node={state.nodes[0]!} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    fireEvent.click(screen.getByText("+ 添加批注"));
    fireEvent.change(screen.getByPlaceholderText("输入批注内容…"), { target: { value: "节点 A 未提交草稿" } });
    expect((screen.getByPlaceholderText("输入批注内容…") as HTMLTextAreaElement).value).toBe("节点 A 未提交草稿");

    // 切换节点 key 后，草稿输入框已收起且内容彻底隔离
    rerender(
      <Inspector key="other" state={state} node={nodeB} bridge={bridge} onRefresh={async () => {}} onError={() => {}} />,
    );
    expect(screen.queryByPlaceholderText("输入批注内容…")).toBeNull();
  });

  it("handles portrait/landscape ResizeObserver transitions without peek deadlock", async () => {
    const observers: { cb: ResizeObserverCallback; el: Element }[] = [];
    let currentSize = { width: 380, height: 800 };
    const origRO = globalThis.ResizeObserver;
    const origGetBCR = HTMLElement.prototype.getBoundingClientRect;

    globalThis.ResizeObserver = class MockRO {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        observers.push({ cb: this.cb, el });
      }
      unobserve() {}
      disconnect() {}
    };
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList.contains("cx-root")) {
        return {
          width: currentSize.width,
          height: currentSize.height,
          top: 0,
          left: 0,
          right: currentSize.width,
          bottom: currentSize.height,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBCR.call(this);
    };

    try {
      const bridge = new MockHostBridge(makeGovernanceState());
      const { container } = render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);
      await waitFor(() => expect(container.querySelector(".cx-root")).not.toBeNull());

      // 竖屏冷启动：无选中对象时面板自动收起
      expect(container.querySelector(".cx-vp-portrait")).not.toBeNull();
      expect(container.querySelector("aside")).toBeNull();

      // 切入横屏（默认 pinnedByMode.landscape === true）：自动展开右侧分屏，避免卡死
      currentSize = { width: 1200, height: 800 };
      act(() => {
        for (const o of observers) {
          if (o.el.classList.contains("cx-root")) o.cb([], {} as ResizeObserver);
        }
      });
      await waitFor(() => expect(container.querySelector(".cx-vp-landscape")).not.toBeNull());
      expect(container.querySelector("aside.cx-sidebar-flex")).not.toBeNull();
      // 宽屏工具栏包含全局批注快捷入口
      expect(screen.getByText("💬 全局批注")).toBeDefined();

      // 再切回竖屏且无选中对象：自动收起避免浮层遮挡窄画布
      currentSize = { width: 380, height: 800 };
      act(() => {
        for (const o of observers) {
          if (o.el.classList.contains("cx-root")) o.cb([], {} as ResizeObserver);
        }
      });
      await waitFor(() => expect(container.querySelector(".cx-vp-portrait")).not.toBeNull());
      expect(container.querySelector("aside")).toBeNull();
    } finally {
      globalThis.ResizeObserver = origRO;
      HTMLElement.prototype.getBoundingClientRect = origGetBCR;
    }
  });

  it("enforces strict parseEdgeEnds and safe toFileUri when repoRoot is undefined", () => {
    expect(parseEdgeEnds("app-a--depends--base-lib")).toEqual({ from: "app-a", to: "base-lib" });
    expect(parseEdgeEnds("a---depends--b")).toBeNull();
    expect(parseEdgeEnds("a--depends--b--depends--c")).toBeNull();
    expect(parseEdgeEnds("-a--depends--b")).toBeNull();
    expect(toFileUri(undefined, ".cartex/nodes/svc.yaml")).toBeUndefined();
    expect(toFileUri("/workspace/demo", ".cartex/nodes/svc.yaml")).toBe("file:///workspace/demo/.cartex/nodes/svc.yaml");
  });
});
