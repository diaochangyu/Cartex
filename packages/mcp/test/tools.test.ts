import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  APP_TOOL_NAMES,
  MODEL_TOOL_NAMES,
  createCartexMcpServer,
  selectCartexDirFromRoots,
} from "../src/index.ts";
import { createFixtureRepo, type FixtureRepo } from "./helpers.ts";

let fixture: FixtureRepo | null = null;
let client: Client | null = null;

async function setup() {
  fixture = createFixtureRepo();
  const { server, runtime } = createCartexMcpServer({
    cartexDir: fixture.cartexDir,
    repoRoot: fixture.repoRoot,
    appToolsMode: "enabled",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(clientTransport);
  return { client, fixture, runtime };
}

afterEach(async () => {
  if (client) {
    await client.close();
    client = null;
  }
  if (fixture) {
    fixture.cleanup();
    fixture = null;
  }
});

describe("MCP model tools & permission boundaries", () => {
  it("[AC:mcp-1] exposes all 7 model tools and returns overview, slice, impact, note, canvas", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of MODEL_TOOL_NAMES) expect(names).toContain(n);

    const overview = await client.callTool({ name: "cartex_overview", arguments: {} });
    expect(overview.isError).toBeFalsy();
    expect((overview.structuredContent as { nodes: unknown[] }).nodes.length).toBe(5);

    const sliceRes = await client.callTool({ name: "cartex_slice", arguments: { nodeId: "svc" } });
    expect(sliceRes.isError).toBeFalsy();
    expect((sliceRes.content as { text: string }[])[0]!.text).toContain("原则");

    const impactRes = await client.callTool({ name: "cartex_impact", arguments: { target: "base#api" } });
    expect(impactRes.isError).toBeFalsy();
    const impactData = impactRes.structuredContent as { direct: { node: string }[]; mayBeAffected: { node: string }[] };
    expect(impactData.direct.map((d) => d.node)).toEqual(["app", "svc"]);
    expect(impactData.mayBeAffected.map((d) => d.node)).toEqual(["far"]);

    const noteRes = await client.callTool({
      name: "cartex_note",
      arguments: { action: "create", id: "n1", target: { node: "app" }, title: "问题", body: "需要拆分" },
    });
    expect(noteRes.isError).toBeFalsy();

    const addrRes = await client.callTool({
      name: "cartex_note",
      arguments: { action: "address", id: "n1", body: "已处理" },
    });
    expect(addrRes.isError).toBeFalsy();
    expect((addrRes.structuredContent as { note: { status: string } }).note.status).toBe("addressed");

    // 系统级全局批注：{ system: true } 可通过 AI 与画布工具创建、在 overview / slice 中展示并由人关闭
    const sysNoteRes = await client.callTool({
      name: "cartex_note",
      arguments: { action: "create", id: "n-sys", target: { system: true }, title: "全局约束", body: "统一错误码" },
    });
    expect(sysNoteRes.isError).toBeFalsy();
    const overviewWithSys = await client.callTool({ name: "cartex_overview", arguments: {} });
    expect((overviewWithSys.content as { text: string }[])[0]!.text).toContain("[全局] n-sys");
    const sliceWithSys = await client.callTool({ name: "cartex_slice", arguments: { nodeId: "svc" } });
    expect((sliceWithSys.content as { text: string }[])[0]!.text).toContain("[全局]");
    const closeSys = await client.callTool({
      name: "cartex_app_update_note",
      arguments: { action: "close", id: "n-sys" },
    });
    expect(closeSys.isError).toBeFalsy();

    const canvasRes = await client.callTool({ name: "cartex_canvas", arguments: { focus: "svc", mode: "impact" } });
    expect(canvasRes.isError).toBeFalsy();
    const canvasSc = canvasRes.structuredContent as Record<string, unknown>;
    expect(canvasSc.focus).toBe("svc");
    expect(canvasSc.mode).toBe("impact");
    expect(canvasSc.nodeCount).toBe(5);
    expect("state" in canvasSc).toBe(false);
  });

  it("[AC:mcp-1] rejects AI attempts to lock, verify, change ID/origin, violate rules, or close notes", async () => {
    const { client } = await setup();

    // 试图直接锁定 draft 模块
    const lockAttempt = await client.callTool({
      name: "cartex_propose",
      arguments: { reason: "锁定 app", ops: [{ op: "update_node", id: "app", patch: { maturity: "locked" } }] },
    });
    expect(lockAttempt.isError).toBe(true);

    // 试图改 ID
    const idAttempt = await client.callTool({
      name: "cartex_propose",
      arguments: { reason: "改 ID", ops: [{ op: "update_node", id: "app", patch: { id: "app-renamed" } }] },
    });
    expect(idAttempt.isError).toBe(true);

    // 试图违反全局规则（foundation 不能依赖 app）
    const ruleAttempt = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "反向依赖",
        ops: [{ op: "create_edge", edge: { from: "base", kind: "depends", to: "app", via: "call", uses: [] } }],
      },
    });
    expect(ruleAttempt.isError).toBe(true);

    // 试图关闭批注（schema 仅允许 create / reply / address）
    await client.callTool({
      name: "cartex_note",
      arguments: { action: "create", id: "n2", target: { node: "app" }, body: "hi" },
    });
    const closeAttempt = await client.callTool({
      name: "cartex_note",
      arguments: { action: "close", id: "n2" },
    });
    expect(closeAttempt.isError).toBe(true);
  });
});

