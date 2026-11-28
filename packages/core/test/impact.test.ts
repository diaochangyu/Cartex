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

  it("lists direct users as stale and farther users as may-be-affected", () => {
    const r = impact(g, "store-db");
    expect(r.stale.map((s) => [s.node, s.roles])).toEqual([["base-lib", ["accessor"]]]);
    expect(r.mayBeAffected.map((m) => [m.node, m.distance])).toEqual([
      ["app-a", 2],
      ["app-b", 2],
    ]);
  });

  it("labels implementers", () => {
    const r = impact(g, "app-a");
    expect(r.stale).toEqual([{ node: "app-b", distance: 1, roles: ["implementer"], via: ["app-b--depends--app-a"], uses: ["run"] }]);
    expect(r.mayBeAffected).toEqual([]);
  });

  it("narrows to users of one interface", () => {
    expect(impact(g, "base-lib#events").stale.map((s) => s.node)).toEqual(["app-b"]);
    expect(impact(g, "base-lib#api").stale.map((s) => s.node)).toEqual(["app-a", "app-b"]);
    // app-b 是唯一使用 events 的模块，而没有模块依赖 app-b
    expect(impact(g, "base-lib#events").mayBeAffected).toEqual([]);
  });

  it("does not propagate along informs", () => {
    expect(impact(g, "probe-x").stale).toEqual([]);
  });

  it("rejects unknown nodes and interfaces", () => {
    expect(() => impact(g, "ghost")).toThrow(/ghost/);
    expect(() => impact(g, "base-lib#nope")).toThrow(/nope/);
  });

  it("lists probes, infer, eval, mcp, canvas and cli as stale for core in this repository", () => {
    const r = impact(loadRepo(), "core");
    expect(r.stale.map((s) => s.node)).toEqual(["canvas", "cli", "eval", "infer", "mcp", "probes"]);
    expect(r.mayBeAffected.map((m) => m.node)).toEqual(["agy-plugin"]);
  });
});

describe("propagateStale", () => {
  const g = loadFixture();

  it("marks only direct users of the changed contract (one hop)", () => {
    expect(propagateStale(g, [{ node: "store-db", interface: "tables" }])).toEqual(["base-lib"]);
    expect(propagateStale(g, [{ node: "base-lib", interface: "events" }])).toEqual(["app-b"]);
    expect(propagateStale(g, [{ node: "base-lib", interface: "api" }, { node: "app-a", interface: "run" }])).toEqual(["app-a", "app-b"]);
  });

  it("treats a whole-node change (e.g. deprecation) as affecting all direct users", () => {
    expect(propagateStale(g, [{ node: "base-lib" }])).toEqual(["app-a", "app-b"]);
  });

  it("skips deprecated users", () => {
    expect(propagateStale(withMaturity(g, { "app-b": "deprecated" }), [{ node: "base-lib" }])).toEqual(["app-a"]);
  });

  it("returns nothing when nobody uses the contract", () => {
    expect(propagateStale(g, [{ node: "app-b" }])).toEqual([]);
  });
});
