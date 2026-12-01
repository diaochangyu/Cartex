// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasState, CartexEdge, CartexNode } from "@cartex/core";
import { isIsolatedDeprecatedNode } from "../src/graph/transform.ts";
import { CartexCanvasApp, MockHostBridge, type HostBridge } from "../src/index.ts";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => cleanup());

function makeModule(id: string, overrides: Partial<Extract<CartexNode, { kind: "module" }>> = {}): Extract<CartexNode, { kind: "module" }> {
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

function makeState(): CanvasState {
  const core = makeModule("core", { name: "Core", maturity: "verified" });
  const hosts = makeModule("hosts", { name: "Host Adapters", maturity: "draft" });
  const legacy = makeModule("agy-plugin", {
    name: "agy Plugin",
    maturity: "deprecated",
    paths: [],
    public: [],
  });
  const activeDep = makeModule("old-active", {
    name: "Old Active",
    maturity: "deprecated",
    paths: ["packages/old-active/**"],
  });

  return {
    version: 1,
    repoRoot: "/workspace/cartex",
    availableWorkspaces: [
      { repoRoot: "/workspace/cartex", name: "Cartex", initialized: true, active: true },
      { repoRoot: "/workspace/other", name: "OtherRepo", initialized: false, active: false },
    ],
    workspacePinned: false,
    system: {
      schema: "cartex/v0",
      name: "Cartex",
      summary: "Architecture map",
      docs: [],
      axes: {},
      rules: [],
      principles: [],
    },
    nodes: [core, hosts, legacy, activeDep],
    edges: [
      {
        id: "hosts--depends--core",
        from: "hosts",
        to: "core",
        kind: "depends",
        via: "call",
        uses: [],
        origin: "human",
        reviewed: true,
      },
    ],
    milestones: [],
    notes: [],
    alignment: { edges: [], misaligned: [], shouldBeStale: [], misalignedDraft: [], staleResolved: [], unrecorded: [] },
    coverage: {},
    proposals: [],
    layout: {},
    issues: [],
  };
}

describe("Persistent bottom bar, workspace capsule & isolated deprecated hiding", () => {
  it("[AC:canvas-2] identifies isolated deprecated nodes accurately", () => {
    const isolated = makeModule("agy-plugin", { maturity: "deprecated", paths: [] });
    const withPaths = makeModule("legacy-code", { maturity: "deprecated", paths: ["src/legacy/**"] });
    const withEdge = makeModule("legacy-dep", { maturity: "deprecated", paths: [] });
    const lockedEmpty = makeModule("locked-empty", { maturity: "locked", paths: [] });
    const parentDep = makeModule("parent-dep", { maturity: "deprecated", paths: [] });
    const child = makeModule("child-mod", { maturity: "draft", parent: "parent-dep" });
    const consumer = makeModule("consumer");
    const edges: CartexEdge[] = [
      {
        id: "consumer--depends--legacy-dep",
        from: "consumer",
        to: "legacy-dep",
        kind: "depends",
        via: "call",
        uses: [],
        origin: "human",
        reviewed: true,
      },
    ];
    const allNodes: CartexNode[] = [isolated, withPaths, withEdge, lockedEmpty, parentDep, child, consumer];

    expect(isIsolatedDeprecatedNode(isolated, edges, allNodes)).toBe(true);
    expect(isIsolatedDeprecatedNode(withPaths, edges, allNodes)).toBe(false);
    expect(isIsolatedDeprecatedNode(withEdge, edges, allNodes)).toBe(false);
    expect(isIsolatedDeprecatedNode(lockedEmpty, edges, allNodes)).toBe(false);
    expect(isIsolatedDeprecatedNode(parentDep, edges, allNodes)).toBe(false);
  });

  it("[AC:canvas-4] renders persistent bottom bar on fresh open, supports workspace capsule popover, and hides isolated deprecated nodes by default", async () => {
    const initial = makeState();
    const bridge: HostBridge = new MockHostBridge(initial);
    const switchSpy = vi.fn(async (repoRoot: string) => ({
      changed: true as const,
      version: 2,
      state: { ...initial, version: 2, repoRoot },
    }));
    const pinSpy = vi.fn(async (pinned: boolean) => ({
      changed: true as const,
      version: 3,
      state: { ...initial, version: 3, workspacePinned: pinned },
    }));
    bridge.switchWorkspace = switchSpy;
    bridge.setWorkspacePinned = pinSpy;

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);

    // Persistent bottom bar appears immediately with nothing selected; top workspace banner is gone
    const bottomBar = await screen.findByRole("contentinfo", { name: "底部信息栏" });
    expect(bottomBar.textContent).toContain("1/2 verified");
    expect(screen.queryByRole("region", { name: "工作区切换" })).toBeNull();

    // Isolated deprecated node (agy-plugin) is hidden by default, while deprecated node with paths (old-active) remains visible
    await waitFor(() => {
      expect(screen.getByText("Old Active")).toBeTruthy();
      expect(screen.queryByText("agy Plugin")).toBeNull();
    });

    // Clicking bottom bar reveal link shows the hidden isolated deprecated node
    const revealBtn = screen.getByRole("button", { name: "隐1废弃" });
    fireEvent.click(revealBtn);
    await waitFor(() => {
      expect(screen.getByText("agy Plugin")).toBeTruthy();
    });

    // Clicking workspace capsule opens upward menu with workspace switch & pin lock
    const capsule = screen.getByRole("button", { name: "切换或锁定工作区" });
    fireEvent.click(capsule);
    const menu = screen.getByRole("menu", { name: "工作区切换菜单" });
    expect(menu.textContent).toContain("OtherRepo");

    fireEvent.click(screen.getByRole("menuitem", { name: /OtherRepo/ }));
    await waitFor(() => {
      expect(switchSpy).toHaveBeenCalledWith("/workspace/other");
    });

    fireEvent.click(screen.getByRole("button", { name: "切换或锁定工作区" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /锁定当前项目/ }));
    await waitFor(() => {
      expect(pinSpy).toHaveBeenCalledWith(true);
    });
  });

  it("[AC:canvas-4] lists ALL Hub workspaces on uninitialized landing screen even when none are initialized yet", async () => {
    const uninitState: CanvasState = {
      ...makeState(),
      uninitialized: true,
      nodes: [],
      edges: [],
      repoRoot: "/home/orca/projects/repo-a",
      availableWorkspaces: [
        { repoRoot: "/home/orca/projects/repo-a", name: "repo-a", initialized: false, active: true },
        { repoRoot: "/home/orca/projects/repo-b", name: "repo-b", initialized: false, active: false },
        { repoRoot: "/home/orca/projects/repo-c", name: "repo-c", initialized: false, active: false },
      ],
    };
    const bridge: HostBridge = new MockHostBridge(uninitState);
    const switchSpy = vi.fn(async (repoRoot: string) => ({
      changed: true as const,
      version: 2,
      state: { ...uninitState, version: 2, repoRoot },
    }));
    bridge.switchWorkspace = switchSpy;

    render(<CartexCanvasApp bridge={bridge} pollIntervalMs={0} />);

    // 空状态欢迎页直接展示全部 3 个未初始化 Hub 项目，且底部胶囊带总数 (3)
    expect(await screen.findByText(/Hub 已发现 3 个项目/)).toBeTruthy();
    const repoBBtn = screen.getByRole("button", { name: /repo-b/ });
    expect(screen.getByRole("button", { name: /repo-c/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换或锁定工作区" }).textContent).toContain("(3)");

    fireEvent.click(repoBBtn);
    await waitFor(() => {
      expect(switchSpy).toHaveBeenCalledWith("/home/orca/projects/repo-b");
    });
  });
});