describe("MCP app-only tools & governance", () => {
  it("[AC:mcp-2] marks all app tools with visibility:[app] and supports polling, maturity, criteria, notes, layout", async () => {
    const { client, fixture } = await setup();
    const { tools } = await client.listTools();
    for (const name of APP_TOOL_NAMES) {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect((tool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);
    }

    // 增量轮询：首次获取版本，再次传入同版本返回 changed: false
    const s1 = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
    const v1 = (s1.structuredContent as { version: number; changed: boolean }).version;
    expect((s1.structuredContent as { changed: boolean }).changed).toBe(true);

    const s2 = await client.callTool({ name: "cartex_app_get_state", arguments: { sinceVersion: v1 } });
    expect((s2.structuredContent as { changed: boolean }).changed).toBe(false);

    // 外部文件变更触发版本号递增
    writeFileSync(join(fixture.cartexDir, "layout.json"), JSON.stringify({ external: true }));
    const s3 = await client.callTool({ name: "cartex_app_get_state", arguments: { sinceVersion: v1 } });
    expect((s3.structuredContent as { changed: boolean; version: number }).changed).toBe(true);

    // 保存 layout.json
    const layoutRes = await client.callTool({
      name: "cartex_app_save_layout",
      arguments: { layout: { nodes: { base: { x: 10, y: 20 } } } },
    });
    expect(layoutRes.isError).toBeFalsy();

    // 锁定前未确认验收条款应被拒绝，确认后可锁定，随后可解冻
    const lockFail = await client.callTool({ name: "cartex_app_set_maturity", arguments: { nodeId: "app", action: "lock" } });
    expect(lockFail.isError).toBe(true);

    const confirmRes = await client.callTool({
      name: "cartex_app_confirm_criterion",
      arguments: { nodeId: "app", criterionId: "app-1", confirmed: true },
    });
    expect(confirmRes.isError).toBeFalsy();

    const lockOk = await client.callTool({ name: "cartex_app_set_maturity", arguments: { nodeId: "app", action: "lock" } });
    expect(lockOk.isError).toBeFalsy();
    expect((lockOk.structuredContent as { nextMaturity: string }).nextMaturity).toBe("locked");

    const unlockOk = await client.callTool({ name: "cartex_app_set_maturity", arguments: { nodeId: "app", action: "unlock" } });
    expect(unlockOk.isError).toBeFalsy();
    expect((unlockOk.structuredContent as { nextMaturity: string }).nextMaturity).toBe("draft");

    // 人侧批注关闭与重开
    await client.callTool({
      name: "cartex_app_update_note",
      arguments: { action: "create", id: "hn1", target: { node: "base" }, body: "人工批注" },
    });
    const closed = await client.callTool({ name: "cartex_app_update_note", arguments: { action: "close", id: "hn1" } });
    expect((closed.structuredContent as { note: { status: string } }).note.status).toBe("closed");
    const reopened = await client.callTool({ name: "cartex_app_update_note", arguments: { action: "reopen", id: "hn1" } });
    expect((reopened.structuredContent as { note: { status: string } }).note.status).toBe("open");

    // 标记已阅
    const markRes = await client.callTool({
      name: "cartex_app_mark_reviewed",
      arguments: { entityKind: "node", id: "app", reviewed: false },
    });
    expect(markRes.isError).toBeFalsy();
  });
});

describe("Proposal zones & baseHash validation", () => {
  it("[AC:mcp-3] applies draft proposals immediately with one-click revert and detects revert conflicts", async () => {
    const { client, runtime } = await setup();

    // 新建 draft 模块（带初始 L0 接口）归入 draft 区：先生效后审
    const propRes = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "新增辅助 draft 模块",
        ops: [
          {
            op: "create_node",
            node: {
              id: "helper",
              kind: "module",
              name: "Helper",
              summary: "辅助模块",
              maturity: "draft",
              axes: { layer: "app" },
              interfaces: [{ id: "util", level: "L0", summary: "工具方法" }],
            },
          },
        ],
      },
    });
    expect(propRes.isError).toBeFalsy();
    const pData = propRes.structuredContent as { proposal: { id: string; zone: string; status: string } };
    expect(pData.proposal.zone).toBe("draft");
    expect(pData.proposal.status).toBe("applied");

    // 已经立刻写入意图图，且 origin=ai, reviewed=false
    const created = runtime.store.read().graph.nodes.get("helper");
    expect(created).toBeDefined();
    expect(created?.origin).toBe("ai");
    expect(created?.reviewed).toBe(false);

    // 提议应用后若文件被二次修改，默认 revert 应报冲突，传 force: true 才覆盖回滚
    const createdNode = runtime.store.read().graph.nodes.get("helper")!;
    runtime.store.updateNode("helper", { ...createdNode, summary: "手工二次修改" });
    const conflictRev = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId: pData.proposal.id, decision: "revert" },
    });
    expect(conflictRev.isError).toBe(true);
    expect((conflictRev.content as { text: string }[])[0]!.text).toContain("撤回冲突");

    // force: true 一键撤回：恢复到提议前（删除新建的 helper.yaml）
    const revRes = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId: pData.proposal.id, decision: "revert", force: true },
    });
    expect(revRes.isError).toBeFalsy();
    expect(runtime.store.read().graph.nodes.has("helper")).toBe(false);
  });

  it("[AC:mcp-3] queues locked/contract/data/rule proposals, supports partial approve, and rejects stale baseHashes", async () => {
    const { client, runtime } = await setup();

    // 修改 locked 节点 + 新增 draft 节点（混合提议整体进入 locked 区）
    const propRes = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "更新 base 描述并新增草稿模块",
        ops: [
          { op: "update_node", id: "base", patch: { summary: "基础模块 v2" } },
          {
            op: "create_node",
            node: { id: "extra", kind: "module", name: "Extra", summary: "扩展", maturity: "draft", axes: { layer: "app" } },
          },
        ],
      },
    });
    expect(propRes.isError).toBeFalsy();
    const p1 = (propRes.structuredContent as { proposal: { id: string; zone: string; status: string } }).proposal;
    expect(p1.zone).toBe("locked");
    expect(p1.status).toBe("pending");
    // 尚未生效
    expect(runtime.store.read().graph.nodes.get("base")?.summary).toBe("基础模块");
    expect(runtime.store.read().graph.nodes.has("extra")).toBe(false);

    // 部分批准：只批准第 2 条操作（新增 extra）
    const partialRes = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId: p1.id, decision: "approve_partial", opIndices: [1] },
    });
    expect(partialRes.isError).toBeFalsy();
    expect(runtime.store.read().graph.nodes.has("extra")).toBe(true);
    expect(runtime.store.read().graph.nodes.get("extra")?.reviewed).toBe(true);
    expect(runtime.store.read().graph.nodes.get("base")?.summary).toBe("基础模块");

    // 修改已有 data 节点也进入 locked 区
    const dataProp = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "修改数据节点说明",
        ops: [{ op: "update_node", id: "store", patch: { summary: "状态存储 v2" } }],
      },
    });
    const p2 = (dataProp.structuredContent as { proposal: { id: string; zone: string; status: string } }).proposal;
    expect(p2.zone).toBe("locked");
    expect(p2.status).toBe("pending");

    // 在批准前外部修改了 store.yaml → 哈希基线过期，批准必须被拒绝
    const storeNode = runtime.store.read().graph.nodes.get("store")!;
    runtime.store.updateNode("store", { ...storeNode, summary: "手工已改" });
    const staleApprove = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId: p2.id, decision: "approve" },
    });
    expect(staleApprove.isError).toBe(true);
    expect((staleApprove.content as { text: string }[])[0]!.text).toContain("基线已过期");
  });
});

