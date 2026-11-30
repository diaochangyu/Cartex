import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { IntentStore } from "@cartex/core";
import {
  CartexRuntime,
  createCartexMcpServer,
  listCartexHistory,
  loadCartexSnapshot,
  submitProposal,
} from "../src/index.ts";
import { validateInferRepoRoot } from "../src/infer-tool.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "cartex-p10-mcp-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("P10 MCP progressive overview, repo-relative contracts & project markers", () => {
  it("auto-enables compact mode on >30 nodes, keeps risk nodes, and supports parent drill-down & expandAll", async () => {
    const repo = makeTempDir();
    const cartexDir = join(repo, ".cartex");
    const store = new IntentStore(cartexDir);
    store.saveSystem({
      schema: "cartex/v0",
      name: "large-repo",
      summary: "35-node repo",
      docs: [],
      axes: {},
      rules: [],
      principles: [],
    });
    store.createNode({
      id: "group-a",
      kind: "module",
      name: "Group A",
      summary: "Pure container",
      maturity: "draft",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: [],
      public: [],
      docs: [],
      interfaces: [],
      criteria: [],
    });
    for (let i = 1; i <= 32; i++) {
      store.createNode({
        id: `mod-${i}`,
        kind: "module",
        name: `Mod ${i}`,
        summary: `Child ${i}`,
        parent: "group-a",
        maturity: i === 5 ? "stale" : "draft",
        origin: "human",
        reviewed: true,
        axes: {},
        paths: [`src/m${i}/**`],
        public: [`src/m${i}/index.ts`],
        docs: [],
        interfaces: [],
        criteria: [],
      });
    }

    const inst = createCartexMcpServer({ cartexDir, repoRoot: repo });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await inst.server.connect(sT);
    const client = new Client({ name: "test", version: "0.0.1" });
    await client.connect(cT);

    const compactRes = await client.callTool({ name: "cartex_overview", arguments: {} });
    const sc = compactRes.structuredContent as any;
    expect(sc.compact).toBe(true);
    expect(sc.totalNodes).toBe(33);
    // 仅展示顶层容器 group-a + 风险节点 mod-5（stale）
    expect(sc.nodes.map((n: any) => n.id)).toEqual(["group-a", "mod-5"]);
    expect(sc.nodes[0].childCount).toBe(32);
    expect(sc.nodes[0].subtreeSummary.staleCount).toBe(1);

    const drillRes = await client.callTool({ name: "cartex_overview", arguments: { parent: "group-a" } });
    const scDrill = drillRes.structuredContent as any;
    expect(scDrill.compact).toBe(false);
    expect(scDrill.nodes).toHaveLength(32);

    const fullRes = await client.callTool({ name: "cartex_overview", arguments: { expandAll: true } });
    const scFull = fullRes.structuredContent as any;
    expect(scFull.compact).toBe(false);
    expect(scFull.nodes).toHaveLength(33);

    await client.close();
    await inst.server.close();
  });

  it("computeDiskDigest bumps version when repo-relative contract changes, history reads it from Git, and write_contract stays locked to contracts/", () => {
    const repo = makeTempDir();
    const cartexDir = join(repo, ".cartex");
    mkdirSync(join(repo, "api"), { recursive: true });
    writeFileSync(join(repo, "api/openapi.yaml"), "openapi: 3.1.0\ninfo:\n  version: 1.0.0\n");

    const store = new IntentStore(cartexDir);
    store.saveSystem({
      schema: "cartex/v0",
      name: "svc",
      summary: "svc",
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
      id: "api",
      kind: "module",
      name: "API",
      summary: "API",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["api-src/**"],
      public: ["api-src/main.py"],
      docs: [],
      interfaces: [{ id: "rest", level: "L2", summary: "REST", contract: "api/openapi.yaml" }],
      criteria: [],
    });
    store.createEdge({
      id: "web--depends--api",
      kind: "depends",
      from: "web",
      to: "api",
      via: "rpc",
      uses: ["rest"],
      origin: "human",
      reviewed: true,
    });
    store.align("all-edges", "missing");

    // 1. write_contract 严禁写仓内业务协议文件，必须锁死 .cartex/contracts/
    const rt = new CartexRuntime(cartexDir, repo);
    expect(() =>
      submitProposal(
        rt,
        {
          reason: "try escape write_contract",
          ops: [{ op: "write_contract", path: "api/openapi.yaml", content: "hacked" }],
        },
        () => [],
      ),
    ).toThrow(/contracts\//);

    // 2. 修改 api/openapi.yaml 必须触发 computeDiskDigest 版本号递增
    const v1 = rt.getVersion();
    writeFileSync(join(repo, "api/openapi.yaml"), "openapi: 3.1.0\ninfo:\n  version: 2.0.0\n");
    const v2 = rt.getVersion();
    expect(v2).toBeGreaterThan(v1);

    // 3. Git 历史快照能从提交中拉取仓内协议文件并计算真实对齐指纹
    execFileSync("git", ["-C", repo, "init", "-q"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    store.align("all-edges", "all");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init with openapi"]);

    const hist = listCartexHistory(repo, cartexDir);
    expect(hist.commits).toHaveLength(1);
    const snap = loadCartexSnapshot(repo, cartexDir, hist.commits[0]!.sha);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.state.alignment.misaligned).toEqual([]);
    }
  });

  it("history.ts resolves repo-relative contracts when repoRoot is a Git subdirectory", () => {
    const gitRoot = makeTempDir("cartex-p10-git-sub-");
    const subRepo = join(gitRoot, "apps", "subapp");
    const cartexDir = join(subRepo, ".cartex");
    mkdirSync(join(subRepo, "api"), { recursive: true });
    writeFileSync(join(subRepo, "api/openapi.yaml"), "openapi: 3.1.0\ninfo:\n  title: SubApp\n");

    const store = new IntentStore(cartexDir, subRepo);
    store.saveSystem({
      schema: "cartex/v0",
      name: "subapp",
      summary: "subapp",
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
      id: "api",
      kind: "module",
      name: "API",
      summary: "API",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["api-src/**"],
      public: ["api-src/main.py"],
      docs: [],
      interfaces: [{ id: "rest", level: "L2", summary: "REST", contract: "api/openapi.yaml" }],
      criteria: [],
    });
    store.createEdge({
      id: "web--depends--api",
      kind: "depends",
      from: "web",
      to: "api",
      via: "rpc",
      uses: ["rest"],
      origin: "human",
      reviewed: true,
    });
    store.align("all-edges", "all");

    execFileSync("git", ["-C", gitRoot, "init", "-q"]);
    execFileSync("git", ["-C", gitRoot, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", gitRoot, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", gitRoot, "add", "."]);
    execFileSync("git", ["-C", gitRoot, "commit", "-q", "-m", "init subapp"]);

    const hist = listCartexHistory(subRepo, cartexDir);
    expect(hist.commits).toHaveLength(1);
    const snap = loadCartexSnapshot(subRepo, cartexDir, hist.commits[0]!.sha);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.state.alignment.misaligned).toEqual([]);
    }
  });

  it("validateInferRepoRoot accepts Python/Go/Rust project markers", () => {
    for (const marker of ["pyproject.toml", "setup.py", "setup.cfg", "go.mod", "go.work", "Cargo.toml"]) {
      const dir = makeTempDir();
      writeFileSync(join(dir, marker), "\n");
      expect(() => validateInferRepoRoot(dir, dir)).not.toThrow();
    }
  });
});
