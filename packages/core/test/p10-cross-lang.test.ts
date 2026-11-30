import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IntentStore,
  alignmentReport,
  isObservable,
  reconcile,
  resolveContractFile,
  validateDir,
  type DependsEdge,
  type RealityGraph,
} from "../src/index.ts";

const tempDirs: string[] = [];
function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-p10-core-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("P10 cross-language contracts & via: rpc/event observability", () => {
  it("treats via: rpc, event, and data as unobservable and never blocks verified", () => {
    const repo = makeTempRepo();
    const cartexDir = join(repo, ".cartex");
    mkdirSync(join(repo, "api"), { recursive: true });
    writeFileSync(join(repo, "api/openapi.yaml"), "openapi: 3.1.0\ninfo:\n  title: Orders\n  version: 1.0.0\n");

    const store = new IntentStore(cartexDir);
    store.saveSystem({
      schema: "cartex/v0",
      name: "polyglot",
      summary: "TS + Python polyglot system",
      docs: [],
      axes: {},
      rules: [],
      principles: [],
    });
    store.createNode({
      id: "web",
      kind: "module",
      name: "Web Frontend",
      summary: "TS frontend",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["web/**"],
      public: ["web/index.ts"],
      docs: [],
      interfaces: [],
      criteria: [],
    });
    store.createNode({
      id: "orders-py",
      kind: "module",
      name: "Orders API",
      summary: "Python backend",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["orders/**"],
      public: ["orders/__init__.py"],
      docs: [],
      interfaces: [
        { id: "http-api", level: "L2", summary: "OpenAPI contract", contract: "api/openapi.yaml" },
        { id: "order-events", level: "L0", summary: "Order events" },
      ],
      criteria: [],
    });

    const rpcEdge: DependsEdge = {
      id: "web--depends--orders-py",
      kind: "depends",
      from: "web",
      to: "orders-py",
      via: "rpc",
      uses: ["http-api"],
      origin: "human",
      reviewed: true,
    };
    store.createEdge(rpcEdge);
    store.align("all-edges", "missing");

    const val = validateDir(cartexDir, { repoRoot: repo });
    expect(val.ok).toBe(true);
    expect(isObservable(val.graph, rpcEdge)).toBe(false);
    expect(isObservable(val.graph, { ...rpcEdge, via: "event" })).toBe(false);
    expect(isObservable(val.graph, { ...rpcEdge, via: "data" })).toBe(false);
    expect(isObservable(val.graph, { ...rpcEdge, via: "call" })).toBe(true);

    const reality: RealityGraph = {
      dependencies: [],
      penetrations: [],
      unownedFiles: [],
      totalFiles: 2,
    };
    const rec = reconcile(val.graph, reality);
    expect(rec.counts.violation).toBe(0);
    expect(rec.blockedFromVerified).toEqual([]);
    expect(rec.diffs).toHaveLength(1);
    expect(rec.diffs[0]).toMatchObject({
      kind: "unobservable-dependency",
      severity: "info",
      blocksVerified: false,
    });
    expect(rec.diffs[0]!.message).toContain("via: rpc");

    // 修改仓内只读契约文件 api/openapi.yaml 必须精准触发 misaligned 与 shouldBeStale
    writeFileSync(join(repo, "api/openapi.yaml"), "openapi: 3.1.0\ninfo:\n  title: Orders\n  version: 2.0.0\n");
    const after = store.read().graph;
    const align = alignmentReport(after);
    expect(align.misaligned).toHaveLength(1);
    expect(align.shouldBeStale).toEqual(["web"]);
  });

  it("prioritizes .cartex/contracts/... over repoRoot and rejects traversal/absolute paths", () => {
    const repo = makeTempRepo();
    const cartexDir = join(repo, ".cartex");
    mkdirSync(join(cartexDir, "contracts/api"), { recursive: true });
    mkdirSync(join(repo, "contracts/api"), { recursive: true });
    mkdirSync(join(repo, "proto"), { recursive: true });
    writeFileSync(join(cartexDir, "contracts/api/svc.ts"), "export type A = 1;");
    writeFileSync(join(repo, "contracts/api/svc.ts"), "export type A = 2;");
    writeFileSync(join(repo, "proto/svc.proto"), "syntax = \"proto3\";");

    expect(resolveContractFile("contracts/api/svc.ts", cartexDir, repo)).toBe(join(cartexDir, "contracts/api/svc.ts"));
    expect(resolveContractFile("proto/svc.proto", cartexDir, repo)).toBe(join(repo, "proto/svc.proto"));
    expect(resolveContractFile("../escape.proto", cartexDir, repo)).toBeNull();
    expect(resolveContractFile("/etc/passwd", cartexDir, repo)).toBeNull();
  });

  it("passes explicit repoRoot through IntentStore and validateDir when cartexDir is detached from repoRoot", () => {
    const repo = makeTempRepo();
    const detachedStageDir = makeTempRepo();
    mkdirSync(join(repo, "api"), { recursive: true });
    const contractText = "openapi: 3.1.0\ninfo:\n  title: Detached\n";
    writeFileSync(join(repo, "api/openapi.yaml"), contractText);

    const store = new IntentStore(detachedStageDir, repo);
    store.saveSystem({
      schema: "cartex/v0",
      name: "detached",
      summary: "detached cartexDir test",
      docs: [],
      axes: {},
      rules: [],
      principles: [],
    });
    store.createNode({
      id: "web",
      kind: "module",
      name: "Web",
      summary: "Web",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["web/**"],
      public: ["web/index.ts"],
      docs: [],
      interfaces: [],
      criteria: [],
    });
    store.createNode({
      id: "svc",
      kind: "module",
      name: "Svc",
      summary: "Svc",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["svc/**"],
      public: ["svc/main.go"],
      docs: [],
      interfaces: [{ id: "http", level: "L2", summary: "HTTP", contract: "api/openapi.yaml" }],
      criteria: [],
    });
    store.createEdge({
      id: "web--depends--svc",
      kind: "depends",
      from: "web",
      to: "svc",
      via: "rpc",
      uses: ["http"],
      origin: "human",
      reviewed: true,
    });
    store.align("all-edges", "missing");

    const val = validateDir(detachedStageDir, { repoRoot: repo });
    expect(val.ok).toBe(true);
    expect(alignmentReport(val.graph).misaligned).toEqual([]);
    // 修改 repoRoot 下的协议文件必须命中真实内容指纹而非 missing:
    writeFileSync(join(repo, "api/openapi.yaml"), `${contractText}  version: 2.0.0\n`);
    const valAfter = validateDir(detachedStageDir, { repoRoot: repo });
    expect(alignmentReport(valAfter.graph).shouldBeStale).toEqual(["web"]);
  });
});