describe("Probe verification & stale propagation", () => {
  it("[AC:mcp-4] propagates one-hop stale on contract change, verifies to green with realignment, and reverts verified to locked on failure", async () => {
    const { client, fixture, runtime } = await setup();

    // 1. 先验证 base 和 svc：两者均为 locked 且测试通过 → 自动置为 verified
    const v1 = await client.callTool({ name: "cartex_verify", arguments: {} });
    expect(v1.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("base") as { maturity: string }).maturity).toBe("verified");
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("verified");
    // draft 节点（app）永不自动变绿
    expect((runtime.store.read().graph.nodes.get("app") as { maturity: string }).maturity).toBe("draft");

    // 2. 提议并批准修改 base 的契约文件 → 一跳直接使用方 svc 自动置为 stale；二跳 far 保持 verified；draft(app) 保持 draft
    const contractProp = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "升级 base#api 契约到 v2",
        ops: [{ op: "write_contract", path: "contracts/base/api.ts", content: "export interface BaseApi { v: 2 }\n" }],
      },
    });
    const propId = (contractProp.structuredContent as { proposal: { id: string } }).proposal.id;
    const approveRes = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId: propId, decision: "approve" },
    });
    expect(approveRes.isError).toBeFalsy();
    expect((approveRes.structuredContent as { stalePropagated: string[] }).stalePropagated).toEqual(["svc"]);
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("stale");
    expect((runtime.store.read().graph.nodes.get("far") as { maturity: string }).maturity).toBe("verified");
    expect((runtime.store.read().graph.nodes.get("app") as { maturity: string }).maturity).toBe("draft");

    // 3. 对 stale 节点 svc 运行 cartex_verify（测试通过且无阻断差异）→ 恢复为 verified 并重新对齐 svc--depends--base
    const v2 = await client.callTool({ name: "cartex_verify", arguments: { nodeId: "svc" } });
    expect(v2.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("verified");
    const v2Data = v2.structuredContent as { outcomes: { node: string; alignedEdges: string[] }[] };
    expect(v2Data.outcomes[0]!.alignedEdges).toContain("svc--depends--base");

    // 4. 测试失败时，已 verified 的 svc 自动退回 locked（ADR-0003）
    fixture.setTestOutcome("svc", false);
    const v3 = await client.callTool({ name: "cartex_verify", arguments: { nodeId: "svc" } });
    expect(v3.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("locked");

    // 5. 废弃 base → 直接使用方（若为 locked/verified）传播为 stale，人可执行 confirm_no_impact 恢复为 locked
    const depRes = await client.callTool({
      name: "cartex_app_set_maturity",
      arguments: { nodeId: "base", action: "deprecate" },
    });
    expect(depRes.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("stale");

    const confirmNoImpact = await client.callTool({
      name: "cartex_app_set_maturity",
      arguments: { nodeId: "svc", action: "confirm_no_impact" },
    });
    expect(confirmNoImpact.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("locked");

    // 6. 空验收条款（criteria: []）的模块可锁定，但 cartex_verify 拒绝将其自动变绿
    runtime.store.align(["app--depends--base"], "all");
    const appNode = runtime.store.read().graph.nodes.get("app")!;
    if (appNode.kind === "module") {
      runtime.store.updateNode("app", { ...appNode, criteria: [] });
    }
    const lockEmpty = await client.callTool({ name: "cartex_app_set_maturity", arguments: { nodeId: "app", action: "lock" } });
    expect(lockEmpty.isError).toBeFalsy();
    const vEmpty = await client.callTool({ name: "cartex_verify", arguments: { nodeId: "app" } });
    expect(vEmpty.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("app") as { maturity: string }).maturity).toBe("locked");
    expect((vEmpty.structuredContent as { outcomes: { blockedReasons: string[] }[] }).outcomes[0]!.blockedReasons.join(" ")).toContain(
      "至少需要 1 条已确认条款",
    );
  });
});

