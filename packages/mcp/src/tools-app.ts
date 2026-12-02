// 注册仅画布可调用的治理与轮询工具（app-tools，_meta.ui.visibility: ["app"]，ADR-0009）。
// 同时导出 executeAppTool 供本地 Web 画布 HTTP API 复用同一套 Zod 校验与业务逻辑。
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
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
import { listCartexHistory, loadCartexSnapshot } from "./history.ts";
import { loadContractTextDiff, loadHistoryAtlas } from "./history-v2.ts";
import { reviewProposal } from "./proposals.ts";
import type { CartexRuntime } from "./state.ts";
import { validateNoteTarget } from "./tools-model.ts";
import { PROPOSAL_ID_PATTERN, type SetMaturityResult } from "./types.ts";
import { checkForUpdates, performSafeUpgrade } from "./upgrade.ts";
import { propagateDeprecationStale, runVerify, syncStalePropagation } from "./verify.ts";
import { computeProjectWorktreeOverlay } from "./worktree-overlay.ts";

export const APP_ONLY_META = { ui: { visibility: ["app"] } } as const;

/** 只读 Token 允许调用的 app-tools 白名单（ADR-0019）。严禁将 cartex_app_upgrade 加入此表。 */
export const READONLY_APP_TOOL_NAMES = new Set<string>([
  "cartex_app_get_state",
  "cartex_app_list_history",
  "cartex_app_get_snapshot",
  "cartex_app_get_history_atlas",
  "cartex_app_get_contract_diff",
  "cartex_app_get_worktree_overlay",
  "cartex_app_refresh_reality",
  "cartex_app_check_update",
]);

export interface AppToolCallResult {
  [x: string]: unknown;
  isError?: true;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
}

function errResult(e: unknown): AppToolCallResult {
  const msg = e instanceof Error ? e.message : String(e);
  return { isError: true, content: [{ type: "text", text: msg }] };
}

const APP_TOOL_SHAPES = {
  cartex_app_get_state: {
    sinceVersion: z.number().int().nonnegative().optional(),
    switchRepoRoot: z.string().min(1).optional(),
    pinWorkspace: z.boolean().optional(),
    refreshWorkspaces: z.boolean().optional(),
  },
  cartex_app_review_proposal: {
    proposalId: z.string().regex(PROPOSAL_ID_PATTERN, "proposalId 格式无效"),
    decision: z.enum(["approve", "approve_partial", "reject", "revert"]),
    opIndices: z.array(z.number().int().nonnegative()).optional(),
    comment: z.string().optional(),
    force: z.boolean().optional(),
  },
  cartex_app_set_maturity: {
    nodeId: NodeIdSchema,
    action: z.enum(["lock", "unlock", "deprecate", "confirm_no_impact"]),
  },
  cartex_app_confirm_criterion: {
    nodeId: NodeIdSchema,
    criterionId: LocalIdSchema,
    confirmed: z.boolean(),
  },
  cartex_app_update_note: {
    action: z.enum(["create", "reply", "close", "wontfix", "reopen"]),
    id: LocalIdSchema.optional(),
    target: NoteTargetSchema.optional(),
    title: z.string().min(1).optional(),
    body: z.string().min(1).optional(),
  },
  cartex_app_save_layout: {
    layout: z.record(z.string(), z.unknown()).optional(),
    scope: z.enum(["personal", "shared"]).optional(),
    resetPersonal: z.boolean().optional(),
  },
  cartex_app_mark_reviewed: {
    entityKind: z.enum(["node", "edge"]),
    id: z.string().min(1),
    reviewed: z.boolean(),
  },
  cartex_app_list_history: {
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(5000).optional(),
  },
  cartex_app_get_snapshot: {
    sha: z.string().regex(/^(?:WORKING|[0-9a-f]{7,40})$/i, "sha 必须是 WORKING 或 7~40 位十六进制提交哈希"),
    prevSha: z.string().regex(/^(?:WORKING|[0-9a-f]{7,40})$/i, "prevSha 必须是 WORKING 或 7~40 位十六进制提交哈希").optional(),
  },
  cartex_app_get_history_atlas: {
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(5000).optional(),
  },
  cartex_app_get_contract_diff: {
    path: z.string().min(1).max(512),
    fromSha: z.string().min(1).max(128).nullable().optional(),
    toSha: z.string().min(1).max(128),
    maxLines: z.number().int().min(10).max(200).optional(),
  },
  cartex_app_get_worktree_overlay: {
    force: z.boolean().optional(),
  },
  cartex_app_refresh_reality: {},
  cartex_app_verify: {
    nodeId: NodeIdSchema.optional(),
  },
  cartex_app_check_update: {
    force: z.boolean().optional(),
  },
  cartex_app_upgrade: {
    version: z.string().regex(/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "version 必须为合法 semver").optional(),
  },
} as const;

