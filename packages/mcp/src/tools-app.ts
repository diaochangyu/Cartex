// 注册仅画布可调用的治理与轮询工具（app-tools，_meta.ui.visibility: ["app"]，ADR-0009）。
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CartexError,
  LocalIdSchema,
  NodeIdSchema,
  NoteTargetSchema,
  formatIssue,
  hasErrors,
  isUsingEdge,
  validate,
  type McpAppToolProtocol,
  type Note,
} from "@cartex/core";
import { reviewProposal } from "./proposals.ts";
import type { CartexRuntime } from "./state.ts";
import { validateNoteTarget } from "./tools-model.ts";
import { PROPOSAL_ID_PATTERN, type SetMaturityResult } from "./types.ts";
import { propagateDeprecationStale, syncStalePropagation } from "./verify.ts";

export const APP_ONLY_META = { ui: { visibility: ["app"] } } as const;

function errResult(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return { isError: true as const, content: [{ type: "text" as const, text: msg }] };
}

export function registerAppTools(server: McpServer, runtime: CartexRuntime): void {
  // 1. 增量版本号轮询状态
  server.registerTool(
    "cartex_app_get_state",
    {
      title: "拉取画布状态（增量轮询）",
      description: "仅画布可调用：按 sinceVersion 增量拉取意图图、对齐报告、对账快照、提议列表与布局。",
      inputSchema: {
        sinceVersion: z.number().int().nonnegative().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ sinceVersion }) => {
      try {
        await runtime.waitForReady();
        const version = runtime.getVersion();
        if (sinceVersion !== undefined && sinceVersion === version) {
          const unchanged = { changed: false, version } satisfies McpAppToolProtocol["cartex_app_get_state"]["output"];
          return {
            content: [{ type: "text", text: "unchanged" }],
            structuredContent: unchanged,
          };
        }
        const state = runtime.buildCanvasState();
        const changed = { changed: true, version: state.version, state } satisfies McpAppToolProtocol["cartex_app_get_state"]["output"];
        return {
          content: [{ type: "text", text: `changed (version ${state.version})` }],
          structuredContent: changed,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 2. 审阅提议（全部/部分批准、驳回、一键撤回）
  server.registerTool(
    "cartex_app_review_proposal",
    {
      title: "审阅 AI 提议",
      description: "仅画布可调用：对 AI 提议执行全部批准、部分批准、驳回或一键撤回。",
      inputSchema: {
        proposalId: z.string().regex(PROPOSAL_ID_PATTERN, "proposalId 格式无效"),
        decision: z.enum(["approve", "approve_partial", "reject", "revert"]),
        opIndices: z.array(z.number().int().nonnegative()).optional(),
        comment: z.string().optional(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ proposalId, decision, opIndices, comment, force }) => {
      try {
        await runtime.waitForReady();
        const res = reviewProposal(
          runtime,
          {
            proposalId,
            decision,
            ...(opIndices !== undefined ? { opIndices } : {}),
            ...(comment !== undefined ? { comment } : {}),
            ...(force !== undefined ? { force } : {}),
          },
          () => syncStalePropagation(runtime),
        );
        return {
          content: [{ type: "text", text: res.message }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 3. 锁定 / 解冻 / 废弃 / 确认无影响恢复锁定（ADR-0003、ADR-0013）
  server.registerTool(
    "cartex_app_set_maturity",
    {
      title: "变更节点成熟度（人权）",
      description: "仅画布可调用：锁定（draft→locked）、解冻（→draft）、废弃（→deprecated）或确认无影响（stale→locked 并重新对齐）。",
      inputSchema: {
        nodeId: NodeIdSchema,
        action: z.enum(["lock", "unlock", "deprecate", "confirm_no_impact"]),
      },
      _meta: APP_ONLY_META,
    },
    async ({ nodeId, action }) => {
      try {
        await runtime.waitForReady();
        const { graph } = runtime.store.read();
        const node = graph.nodes.get(nodeId);
        if (!node || node.kind !== "module") {
          throw new CartexError("not-found", `模块 ${nodeId} 不存在`);
        }

        const previousMaturity = node.maturity;
        let nextMaturity = previousMaturity;
        let alignedEdges: string[] = [];
        let stalePropagated: string[] = [];
        const warnings: string[] = [];

        if (action === "lock") {
          if (previousMaturity !== "draft") {
            throw new CartexError("invalid-state", `只有 draft 模块可以锁定，当前 ${nodeId} 为 ${previousMaturity}`);
          }
          const unconfirmed = node.criteria.filter((c) => !c.confirmed).map((c) => c.id);
          if (unconfirmed.length) {
            throw new CartexError("unconfirmed-criteria", `锁定前必须先确认全部验收条款：${unconfirmed.join("、")}`);
          }
          const issues = validate(graph, { root: runtime.cartexDir, repoRoot: runtime.repoRoot });
          if (hasErrors(issues)) {
            const errs = issues.filter((i) => i.severity === "error").map(formatIssue).join("\n");
            throw new CartexError("validation-failed", `意图图存在校验错误，无法锁定：\n${errs}`);
          }
          if (node.criteria.length === 0) {
            warnings.push("该模块当前没有验收条款；后续需要至少 1 条已确认条款并通过测试才能变为 verified。");
          }
          nextMaturity = "locked";
          runtime.store.updateNode(nodeId, { ...node, maturity: "locked", reviewed: true });
        } else if (action === "unlock") {
          if (previousMaturity !== "locked" && previousMaturity !== "verified" && previousMaturity !== "stale") {
            throw new CartexError("invalid-state", `模块 ${nodeId} 当前为 ${previousMaturity}，无法解冻为 draft`);
          }
          nextMaturity = "draft";
          runtime.store.updateNode(nodeId, { ...node, maturity: "draft" });
        } else if (action === "deprecate") {
          if (previousMaturity === "deprecated") {
            throw new CartexError("invalid-state", `模块 ${nodeId} 已经是 deprecated`);
          }
          nextMaturity = "deprecated";
          runtime.store.updateNode(nodeId, { ...node, maturity: "deprecated" });
          stalePropagated = propagateDeprecationStale(runtime, nodeId);
        } else if (action === "confirm_no_impact") {
          if (previousMaturity !== "stale") {
            throw new CartexError("invalid-state", `只有 stale 模块可执行 confirm_no_impact，当前 ${nodeId} 为 ${previousMaturity}`);
          }
          nextMaturity = "locked";
          runtime.store.updateNode(nodeId, { ...node, maturity: "locked" });
          const outgoing = [...graph.edges.values()]
            .filter((e) => e.from === nodeId && isUsingEdge(e))
            .map((e) => e.id);
          if (outgoing.length) alignedEdges = runtime.store.align(outgoing, "all");
        }

        runtime.bumpVersion();
        const result: SetMaturityResult = {
          nodeId,
          previousMaturity,
          nextMaturity,
          alignedEdges,
          stalePropagated,
          warnings,
        };
        return {
          content: [{ type: "text", text: `已将模块 ${nodeId} 成熟度从 ${previousMaturity} 变更为 ${nextMaturity}。` }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 4. 确认 / 取消确认验收条款
  server.registerTool(
    "cartex_app_confirm_criterion",
    {
      title: "确认验收条款",
      description: "仅画布可调用：由人确认或取消确认模块的验收条款。已锁定或已验证模块需先解冻才可取消确认。",
      inputSchema: {
        nodeId: NodeIdSchema,
        criterionId: LocalIdSchema,
        confirmed: z.boolean(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ nodeId, criterionId, confirmed }) => {
      try {
        await runtime.waitForReady();
        const { graph } = runtime.store.read();
        const node = graph.nodes.get(nodeId);
        if (!node || node.kind !== "module") throw new CartexError("not-found", `模块 ${nodeId} 不存在`);
        if (!confirmed && (node.maturity === "locked" || node.maturity === "verified")) {
          throw new CartexError("invalid-state", `模块 ${nodeId} 当前为 ${node.maturity}，请先解冻后再取消确认验收条款`);
        }
        const idx = node.criteria.findIndex((c) => c.id === criterionId);
        if (idx === -1) throw new CartexError("not-found", `模块 ${nodeId} 没有验收条款 ${criterionId}`);
        const nextCriteria = node.criteria.map((c, i) => (i === idx ? { ...c, confirmed } : c));
        runtime.store.updateNode(nodeId, { ...node, criteria: nextCriteria });
        runtime.bumpVersion();
        return {
          content: [{ type: "text", text: `已将 ${nodeId}#${criterionId} 设为 confirmed=${String(confirmed)}。` }],
          structuredContent: { nodeId, criterionId, confirmed },
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 5. 人侧批注生命周期（创建、回复、关闭、wontfix、重开）
  server.registerTool(
    "cartex_app_update_note",
    {
      title: "批注治理（人）",
      description: "仅画布可调用：人创建批注、追加回复、关闭（closed/wontfix）或重开（open）。",
      inputSchema: {
        action: z.enum(["create", "reply", "close", "wontfix", "reopen"]),
        id: LocalIdSchema.optional(),
        target: NoteTargetSchema.optional(),
        title: z.string().min(1).optional(),
        body: z.string().min(1).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, id, target, title, body }) => {
      try {
        await runtime.waitForReady();
        const { graph } = runtime.store.read();
        const now = new Date().toISOString();

        if (action === "create") {
          if (!target) throw new CartexError("bad-target", "创建批注必须提供 target");
          if (!body) throw new CartexError("bad-target", "创建批注必须提供 body");
          validateNoteTarget(graph, target);
          const noteId = id ?? `note-${now.replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(2).toString("hex")}`;
          if (graph.notes.has(noteId)) throw new CartexError("id-exists", `批注 ${noteId} 已存在`);
          const note: Note = {
            id: noteId,
            target,
            status: "open",
            author: "human",
            ...(title !== undefined ? { title } : {}),
            created: now,
            body: body.endsWith("\n") ? body : `${body}\n`,
          };
          runtime.store.saveNote(note);
          runtime.bumpVersion();
          return {
            content: [{ type: "text", text: `已创建批注 ${note.id}。` }],
            structuredContent: { note },
          };
        }

        if (!id) throw new CartexError("bad-target", `${action} 必须提供批注 id`);
        const existing = graph.notes.get(id);
        if (!existing) throw new CartexError("not-found", `批注 ${id} 不存在`);

        let nextStatus = existing.status;
        if (action === "close") nextStatus = "closed";
        else if (action === "wontfix") nextStatus = "wontfix";
        else if (action === "reopen") nextStatus = "open";

        const nextBody = body
          ? `${existing.body.trimEnd()}\n\n---\n**human** (${now}${action !== "reply" ? `, ${action}` : ""}):\n${body}\n`
          : existing.body;

        const updated: Note = { ...existing, status: nextStatus, body: nextBody };
        runtime.store.saveNote(updated);
        runtime.bumpVersion();
        return {
          content: [{ type: "text", text: `已更新批注 ${updated.id}（status: ${updated.status}）。` }],
          structuredContent: { note: updated },
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 6. 保存 layout.json
  server.registerTool(
    "cartex_app_save_layout",
    {
      title: "保存画布布局",
      description: "仅画布可调用：保存节点位置与折叠状态到 .cartex/layout.json。",
      inputSchema: {
        layout: z.record(z.string(), z.unknown()),
      },
      _meta: APP_ONLY_META,
    },
    async ({ layout }) => {
      try {
        await runtime.waitForReady();
        runtime.saveLayout(layout);
        const version = runtime.getVersion();
        return {
          content: [{ type: "text", text: `已保存 layout.json（version ${version}）。` }],
          structuredContent: { version, layout },
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 7. 标记实体已阅（支持审阅 inferred 草稿）
  server.registerTool(
    "cartex_app_mark_reviewed",
    {
      title: "标记实体已阅",
      description: "仅画布可调用：将节点或依赖的 reviewed 字段置为 true 或 false。",
      inputSchema: {
        entityKind: z.enum(["node", "edge"]),
        id: z.string().min(1),
        reviewed: z.boolean(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ entityKind, id, reviewed }) => {
      try {
        await runtime.waitForReady();
        const { graph } = runtime.store.read();
        if (entityKind === "node") {
          const n = graph.nodes.get(id);
          if (!n) throw new CartexError("not-found", `节点 ${id} 不存在`);
          runtime.store.updateNode(id, { ...n, reviewed });
        } else {
          const e = graph.edges.get(id);
          if (!e) throw new CartexError("not-found", `依赖 ${id} 不存在`);
          runtime.store.updateEdge(id, { ...e, reviewed });
        }
        runtime.bumpVersion();
        return {
          content: [{ type: "text", text: `已将 ${entityKind} ${id} 标记为 reviewed=${String(reviewed)}。` }],
          structuredContent: { entityKind, id, reviewed },
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );
}