describe("P4.5 security & boundary hardening regressions", () => {
  it("[AC:mcp-1] [AC:mcp-3] blocks AI self-confirming criteria, gates verify_cmd & data/external creation, blocks path traversal & closed-note edits", async () => {
    const { client, runtime } = await setup();

    // 1. AI 试图自确认验收条款 → 拒绝
    const selfConfirm = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "尝试自确认条款",
        ops: [{ op: "update_node", id: "app", patch: { criteria: [{ id: "app-1", text: "草稿条款", confirmed: true }] } }],
      },
    });
    expect(selfConfirm.isError).toBe(true);
    expect((selfConfirm.content as { text: string }[])[0]!.text).toContain("confirmed: true");

    // 2. AI 修改 draft 模块的 verify_cmd → 强制进入 locked 区（先审后生效）
    const cmdProp = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "尝试修改 verify_cmd",
        ops: [{ op: "update_node", id: "app", patch: { verify_cmd: "echo pwned" } }],
      },
    });
    expect(cmdProp.isError).toBeFalsy();
    expect((cmdProp.structuredContent as { proposal: { zone: string; status: string } }).proposal).toMatchObject({
      zone: "locked",
      status: "pending",
    });

    // 3. AI 新建 external 节点 → 强制进入 locked 区
    const extProp = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "新增外部节点",
        ops: [
          {
            op: "create_node",
            node: { id: "ext-lib", kind: "external", name: "Ext", summary: "外部库", packages: ["lodash"] },
          },
        ],
      },
    });
    expect(extProp.isError).toBeFalsy();
    expect((extProp.structuredContent as { proposal: { zone: string; status: string } }).proposal).toMatchObject({
      zone: "locked",
      status: "pending",
    });

    // 4. AI 试图物理删除 locked 模块 → 拒绝
    const delLocked = await client.callTool({
      name: "cartex_propose",
      arguments: { reason: "删 locked", ops: [{ op: "delete_node", id: "far" }] },
    });
    expect(delLocked.isError).toBe(true);
    expect((delLocked.content as { text: string }[])[0]!.text).toContain("拒绝物理删除");

    // 5. AI 试图单提议先删后建同 ID → 拒绝
    const delCreate = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "先删后建",
        ops: [
          { op: "delete_edge", id: "app--depends--base" },
          { op: "delete_node", id: "app" },
          { op: "create_node", node: { id: "app", kind: "module", name: "App2", summary: "重建", maturity: "draft" } },
        ],
      },
    });
    expect(delCreate.isError).toBe(true);
    expect((delCreate.content as { text: string }[])[0]!.text).toContain("先删后建");

    // 6. baseHashes 路径穿越 → 拒绝
    const traversal = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "探测外部文件",
        baseHashes: { "../../../etc/hosts": "000000000000" },
        ops: [{ op: "update_node", id: "app", patch: { summary: "x" } }],
      },
    });
    expect(traversal.isError).toBe(true);
    expect((traversal.content as { text: string }[])[0]!.text).toContain("越界");

    // 7. AI 不能把人已关闭的批注改为 addressed
    await client.callTool({
      name: "cartex_app_update_note",
      arguments: { action: "create", id: "closed-note", target: { node: "app" }, body: "done" },
    });
    await client.callTool({ name: "cartex_app_update_note", arguments: { action: "close", id: "closed-note" } });
    const reopenByAi = await client.callTool({ name: "cartex_note", arguments: { action: "address", id: "closed-note" } });
    expect(reopenByAi.isError).toBe(true);
    expect((reopenByAi.content as { text: string }[])[0]!.text).toContain("closed");

    // 8. 批准已先生效的 draft create_edge 提议（不含显式 id）后，新建边正确标为 reviewed: true
    const edgeProp = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "草稿模块新增对 svc 的依赖",
        ops: [{ op: "create_edge", edge: { from: "app", kind: "depends", to: "svc", via: "call", uses: ["api"] } }],
      },
    });
    expect(edgeProp.isError).toBeFalsy();
    const edgePropId = (edgeProp.structuredContent as { proposal: { id: string } }).proposal.id;
    expect(runtime.store.read().graph.edges.get("app--depends--svc")?.reviewed).toBe(false);
    const approveApplied = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId: edgePropId, decision: "approve" },
    });
    expect(approveApplied.isError).toBeFalsy();
    expect(runtime.store.read().graph.edges.get("app--depends--svc")?.reviewed).toBe(true);
  });

  it("[AC:mcp-4] isolates unrelated verified modules from draft claim conflicts and auto-propagates stale on state refresh", async () => {
    const { client, fixture, runtime } = await setup();

    // 先将 base、svc、far 全部验证为 verified
    await client.callTool({ name: "cartex_verify", arguments: {} });
    expect((runtime.store.read().graph.nodes.get("far") as { maturity: string }).maturity).toBe("verified");

    // draft 模块 app 试图经 cartex_propose 抢占 src/base/** → 直接被拒绝（P45-1）
    const hijack = await client.callTool({
      name: "cartex_propose",
      arguments: { reason: "冲突路径", ops: [{ op: "update_node", id: "app", patch: { paths: ["src/app/**", "src/base/**"] } }] },
    });
    expect(hijack.isError).toBe(true);
    expect((hijack.content as { text: string }[])[0]!.text).toContain("文件认领冲突");

    // 即使手工/CLI 写入了冲突 paths，runVerify 仍只降级涉事节点，不误伤无关 verified 模块 far
    const appNode = runtime.store.read().graph.nodes.get("app")!;
    if (appNode.kind === "module") {
      runtime.store.updateNode("app", { ...appNode, paths: ["src/app/**", "src/base/**"] });
    }
    await client.callTool({ name: "cartex_verify", arguments: {} });
    expect((runtime.store.read().graph.nodes.get("far") as { maturity: string }).maturity).toBe("verified");
    expect((runtime.store.read().graph.nodes.get("base") as { maturity: string }).maturity).toBe("locked");

    // P45-2：批准修改 verified 模块 far 的 verify_cmd → 自动退回 locked 待探针重验
    const modFarProp = await client.callTool({
      name: "cartex_propose",
      arguments: { reason: "调整 far 验证命令", ops: [{ op: "update_node", id: "far", patch: { verify_cmd: "node scripts/run-test.mjs far far-1" } }] },
    });
    const modFarId = (modFarProp.structuredContent as { proposal: { id: string } }).proposal.id;
    const approveFar = await client.callTool({ name: "cartex_app_review_proposal", arguments: { proposalId: modFarId, decision: "approve" } });
    expect(approveFar.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("far") as { maturity: string }).maturity).toBe("locked");

    // P45-3：新建非 open 的 spike → 强制入 locked 区
    const spikeProp = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "直接写 concluded 探索",
        ops: [{ op: "create_node", node: { id: "sp-1", kind: "spike", name: "Spike", question: "Q?", status: "concluded", conclusion: "OK" } }],
      },
    });
    expect((spikeProp.structuredContent as { proposal: { zone: string; status: string } }).proposal).toMatchObject({
      zone: "locked",
      status: "pending",
    });

    // 外部直接修改契约文件 → 画布拉取状态纯只读（仅在内存投影 svc 为 stale，磁盘保持 locked 零脏盘）
    writeFileSync(join(fixture.cartexDir, "contracts", "base", "api.ts"), "export interface BaseApi { v: 99 }\n");
    const stateRes = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
    expect(stateRes.isError).toBeFalsy();
    const stateNodes = (stateRes.structuredContent as { state: { nodes: { id: string; maturity?: string }[] } }).state.nodes;
    expect(stateNodes.find((n) => n.id === "svc")?.maturity).toBe("stale");
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("locked");

    // 显式写入口（confirm_no_impact）入口先落盘 stale 传播再恢复 locked，不会报 invalid-state
    const confirmRes = await client.callTool({
      name: "cartex_app_set_maturity",
      arguments: { nodeId: "svc", action: "confirm_no_impact" },
    });
    expect(confirmRes.isError).toBeFalsy();
    expect((runtime.store.read().graph.nodes.get("svc") as { maturity: string }).maturity).toBe("locked");
  });

  it("[AC:mcp-2] [AC:mcp-3] strips rollbackSnapshots in list/state payloads while preserving draft revert", async () => {
    const { client, runtime } = await setup();

    const propRes = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "修改 draft 模块摘要",
        ops: [{ op: "update_node", id: "app", patch: { summary: "更新后的 app 摘要" } }],
      },
    });
    expect(propRes.isError).toBeFalsy();
    const proposed = (propRes.structuredContent as { proposal: Record<string, unknown> }).proposal;
    const proposalId = proposed.id as string;
    // cartex_propose 返回体亦裁剪 rollbackSnapshots
    expect("rollbackSnapshots" in proposed).toBe(false);

    // 磁盘上的提议保留完整 rollbackSnapshots
    expect(runtime.readProposal(proposalId)?.rollbackSnapshots).toBeTruthy();

    // cartex_app_get_state 返回的 proposals 列表态已裁剪 rollbackSnapshots
    const stateRes = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
    expect(stateRes.isError).toBeFalsy();
    const proposals = (stateRes.structuredContent as { state: { proposals: Record<string, unknown>[] } }).state.proposals;
    const listed = proposals.find((p) => p.id === proposalId);
    expect(listed).toBeTruthy();
    expect("rollbackSnapshots" in listed!).toBe(false);

    // 一键撤回仍正常工作，且返回体亦裁剪 rollbackSnapshots
    const revertRes = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId, decision: "revert" },
    });
    expect(revertRes.isError).toBeFalsy();
    expect("rollbackSnapshots" in (revertRes.structuredContent as { proposal: Record<string, unknown> }).proposal).toBe(false);
    expect(runtime.store.read().graph.nodes.get("app")?.summary).not.toBe("更新后的 app 摘要");
  });
});