type AppToolKey = keyof typeof APP_TOOL_SHAPES;

const APP_TOOL_VALIDATORS: Record<AppToolKey, z.ZodObject<z.ZodRawShape>> = {
  cartex_app_get_state: z.object(APP_TOOL_SHAPES.cartex_app_get_state),
  cartex_app_review_proposal: z.object(APP_TOOL_SHAPES.cartex_app_review_proposal),
  cartex_app_set_maturity: z.object(APP_TOOL_SHAPES.cartex_app_set_maturity),
  cartex_app_confirm_criterion: z.object(APP_TOOL_SHAPES.cartex_app_confirm_criterion),
  cartex_app_update_note: z.object(APP_TOOL_SHAPES.cartex_app_update_note),
  cartex_app_save_layout: z.object(APP_TOOL_SHAPES.cartex_app_save_layout),
  cartex_app_mark_reviewed: z.object(APP_TOOL_SHAPES.cartex_app_mark_reviewed),
  cartex_app_list_history: z.object(APP_TOOL_SHAPES.cartex_app_list_history),
  cartex_app_get_snapshot: z.object(APP_TOOL_SHAPES.cartex_app_get_snapshot),
  cartex_app_get_history_atlas: z.object(APP_TOOL_SHAPES.cartex_app_get_history_atlas),
  cartex_app_get_contract_diff: z.object(APP_TOOL_SHAPES.cartex_app_get_contract_diff),
  cartex_app_get_worktree_overlay: z.object(APP_TOOL_SHAPES.cartex_app_get_worktree_overlay),
  cartex_app_refresh_reality: z.object(APP_TOOL_SHAPES.cartex_app_refresh_reality),
  cartex_app_verify: z.object(APP_TOOL_SHAPES.cartex_app_verify),
  cartex_app_check_update: z.object(APP_TOOL_SHAPES.cartex_app_check_update),
  cartex_app_upgrade: z.object(APP_TOOL_SHAPES.cartex_app_upgrade),
};

