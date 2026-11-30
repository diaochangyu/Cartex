import { describe, expect, it } from "vitest";
import { impact, parseImpactTarget, propagateStale } from "../src/index.ts";
import { loadFixture, loadRepo, withMaturity } from "./helpers.ts";

describe("impact", () => {
  const g = loadFixture();

  it("parses node and node#interface targets", () => {
    expect(parseImpactTarget("core")).toEqual({ node: "core" });
    expect(parseImpactTarget("core#schema")).toEqual({ node: "core", interface: "schema" });
    expect(() => parseImpactTarget("core#")).toThrow();
    expect(() => parseImpactTarget("a#b#c")).toThrow();
  });

  it("[AC:core-4] lists direct users and farther users as may-be-affected", () => {
    const r = impact(g, "store-db");
    expect(r.direct.map((s) => [s.node, s.roles])).toEqual([["base-lib", ["accessor"]]]);
    expect(r.mayBeAffected.map((m) => [m.node, m.distance])).toEqual([
      ["app-a", 2],
      ["app-b", 2],
    ]);
  });

  it("labels implementers", () => {
    const r = impact(g, "app-a");
    expect(r.direct).toEqual([{ node: "app-b", maturity: "locked", effect: "stale", distance: 1, roles: ["implementer"], via: ["app-b--depends--app-a"], uses: ["run"] }]);
    expect(r.mayBeAffected).toEqual([]);
  });

  it("narrows to users of one interface", () => {
    expect(impact(g, "base-lib#events").direct.map((s) => s.node)).toEqual(["app-b"]);
    expect(impact(g, "base-lib#api").direct.map((s) => s.node)).toEqual(["app-a", "app-b"]);
    // app-b 是唯一使用 events 的模块，而没有模块依赖 app-b
    expect(impact(g, "base-lib#events").mayBeAffected).toEqual([]);
  });

  it("does not propagate along informs", () => {
    expect(impact(g, "probe-x").direct).toEqual([]);
  });

  it("rejects unknown nodes and interfaces", () => {
    expect(() => impact(g, "ghost")).toThrow(/ghost/);
    expect(() => impact(g, "base-lib#nope")).toThrow(/nope/);
  });

  it("[AC:core-4] marks locked direct users stale and draft direct users misaligned", () => {
    const r = impact(g, "base-lib");
    expect(r.direct.map((d) => [d.node, d.maturity, d.effect])).toEqual([
      ["app-a", "draft", "misaligned"],
      ["app-b", "locked", "stale"],
    ]);
    expect(impact(withMaturity(g, { "app-b": "deprecated" }), "base-lib").direct.find((d) => d.node === "app-b")?.effect).toBe("none");
  });

  it("lists all 6 locked/verified direct users of core as stale in this repository", () => {
    const r = impact(loadRepo(), "core");
    expect(r.direct.map((s) => [s.node, s.effect])).toEqual([
      ["canvas", "stale"],
      ["cli", "stale"],
      ["eval", "stale"],
      ["infer", "stale"],
      ["mcp", "stale"],
      ["probes", "stale"],
    ]);
    expect(r.mayBeAffected.map((m) => m.node)).toEqual(["agy-plugin"]);
  });
});

describe("propagateStale", () => {
  const g = loadFixture();

  it("[AC:core-4] marks only locked / verified direct users of the changed contract (one hop)", () => {
    expect(propagateStale(g, [{ node: "store-db", interface: "tables" }])).toEqual(["base-lib"]);
    expect(propagateStale(g, [{ node: "base-lib", interface: "events" }])).toEqual(["app-b"]);
    // app-a 是 draft：不变为 stale
    expect(propagateStale(g, [{ node: "base-lib", interface: "api" }, { node: "app-a", interface: "run" }])).toEqual(["app-b"]);
    expect(propagateStale(withMaturity(g, { "app-a": "verified" }), [{ node: "base-lib", interface: "api" }])).toEqual(["app-a", "app-b"]);
  });

  it("treats a whole-node change (e.g. deprecation) as affecting all direct users", () => {
    expect(propagateStale(withMaturity(g, { "app-a": "locked" }), [{ node: "base-lib" }])).toEqual(["app-a", "app-b"]);
  });

  it("never marks draft or deprecated users stale", () => {
    expect(propagateStale(withMaturity(g, { "app-a": "draft", "app-b": "deprecated" }), [{ node: "base-lib" }])).toEqual([]);
  });

  it("returns nothing when nobody uses the contract", () => {
    expect(propagateStale(g, [{ node: "app-b" }])).toEqual([]);
  });

  it("aggregates descendant leaf consumers when impact() targets a pure container parent", () => {
    const g2 = loadFixture();
    const base = g2.nodes.get("base-lib")!;
    if (base.kind === "module") {
      g2.nodes.set("platform", {
        id: "platform",
        kind: "module",
        name: "Platform",
        summary: "Pure container",
        maturity: "draft",
        origin: "inferred",
        reviewed: false,
        axes: {},
        paths: [],
        public: [],
        interfaces: [],
        criteria: [],
        docs: [],
      });
      g2.nodes.set("base-lib", { ...base, parent: "platform" });
    }
    const r = impact(g2, "platform");
    expect(r.direct.map((d) => d.node)).toEqual(["app-a", "app-b"]);
  });
});
