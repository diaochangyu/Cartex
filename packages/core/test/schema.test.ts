import { describe, expect, it } from "vitest";
import {
  AccessesEdgeFileSchema,
  DependsEdgeFileSchema,
  NodeFileSchema,
  NoteFrontmatterSchema,
  RuleSchema,
  SystemSchema,
  edgeId,
  parseEdgeId,
  type CartexNode,
  type ModuleNode,
} from "../src/index.ts";

describe("schema", () => {
  it("parses and builds edge IDs <from>--<kind>--<to>", () => {
    expect(parseEdgeId("a---depends--b")).toBeNull();
    expect(parseEdgeId("core--accesses--reality-snapshot")).toEqual({ from: "core", kind: "accesses", to: "reality-snapshot" });
    expect(parseEdgeId("a--calls--b")).toBeNull();
    expect(parseEdgeId("a--depends")).toBeNull();
    expect(edgeId("cli", "depends", "core")).toBe("cli--depends--core");
  });

  it("distinguishes the four node kinds by kind", () => {
    const module = NodeFileSchema.parse({ kind: "module", name: "M", summary: "s", maturity: "draft", origin: "human" });
    expect(module.kind).toBe("module");
    expect(module).toMatchObject({ reviewed: false, paths: [], public: [], interfaces: [], criteria: [], axes: {} });
    expect(NodeFileSchema.parse({ kind: "data", name: "D", summary: "s", owner: "m", origin: "human" }).kind).toBe("data");
    expect(NodeFileSchema.parse({ kind: "external", name: "E", summary: "s", origin: "human" }).kind).toBe("external");
    expect(
      NodeFileSchema.parse({ kind: "spike", name: "S", question: "q?", status: "open", origin: "human" }),
    ).toMatchObject({ kind: "spike", conclusion: null });
    expect(NodeFileSchema.safeParse({ kind: "service", name: "x", origin: "human" }).success).toBe(false);
  });

  it("rejects unknown fields so typos are caught", () => {
    const r = NodeFileSchema.safeParse({ kind: "module", name: "M", summary: "s", maturity: "draft", origin: "human", pathz: [] });
    expect(r.success).toBe(false);
  });

  it("rejects invalid maturity, origin and contract level", () => {
    const base = { kind: "module", name: "M", summary: "s", maturity: "draft", origin: "human" };
    expect(NodeFileSchema.safeParse({ ...base, maturity: "done" }).success).toBe(false);
    expect(NodeFileSchema.safeParse({ ...base, origin: "robot" }).success).toBe(false);
    expect(NodeFileSchema.safeParse({ ...base, interfaces: [{ id: "x", level: "L9", summary: "s" }] }).success).toBe(false);
  });

  it("requires exactly one of forbid / only in a rule", () => {
    expect(RuleSchema.safeParse({ id: "r", forbid: { from: "a", to: "b" } }).success).toBe(true);
    expect(RuleSchema.safeParse({ id: "r", only: { to: "llm", from: ["a", "b"] } }).success).toBe(true);
    expect(RuleSchema.safeParse({ id: "r" }).success).toBe(false);
    expect(RuleSchema.safeParse({ id: "r", forbid: { from: "a", to: "b" }, only: { to: "a", from: "b" } }).success).toBe(false);
  });

  it("requires schema: cartex/v0 in system", () => {
    expect(SystemSchema.safeParse({ schema: "cartex/v1", name: "n", summary: "s" }).success).toBe(false);
    expect(SystemSchema.parse({ schema: "cartex/v0", name: "n", summary: "s" })).toMatchObject({ axes: {}, rules: [], principles: [] });
  });

  it("defaults depends edges to via: call and has no edge maturity", () => {
    expect(DependsEdgeFileSchema.parse({ origin: "human" })).toEqual({ via: "call", uses: [], origin: "human", reviewed: false });
    expect(DependsEdgeFileSchema.safeParse({ origin: "human", maturity: "draft" }).success).toBe(false);
  });

  it("accepts an optional data flow on depends but not on accesses", () => {
    expect(DependsEdgeFileSchema.parse({ origin: "human", flow: "to-provider" }).flow).toBe("to-provider");
    expect(DependsEdgeFileSchema.safeParse({ origin: "human", flow: "forward" }).success).toBe(false);
    expect(AccessesEdgeFileSchema.safeParse({ origin: "human", mode: "read", flow: "to-consumer" }).success).toBe(false);
  });

  it("only accepts tool-written 12-hex fingerprints", () => {
    expect(DependsEdgeFileSchema.safeParse({ origin: "human", aligned: { api: "0123456789ab" } }).success).toBe(true);
    expect(DependsEdgeFileSchema.safeParse({ origin: "human", aligned: { api: "v2" } }).success).toBe(false);
  });

  it("validates note targets", () => {
    const ok = { author: "human", target: { node: "core", interface: "schema" } };
    expect(NoteFrontmatterSchema.parse(ok).status).toBe("open");
    expect(NoteFrontmatterSchema.parse({ author: "human", target: { system: true } }).target.system).toBe(true);
    expect(NoteFrontmatterSchema.safeParse({ author: "human", target: { node: "a", edge: "a--depends--b" } }).success).toBe(false);
    expect(NoteFrontmatterSchema.safeParse({ author: "human", target: { system: true, node: "a" } }).success).toBe(false);
    expect(NoteFrontmatterSchema.safeParse({ author: "human", target: { system: true, interface: "x" } }).success).toBe(false);
    expect(NoteFrontmatterSchema.safeParse({ author: "human", target: { edge: "" } }).success).toBe(false);
    expect(NoteFrontmatterSchema.safeParse({ author: "human", target: { edge: "a--depends--b", interface: "x" } }).success).toBe(false);
  });

  it("exports inferred TS types", () => {
    const n: CartexNode = { id: "m", kind: "module", name: "M", summary: "s", maturity: "draft", origin: "human", reviewed: false, axes: {}, paths: [], public: [], docs: [], interfaces: [], criteria: [] };
    const m: ModuleNode | undefined = n.kind === "module" ? n : undefined;
    expect(m?.id).toBe("m");
  });
});