export async function executeAppTool(
  runtime: CartexRuntime,
  toolName: string,
  rawArgs: unknown = {},
): Promise<AppToolCallResult> {
  try {
    if (!(toolName in APP_TOOL_VALIDATORS)) {
      throw new CartexError("not-found", `未知画布工具：${toolName}`);
    }
    const key = toolName as AppToolKey;
    const parsedArgs = APP_TOOL_VALIDATORS[key].parse(
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {},
    );

    await runtime.waitForReady();

    switch (key) {
      case "cartex_app_get_state": {
        const { sinceVersion, switchRepoRoot, pinWorkspace, refreshWorkspaces } = parsedArgs as {
          sinceVersion?: number;
          switchRepoRoot?: string;
          pinWorkspace?: boolean;
          refreshWorkspaces?: boolean;
        };
        let forcedFull = false;
        if (refreshWorkspaces) {
          runtime.invalidateWorkspaceCache();
          forcedFull = true;
        }
        if (switchRepoRoot !== undefined) {
          runtime.switchWorkspace(switchRepoRoot);
          forcedFull = true;
        }
        if (pinWorkspace !== undefined) {
          runtime.setWorkspacePinned(pinWorkspace);
          forcedFull = true;
        }
        if (!forcedFull) {
          await runtime.maybeRefreshRoots();
        }
        runtime.onCanvasPoll();
        const version = runtime.getVersion();
        if (!forcedFull && sinceVersion !== undefined && sinceVersion === version) {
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
      }

      case "cartex_app_review_proposal": {
        const { proposalId, decision, opIndices, comment, force } = parsedArgs as McpAppToolProtocol["cartex_app_review_proposal"]["input"];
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
      }

      case "cartex_app_set_maturity": {
        const { nodeId, action } = parsedArgs as McpAppToolProtocol["cartex_app_set_maturity"]["input"];
        syncStalePropagation(runtime);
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
          stalePropagated = syncStalePropagation(runtime);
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
      }

      case "cartex_app_confirm_criterion": {
        const { nodeId, criterionId, confirmed } = parsedArgs as McpAppToolProtocol["cartex_app_confirm_criterion"]["input"];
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
      }

      case "cartex_app_update_note": {
        const { action, id, target, title, body } = parsedArgs as McpAppToolProtocol["cartex_app_update_note"]["input"];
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
      }

      case "cartex_app_save_layout": {
        const { layout, scope, resetPersonal } = parsedArgs as McpAppToolProtocol["cartex_app_save_layout"]["input"];
        if (resetPersonal) {
          const merged = runtime.resetPersonalLayout();
          const version = runtime.getVersion();
          const out = {
            version,
            layout: merged,
            scope: "shared",
            hasPersonalLayoutOverride: runtime.hasPersonalLayoutOverride(),
          } satisfies McpAppToolProtocol["cartex_app_save_layout"]["output"];
          return {
            content: [{ type: "text", text: `已重置为共享布局（version ${version}）。` }],
            structuredContent: out,
          };
        }
        const effectiveScope = scope ?? "personal";
        const merged = runtime.saveLayout(layout ?? {}, effectiveScope);
        const version = runtime.getVersion();
        const out = {
          version,
          layout: merged,
          scope: effectiveScope,
          hasPersonalLayoutOverride: runtime.hasPersonalLayoutOverride(),
        } satisfies McpAppToolProtocol["cartex_app_save_layout"]["output"];
        return {
          content: [{ type: "text", text: `已保存${effectiveScope === "shared" ? "共享" : "个人"}布局（version ${version}）。` }],
          structuredContent: out,
        };
      }

      case "cartex_app_mark_reviewed": {
        const { entityKind, id, reviewed } = parsedArgs as McpAppToolProtocol["cartex_app_mark_reviewed"]["input"];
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
      }

      case "cartex_app_list_history": {
        const { limit, offset } = parsedArgs as McpAppToolProtocol["cartex_app_list_history"]["input"];
        const res = listCartexHistory(runtime.repoRoot, runtime.cartexDir, limit ?? 50, offset ?? 0);
        return {
          content: [{ type: "text", text: `共找到 ${res.commits.length} 条架构历史提交。` }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_get_snapshot": {
        const { sha, prevSha } = parsedArgs as McpAppToolProtocol["cartex_app_get_snapshot"]["input"];
        const res = loadCartexSnapshot(runtime.repoRoot, runtime.cartexDir, sha, prevSha ?? null, runtime.historyCache);
        const text = res.ok
          ? `已加载历史快照 ${res.commit.shortSha}（节点 ${res.state.nodes.length}，依赖 ${res.state.edges.length}）。`
          : `历史快照 ${res.commit.shortSha} 解析失败：${res.error}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_get_history_atlas": {
        const { limit, offset } = parsedArgs as McpAppToolProtocol["cartex_app_get_history_atlas"]["input"];
        const res = await loadHistoryAtlas(
          runtime.repoRoot,
          runtime.cartexDir,
          { ...(limit !== undefined ? { limit } : {}), ...(offset !== undefined ? { offset } : {}) },
          runtime.historyV2Caches,
        );
        return {
          content: [
            {
              type: "text",
              text: `已构建历史图集：${res.commits.length} 帧提交，联合节点 ${res.unionNodes.length} 个，联合边 ${res.unionEdges.length} 条。`,
            },
          ],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_get_contract_diff": {
        const { path, fromSha, toSha, maxLines } = parsedArgs as McpAppToolProtocol["cartex_app_get_contract_diff"]["input"];
        const res = await loadContractTextDiff(runtime.repoRoot, runtime.cartexDir, {
          path,
          ...(fromSha !== undefined ? { fromSha } : {}),
          toSha,
          ...(maxLines !== undefined ? { maxLines } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: res.reason
                ? `契约 ${res.path} Diff 受限（${res.reason}）：+${res.addedLines} / -${res.removedLines}`
                : `契约 ${res.path} Diff：+${res.addedLines} / -${res.removedLines}`,
            },
          ],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_get_worktree_overlay": {
        const { force } = parsedArgs as McpAppToolProtocol["cartex_app_get_worktree_overlay"]["input"];
        const res = await computeProjectWorktreeOverlay(runtime, {
          ...(force !== undefined ? { force } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: `项目 ${res.projectName} 共发现 ${res.worktrees.length} 个 worktree，检测到 ${res.conflicts.length} 项跨 worktree 冲突预警。`,
            },
          ],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_refresh_reality": {
        const res = runtime.refreshReality();
        return {
          content: [
            {
              type: "text",
              text: `已完成现实图扫描（源码 ${res.totalFiles} 个，未归属 ${res.unownedFiles} 个，耗时 ${res.durationMs}ms）。`,
            },
          ],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_verify": {
        const { nodeId } = parsedArgs as McpAppToolProtocol["cartex_app_verify"]["input"];
        const res = runVerify(runtime, nodeId);
        const verifiedCount = res.outcomes.filter((o) => o.nextMaturity === "verified").length;
        const blockedCount = res.outcomes.filter((o) => o.blockedReasons.length > 0).length;
        const summary = nodeId
          ? `${nodeId} 验真完成（${res.outcomes[0]?.nextMaturity ?? "未运行"}${res.outcomes[0]?.blockedReasons.length ? `，阻断：${res.outcomes[0].blockedReasons[0]}` : ""}）`
          : `全仓验真完成：${verifiedCount}/${res.outcomes.length} 个模块 verified${blockedCount > 0 ? `，${blockedCount} 个存在阻断` : ""}`;
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_check_update": {
        const { force } = parsedArgs as McpAppToolProtocol["cartex_app_check_update"]["input"];
        const res = await checkForUpdates({
          ...(force !== undefined ? { force } : {}),
          detectOptions: { autoRestart: runtime.getAutoRestartCapability() },
        });
        const text = res.disabled
          ? `已禁用自动更新检测（当前 v${res.currentVersion}）。`
          : res.offline
            ? `当前离线或无法连接 GitHub Releases（当前 v${res.currentVersion}）。`
            : res.updateAvailable && res.latestVersion
              ? `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）。`
              : `当前已是最新版本 v${res.currentVersion}。`;
        return {
          content: [{ type: "text", text }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }

      case "cartex_app_upgrade": {
        const { version } = parsedArgs as McpAppToolProtocol["cartex_app_upgrade"]["input"];
        const res = await runtime.withUpgradeLock(() =>
          performSafeUpgrade({
            ...(version !== undefined ? { targetVersion: version } : {}),
            detectOptions: { autoRestart: runtime.getAutoRestartCapability() },
          }),
        );
        return {
          ...(res.ok ? {} : { isError: true as const }),
          content: [{ type: "text", text: res.message }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      }
    }
  } catch (e) {
    return errResult(e);
  }
}

const APP_TOOL_METADATA: Record<AppToolKey, { title: string; description: string }> = {
  cartex_app_get_state: {
    title: "拉取画布状态（增量轮询）",
    description: "仅画布可调用：按 sinceVersion 增量拉取意图图、对齐报告、对账快照、提议列表与布局。",
  },
  cartex_app_review_proposal: {
    title: "审阅 AI 提议",
    description: "仅画布可调用：对 AI 提议执行全部批准、部分批准、驳回或一键撤回。",
  },
  cartex_app_set_maturity: {
    title: "变更节点成熟度（人权）",
    description: "仅画布可调用：锁定（draft→locked）、解冻（→draft）、废弃（→deprecated）或确认无影响（stale→locked 并重新对齐）。",
  },
  cartex_app_confirm_criterion: {
    title: "确认验收条款",
    description: "仅画布可调用：由人确认或取消确认模块的验收条款。已锁定或已验证模块需先解冻才可取消确认。",
  },
  cartex_app_update_note: {
    title: "批注治理（人）",
    description: "仅画布可调用：人创建批注、追加回复、关闭（closed/wontfix）或重开（open）。",
  },
  cartex_app_save_layout: {
    title: "保存画布布局",
    description:
      "仅画布可调用：保存节点位置与折叠状态。默认 scope='personal' 写入 .cartex/.runtime/ui-state.json（不污染 git）；scope='shared' 写入 .cartex/layout.json 并清除个人覆盖；resetPersonal=true 重置为共享布局。",
  },
  cartex_app_mark_reviewed: {
    title: "标记实体已阅",
    description: "仅画布可调用：将节点或依赖的 reviewed 字段置为 true 或 false。",
  },
  cartex_app_list_history: {
    title: "查询架构提交历史",
    description: "仅画布可调用：列出触及 .cartex/（排除纯 layout.json 改动）的 Git 提交列表，供时间轴回放使用。",
  },
  cartex_app_get_snapshot: {
    title: "读取历史架构快照",
    description: "仅画布可调用：从 Git 对象库纯内存读取指定提交（或 WORKING 未提交工作区）的 .cartex/ 只读快照、Ghost 移除节点与相对前驱提交的图级 Diff，绝不写入工作区。",
  },
  cartex_app_get_history_atlas: {
    title: "构建架构历史图集（Time Machine v2）",
    description: "仅画布可调用：异步批量解析窗口内架构提交摘要（含变更烈度、Git Tags、关联 ADR 与正文）及 Canonical Super-Graph 联合骨架，支持分页。",
  },
  cartex_app_get_contract_diff: {
    title: "读取契约行级 Diff",
    description: "仅画布可调用：按需懒加载计算两帧之间单个契约文件的行级 Unified Diff（带 256 KiB、二进制与 120 行截断保护）。",
  },
  cartex_app_get_worktree_overlay: {
    title: "获取多 Worktree 并发叠加层与冲突雷达",
    description:
      "仅画布可调用（只读）：零锁扫描同项目下各 Git Worktree 的变更活动、模块认领、契约触达与跨 worktree 冲突预警（含父子 worktree 共享祖先去重与 Hub 沙箱裁剪）。",
  },
  cartex_app_refresh_reality: {
    title: "重新扫描代码现实图",
    description: "仅画布可调用：触发一次现实图扫描并原子更新 .cartex/.runtime/reality.json。",
  },
  cartex_app_verify: {
    title: "运行探针验真",
    description: "仅画布可调用：原地运行 scan + reconcile + verify_cmd，自动流转成熟度并重新对齐依赖边。",
  },
  cartex_app_check_update: {
    title: "检查 Cartex 新版本",
    description: "仅画布可调用（只读）：通过 releases/latest 重定向检测最新版本并体检本机部署形态与升级能力，带 12h 缓存与离线静默降级。",
  },
  cartex_app_upgrade: {
    title: "安全一键升级 Cartex",
    description: "仅画布可调用（人权写操作）：针对 npm-global 形态从官方源下载、全量审计 tarball 并升级，若满足 systemd + 固定端口 + 固定 Token 三条件则自动平滑重启。",
  },
};

export function registerAppTools(server: McpServer, runtime: CartexRuntime): RegisteredTool[] {
  const handles: RegisteredTool[] = [];
  for (const name of Object.keys(APP_TOOL_SHAPES) as AppToolKey[]) {
    const meta = APP_TOOL_METADATA[name];
    const handle = server.registerTool(
      name,
      {
        title: meta.title,
        description: meta.description,
        inputSchema: APP_TOOL_SHAPES[name],
        _meta: APP_ONLY_META,
      },
      async (args: unknown) => executeAppTool(runtime, name, args),
    );
    handles.push(handle);
  }
  return handles;
}
