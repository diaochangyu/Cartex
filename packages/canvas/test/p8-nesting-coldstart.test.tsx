// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState, CartexNode } from "@cartex/core";
import { CartexCanvasApp } from "../src/App.tsx";
import type { HostBridge } from "../src/bridge/types.ts";
import { Inspector } from "../src/components/Inspector.tsx";
import { NodeSearchPopover } from "../src/components/NodeSearchPopover.tsx";
import { computeClientImpact, transformCanvasView } from "../src/graph/transform.ts";
import { computeElkLayout } from "../src/layout/elk.ts";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(cleanup);

function makeNestedState(overrides: Partial<CanvasState> = {}): CanvasState {
  const nodes: CartexNode[] = [
    {
      id: "platform",
      kind: "module",
      name: "Platform",
      summary: "Top-level container",
      maturity: "draft",
      origin: "inferred",
      reviewed: false,
      axes: {},
      paths: [],
      public: [],
      interfaces: [],
      criteria: [],
      docs: [],
    },
    {
      id: "jsx",
      kind: "module",
      name: "JSX Engine",
      summary: "Middle container",
      parent: "platform",
      maturity: "draft",
      origin: "inferred",
      reviewed: false,
      axes: {},
      paths: [],
      public: [],
      interfaces: [],
      criteria: [],
      docs: [],
    },
    {
      id: "jsx-dom",
      kind: "module",
      name: "JSX DOM",
      summary: "Leaf renderer",
      parent: "jsx",
      maturity: "draft",
      origin: "inferred",
      reviewed: false,
      axes: {},
      paths: ["src/jsx/dom/**"],
      public: ["src/jsx/dom/index.ts"],
      interfaces: [{ id: "public-api", level: "L0", summary: "DOM API" }],
      criteria: [],
      docs: [],
    },
    {
      id: "app",
      kind: "module",
      name: "App Shell",
      summary: "Consumer app",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["src/app/**"],
      public: ["src/app/index.ts"],
      interfaces: [{ id: "public-api", level: "L0", summary: "App API" }],
      criteria: [],
      docs: [],
    },
  ];
  return {
    version: 1,
    repoRoot: "/tmp/demo",
    system: { schema: "cartex/v0", name: "Demo", summary: "Demo", docs: [], axes: {}, rules: [], principles: [] },
    nodes,
    edges: [
      {
        id: "app--depends--jsx-dom",
        kind: "depends",
        from: "app",
        to: "jsx-dom",
        via: "call",
        uses: ["public-api"],
        origin: "inferred",
        reviewed: false,
      },
    ],
    milestones: [],
    notes: [],
    alignment: { edges: [], misaligned: [], shouldBeStale: [], misalignedDraft: [], staleResolved: [], unrecorded: [] },
    coverage: {},
    proposals: [],
    layout: { collapsed: ["jsx"] },
    issues: [],
    ...overrides,
  };
}

