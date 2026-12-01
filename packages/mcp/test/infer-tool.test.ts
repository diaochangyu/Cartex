import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IntentStore, readIntentGraph } from "@cartex/core";
import { createCartexMcpServer, findExistingCartexDir, MODEL_TOOL_NAMES, readActiveWorkspaceFile } from "../src/index.ts";

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
}

async function connectTestMcp(cartexDir: string, repoRoot: string) {
  const { server, runtime } = createCartexMcpServer({ cartexDir, repoRoot });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "infer-test", version: "0.0.1" });
  await client.connect(clientTransport);
  return {
    client,
    runtime,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("cartex_infer, governance hard gate, uninitialized state & .git boundary", () => {
  it("[AC:mcp-1] exposes 8 model tools including cartex_infer, handles uninitialized workspace gracefully, and completes prepare -> apply -> reality scan", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cartex-mcp-infer-"));
    writeFiles(repo, {
      "package.json": JSON.stringify({ name: "fresh-repo" }),
      "src/core/index.ts": "export const core = 1;\n",
      "src/app/index.ts": 'import { core } from "../core/index.ts"; export const app = core;\n',
    });

    const { client, runtime, close } = await connectTestMcp(join(repo, ".cartex"), repo);
    try {
      expect(MODEL_TOOL_NAMES).toHaveLength(9);
      expect(MODEL_TOOL_NAMES).toContain("cartex_infer");
      expect(MODEL_TOOL_NAMES).toContain("cartex_history");

      // 未初始化时：buildCanvasState 返回 uninitialized: true，overview / canvas 优雅引导
      expect(runtime.buildCanvasState().uninitialized).toBe(true);
      const ov = await client.callTool({ name: "cartex_overview", arguments: {} });
      expect(ov.isError).not.toBe(true);
      expect(JSON.stringify(ov.content)).toContain("cartex_infer");

      const cv = await client.callTool({ name: "cartex_canvas", arguments: {} });
      expect(cv.isError).not.toBe(true);
      expect(JSON.stringify(cv.content)).toContain("cartex_infer");

      // prepare
      const prep = await client.callTool({ name: "cartex_infer", arguments: { action: "prepare" } });
      expect(prep.isError).not.toBe(true);
      const prepData = prep.structuredContent as { hasProtectedCartex: boolean; task: { units: { unitId: string }[] } };
      expect(prepData.hasProtectedCartex).toBe(false);
      expect(prepData.task.units.map((u) => u.unitId)).toEqual(["dir:src/app", "dir:src/core"]);

      // apply
      const refinement = {
        generatorId: "test-agent:1",
        system: { name: "Fresh", summary: "Fresh repo" },
        modules: [
          { id: "core", name: "Core", summary: "Core", unitIds: ["dir:src/core"] },
          { id: "app", name: "App", summary: "App", unitIds: ["dir:src/app"] },
        ],
      };
      const applied = await client.callTool({
        name: "cartex_infer",
        arguments: { action: "apply", refinement },
      });
      expect(applied.isError).not.toBe(true);
      expect(runtime.isInitialized()).toBe(true);
      expect(runtime.buildCanvasState().uninitialized).toBeUndefined();
      expect(existsSync(join(repo, ".cartex/.runtime/reality.json"))).toBe(true);

      // 纯 inferred+draft 初稿不传 force 被拒，传 force: true 允许重建
      const noForce = await client.callTool({
        name: "cartex_infer",
        arguments: { action: "apply", refinement },
      });
      expect(noForce.isError).toBe(true);

      const withForce = await client.callTool({
        name: "cartex_infer",
        arguments: { action: "apply", refinement, force: true },
      });
      expect(withForce.isError).not.toBe(true);
    } finally {
      await close();
    }
  });

  it("[AC:mcp-1] enforces non-bypassable governance hard gate even when force: true is passed", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cartex-mcp-gate-"));
    writeFiles(repo, {
      "package.json": JSON.stringify({ name: "protected-repo" }),
      "src/core/index.ts": "export const core = 1;\n",
    });

    const { client, close } = await connectTestMcp(join(repo, ".cartex"), repo);
    try {
      const refinement = {
        generatorId: "test-agent:1",
        system: { name: "Protected", summary: "Protected repo" },
        modules: [{ id: "core", name: "Core", summary: "Core", unitIds: ["dir:src"] }],
      };
      const first = await client.callTool({ name: "cartex_infer", arguments: { action: "apply", refinement } });
      expect(first.isError).not.toBe(true);

      // 把 core 置为 locked（模拟人工锁定成熟意图图）
      const store = new IntentStore(join(repo, ".cartex"));
      const { graph } = readIntentGraph(join(repo, ".cartex"));
      const coreNode = graph.nodes.get("core")!;
      if (coreNode.kind === "module") {
        store.updateNode("core", { ...coreNode, maturity: "locked" });
      }

      // prepare 应明确警告 hasProtectedCartex: true
      const prep = await client.callTool({ name: "cartex_infer", arguments: { action: "prepare" } });
      expect((prep.structuredContent as { hasProtectedCartex: boolean }).hasProtectedCartex).toBe(true);

      // apply 即使传 force: true 也必须硬拒绝
      const blocked = await client.callTool({
        name: "cartex_infer",
        arguments: { action: "apply", refinement, force: true },
      });
      expect(blocked.isError).toBe(true);
      expect(JSON.stringify(blocked.content)).toContain("不可绕过");
    } finally {
      await close();
    }
  });

  it("[AC:mcp-1] rejects invalid repoRoot (/, $HOME, or directory without project markers)", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cartex-mcp-badroot-"));
    const nonProject = mkdtempSync(join(tmpdir(), "cartex-empty-dir-"));
    writeFiles(repo, { "package.json": JSON.stringify({ name: "ok" }), "src/a.ts": "export const a = 1;\n" });

    const { client, close } = await connectTestMcp(join(repo, ".cartex"), repo);
    try {
      for (const bad of ["/", homedir(), nonProject]) {
        const res = await client.callTool({
          name: "cartex_infer",
          arguments: { action: "prepare", repoRoot: bad },
        });
        expect(res.isError).toBe(true);
      }
    } finally {
      await close();
    }
  });

  it("stops findExistingCartexDir at .git boundary and allows uninitialized active-workspace.json switching", () => {
    const outer = mkdtempSync(join(tmpdir(), "cartex-git-boundary-"));
    writeFiles(outer, {
      ".cartex/system.yaml": "schema: cartex/v0\nname: Outer\nsummary: Outer\n",
      "child-repo/.git/HEAD": "ref: refs/heads/main\n",
      "child-repo/src/index.ts": "export const x = 1;\n",
    });

    // child-repo 有自己的 .git 根，不得被祖先 outer/.cartex 劫持
    expect(findExistingCartexDir(join(outer, "child-repo"))).toBeNull();
    expect(findExistingCartexDir(join(outer, "child-repo/src"))).toBeNull();

    // active-workspace.json 允许指向尚无 system.yaml 的合法工作区
    const ptrFile = join(outer, "active-workspace.json");
    const childRoot = join(outer, "child-repo");
    writeFileSync(ptrFile, JSON.stringify({ repoRoot: childRoot, cartexDir: join(childRoot, ".cartex") }));
    const parsed = readActiveWorkspaceFile(ptrFile);
    expect(parsed).toEqual({ repoRoot: childRoot, cartexDir: join(childRoot, ".cartex") });
    expect(readFileSync(ptrFile, "utf8")).toContain("child-repo");

    // P1-1：未初始化 <repo>/.cartex 绝不产生 .cartex/.cartex 双重目录，且正确推导 repoRoot
    const { runtime } = createCartexMcpServer({ cartexDir: join(childRoot, ".cartex") });
    expect(runtime.cartexDir).toBe(join(childRoot, ".cartex"));
    expect(runtime.repoRoot).toBe(childRoot);
  });

  it("[AC:mcp-1] fails closed on corrupted .cartex/ or reviewed entities even with force: true", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cartex-mcp-failclosed-"));
    writeFiles(repo, {
      "package.json": JSON.stringify({ name: "broken-repo" }),
      "src/core/index.ts": "export const core = 1;\n",
      ".cartex/system.yaml": "schema: cartex/v0\nname: Broken\nsummary: [unclosed\n",
    });

    const { client, close } = await connectTestMcp(join(repo, ".cartex"), repo);
    try {
      const refinement = {
        generatorId: "test-agent:1",
        system: { name: "Fixed", summary: "Fixed" },
        modules: [{ id: "core", name: "Core", summary: "Core", unitIds: ["dir:src"] }],
      };
      const blockedCorrupt = await client.callTool({
        name: "cartex_infer",
        arguments: { action: "apply", refinement, force: true },
      });
      expect(blockedCorrupt.isError).toBe(true);
      expect(JSON.stringify(blockedCorrupt.content)).toContain("Fail-closed");
    } finally {
      await close();
    }
  });
});
