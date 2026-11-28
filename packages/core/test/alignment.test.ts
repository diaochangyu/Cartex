import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IntentStore, alignmentReport, fingerprintOf, readIntentGraph, validateDir, type DependsEdge } from "../src/index.ts";
import { fixture, loadFixture, withMaturity } from "./helpers.ts";

function tempCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-align-"));
  cpSync(fixture("valid"), dir, { recursive: true });
  return dir;
}

function rewrite(file: string, from: string, to: string): void {
  const text = readFileSync(file, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${file}`);
  writeFileSync(file, text.replace(from, to));
}

describe("contract alignment (ADR-0013)", () => {
  it("computes a fingerprint per interface from its summary (L0/L1)", () => {
    const g = loadFixture();
    expect(g.fingerprints.get("base-lib#api")).toBe(fingerprintOf("summary:基础 API"));
    expect(g.fingerprints.size).toBe(5); // api、events、run、tables、complete
  });

  it("reports the valid fixture as fully aligned", () => {
    const r = alignmentReport(loadFixture());
    expect(r.edges.map((e) => e.status)).toEqual(Array(5).fill("aligned"));
    expect(r.misaligned).toEqual([]);
    expect(r.unrecorded).toEqual([]);
  });

  it("[AC:core-4] marks direct users misaligned when a provider contract changes; only locked / verified should become stale", () => {
    const dir = tempCopy();
    rewrite(join(dir, "nodes/base-lib.yaml"), '"基础 API"', '"基础 API，新增分页"');
    const g = readIntentGraph(dir).graph;
    const r = alignmentReport(g);
    expect(r.misaligned.map((e) => e.edge)).toEqual(["app-a--depends--base-lib", "app-b--depends--base-lib"]);
    expect(r.shouldBeStale).toEqual(["app-b"]); // locked
    expect(r.misalignedDraft).toEqual(["app-a"]); // draft：成熟度不变
    // 只改 events 之外的接口，不影响只用 events 的依赖；更远的节点不受影响（只传一层）
    expect(r.misaligned[1]!.interfaces.map((i) => [i.interface, i.status])).toEqual([
      ["api", "misaligned"],
      ["events", "aligned"],
    ]);
  });

  it("does not react to changes that are not contract changes", () => {
    const dir = tempCopy();
    rewrite(join(dir, "nodes/base-lib.yaml"), "summary: 基础库。", "summary: 基础库（内部重写）。");
    rewrite(join(dir, "nodes/base-lib.yaml"), "level: L0, summary: \"基础 API\"", "level: L1, summary: \"基础 API\"");
    expect(alignmentReport(readIntentGraph(dir).graph).misaligned).toEqual([]);
  });

  it("uses the contract file content for L2/L3 interfaces", () => {
    const dir = tempCopy();
    mkdirSync(join(dir, "contracts/base-lib"), { recursive: true });
    writeFileSync(join(dir, "contracts/base-lib/api.ts"), "export interface Api { get(id: string): string }\n");
    rewrite(join(dir, "nodes/base-lib.yaml"), 'level: L0, summary: "基础 API"', 'level: L2, summary: "基础 API", contract: contracts/base-lib/api.ts');
    const store = new IntentStore(dir);
    store.align("all-edges", "all");
    expect(alignmentReport(store.read().graph).misaligned).toEqual([]);
    writeFileSync(join(dir, "contracts/base-lib/api.ts"), "export interface Api { get(id: string): number }\n");
    expect(alignmentReport(store.read().graph).misaligned.map((e) => e.edge)).toEqual(["app-a--depends--base-lib", "app-b--depends--base-lib"]);
  });

  it("align --missing builds a baseline without hiding existing misalignment; align re-aligns", () => {
    const dir = tempCopy();
    const store = new IntentStore(dir);
    // 模拟还没有建立基线的依赖
    writeFileSync(join(dir, "edges/app-b--depends--app-a.yaml"), "via: implements\nuses: [run]\norigin: human\nreviewed: true\n");
    rewrite(join(dir, "nodes/base-lib.yaml"), '"基础 API"', '"基础 API v2"');
    expect(alignmentReport(store.read().graph).unrecorded).toEqual(["app-b--depends--app-a"]);

    expect(store.align("all-edges", "missing")).toEqual(["app-b--depends--app-a"]);
    const after = alignmentReport(store.read().graph);
    expect(after.unrecorded).toEqual([]);
    expect(after.misaligned.map((e) => e.edge)).toEqual(["app-a--depends--base-lib", "app-b--depends--base-lib"]);

    expect(store.align(["app-a--depends--base-lib"])).toEqual(["app-a--depends--base-lib"]);
    expect(alignmentReport(store.read().graph).misaligned.map((e) => e.edge)).toEqual(["app-b--depends--base-lib"]);
    expect(validateDir(dir).ok).toBe(true);
  });

  it("drops fingerprints of interfaces no longer used when re-aligning", () => {
    const dir = tempCopy();
    rewrite(join(dir, "edges/app-b--depends--base-lib.yaml"), "  - events\n", "");
    const store = new IntentStore(dir);
    expect(alignmentReport(store.read().graph).edges.find((e) => e.edge === "app-b--depends--base-lib")?.extraneous).toEqual(["events"]);
    store.align(["app-b--depends--base-lib"]);
    expect((store.read().graph.edges.get("app-b--depends--base-lib") as DependsEdge).aligned).toEqual({ api: expect.any(String) });
  });

  it("reports stale nodes without misaligned dependencies as resolvable", () => {
    expect(alignmentReport(withMaturity(loadFixture(), { "app-b": "stale" })).staleResolved).toEqual(["app-b"]);
  });
});