function makeBridge(initial: CanvasState): { bridge: HostBridge; push: (s: CanvasState) => void } {
  let current = initial;
  const listeners = new Set<(s: CanvasState) => void>();
  const bridge: HostBridge = {
    mode: "mock",
    connect: async () => {},
    getState: async (since) => (since === current.version ? { changed: false, version: current.version } : { changed: true, version: current.version, state: current }),
    reviewProposal: async () => { throw new Error("unused"); },
    setMaturity: async () => { throw new Error("unused"); },
    confirmCriterion: async () => { throw new Error("unused"); },
    updateNote: async () => { throw new Error("unused"); },
    saveLayout: async (layout, scope = "personal") => {
      current = { ...current, version: current.version + 1, layout };
      return { version: current.version, layout, scope, hasPersonalLayoutOverride: scope === "personal" };
    },
    markReviewed: async () => ({ entityKind: "node", id: "x", reviewed: true }),
    openFile: async () => {},
    sendMessage: async () => {},
    updateModelContext: async () => {},
    getCapabilities: () => ({ message: false, updateModelContext: false }),
    onFocus: () => () => {},
    onStatePush: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  return {
    bridge,
    push: (s: CanvasState) => {
      current = s;
      for (const cb of listeners) cb(s);
    },
  };
}

describe("P8 canvas nested layout, parent impact, full-ancestor search, Inspector paths/hierarchy, and cold-start UX", () => {
  it("keeps top >= 68px padding in 3-layer expanded ELK layout in both RIGHT and DOWN directions", async () => {
    const state = makeNestedState({ layout: {} });
    for (const direction of ["RIGHT", "DOWN"] as const) {
      const res = await computeElkLayout(state.nodes, state.edges, {}, new Set(), true, { direction });
      const jsx = res.positions["jsx"]!;
      const dom = res.positions["jsx-dom"]!;
      expect(jsx.y).toBeGreaterThanOrEqual(68);
      expect(dom.y).toBeGreaterThanOrEqual(68);
    }
  });

  it("aggregates descendant impact when a pure container parent is selected and does not dim the container", async () => {
    const state = makeNestedState({ layout: {} });
    const imp = computeClientImpact(state.nodes, state.edges, "platform");
    expect(imp.directStale).toEqual(["app"]);

    const layoutRes = await computeElkLayout(state.nodes, state.edges, {}, new Set(), true, { direction: "RIGHT" });
    const view = transformCanvasView(state, layoutRes, {
      mode: "impact",
      selectedNodeId: "platform",
      axisFilter: "",
      collapsedIds: new Set(),
    });
    expect(view.nodes.find((n) => n.id === "platform")?.highlight).toBe("selected");
    expect(view.nodes.find((n) => n.id === "jsx-dom")?.highlight).toBe("selected");
    expect(view.nodes.find((n) => n.id === "app")?.highlight).toBe("direct-stale");
    // P1-4：展开纯容器时，触发影响的入边 app--depends--jsx-dom 必须高亮而非 dimmed
    const impactEdge = view.edges.find((e) => e.id === "app--depends--jsx-dom");
    expect(impactEdge?.highlighted).toBe(true);
    expect(impactEdge?.dimmed).toBe(false);
  });

  it("does not dim an expanded parent container when a visible descendant is active under axis filter or proposals", async () => {
    const state = makeNestedState({
      layout: {},
      nodes: makeNestedState().nodes.map((n) =>
        n.id === "jsx-dom" && n.kind === "module" ? { ...n, axes: { layer: "view" } } : n,
      ),
    });
    const layoutRes = await computeElkLayout(state.nodes, state.edges, {}, new Set(), true, { direction: "RIGHT" });
    const view = transformCanvasView(state, layoutRes, {
      mode: "overview",
      selectedNodeId: null,
      axisFilter: "layer:view",
      collapsedIds: new Set(),
    });
    expect(view.nodes.find((n) => n.id === "jsx-dom")?.highlight).toBe("none");
    expect(view.nodes.find((n) => n.id === "jsx")?.highlight).toBe("none");
    expect(view.nodes.find((n) => n.id === "platform")?.highlight).toBe("none");
  });

  it("searches across full 3-layer ancestor chain in NodeSearchPopover", () => {
    const state = makeNestedState();
    const onSelect = vi.fn();
    render(<NodeSearchPopover nodes={state.nodes} onSelect={onSelect} onClose={vi.fn()} />);
    const input = screen.getByLabelText("搜索节点 ID、名称或描述");
    fireEvent.change(input, { target: { value: "platform" } });
    // 搜索顶层祖先 platform 应命中孙节点 jsx-dom
    expect(screen.getByText("JSX DOM")).toBeTruthy();
  });

  it("displays node.paths, parent link, and child modules in Inspector", () => {
    const state = makeNestedState();
    const { bridge } = makeBridge(state);
    const onSelectNode = vi.fn();
    const jsxNode = state.nodes.find((n) => n.id === "jsx")!;
    render(
      <Inspector
        state={state}
        node={jsxNode}
        bridge={bridge}
        onSelectNode={onSelectNode}
        onRefresh={async () => {}}
        onError={() => {}}
      />,
    );
    expect(screen.getByText(/纯容器模块/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "platform" }));
    expect(onSelectNode).toHaveBeenCalledWith("platform");
    fireEvent.click(screen.getByRole("button", { name: /JSX DOM/ }));
    expect(onSelectNode).toHaveBeenCalledWith("jsx-dom");
  });

  it("shows empty-state guidance when uninitialized, then applies default collapsed & cold-start banner on 0 -> >0 transition", async () => {
    const emptyState = makeNestedState({ version: 1, uninitialized: true, nodes: [], edges: [], layout: {} });
    const { bridge, push } = makeBridge(emptyState);
    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);

    await waitFor(() => {
      expect(screen.getByText(/当前工作区尚未初始化 Cartex 架构地图/)).toBeTruthy();
    });

    // 模拟 cartex_infer(apply) 落盘后热推送 0 -> >0 节点与默认折叠 layout.collapsed
    push(makeNestedState({ version: 2, uninitialized: false }));

    await waitFor(() => {
      expect(screen.getByText("冷启动草稿")).toBeTruthy();
      expect(screen.getByText(/尚有 3 个待审阅节点/)).toBeTruthy();
    });

    // 用户可手动收起引导条
    fireEvent.click(screen.getByLabelText("收起冷启动引导条"));
    expect(screen.queryByText("冷启动草稿")).toBeNull();
  });
});
