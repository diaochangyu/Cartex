import { describe, expect, it } from "vitest";
import type { CanvasState } from "@cartex/core";
import { resolveContractOpenPath } from "../src/components/Inspector.tsx";
import { transformCanvasView } from "../src/graph/transform.ts";
import type { LayoutResult } from "../src/layout/elk.ts";

describe("P10 canvas collapsed container risk bubbling & Inspector contract paths", () => {
  it("bubbles staleCount (even with 0 misaligned), subtreeViolationCount, and pending create_node to collapsed parent", () => {
    const state: CanvasState = {
      version: 1,
      repoRoot: "/repo",
      system: {
        schema: "cartex/v0",
        name: "demo",
        summary: "demo",
        docs: [],
        axes: {},
        rules: [],
        principles: [],
      },
      nodes: [
        {
          id: "grp",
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
          id: "child-a",
          kind: "module",
          name: "Child A",
          summary: "Stale child with 0 misaligned edges",
          parent: "grp",
          maturity: "stale",
          origin: "human",
          reviewed: true,
          axes: {},
          paths: ["a/**"],
          public: ["a/index.ts"],
          docs: [],
          interfaces: [],
          criteria: [],
        },
        {
          id: "child-b",
          kind: "module",
          name: "Child B",
          summary: "Locked child",
          parent: "grp",
          maturity: "locked",
          origin: "human",
          reviewed: true,
          axes: {},
          paths: ["b/**"],
          public: ["b/index.ts"],
          docs: [],
          interfaces: [],
          criteria: [],
        },
      ],
      edges: [],
      milestones: [],
      notes: [],
      alignment: {
        edges: [],
        misaligned: [],
        shouldBeStale: [],
        misalignedDraft: [],
        staleResolved: ["child-a"],
        unrecorded: [],
      },
      reconcile: {
        diffs: [
          {
            kind: "penetration",
            severity: "violation",
            consumer: "child-a",
            provider: "child-b",
            blocksVerified: true,
            proposable: false,
            message: "internal penetration",
          },
        ],
        coverage: { totalFiles: 2, unownedFiles: 0, ownedRatio: 1 },
        observability: { observable: 0, unobservable: 0, observableRatio: 1 },
        blockedFromVerified: ["child-a"],
        counts: { info: 0, hint: 0, violation: 1 },
      },
      coverage: {},
      proposals: [
        {
          id: "prop-new-child",
          createdAt: "2026-12-01T00:00:00Z",
          author: "ai",
          reason: "add child-c under grp",
          zone: "locked",
          status: "pending",
          ops: [
            {
              op: "create_node",
              node: {
                id: "child-c",
                kind: "module",
                name: "Child C",
                summary: "New child",
                parent: "grp",
                maturity: "draft",
                origin: "ai",
                reviewed: false,
                axes: {},
                paths: ["c/**"],
                public: ["c/index.ts"],
                docs: [],
                interfaces: [],
                criteria: [],
              },
            },
          ],
          baseHashes: {},
        },
      ],
      layout: {},
      issues: [],
    };

    const layout: LayoutResult = {
      positions: { grp: { x: 0, y: 0, width: 200, height: 70 } },
      hiddenNodeIds: new Set(["child-a", "child-b"]),
      parentIds: new Set(["grp"]),
      representativeOf: { grp: "grp", "child-a": "grp", "child-b": "grp" },
      visibleEdges: [],
    };

    const view = transformCanvasView(state, layout, {
      mode: "proposals",
      selectedNodeId: null,
      axisFilter: "",
      collapsedIds: new Set(["grp"]),
    });

    expect(view.nodes).toHaveLength(1);
    const grp = view.nodes[0]!;
    expect(grp.staleCount).toBe(1);
    expect(grp.subtreeViolationCount).toBe(1);
    expect(grp.pendingProposalCount).toBe(1);
    expect(grp.highlight).toBe("proposal");
  });

  it("Inspector resolveContractOpenPath resolves .cartex/contracts/* and repo-relative protocol paths accurately", () => {
    expect(resolveContractOpenPath("/repo", "contracts/core/schema.ts")).toBe("/repo/.cartex/contracts/core/schema.ts");
    expect(resolveContractOpenPath("/repo", "api/openapi.yaml")).toBe("/repo/api/openapi.yaml");
    expect(resolveContractOpenPath("/repo", "./proto/svc.proto")).toBe("/repo/proto/svc.proto");
  });
});
