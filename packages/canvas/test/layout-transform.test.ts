import { describe, expect, it } from "vitest";
import type { CanvasState } from "@cartex/core";
import { computeIsPortrait } from "../src/App.tsx";
import { aggregateCollapsedGraph, computeElkLayout, transformCanvasView } from "../src/index.ts";

function sampleState(): CanvasState {
  return {
    version: 1,
    system: {
      schema: "cartex/v0",
      name: "Demo",
      summary: "示例系统",
      docs: [],
      axes: { layer: { values: ["foundation", "service", "app"] } },
      rules: [],
      principles: ["意图图只能通过 MCP 或画布修改。"],
    },
    nodes: [
      {
        id: "base",
        kind: "module",
        name: "Base",
        summary: "基础层",
        maturity: "verified",
        origin: "human",
        reviewed: true,
        axes: { layer: "foundation" },
        paths: ["src/base/**"],
        public: ["src/base/index.ts"],
        docs: [],
        interfaces: [{ id: "api", level: "L2", summary: "API", contract: "contracts/base/api.ts" }],
        criteria: [{ id: "b-1", text: "基础正常", confirmed: true }],
      },
      {
        id: "grp",
        kind: "module",
        name: "Group",
        summary: "父容器",
        maturity: "locked",
        origin: "human",
        reviewed: true,
        axes: { layer: "service" },
        paths: [],
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
      {
        id: "child-a",
        kind: "module",
        name: "Child A",
        summary: "子模块 A",
        maturity: "locked",
        origin: "human",
        reviewed: true,
        parent: "grp",
        axes: { layer: "service" },
        paths: ["src/a/**"],
        public: ["src/a/index.ts"],
        docs: [],
        interfaces: [{ id: "svc", level: "L0", summary: "服务" }],
        criteria: [],
      },
      {
        id: "child-b",
        kind: "module",
        name: "Child B",
        summary: "子模块 B",
        maturity: "draft",
        origin: "ai",
        reviewed: false,
        parent: "grp",
        axes: { layer: "service" },
        paths: ["src/b/**"],
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
      {
        id: "app",
        kind: "module",
        name: "App",
        summary: "二跳应用",
        maturity: "locked",
        origin: "human",
        reviewed: true,
        axes: { layer: "app" },
        paths: ["src/app/**"],
        public: [],
        docs: [],
        interfaces: [],
        criteria: [],
      },
    ],
    edges: [
      { id: "child-a--depends--base", from: "child-a", kind: "depends", to: "base", via: "call", uses: ["api"], flow: "to-consumer", origin: "human", reviewed: true },
      { id: "child-b--depends--base", from: "child-b", kind: "depends", to: "base", via: "call", uses: ["api"], origin: "ai", reviewed: false },
      { id: "child-b--depends--child-a", from: "child-b", kind: "depends", to: "child-a", via: "call", uses: ["svc"], origin: "human", reviewed: true },
      { id: "app--depends--child-a", from: "app", kind: "depends", to: "child-a", via: "call", uses: ["svc"], origin: "human", reviewed: true },
    ],
    milestones: [{ id: "m1", name: "M1", total: 2, reached: 1, remaining: [{ node: "app", current: "locked", target: "verified" }] }],
    notes: [],
    alignment: {
      edges: [],
      misaligned: [{ edge: "child-a--depends--base", consumer: "child-a", provider: "base", status: "misaligned", interfaces: [], extraneous: [] }],
      shouldBeStale: ["child-a"],
      misalignedDraft: [],
      staleResolved: [],
      unrecorded: [],
    },
    reconcile: {
      diffs: [
        {
          kind: "undeclared-dependency",
          severity: "violation",
          consumer: "app",
          provider: "base",
          blocksVerified: true,
          proposable: false,
          message: "未声明依赖",
        },
        {
          kind: "unrealized-dependency",
          severity: "info",
          consumer: "child-b",
          provider: "base",
          blocksVerified: false,
          proposable: false,
          edge: "child-b--depends--base",
          message: "未落地依赖",
        },
      ],
      coverage: { totalFiles: 10, unownedFiles: 1, ownedRatio: 0.9 },
      observability: { observable: 4, unobservable: 0, observableRatio: 1 },
      blockedFromVerified: ["app"],
      counts: { info: 1, hint: 0, violation: 1 },
    },
    coverage: {},
    proposals: [
      {
        id: "prop-1",
        createdAt: "2026-11-29T00:00:00.000Z",
        author: "ai",
        reason: "更新 child-b 描述",
        zone: "draft",
        status: "applied",
        ops: [{ op: "update_node", id: "child-b", patch: { summary: "新描述" } }],
        baseHashes: {},
      },
    ],
    layout: { nodes: { base: { x: 42, y: 88 } } },
    issues: [],
  };
}

describe("ELK nested layout & collapsed-edge aggregation", () => {
  it("[AC:canvas-1] computes nested layout preserving manual layout.json coords and aggregates edges when collapsed", async () => {
    const state = sampleState();

    // 展开状态：保留 base 的手动坐标，并正确设置 child-a / child-b 的 parentId
    const expanded = await computeElkLayout(state.nodes, state.edges, state.layout, new Set(), false);
    expect(expanded.positions.base?.x).toBe(42);
    expect(expanded.positions.base?.y).toBe(88);
    expect(expanded.positions["child-a"]?.parentId).toBe("grp");
    expect(expanded.positions["child-b"]?.parentId).toBe("grp");
    expect(expanded.parentIds.has("grp")).toBe(true);

    // 折叠 grp：隐藏子模块、隐藏内部边 child-b→child-a，并把两条到 base 的边汇总为 1 条 grp→base
    const agg = aggregateCollapsedGraph(state.nodes, state.edges, new Set(["grp"]));
    expect(agg.hiddenNodeIds.has("child-a")).toBe(true);
    expect(agg.hiddenNodeIds.has("child-b")).toBe(true);
    const toBase = agg.visibleEdges.find((e) => e.from === "grp" && e.to === "base");
    expect(toBase).toBeDefined();
    expect(toBase?.aggregated).toBe(true);
    expect(toBase?.edges.length).toBe(2);
    // 内部边被折叠消除
    expect(agg.visibleEdges.some((e) => e.from === "grp" && e.to === "grp")).toBe(false);
  });
});

describe("Four view modes & axis filtering", () => {
  it("[AC:canvas-2] transforms overview, impact, diff, and proposals views accurately", async () => {
    const state = sampleState();
    const laid = await computeElkLayout(state.nodes, state.edges, state.layout);

    // 1. overview + 维度筛选
    const ov = transformCanvasView(state, laid, { mode: "overview", selectedNodeId: null, axisFilter: "layer:foundation", collapsedIds: new Set() });
    expect(ov.nodes.find((n) => n.id === "base")?.highlight).toBe("none");
    expect(ov.nodes.find((n) => n.id === "app")?.highlight).toBe("dimmed");
    expect(ov.edges.find((e) => e.id === "child-a--depends--base")?.label).toContain("←数据");

    // 2. impact：选中 base → child-a(direct-stale), child-b(direct-misaligned), app(may-be-affected)
    const imp = transformCanvasView(state, laid, { mode: "impact", selectedNodeId: "base", axisFilter: "", collapsedIds: new Set() });
    expect(imp.impactSummary?.directStale).toEqual(["child-a"]);
    expect(imp.impactSummary?.directMisaligned).toEqual(["child-b"]);
    expect(imp.impactSummary?.mayBeAffected).toEqual(["app"]);
    expect(imp.nodes.find((n) => n.id === "child-a")?.highlight).toBe("direct-stale");
    expect(imp.nodes.find((n) => n.id === "child-b")?.highlight).toBe("direct-misaligned");
    expect(imp.nodes.find((n) => n.id === "app")?.highlight).toBe("may-be-affected");

    // 3. diff：叠加未声明依赖虚拟边，标记阻断变绿节点 app
    const diff = transformCanvasView(state, laid, { mode: "diff", selectedNodeId: null, axisFilter: "", collapsedIds: new Set() });
    expect(diff.nodes.find((n) => n.id === "app")?.highlight).toBe("diff-blocked");
    expect(diff.edges.some((e) => e.kind === "diff-violation" && e.from === "app" && e.to === "base")).toBe(true);
    expect(diff.edges.find((e) => e.id === "child-b--depends--base")?.dashed).toBe(true);

    // 4. proposals：高亮被活跃提议触及的 child-b；且验证父节点 grp 永远排在子节点 child-a/child-b 之前（BUG-2）
    const prop = transformCanvasView(state, laid, { mode: "proposals", selectedNodeId: null, axisFilter: "", collapsedIds: new Set() });
    expect(prop.nodes.find((n) => n.id === "child-b")?.highlight).toBe("proposal");
    expect(prop.nodes.find((n) => n.id === "base")?.highlight).toBe("dimmed");
    const grpIdx = prop.nodes.findIndex((n) => n.id === "grp");
    const childAIdx = prop.nodes.findIndex((n) => n.id === "child-a");
    expect(grpIdx).toBeGreaterThanOrEqual(0);
    expect(grpIdx).toBeLessThan(childAIdx);

    // 5. write_contract 提议在 proposals 视图中能正确高亮契约所属节点 base（BUG-6）
    const stateWithContractProp = {
      ...state,
      proposals: [
        {
          id: "prop-c",
          createdAt: "2026-11-29T00:00:00.000Z",
          author: "ai" as const,
          reason: "改 base 契约",
          zone: "locked" as const,
          status: "pending" as const,
          ops: [{ op: "write_contract" as const, path: "contracts/base/api.ts", content: "export type X = 2;\n" }],
          baseHashes: {},
        },
      ],
    };
    const propContract = transformCanvasView(stateWithContractProp, laid, {
      mode: "proposals",
      selectedNodeId: null,
      axisFilter: "",
      collapsedIds: new Set(),
    });
    expect(propContract.nodes.find((n) => n.id === "base")?.highlight).toBe("proposal");
  });

  it("[AC:canvas-1] supports vertical DOWN layout with compact cards and isolates layout.nodesDown from horizontal layout.nodes", async () => {
    const state = sampleState();
    // layout.nodes 有横向手动坐标 { base: { x: 42, y: 88 } }，但 DOWN 模式读 layout.nodesDown，不应被旧横向坐标拉歪
    const down = await computeElkLayout(state.nodes, state.edges, state.layout, new Set(), false, { direction: "DOWN" });
    expect(down.positions.base?.width).toBe(156);
    expect(down.positions.base?.height).toBe(54);
    expect(down.positions.base?.x === 42 && down.positions.base?.y === 88).toBe(false);

    // 写入 nodesDown 手动坐标后，DOWN 模式保留它而 RIGHT 模式仍保留 layout.nodes
    const bothLayout = { ...state.layout, nodesDown: { base: { x: 11, y: 22 } } };
    const downSaved = await computeElkLayout(state.nodes, state.edges, bothLayout, new Set(), false, { direction: "DOWN" });
    expect(downSaved.positions.base).toMatchObject({ x: 11, y: 22 });
    const rightSaved = await computeElkLayout(state.nodes, state.edges, bothLayout, new Set(), false, { direction: "RIGHT" });
    expect(rightSaved.positions.base).toMatchObject({ x: 42, y: 88 });
  });

  it("[AC:canvas-2] computeIsPortrait obeys width < height * 1.15 with hysteresis and handles 0x0", () => {
    expect(computeIsPortrait(0, 0, null)).toBe(false);
    expect(computeIsPortrait(640, 900, null)).toBe(true); // 0.71 < 1.15
    expect(computeIsPortrait(900, 800, null)).toBe(true); // 1.125 < 1.15
    expect(computeIsPortrait(960, 800, null)).toBe(false); // 1.20 >= 1.15
    expect(computeIsPortrait(560, 420, null)).toBe(false); // 1.33 >= 1.15
    // 滞回区间 1.12 ~ 1.18 保持原态不抖动
    expect(computeIsPortrait(115, 100, true)).toBe(true);
    expect(computeIsPortrait(115, 100, false)).toBe(false);
    expect(computeIsPortrait(119, 100, true)).toBe(false);
    expect(computeIsPortrait(111, 100, false)).toBe(true);
  });

  it("[AC:canvas-1] [AC:canvas-2] rolls up edge openNoteCount on aggregated edges, folded internal edges, and marks diff virtual edges", async () => {
    const state = sampleState();
    state.notes = [
      { id: "ne1", target: { edge: "child-a--depends--base" }, status: "open", author: "human", body: "跨容器边批注" },
      { id: "ne2", target: { edge: "child-b--depends--child-a" }, status: "open", author: "human", body: "容器内部边批注" },
    ];
    const collapsed = new Set(["grp"]);
    const laid = await computeElkLayout(state.nodes, state.edges, state.layout, collapsed);
    const diffView = transformCanvasView(state, laid, {
      mode: "diff",
      selectedNodeId: null,
      selectedEdgeId: "agg:grp-->base",
      axisFilter: "",
      collapsedIds: collapsed,
    });

    const aggEdge = diffView.edges.find((e) => e.id === "agg:grp-->base");
    expect(aggEdge?.openNoteCount).toBe(1);
    expect(aggEdge?.underlyingEdges.map((e) => e.id).sort()).toEqual(["child-a--depends--base", "child-b--depends--base"]);
    expect(aggEdge?.highlighted).toBe(true);

    // 容器内部边 child-b--depends--child-a 被折叠隐藏后，其未关闭批注计入代表节点 grp
    expect(diffView.nodes.find((n) => n.id === "grp")?.openNoteCount).toBe(1);

    // diff 虚拟边 underlyingEdges 为空且携带 diff 对象
    const virt = diffView.edges.find((e) => e.kind === "diff-violation");
    expect(virt?.underlyingEdges).toEqual([]);
    expect(virt?.diff?.consumer).toBe("app");
  });
});
