import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CartexError, IntentStore, detectRenames, readIntentGraph, validateDir, type CartexNode, type DependsEdge } from "../src/index.ts";
import { fixture } from "./helpers.ts";

function tempCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-store-"));
  cpSync(fixture("valid"), dir, { recursive: true });
  return dir;
}

describe("store", () => {
  it("reads a .cartex directory into the in-memory model", () => {
    const { graph, issues } = readIntentGraph(fixture("valid"));
    expect(issues).toEqual([]);
    expect(graph.system.name).toBe("Fixture");
    expect([...graph.nodes.keys()].sort()).toEqual(["app-a", "app-b", "base-lib", "llm", "probe-x", "store-db"]);
    expect(graph.edges.get("app-a--depends--base-lib")).toMatchObject({ kind: "depends", from: "app-a", to: "base-lib", uses: ["api"] });
    expect(graph.edges.get("base-lib--accesses--store-db")).toMatchObject({ kind: "accesses", mode: "write" });
    expect(graph.milestones.get("m1")?.targets).toEqual({ "base-lib": "locked", "app-a": "locked" });
    expect(graph.notes.get("n-1")).toMatchObject({ status: "open", target: { node: "app-a", interface: "run" } });
    expect(graph.notes.get("n-1")?.body.trim()).toBe("run 失败时返回什么？");
  });

  it("reports YAML and schema errors with the file name", () => {
    const dir = tempCopy();
    const store = new IntentStore(dir);
    const text = readFileSync(fixture("valid/nodes/llm.yaml"), "utf8").replace("kind: external", "kind: externall");
    writeFileSync(join(dir, "nodes/broken.yaml"), text);
    writeFileSync(join(dir, "nodes/Bad_Name.yaml"), "kind: [unclosed");
    writeFileSync(join(dir, "nodes/unclosed.yaml"), "kind: [unclosed");
    const { issues } = store.read();
    expect(issues.some((i) => i.code === "schema" && i.file === "nodes/broken.yaml")).toBe(true);
    expect(issues.some((i) => i.code === "parse" && i.file === "nodes/unclosed.yaml")).toBe(true);
    expect(issues.some((i) => i.file === "nodes/Bad_Name.yaml")).toBe(true);
  });

  it("[AC:core-2] writes one file per entity and round-trips", () => {
    const dir = tempCopy();
    const store = new IntentStore(dir);
    const { graph } = store.read();
    const node: CartexNode = {
      id: "app-c",
      kind: "module",
      name: "App C",
      summary: "新模块",
      maturity: "draft",
      origin: "ai",
      reviewed: false,
      axes: { layer: "app" },
      paths: ["src/c/**"],
      public: ["src/c/index.ts"],
      docs: [],
      interfaces: [],
      criteria: [{ id: "c-1", text: "启动时打印版本", confirmed: false }],
    };
    store.createNode(node);
    const edge: DependsEdge = { id: "app-c--depends--base-lib", kind: "depends", from: "app-c", to: "base-lib", via: "call", uses: ["api"], origin: "ai", reviewed: false };
    store.createEdge(edge);
    store.align([edge.id], "missing");
    store.saveNote({ id: "n-3", target: { edge: edge.id }, status: "open", author: "ai", body: "为什么需要 api？\n" });
    store.saveMilestone({ ...graph.milestones.get("m1")!, targets: { "app-c": "locked" } });

    expect(readdirSync(join(dir, "nodes"))).toContain("app-c.yaml");
    expect(readdirSync(join(dir, "edges"))).toContain("app-c--depends--base-lib.yaml");
    expect(readFileSync(join(dir, "nodes/app-c.yaml"), "utf8")).not.toMatch(/^id:/m);
    expect(readFileSync(join(dir, "edges/app-c--depends--base-lib.yaml"), "utf8")).not.toMatch(/^(from|to|kind):/m);

    const after = validateDir(dir);
    expect(after.issues).toEqual([]);
    expect(after.graph.nodes.get("app-c")).toEqual(node);
    expect(after.graph.edges.get(edge.id)).toEqual({ ...edge, aligned: { api: after.graph.fingerprints.get("base-lib#api") } });
    expect(after.graph.notes.get("n-3")).toMatchObject({ target: { edge: edge.id }, body: "为什么需要 api？\n" });
    expect(after.graph.milestones.get("m1")?.targets).toEqual({ "app-c": "locked" });
  });

  it("refuses to create an entity whose ID already exists", () => {
    const store = new IntentStore(tempCopy());
    const existing = store.read().graph.nodes.get("app-a")!;
    expect(() => store.createNode(existing)).toThrow(/已存在/);
  });

  it("[AC:core-2] refuses to modify an existing node ID", () => {
    const store = new IntentStore(tempCopy());
    const appB = store.read().graph.nodes.get("app-b")!;
    let error: unknown;
    try {
      store.updateNode("app-b", { ...appB, id: "app-beta" });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CartexError);
    expect((error as CartexError).code).toBe("immutable-id");
    expect((error as CartexError).message).toContain("app-b");
    expect((error as CartexError).message).toContain("app-beta");
    // 改名只改 name 是允许的
    store.updateNode("app-b", { ...appB, name: "App Beta" });
    expect(store.read().graph.nodes.get("app-b")?.name).toBe("App Beta");
  });

  it("[AC:core-2] refuses to change an edge's ends or kind (they form its ID)", () => {
    const store = new IntentStore(tempCopy());
    const e = store.read().graph.edges.get("app-a--depends--base-lib") as DependsEdge;
    expect(() => store.updateEdge(e.id, { ...e, to: "app-b" })).toThrow(/不可修改/);
    expect(() => store.updateEdge(e.id, { ...e, id: "app-a--depends--app-b", to: "app-b" })).toThrow(CartexError);
    store.updateEdge(e.id, { ...e, uses: ["api", "events"] });
    expect((store.read().graph.edges.get(e.id) as DependsEdge).uses).toEqual(["api", "events"]);
  });

  it("[AC:core-2] refuses to change origin", () => {
    const store = new IntentStore(tempCopy());
    const appA = store.read().graph.nodes.get("app-a")!;
    expect(() => store.updateNode("app-a", { ...appA, origin: "ai" })).toThrow(/来源/);
  });

  it("[AC:core-2] deletes existing nodes and edges and throws when missing", () => {
    const store = new IntentStore(tempCopy());
    store.deleteEdge("app-a--depends--base-lib");
    expect(store.read().graph.edges.has("app-a--depends--base-lib")).toBe(false);
    expect(() => store.deleteEdge("app-a--depends--base-lib")).toThrow(/不存在/);
    store.deleteNode("app-b");
    expect(store.read().graph.nodes.has("app-b")).toBe(false);
    expect(() => store.deleteNode("app-b")).toThrow(/不存在/);
  });

  it("[AC:core-2] round-trips system-level notes via saveNote and read", () => {
    const store = new IntentStore(tempCopy());
    store.saveNote({
      id: "sys-note-1",
      target: { system: true },
      status: "open",
      author: "human",
      title: "全局批注",
      body: "跨模块规则说明\n",
    });
    const { graph, issues } = store.read();
    expect(issues).toEqual([]);
    expect(graph.notes.get("sys-note-1")?.target).toEqual({ system: true });
  });
});

describe("detectRenames", () => {
  const node = (name: string) => `kind: module\nname: ${name}\nsummary: 应用\nmaturity: draft\norigin: human\npaths: ["src/a/**"]\n`;
  it("pairs a removed node with a near-identical added node", () => {
    const base = new Map([["app", node("App")], ["gone", "kind: external\nname: Gone\nsummary: 被删除\norigin: human\n"]]);
    const current = new Map([["application", node("Application")]]);
    expect(detectRenames(base, current)).toEqual([{ from: "app", to: "application", similarity: 1 }]);
  });
  it("treats deletions and unrelated additions as such", () => {
    const base = new Map([["app", node("App")]]);
    const current = new Map([["llm", "kind: external\nname: LLM\nsummary: 文本生成\norigin: human\npackages: [openai]\n"]]);
    expect(detectRenames(base, current)).toEqual([]);
  });
});
