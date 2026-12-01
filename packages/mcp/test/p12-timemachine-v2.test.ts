// P12 Time Machine v2 后端专项测试：异步 History Atlas、Blob OID 缓存、WORKING 端点、契约行级 Diff、软链/二进制/大文件防护与 AI cartex_history 工具。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  APP_TOOL_NAMES,
  MODEL_TOOL_NAMES,
  READONLY_APP_TOOL_NAMES,
  createCartexMcpServer,
  createHistoryV2Caches,
  loadCartexSnapshot,
  loadContractTextDiff,
  loadHistoryAtlas,
  resolveSafeGitRef,
} from "../src/index.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../..");

const tempDirs: string[] = [];
let activeClient: Client | null = null;

afterEach(async () => {
  if (activeClient) {
    await activeClient.close();
    activeClient = null;
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function makeHistoryRepo() {
  const dir = mkdtempSync(join(tmpdir(), "cartex-p12-tm-"));
  tempDirs.push(dir);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);

  // Commit 1: core + legacy (with contract) + ADR
  writeFiles(dir, {
    ".cartex/system.yaml": `schema: cartex/v0\nname: DemoTM\nsummary: Time Machine demo\naxes:\n  layer:\n    values: [foundation, app]\nrules: []\nprinciples: []\n`,
    ".cartex/nodes/core.yaml": `kind: module\nname: Core\nsummary: Core module\nmaturity: locked\norigin: human\nreviewed: true\naxes:\n  layer: foundation\npaths: []\npublic: []\ninterfaces:\n  - id: api\n    level: L2\n    summary: Core API\n    contract: contracts/core/api.ts\ncriteria: []\n`,
    ".cartex/nodes/legacy.yaml": `kind: module\nname: Legacy\nsummary: Legacy module\nmaturity: draft\norigin: human\nreviewed: true\naxes:\n  layer: app\npaths: []\npublic: []\ninterfaces: []\ncriteria: []\n`,
    ".cartex/edges/legacy--depends--core.yaml": `via: call\nuses:\n  - api\norigin: human\nreviewed: true\n`,
    ".cartex/contracts/core/api.ts": `export interface Api {\n  v: 1;\n}\n`,
    "docs/adr/0001-init.md": `# ADR 0001\nInitial architecture.\n`,
  });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "feat: init architecture\n\nInitial split between core and legacy."]);
  const sha1 = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["tag", "v0.1.0"]);

  // Commit 2: remove legacy, add app, update core contract + add binary & oversized contract files for security tests
  rmSync(join(dir, ".cartex/nodes/legacy.yaml"));
  rmSync(join(dir, ".cartex/edges/legacy--depends--core.yaml"));
  writeFiles(dir, {
    ".cartex/nodes/app.yaml": `kind: module\nname: App\nsummary: New app module\nmaturity: verified\norigin: human\nreviewed: true\naxes:\n  layer: app\npaths: []\npublic: []\ninterfaces: []\ncriteria: []\n`,
    ".cartex/edges/app--depends--core.yaml": `via: call\nuses:\n  - api\norigin: human\nreviewed: true\n`,
    ".cartex/contracts/core/api.ts": `export interface Api {\n  v: 2;\n  extra: string;\n}\n`,
    ".cartex/contracts/bin.dat": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    ".cartex/contracts/huge.ts": "x".repeat(300 * 1024),
  });
  // 添加软链，验证引擎拒绝 120000 符号链接
  symlinkSync("/etc/hosts", join(dir, ".cartex/contracts/evil-link.ts"));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "refactor: replace legacy with app"]);
  const sha2 = git(dir, ["rev-parse", "HEAD"]);

  return { dir, cartexDir: join(dir, ".cartex"), sha1, sha2 };
}