describe("MCP roots/list workspace auto-discovery", () => {
  it("[AC:mcp-5] selectCartexDirFromRoots prioritizes roots with .cartex/system.yaml and decodes file:// URIs", () => {
    const base = mkdtempSync(join(tmpdir(), "cartex-roots-unit-"));
    try {
      const emptyRoot = join(base, "no-cartex");
      const nonCartexSystemRepo = join(base, "backstage-repo");
      const spacedRepo = join(base, "my workspace repo");
      mkdirSync(emptyRoot, { recursive: true });
      mkdirSync(nonCartexSystemRepo, { recursive: true });
      writeFileSync(join(nonCartexSystemRepo, "system.yaml"), "apiVersion: backstage.io/v1alpha1\nkind: System\n");
      mkdirSync(join(spacedRepo, ".cartex"), { recursive: true });
      writeFileSync(join(spacedRepo, ".cartex", "system.yaml"), "schema: cartex/v0\nname: Spaced\nsummary: s\n");

      // 含非 Cartex system.yaml 的普通仓库不会被误判为 cartexDir
      const picked = selectCartexDirFromRoots([
        { uri: "https://example.com/ignored" },
        { uri: pathToFileURL(nonCartexSystemRepo).href },
        { uri: pathToFileURL(emptyRoot).href },
        { uri: pathToFileURL(spacedRepo).href },
      ]);
      expect(picked).toEqual({
        cartexDir: join(spacedRepo, ".cartex"),
        repoRoot: spacedRepo,
      });

      // 当所有 root 均无 .cartex/（仅含普通 system.yaml）时回退到首个合法 file:// root/.cartex
      const fallback = selectCartexDirFromRoots([{ uri: pathToFileURL(nonCartexSystemRepo).href }]);
      expect(fallback).toEqual({
        cartexDir: join(nonCartexSystemRepo, ".cartex"),
        repoRoot: nonCartexSystemRepo,
      });

      // 无合法 file:// URI 时返回 null
      expect(selectCartexDirFromRoots([{ uri: "https://example.com/nope" }])).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("[AC:mcp-5] auto-discovers workspace via roots/list on initialize and retargets on roots/list_changed", async () => {
    const emptyCwd = mkdtempSync(join(tmpdir(), "cartex-empty-cwd-"));
    const repoA = createFixtureRepo();
    const repoB = createFixtureRepo();
    try {
      // 给 repoB 设置不同的系统名称以区分切换
      const sysBPath = join(repoB.cartexDir, "system.yaml");
      writeFileSync(sysBPath, readFileSync(sysBPath, "utf8").replace("name: Demo", "name: RepoBeta"));

      let activeRoots = [{ uri: pathToFileURL(emptyCwd).href }, { uri: pathToFileURL(repoA.repoRoot).href }];
      const { server, runtime } = createCartexMcpServer({
        cartexDir: emptyCwd,
        allowDynamicRoots: true,
        appToolsMode: "enabled",
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);

      client = new Client(
        { name: "roots-client", version: "0.0.1" },
        { capabilities: { roots: { listChanged: true } } },
      );
      client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: activeRoots }));
      await client.connect(clientTransport);

      // 首次调用即自动命中 repoA（而非 emptyCwd）
      const overviewA = await client.callTool({ name: "cartex_overview", arguments: {} });
      expect(overviewA.isError).toBeFalsy();
      expect((overviewA.structuredContent as { system: { name: string } }).system.name).toBe("Demo");
      expect(runtime.repoRoot).toBe(repoA.repoRoot);

      const stateA = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
      const versionA = (stateA.structuredContent as { version: number }).version;

      // 切换工作区到 repoB 并发出 roots/list_changed 通知
      activeRoots = [{ uri: pathToFileURL(repoB.repoRoot).href }];
      await client.sendRootsListChanged();

      const overviewB = await client.callTool({ name: "cartex_overview", arguments: {} });
      expect(overviewB.isError).toBeFalsy();
      expect((overviewB.structuredContent as { system: { name: string } }).system.name).toBe("RepoBeta");
      expect(runtime.repoRoot).toBe(repoB.repoRoot);

      // 画布增量轮询感知版本号递增并拿到新仓库状态
      const stateB = await client.callTool({ name: "cartex_app_get_state", arguments: { sinceVersion: versionA } });
      expect(stateB.isError).toBeFalsy();
      expect((stateB.structuredContent as { changed: boolean; state: { repoRoot: string; system: { name: string } } })).toMatchObject({
        changed: true,
        state: {
          repoRoot: repoB.repoRoot,
          system: { name: "RepoBeta" },
        },
      });
    } finally {
      if (client) {
        await client.close();
        client = null;
      }
      repoA.cleanup();
      repoB.cleanup();
      rmSync(emptyCwd, { recursive: true, force: true });
    }
  });

  it("[AC:mcp-5] discovers and switches workspace via activeWorkspaceFile when client lacks roots capability", async () => {
    const emptyCwd = mkdtempSync(join(tmpdir(), "cartex-bridge-cwd-"));
    const pointerFile = join(emptyCwd, "active-workspace.json");
    const repoA = createFixtureRepo();
    const repoB = createFixtureRepo();
    try {
      const sysBPath = join(repoB.cartexDir, "system.yaml");
      writeFileSync(sysBPath, readFileSync(sysBPath, "utf8").replace("name: Demo", "name: BridgedBeta"));
      writeFileSync(pointerFile, JSON.stringify({ cartexDir: repoA.cartexDir, repoRoot: repoA.repoRoot }));

      const { server, runtime } = createCartexMcpServer({
        cartexDir: emptyCwd,
        allowDynamicRoots: true,
        activeWorkspaceFile: pointerFile,
        appToolsMode: "enabled",
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);

      // 客户端不声明 roots 能力（模拟 Antigravity MCP 客户端）
      client = new Client({ name: "no-roots-client", version: "0.0.1" });
      await client.connect(clientTransport);

      const overviewA = await client.callTool({ name: "cartex_overview", arguments: {} });
      expect(overviewA.isError).toBeFalsy();
      expect((overviewA.structuredContent as { system: { name: string } }).system.name).toBe("Demo");
      expect(runtime.repoRoot).toBe(repoA.repoRoot);

      // 模拟 Hook 切换活跃工作区到 repoB（确保 mtime 变化）
      const stateA = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
      const versionA = (stateA.structuredContent as { version: number }).version;
      await new Promise((r) => setTimeout(r, 15));
      writeFileSync(pointerFile, JSON.stringify({ cartexDir: repoB.cartexDir, repoRoot: repoB.repoRoot }));

      const stateB = await client.callTool({ name: "cartex_app_get_state", arguments: { sinceVersion: versionA } });
      expect(stateB.isError).toBeFalsy();
      expect((stateB.structuredContent as { changed: boolean; state: { repoRoot: string; system: { name: string } } })).toMatchObject({
        changed: true,
        state: {
          repoRoot: repoB.repoRoot,
          system: { name: "BridgedBeta" },
        },
      });
    } finally {
      if (client) {
        await client.close();
        client = null;
      }
      repoA.cleanup();
      repoB.cleanup();
      rmSync(emptyCwd, { recursive: true, force: true });
    }
  });

  it("populates CanvasState.realityUpdatedAt only after reality.json is written", async () => {
    const { client } = await setup();

    const beforeRes = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
    expect(beforeRes.isError).toBeFalsy();
    const beforeState = (beforeRes.structuredContent as { state: { realityUpdatedAt?: string } }).state;
    expect(beforeState.realityUpdatedAt).toBeUndefined();

    // 运行 cartex_verify 触发扫描并落盘 .cartex/.runtime/reality.json
    const verifyRes = await client.callTool({ name: "cartex_verify", arguments: {} });
    expect(verifyRes.isError).toBeFalsy();

    const afterRes = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
    expect(afterRes.isError).toBeFalsy();
    const afterState = (afterRes.structuredContent as { state: { realityUpdatedAt?: string } }).state;
    expect(typeof afterState.realityUpdatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(afterState.realityUpdatedAt!))).toBe(false);
  });

  it("[AC:mcp-2] cartex_app_verify runs probe verification in-place with app-only visibility", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const verifyAppTool = tools.find((t) => t.name === "cartex_app_verify");
    expect(verifyAppTool).toBeDefined();
    expect((verifyAppTool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);

    const res = await client.callTool({ name: "cartex_app_verify", arguments: { nodeId: "base" } });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as { outcomes: { node: string }[] };
    expect(Array.isArray(sc.outcomes)).toBe(true);
  });

  it("[AC:mcp-3] deletes deprecated node with archived note and removes its orphaned contract file", async () => {
    const { client, runtime } = await setup();

    // 1. 创建一个带内部契约文件的废弃孤立节点与一条已关闭历史批注
    const contractPath = join(runtime.cartexDir, "contracts", "legacy", "api.ts");
    mkdirSync(dirname(contractPath), { recursive: true });
    writeFileSync(contractPath, "export interface LegacyApi {}\n", "utf8");
    runtime.store.createNode({
      id: "legacy",
      kind: "module",
      name: "Legacy",
      summary: "待删除的废弃模块",
      maturity: "deprecated",
      origin: "human",
      reviewed: true,
      axes: { layer: "app" },
      paths: [],
      public: [],
      docs: [],
      interfaces: [{ id: "api", level: "L2", summary: "旧接口", contract: "contracts/legacy/api.ts" }],
      criteria: [],
    });
    runtime.store.saveNote({
      id: "note-legacy-closed",
      target: { node: "legacy" },
      status: "closed",
      author: "human",
      body: "已归档的历史批注",
    });

    // 2. 提交 delete_node 提议（因含接口走 locked 先审后生效）
    const propRes = await client.callTool({
      name: "cartex_propose",
      arguments: {
        reason: "物理移除已废弃模块 legacy",
        ops: [{ op: "delete_node", id: "legacy" }],
      },
    });
    expect(propRes.isError).toBeFalsy();
    const proposalId = (propRes.structuredContent as { proposal: { id: string; status: string } }).proposal.id;
    expect((propRes.structuredContent as { proposal: { status: string } }).proposal.status).toBe("pending");

    // 3. 人在画布批准提议 → nodes/legacy.yaml 与孤立 contracts/legacy/api.ts 及其空目录均被物理清理
    const approveRes = await client.callTool({
      name: "cartex_app_review_proposal",
      arguments: { proposalId, decision: "approve" },
    });
    expect(approveRes.isError).toBeFalsy();
    expect(existsSync(join(runtime.cartexDir, "nodes", "legacy.yaml"))).toBe(false);
    expect(existsSync(contractPath)).toBe(false);
    expect(existsSync(dirname(contractPath))).toBe(false);
    // 历史已关闭批注保留且全图校验零错
    expect(existsSync(join(runtime.cartexDir, "notes", "note-legacy-closed.md"))).toBe(true);
  });
});
