// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CanvasState,
  CartexNode,
  HistoryAtlasResult,
  HistorySnapshotResult,
  HistoryUnionEdge,
  HistoryUnionNode,
} from "@cartex/core";
import { CartexCanvasApp, MockHostBridge, type HostBridge } from "../src/index.ts";
import {
  buildAcyclicParentMap,
  computeSuperGraphStage,
  projectFrameOntoSuperGraph,
} from "../src/layout/timemachine.ts";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => cleanup());

function makeMod(id: string, overrides: Partial<Extract<CartexNode, { kind: "module" }>> = {}): Extract<CartexNode, { kind: "module" }> {
  return {
    id,
    kind: "module",
    name: id,
    summary: `${id} summary`,
    maturity: "verified",
    origin: "human",
    reviewed: true,
    axes: {},
    paths: [`packages/${id}/src/**`],
    public: [`packages/${id}/src/index.ts`],
    docs: [],
    interfaces: [],
    criteria: [],
    ...overrides,
  };
}

describe("P12 Time Machine v2 Super-Graph layout & immersive UI", () => {
  it("[AC:canvas-1] breaks cyclic historical parent references and keeps surviving node coordinates rock-steady across frames", async () => {
    // 1. DFS 破环：A -> B -> A 必须打破成无环
    const cyclic = buildAcyclicParentMap([
      { id: "a", kind: "module", name: "A", parent: "b" },
      { id: "b", kind: "module", name: "B", parent: "a" },
      { id: "c", kind: "module", name: "C", parent: "missing" },
    ]);
    expect(!(cyclic.a === "b" && cyclic.b === "a")).toBe(true);
    expect(cyclic.c).toBeUndefined();

    // 2. Super-Graph 统一舞台：两帧中存活节点坐标绝对恒定，被删节点以 Ghost 呈现或在折叠时冒泡计数
    const unionNodes: HistoryUnionNode[] = [
      { id: "group", kind: "module", name: "Group" },
      { id: "core", kind: "module", name: "Core" },
      { id: "app", kind: "module", name: "App", parent: "group" },
      { id: "legacy", kind: "module", name: "Legacy", parent: "group" },
    ];
    const unionEdges: HistoryUnionEdge[] = [
      { id: "app--depends--core", from: "app", to: "core", kind: "depends" },
      { id: "legacy--depends--core", from: "legacy", to: "core", kind: "depends" },
    ];
    const stage = await computeSuperGraphStage(unionNodes, unionEdges, ["group", "core", "app"], new Set(), "DOWN");

    const core = makeMod("core");
    const group = makeMod("group", { paths: [] });
    const app = makeMod("app", { parent: "group" });
    const legacy = makeMod("legacy", { parent: "group" });

    // Frame 1：早期尚无 group 容器，app 处于顶层（Reparenting 脱钩安全回退到 absPositions）
    const frame1 = projectFrameOntoSuperGraph(
      stage,
      [core, makeMod("app"), legacy],
      [],
      [],
      new Set(),
    );
    // Frame 2：group 诞生、legacy 被移除（进入 removedNodes → Ghost 卡片）
    const frame2 = projectFrameOntoSuperGraph(
      stage,
      [core, group, app],
      [],
      [legacy],
      new Set(),
    );

    expect(frame1.layoutResult.positions.core).toEqual(frame2.layoutResult.positions.core);
    expect(frame1.layoutResult.positions.app?.parentId).toBeUndefined();
    expect(frame2.layoutResult.positions.app?.parentId).toBe("group");
    expect(frame2.ghostNodeIds.has("legacy")).toBe(true);

    // 折叠 group 时，Ghost 移除节点应冒泡到 group 计数而不漂浮
    const collapsedStage = await computeSuperGraphStage(unionNodes, unionEdges, ["group", "core"], new Set(["group"]), "DOWN");
    const frame2Collapsed = projectFrameOntoSuperGraph(
      collapsedStage,
      [core, group, app],
      [],
      [legacy],
      new Set(["group"]),
    );
    expect(frame2Collapsed.ghostNodeIds.has("legacy")).toBe(false);
    expect(frame2Collapsed.collapsedRemovedCounts.group).toBe(1);
  });

  it("[AC:canvas-4] replaces Toolbar with TimeMachineHeader, renders bottom heat dock, supports A⇄B range mode, Ghost inspection & contract diff", async () => {
    const core = makeMod("core", {
      name: "Core",
      interfaces: [{ id: "api", level: "L2", summary: "API", contract: "contracts/core/api.ts" }],
    });
    const app = makeMod("app", { name: "App" });
    const legacy = makeMod("legacy", {
      name: "Legacy",
      interfaces: [{ id: "old", level: "L2", summary: "Old", contract: "contracts/legacy/old.ts" }],
    });

    const baseState: CanvasState = {
      version: 1,
      repoRoot: "/workspace/demo",
      system: { schema: "cartex/v0", name: "Demo", summary: "s", docs: [], axes: {}, rules: [], principles: [] },
      nodes: [core, app],
      edges: [
        { id: "app--depends--core", from: "app", to: "core", kind: "depends", via: "call", uses: ["api"], origin: "human", reviewed: true },
      ],
      milestones: [],
      notes: [],
      alignment: { edges: [], misaligned: [], shouldBeStale: [], misalignedDraft: [], staleResolved: [], unrecorded: [] },
      coverage: {},
      proposals: [],
      layout: {},
      issues: [],
    };

    const atlas: HistoryAtlasResult = {
      commits: [
        {
          sha: "2222222222222222222222222222222222222222",
          shortSha: "2222222",
          date: "2026-12-01T10:00:00Z",
          author: "Dev",
          subject: "refactor: remove legacy",
          commitBody: "Migrated legacy into app.",
          tags: ["v0.2.0"],
          touchedAdrs: ["docs/adr/0020-host-adapter-spi.md"],
          stats: {
            addedNodes: 1,
            removedNodes: 1,
            modifiedNodes: 1,
            addedEdges: 1,
            removedEdges: 1,
            modifiedEdges: 0,
            contractChanges: 1,
            rulesChanged: false,
            maturityTransitions: 0,
          },
          isMilestoneFrame: true,
          touchedNodeIds: ["app", "core", "legacy"],
        },
        {
          sha: "1111111111111111111111111111111111111111",
          shortSha: "1111111",
          date: "2026-11-30T10:00:00Z",
          author: "Dev",
          subject: "feat: init",
          tags: ["v0.1.0"],
          touchedAdrs: [],
          stats: {
            addedNodes: 2,
            removedNodes: 0,
            modifiedNodes: 0,
            addedEdges: 1,
            removedEdges: 0,
            modifiedEdges: 0,
            contractChanges: 0,
            rulesChanged: false,
            maturityTransitions: 0,
          },
          isMilestoneFrame: true,
          touchedNodeIds: ["core", "legacy"],
        },
      ],
      unionNodes: [
        { id: "core", kind: "module", name: "Core" },
        { id: "app", kind: "module", name: "App" },
        { id: "legacy", kind: "module", name: "Legacy" },
      ],
      unionEdges: [
        { id: "app--depends--core", from: "app", to: "core", kind: "depends" },
      ],
      hasMore: false,
      totalScanned: 2,
      hasWorkingChanges: true,
    };

    const snap2: HistorySnapshotResult = {
      ok: true,
      commit: atlas.commits[0]!,
      prevSha: atlas.commits[1]!.sha,
      state: baseState,
      removedNodes: [legacy],
      commitBody: "Migrated legacy into app.",
      touchedAdrs: ["docs/adr/0020-host-adapter-spi.md"],
      diff: {
        fromSha: atlas.commits[1]!.sha,
        toSha: atlas.commits[0]!.sha,
        nodes: [
          { id: "app", name: "App", kind: "added", nextMaturity: "verified", changedFields: [] },
          { id: "legacy", name: "Legacy", kind: "removed", previousMaturity: "verified", changedFields: [] },
          { id: "core", name: "Core", kind: "modified", changedFields: ["contract"] },
        ],
        edges: [
          { id: "app--depends--core", from: "app", to: "core", edgeKind: "depends", kind: "added", changedFields: [] },
        ],
        rulesChanged: false,
        renames: [],
        summary: { addedNodes: 1, removedNodes: 1, modifiedNodes: 1, addedEdges: 1, removedEdges: 0, modifiedEdges: 0 },
      },
    };

    const bridge: HostBridge = new MockHostBridge(baseState);
    bridge.getHistoryAtlas = vi.fn(async () => atlas);
    bridge.getHistorySnapshot = vi.fn(async () => snap2);
    const contractDiffSpy = vi.fn(async () => ({
      path: "contracts/legacy/old.ts",
      fromSha: atlas.commits[1]!.sha,
      toSha: atlas.commits[0]!.sha,
      unifiedDiff: "--- a/contracts/legacy/old.ts\n+++ b/contracts/legacy/old.ts\n@@ -1,1 +0,0 @@\n-export type Old = 1;",
      addedLines: 0,
      removedLines: 1,
      truncated: false,
    }));
    bridge.getContractDiff = contractDiffSpy;

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);

    // 进入时光机：顶栏原地替换为 TimeMachineHeader，底部渲染热力时间轨与 Git Tag
    const timelineBtn = await screen.findByRole("button", { name: /时间轴/ });
    fireEvent.click(timelineBtn);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "A⇄B" })).toBeTruthy();
      expect(screen.getByText(/v0\.2\.0/)).toBeTruthy();
      expect(screen.getByText("-已移除")).toBeTruthy();
    });

    // 切换 A⇄B 跨版本对比模式，出现基线选择器
    fireEvent.click(screen.getByRole("tab", { name: "A⇄B" }));
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "选择对比基线 A" })).toBeTruthy();
    });

    // 点击 Ghost 移除节点（Legacy）→ Inspector 展示删除前完整定义与懒加载契约 Diff
    fireEvent.click(screen.getByTitle("Legacy"));
    await waitFor(() => {
      expect(screen.getByText(/已移除节点（Ghost 快照）/)).toBeTruthy();
      expect(screen.getByRole("button", { name: /契约 Diff/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /契约 Diff/ }));
    await waitFor(() => {
      expect(contractDiffSpy).toHaveBeenCalledWith(expect.objectContaining({ path: "contracts/legacy/old.ts" }));
      expect(screen.getByText(/-export type Old = 1;/)).toBeTruthy();
    });
  });
});