describe("P12 Time Machine v2 backend & cartex_history", () => {
  it("[AC:mcp-2] loads real repository History Atlas asynchronously with union graph, tags, stats, and pagination", async () => {
    const caches = createHistoryV2Caches();
    const t0 = Date.now();
    const atlas = await loadHistoryAtlas(REPO_ROOT, join(REPO_ROOT, ".cartex"), { limit: 25, offset: 0 }, caches);
    const elapsed = Date.now() - t0;

    expect(atlas.commits.length).toBeGreaterThan(5);
    expect(atlas.unionNodes.length).toBeGreaterThanOrEqual(8);
    expect(atlas.unionEdges.length).toBeGreaterThan(10);
    expect(elapsed).toBeLessThan(3000);
    expect(atlas.commits.some((c) => c.touchedNodeIds.length > 0)).toBe(true);

    // 命中 AtlasCache 时应极快返回
    const t1 = Date.now();
    const cached = await loadHistoryAtlas(REPO_ROOT, join(REPO_ROOT, ".cartex"), { limit: 25, offset: 0 }, caches);
    expect(Date.now() - t1).toBeLessThan(500);
    expect(cached.commits.length).toBe(atlas.commits.length);
  });

  it("[AC:mcp-2] exposes Ghost removedNodes, WORKING endpoint, and safe on-demand contract text diff (blocking binary, oversized, and symlinks)", async () => {
    const { dir, cartexDir, sha1, sha2 } = makeHistoryRepo();
    const caches = createHistoryV2Caches();

    // 1. Atlas 正确提取 Tag、commitBody、touchedAdrs、unionNodes（含已删 legacy 与新建 app）
    const atlas = await loadHistoryAtlas(dir, cartexDir, { limit: 20, offset: 0 }, caches);
    expect(atlas.commits).toHaveLength(2);
    expect(atlas.commits[1]!.tags).toContain("v0.1.0");
    expect(atlas.commits[1]!.touchedAdrs).toContain("docs/adr/0001-init.md");
    expect(atlas.commits[1]!.commitBody).toContain("Initial split");
    expect(atlas.unionNodes.map((n) => n.id)).toEqual(expect.arrayContaining(["core", "legacy", "app"]));
    expect(atlas.hasWorkingChanges).toBe(false);

    // 2. 快照附带 Ghost removedNodes（legacy 删除前完整定义）
    const snap = loadCartexSnapshot(dir, cartexDir, sha2, sha1);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.removedNodes?.map((n) => n.id)).toEqual(["legacy"]);
    }

    // 3. 契约行级 Diff：正常变更 + 二进制拦截 + 超 256KiB 拦截 + 软链拒读
    const diffOk = await loadContractTextDiff(dir, cartexDir, {
      path: "contracts/core/api.ts",
      fromSha: sha1,
      toSha: sha2,
    });
    expect(diffOk.addedLines).toBe(2);
    expect(diffOk.removedLines).toBe(1);
    expect(diffOk.unifiedDiff).toContain("+  v: 2;");

    const diffBin = await loadContractTextDiff(dir, cartexDir, {
      path: "contracts/bin.dat",
      fromSha: sha1,
      toSha: sha2,
    });
    expect(diffBin.reason).toBe("binary");

    const diffHuge = await loadContractTextDiff(dir, cartexDir, {
      path: "contracts/huge.ts",
      fromSha: sha1,
      toSha: sha2,
    });
    expect(diffHuge.reason).toBe("too-large");

    const diffSymlink = await loadContractTextDiff(dir, cartexDir, {
      path: "contracts/evil-link.ts",
      fromSha: sha1,
      toSha: sha2,
    });
    expect(diffSymlink.reason).toBe("missing");
    expect(diffSymlink.unifiedDiff).toBe("");

    // 4. 修改工作区未提交契约 → WORKING 端点即时反映差异
    writeFileSync(join(cartexDir, "contracts/core/api.ts"), "export interface Api {\n  v: 3;\n}\n", "utf8");
    const workingSnap = loadCartexSnapshot(dir, cartexDir, "WORKING", sha2);
    expect(workingSnap.ok).toBe(true);
    if (workingSnap.ok) {
      expect(workingSnap.commit.sha).toBe("WORKING");
      expect(workingSnap.diff?.nodes.find((n) => n.id === "core")?.changedFields).toContain("contract");
    }
    const workingDiff = await loadContractTextDiff(dir, cartexDir, {
      path: "contracts/core/api.ts",
      fromSha: sha2,
      toSha: "WORKING",
    });
    expect(workingDiff.unifiedDiff).toContain("+  v: 3;");
  });

  it("[AC:mcp-1] [AC:mcp-2] registers cartex_history model tool, protects against git flag injection, and whitelists readonly app tools", async () => {
    expect(MODEL_TOOL_NAMES).toContain("cartex_history");
    expect(APP_TOOL_NAMES).toContain("cartex_app_get_history_atlas");
    expect(APP_TOOL_NAMES).toContain("cartex_app_get_contract_diff");
    expect(READONLY_APP_TOOL_NAMES.has("cartex_app_get_history_atlas")).toBe(true);
    expect(READONLY_APP_TOOL_NAMES.has("cartex_app_get_contract_diff")).toBe(true);

    const { dir, cartexDir } = makeHistoryRepo();
    const { server } = createCartexMcpServer({ cartexDir, repoRoot: dir, appToolsMode: "enabled" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p12-test", version: "1.0.0" });
    activeClient = client;
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. action=list
    const listRes = await client.callTool({ name: "cartex_history", arguments: { action: "list", limit: 10 } });
    expect(listRes.isError).toBeFalsy();
    expect((listRes.content as { text: string }[])[0]!.text).toContain("v0.1.0");

    // 2. action=diff (by Git Tag -> HEAD, with includeContractDiff)
    const diffRes = await client.callTool({
      name: "cartex_history",
      arguments: { action: "diff", fromSha: "v0.1.0", toSha: "HEAD", includeContractDiff: true },
    });
    expect(diffRes.isError).toBeFalsy();
    const diffText = (diffRes.content as { text: string }[])[0]!.text;
    expect(diffText).toContain("新增节点");
    expect(diffText).toContain("移除节点");
    expect(diffText).toContain("contracts/core/api.ts");
    // 不得泄露本机绝对路径
    expect(diffText).not.toContain(dir);

    // 3. action=node_timeline
    const tlRes = await client.callTool({
      name: "cartex_history",
      arguments: { action: "node_timeline", nodeId: "legacy" },
    });
    expect(tlRes.isError).toBeFalsy();
    expect((tlRes.content as { text: string }[])[0]!.text).toContain("docs/adr/0001-init.md");

    // 4. action=snapshot
    const snapRes = await client.callTool({
      name: "cartex_history",
      arguments: { action: "snapshot", sha: "v0.1.0" },
    });
    expect(snapRes.isError).toBeFalsy();
    expect((snapRes.content as { text: string }[])[0]!.text).toContain("legacy");

    // 5. 安全拦截：禁止 git flag 注入与路径穿越 ref
    await expect(resolveSafeGitRef(dir, cartexDir, "--upload-pack=evil")).rejects.toThrow(/无效或不安全/);
    const badRes = await client.callTool({
      name: "cartex_history",
      arguments: { action: "snapshot", sha: "--exec=id" },
    });
    expect(badRes.isError).toBe(true);
  });
});
