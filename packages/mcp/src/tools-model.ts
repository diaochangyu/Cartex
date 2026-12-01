// 注册 AI 可调用的 9 个工具（model-tools）。
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CartexError,
  LocalIdSchema,
  NodeIdSchema,
  NoteTargetSchema,
  ROLE_LABEL,
  SCHEMA_VERSION,
  formatArchitectureChangelog,
  impact,
  isNoteOpen,
  parseEdgeId,
  reconcile,
  renderSliceMarkdown,
  slice,
  type ImpactEntry,
  type ImpactResult,
  type IntentGraph,
  type McpModelToolProtocol,
  type Note,
  type NoteTarget,
  type ProposalOp,
} from "@cartex/core";
import { InferRefinementSchema } from "@cartex/infer";
import { loadCartexSnapshot } from "./history.ts";
import { loadContractTextDiff, loadHistoryAtlas, resolveSafeGitRef } from "./history-v2.ts";
import { runInferTool } from "./infer-tool.ts";
import { submitProposal } from "./proposals.ts";
import { CANVAS_RESOURCE_URI } from "./resource.ts";
import { computeMilestoneProgress, projectShouldBeStale, type CartexRuntime } from "./state.ts";
import { ProposalOpSchema } from "./types.ts";
import { runVerify, syncStalePropagation } from "./verify.ts";
import { openBrowserUrl, type WebCanvasServerHandle } from "./web-canvas.ts";

export interface ModelToolsCanvasOptions {
  /** 是否在 cartex_canvas 工具元数据中声明 ui:// 资源（appToolsMode === "disabled" 时为 false）。 */
  attachUiMeta: boolean;
  /** 当前连接是否已启用原生 MCP Apps 画布能力。 */
  isAppToolsEnabled: () => boolean;
  /** 非 MCP-App 宿主是否允许惰性拉起本地只读 Web 画布（HTTP MCP 强制为 false）。 */
  webCanvasFallback: boolean;
  /** 惰性获取本地 Web 画布句柄（生命周期由 server 管理）。 */
  ensureWebCanvas?: () => Promise<WebCanvasServerHandle>;
  /** 是否由服务端直接在本机浏览器打开 writeUrl（绝不向模型回显 writeToken）。 */
  openBrowserOnCanvas?: boolean;
}

function errResult(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return { isError: true as const, content: [{ type: "text" as const, text: msg }] };
}

export function validateNoteTarget(graph: IntentGraph, target: NoteTarget): void {
  if (target.system === true) return;
  if (target.edge !== undefined) {
    if (!graph.edges.has(target.edge)) throw new CartexError("not-found", `依赖 ${target.edge} 不存在`);
    return;
  }
  const node = target.node !== undefined ? graph.nodes.get(target.node) : undefined;
  if (!node) throw new CartexError("not-found", `节点 ${target.node ?? ""} 不存在`);
  if (target.interface !== undefined) {
    const ifaces = node.kind === "spike" ? [] : node.interfaces.map((i) => i.id);
    if (!ifaces.includes(target.interface)) {
      throw new CartexError("not-found", `节点 ${node.id} 没有接口 ${target.interface}`);
    }
  }
  if (target.criterion !== undefined) {
    if (node.kind !== "module" || !node.criteria.some((c) => c.id === target.criterion)) {
      throw new CartexError("not-found", `模块 ${node.id} 没有验收条款 ${target.criterion}`);
    }
  }
}

const EFFECT_LABEL = { stale: "将变为 stale", misaligned: "draft，将被标为未对齐", none: "不处理" } as const;

function formatImpactText(r: ImpactResult): string {
  const target = r.target.interface ? `${r.target.node}#${r.target.interface}` : r.target.node;
  const line = (e: ImpactEntry, direct: boolean) => {
    const roles = e.roles.map((x) => ROLE_LABEL[x]).join("、");
    const uses = direct && e.uses.length ? `，用到 ${e.uses.join("、")}` : "";
    const hop = direct ? `${EFFECT_LABEL[e.effect]}，` : `第 ${e.distance} 跳，`;
    return `- ${e.node}（${hop}${roles}，经 ${e.via.join("、")}${uses}）`;
  };
  return [
    `修改 ${target} 的影响范围`,
    "",
    "直接使用方：",
    ...(r.direct.length ? r.direct.map((e) => line(e, true)) : ["- （无）"]),
    "",
    "可能受影响（更远的使用方，只提示不改状态）：",
    ...(r.mayBeAffected.length ? r.mayBeAffected.map((e) => line(e, false)) : ["- （无）"]),
  ].join("\n");
}

function proposalTouchesNode(op: ProposalOp, nodeId: string, nodeContracts: ReadonlySet<string>): boolean {
  switch (op.op) {
    case "create_node":
      return op.node.id === nodeId;
    case "update_node":
    case "delete_node":
      return op.id === nodeId;
    case "create_edge":
      return op.edge.from === nodeId || op.edge.to === nodeId;
    case "update_edge":
    case "delete_edge": {
      const ends = parseEdgeId(op.id);
      return ends !== null && (ends.from === nodeId || ends.to === nodeId);
    }
    case "write_contract":
      return nodeContracts.has(op.path);
    case "update_system":
      return false;
  }
}

function assertInitialized(runtime: CartexRuntime): void {
  if (!runtime.isInitialized()) {
    throw new CartexError(
      "uninitialized",
      `当前工作区（${runtime.repoRoot}）尚未初始化 .cartex/ 意图图。请先调用 cartex_infer(action: "prepare") → 语义精化 → cartex_infer(action: "apply") 完成冷启动建图。`,
    );
  }
}

export function registerModelTools(
  server: McpServer,
  runtime: CartexRuntime,
  canvasOptions?: ModelToolsCanvasOptions,
): void {
  // 1. cartex_overview
  server.registerTool(
    "cartex_overview",
    {
      title: "Cartex 架构概览",
      description:
        "获取项目意图图全局概览：原则与规则、节点成熟度与契约等级、未对齐依赖、里程碑进度、待审提议、未关闭批注与最近对账摘要。大仓（>30 节点）默认启用紧凑渐进披露模式，可用 parent 下钻或 expandAll 展开全部。",
      inputSchema: {
        milestone: z.string().optional().describe("按里程碑 ID 筛选节点"),
        maturity: z.enum(["draft", "locked", "verified", "stale", "deprecated"]).optional().describe("按模块成熟度筛选"),
        axis: z.string().optional().describe("按维度筛选，如 layer:foundation"),
        parent: NodeIdSchema.optional().describe("下钻查看指定父容器模块的直接子模块"),
        expandAll: z.boolean().optional().describe("大仓（>30 节点）时强制展开全部节点"),
      },
    },
    async ({ milestone, maturity, axis, parent, expandAll }) => {
      try {
        await runtime.waitForReady();
        if (!runtime.isInitialized()) {
          const emptySystem = {
            schema: SCHEMA_VERSION as "cartex/v0",
            name: runtime.repoRoot.split(/[\\/]/).filter(Boolean).pop() ?? "Repository",
            summary: "当前工作区尚未初始化 .cartex/ 架构意图图。",
            docs: [],
            axes: {},
            rules: [],
            principles: [],
          };
          const guidance = [
            `当前工作区（${runtime.repoRoot}）尚未初始化 \`.cartex/\` 架构意图图。`,
            "",
            "建议冷启动流程：",
            '1. 调用 `cartex_infer(action: "prepare")` 获取确定性代码骨架与文档摘要；',
            "2. 基于骨架组织模块分层（支持任意深度纯容器 `parent` 与 `shallowDirs`）；",
            '3. 调用 `cartex_infer(action: "apply", refinement: ...)` 校验落盘并自动执行现实扫描；',
            "4. 调用 `cartex_canvas` 打开交互画布供用户审阅与锁定边界。",
          ].join("\n");
          const structured = {
            system: emptySystem,
            compact: false,
            totalNodes: 0,
            nodes: [],
            alignment: { misalignedCount: 0, shouldBeStale: [], misalignedDraft: [] },
            milestones: [],
            pendingProposals: 0,
            appliedProposals: 0,
            openNotes: 0,
          } satisfies McpModelToolProtocol["cartex_overview"]["output"];
          return { content: [{ type: "text", text: guidance }], structuredContent: structured };
        }
        const { graph: rawGraph } = runtime.store.read();
        const { graph, alignment } = projectShouldBeStale(rawGraph);
        const milestones = computeMilestoneProgress(graph);
        const proposals = runtime.listProposals();
        const pendingProposals = proposals.filter((p) => p.status === "pending");
        const appliedProposals = proposals.filter((p) => p.status === "applied");
        const openNotes = [...graph.notes.values()].filter(isNoteOpen);
        const reality = runtime.readReality();
        const rec = reality ? reconcile(graph, reality) : undefined;

        // 预计算父子层级与风险节点集合（供容器摘要与大仓紧凑模式使用）
        const childrenByParent = new Map<string, string[]>();
        for (const n of graph.nodes.values()) {
          if (n.kind === "module" && n.parent) {
            const arr = childrenByParent.get(n.parent) ?? [];
            arr.push(n.id);
            childrenByParent.set(n.parent, arr);
          }
        }
        const descendantsOf = (rootId: string): string[] => {
          const out: string[] = [];
          const stack = [...(childrenByParent.get(rootId) ?? [])];
          const seen = new Set<string>([rootId]);
          while (stack.length > 0) {
            const id = stack.pop()!;
            if (seen.has(id)) continue;
            seen.add(id);
            out.push(id);
            for (const c of childrenByParent.get(id) ?? []) stack.push(c);
          }
          return out;
        };

        const misalignedConsumers = new Set(alignment.misaligned.map((e) => e.consumer));
        const shouldBeStaleSet = new Set(alignment.shouldBeStale);
        const blockedSet = new Set(rec?.blockedFromVerified ?? []);
        const violationConsumers = new Set(
          (rec?.diffs ?? []).filter((d) => d.severity === "violation" && d.consumer).map((d) => d.consumer!),
        );
        const proposalTouchedNodes = new Set<string>();
        const activeProposals = [...pendingProposals, ...appliedProposals];
        for (const n of graph.nodes.values()) {
          const contracts = new Set(
            n.kind !== "spike"
              ? n.interfaces.map((i) => i.contract).filter((c): c is string => typeof c === "string")
              : [],
          );
          if (activeProposals.some((p) => p.ops.some((op) => proposalTouchesNode(op, n.id, contracts)))) {
            proposalTouchedNodes.add(n.id);
          }
        }

        const isRiskNode = (id: string): boolean => {
          const n = graph.nodes.get(id);
          if (n?.kind === "module" && n.maturity === "stale") return true;
          if (shouldBeStaleSet.has(id)) return true;
          if (misalignedConsumers.has(id)) return true;
          if (blockedSet.has(id) || violationConsumers.has(id)) return true;
          if (proposalTouchedNodes.has(id)) return true;
          return false;
        };

        const buildSubtreeSummary = (containerId: string) => {
          const desc = descendantsOf(containerId);
          if (desc.length === 0) return undefined;
          const byMaturity: Partial<Record<"draft" | "locked" | "verified" | "stale" | "deprecated", number>> = {};
          let staleCount = 0;
          let misalignedCount = 0;
          let blockedCount = 0;
          for (const id of desc) {
            const dn = graph.nodes.get(id);
            if (dn?.kind === "module") {
              byMaturity[dn.maturity] = (byMaturity[dn.maturity] ?? 0) + 1;
              if (dn.maturity === "stale" || shouldBeStaleSet.has(id)) staleCount++;
            }
            if (misalignedConsumers.has(id)) misalignedCount++;
            if (blockedSet.has(id) || violationConsumers.has(id)) blockedCount++;
          }
          return {
            childCount: desc.length,
            subtreeSummary: {
              total: desc.length,
              byMaturity,
              staleCount,
              misalignedCount,
              blockedCount,
            },
          };
        };

        let nodes = [...graph.nodes.values()].sort((a, b) => a.id.localeCompare(b.id));
        if (parent) {
          if (!graph.nodes.has(parent)) {
            return errResult(new CartexError("not-found", `父容器节点 ${parent} 不存在`));
          }
          nodes = nodes.filter((n) => n.kind === "module" && n.parent === parent);
        }
        if (milestone) {
          const m = graph.milestones.get(milestone);
          if (!m) return errResult(new CartexError("not-found", `里程碑 ${milestone} 不存在`));
          const set = new Set(Object.keys(m.targets));
          nodes = nodes.filter((n) => set.has(n.id));
        }
        if (maturity) {
          nodes = nodes.filter((n) => n.kind === "module" && n.maturity === maturity);
        }
        if (axis) {
          const [k, v] = axis.split(":");
          nodes = nodes.filter((n) => {
            if (k === "kind") return v ? n.kind === v : true;
            if (n.kind !== "module") return false;
            return v ? n.axes[k ?? ""] === v : (k ?? "") in n.axes;
          });
        }

        const hasFilter = Boolean(milestone || maturity || axis || parent);
        const compact = !hasFilter && !expandAll && graph.nodes.size > 30;
        if (compact) {
          nodes = nodes.filter((n) => {
            const isTopLevel = n.kind !== "module" || !n.parent;
            return isTopLevel || isRiskNode(n.id);
          });
        }

        const lines: string[] = [
          `# ${graph.system.name}`,
          graph.system.summary,
          "",
          "## 原则（未自动检测）",
          ...(graph.system.principles.length ? graph.system.principles.map((p) => `- ${p}`) : ["- （无）"]),
          "",
          "## 规则",
          ...(graph.system.rules.length
            ? graph.system.rules.map((r) => `- ${r.id}${r.summary ? `：${r.summary}` : ""}`)
            : ["- （无）"]),
          "",
          compact
            ? `## 节点（紧凑模式：展示 ${nodes.length} / 共 ${graph.nodes.size} 个；仅展开顶层与风险节点，传 parent="<容器ID>" 下钻或 expandAll=true 展开全部）`
            : `## 节点（${nodes.length} / ${graph.nodes.size}）`,
          ...nodes.map((n) => {
            const m = n.kind === "module" ? n.maturity : n.kind;
            const ifaces =
              n.kind === "spike"
                ? ""
                : n.interfaces.length
                  ? ` [${n.interfaces.map((i) => `${i.id}:${i.level}`).join(", ")}]`
                  : "";
            const sub = buildSubtreeSummary(n.id);
            const subLabel = sub ? ` (含 ${sub.childCount} 个子模块)` : "";
            return `- **${n.id}** (${m})：${n.name}${ifaces}${subLabel}`;
          }),
          "",
          "## 治理状态",
          `- 未对齐依赖：${alignment.misaligned.length}，应置为 stale：${alignment.shouldBeStale.join("、") || "无"}`,
          `- 待审提议（locked 区）：${pendingProposals.length}；已先生效待阅（draft 区）：${appliedProposals.length}`,
          `- 未关闭批注：${openNotes.length}`,
          ...openNotes
            .filter((n) => n.target.system === true)
            .map((n) => `  - [全局] ${n.id}${n.title ? `：${n.title}` : ""}`),
        ];

        if (rec) {
          lines.push(
            `- 最近对账：违规 ${rec.counts.violation}，提示 ${rec.counts.hint}，信息 ${rec.counts.info}，认领覆盖率 ${Math.round(rec.coverage.ownedRatio * 100)}%`,
          );
        }

        if (milestones.length) {
          lines.push("", "## 里程碑");
          for (const m of milestones) {
            lines.push(`- ${m.id}（${m.name}）：${m.reached}/${m.total} 已达标`);
          }
        }

        const structured = {
          system: graph.system,
          compact,
          totalNodes: graph.nodes.size,
          nodes: nodes.map((n) => {
            const sub = buildSubtreeSummary(n.id);
            return {
              id: n.id,
              kind: n.kind,
              name: n.name,
              ...(n.kind === "module" ? { maturity: n.maturity, axes: n.axes } : {}),
              ...(n.kind === "module" && n.parent !== undefined ? { parent: n.parent } : {}),
              reviewed: n.reviewed,
              ...(sub ? { childCount: sub.childCount, subtreeSummary: sub.subtreeSummary } : {}),
            };
          }),
          alignment: {
            misalignedCount: alignment.misaligned.length,
            shouldBeStale: alignment.shouldBeStale,
            misalignedDraft: alignment.misalignedDraft,
          },
          milestones,
          pendingProposals: pendingProposals.length,
          appliedProposals: appliedProposals.length,
          openNotes: openNotes.length,
          ...(rec
            ? {
                reconcileSummary: {
                  counts: rec.counts,
                  ownedRatio: rec.coverage.ownedRatio,
                  blockedFromVerified: rec.blockedFromVerified,
                },
              }
            : {}),
        } satisfies McpModelToolProtocol["cartex_overview"]["output"];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: structured,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 2. cartex_slice
  server.registerTool(
    "cartex_slice",
    {
      title: "Cartex 上下文切片",
      description: "为指定节点生成上下文切片：原则与规则置顶，包含节点领地、相邻接口与契约等级、启发来源、未关闭批注与验收条款。",
      inputSchema: { nodeId: NodeIdSchema },
    },
    async ({ nodeId }) => {
      try {
        await runtime.waitForReady();
        assertInitialized(runtime);
        const { graph } = runtime.store.read();
        const s = slice(graph, nodeId);
        let md = renderSliceMarkdown(s);

        const node = graph.nodes.get(nodeId);
        const nodeContracts = new Set(
          node && node.kind !== "spike"
            ? node.interfaces.map((i) => i.contract).filter((c): c is string => typeof c === "string")
            : [],
        );
        const relatedProposals = runtime
          .listProposals()
          .filter((p) => p.status === "pending" || p.status === "applied")
          .filter((p) => p.ops.some((op) => proposalTouchesNode(op, nodeId, nodeContracts)));
        if (relatedProposals.length) {
          md +=
            "\n\n## 关联待审提议\n" +
            relatedProposals.map((p) => `- ${p.id}（${p.zone}/${p.status}）：${p.reason}`).join("\n");
        }

        const structured = {
          slice: s,
          relatedProposals: relatedProposals.map((p) => ({ id: p.id, zone: p.zone, status: p.status, reason: p.reason })),
        } satisfies McpModelToolProtocol["cartex_slice"]["output"];

        return {
          content: [{ type: "text", text: md }],
          structuredContent: structured,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 3. cartex_impact
  server.registerTool(
    "cartex_impact",
    {
      title: "Cartex 影响范围",
      description: "计算修改某个节点或接口（<nodeId> 或 <nodeId>#<interfaceId>）的影响范围，区分一跳直接使用方与更远可能受影响节点。",
      inputSchema: { target: z.string().min(1).describe("<nodeId> 或 <nodeId>#<interfaceId>") },
    },
    async ({ target }) => {
      try {
        await runtime.waitForReady();
        assertInitialized(runtime);
        const { graph } = runtime.store.read();
        const r = impact(graph, target);
        return {
          content: [{ type: "text", text: formatImpactText(r) }],
          structuredContent: r as unknown as Record<string, unknown>,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 4. cartex_propose
  server.registerTool(
    "cartex_propose",
    {
      title: "Cartex 提议修改意图图",
      description:
        "AI 提议对意图图的一组修改操作（ADR-0007、ADR-0018）。仅涉 draft 区域先生效后审（可一键撤回）；涉及 locked 节点、契约、verify_cmd 或规则先审后生效。禁止改 ID/origin、自确认验收条款或直接设置 locked/verified/deprecated。",
      inputSchema: {
        reason: z.string().min(1),
        ops: z.array(ProposalOpSchema).min(1),
        baseHashes: z.record(z.string(), z.string()).optional(),
      },
    },
    async ({ reason, ops, baseHashes }) => {
      try {
        await runtime.waitForReady();
        assertInitialized(runtime);
        const res = submitProposal(
          runtime,
          { reason, ops: ops as unknown as ProposalOp[], ...(baseHashes !== undefined ? { baseHashes } : {}) },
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

  // 5. cartex_note
  server.registerTool(
    "cartex_note",
    {
      title: "Cartex 批注（AI）",
      description: "创建批注（open，支持挂载到系统 { system: true }、节点、接口、验收条款或依赖）、追加回复或标记为已处理（addressed）。关闭（closed/wontfix）与重开只能由人在画布上执行。",
      inputSchema: {
        action: z.enum(["create", "reply", "address"]),
        id: LocalIdSchema.optional(),
        target: NoteTargetSchema.optional(),
        title: z.string().min(1).optional(),
        body: z.string().min(1).optional(),
      },
    },
    async ({ action, id, target, title, body }) => {
      try {
        await runtime.waitForReady();
        assertInitialized(runtime);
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
            author: "ai",
            ...(title !== undefined ? { title } : {}),
            created: now,
            body: body.endsWith("\n") ? body : `${body}\n`,
          };
          runtime.store.saveNote(note);
          runtime.bumpVersion();
          return {
            content: [{ type: "text", text: `已创建批注 ${note.id}（status: open）。` }],
            structuredContent: { note },
          };
        }

        if (!id) throw new CartexError("bad-target", `${action} 必须提供批注 id`);
        const existing = graph.notes.get(id);
        if (!existing) throw new CartexError("not-found", `批注 ${id} 不存在`);
        if (existing.status === "closed" || existing.status === "wontfix") {
          throw new CartexError("invalid-state", `拒绝：批注 ${id} 已由人置为 ${existing.status}，AI 不能修改或重开已关闭的批注`);
        }

        if (action === "reply") {
          if (!body) throw new CartexError("bad-target", "回复批注必须提供 body");
          const appended = `${existing.body.trimEnd()}\n\n---\n**ai** (${now}):\n${body}\n`;
          const updated: Note = { ...existing, body: appended };
          runtime.store.saveNote(updated);
          runtime.bumpVersion();
          return {
            content: [{ type: "text", text: `已向批注 ${updated.id} 追加回复。` }],
            structuredContent: { note: updated },
          };
        }

        const nextBody = body ? `${existing.body.trimEnd()}\n\n---\n**ai** (${now}, addressed):\n${body}\n` : existing.body;
        const updated: Note = { ...existing, status: "addressed", body: nextBody };
        runtime.store.saveNote(updated);
        runtime.bumpVersion();
        return {
          content: [{ type: "text", text: `已将批注 ${updated.id} 标记为 addressed（等待人确认关闭）。` }],
          structuredContent: { note: updated },
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 6. cartex_verify
  server.registerTool(
    "cartex_verify",
    {
      title: "Cartex 探针验真",
      description:
        "运行现实探针（scan + reconcile + verify），并按 ADR-0003 / ADR-0013 自动流转成熟度：满足全部条件时将已锁定节点置为 verified 并重新对齐，失败时将 verified 退回 locked。",
      inputSchema: {
        nodeId: NodeIdSchema.optional().describe("指定单个模块 ID；省略则验证全部声明了 verify_cmd 的模块"),
      },
    },
    async ({ nodeId }) => {
      try {
        await runtime.waitForReady();
        assertInitialized(runtime);
        const res = runVerify(runtime, nodeId);
        const lines: string[] = [];
        if (res.stalePropagated.length) {
          lines.push(`已传播过期（stale）：${res.stalePropagated.join("、")}`);
        }
        lines.push(
          `对账汇总：违规 ${res.reconcile.counts.violation}，提示 ${res.reconcile.counts.hint}，信息 ${res.reconcile.counts.info}，认领冲突 ${res.claimConflicts.length}`,
        );
        for (const o of res.outcomes) {
          const arrow = o.changed ? `${o.previousMaturity} → ${o.nextMaturity}` : o.nextMaturity;
          const cov = o.coverage
            ? `${o.coverage.criteria.filter((c) => c.status === "covered").length}/${o.coverage.criteria.length} 条款覆盖`
            : "未产出覆盖矩阵";
          lines.push(`- ${o.node} [${arrow}]：${cov}`);
          for (const r of o.blockedReasons) lines.push(`  - 阻断：${r}`);
          if (o.alignedEdges.length) lines.push(`  - 已重新对齐：${o.alignedEdges.join("、")}`);
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 7. cartex_canvas
  const attachUiMeta = canvasOptions?.attachUiMeta ?? true;
  server.registerTool(
    "cartex_canvas",
    {
      title: "Cartex 画布",
      description: "打开或聚焦 Cartex 架构画布（侧边栏 / 全页视图 / 本地只读 Web 预览）。可选传入 focus（节点 ID）和 mode（视图模式）。",
      inputSchema: {
        focus: NodeIdSchema.optional(),
        mode: z.enum(["overview", "impact", "diff", "proposals"]).optional(),
      },
      ...(attachUiMeta
        ? {
            _meta: {
              ui: { resourceUri: CANVAS_RESOURCE_URI },
              "com.google.antigravity/ui": {
                entrypoints: [
                  { type: "aux_pane", title: "Cartex" },
                  { type: "global", title: "Cartex" },
                ],
              },
            },
          }
        : {}),
    },
    async ({ focus, mode }) => {
      try {
        await runtime.waitForReady();
        const focusReq = runtime.setFocus(focus ?? null, mode ?? "overview");
        const version = runtime.getVersion();

        // 非 MCP-App 宿主降级处理（ADR-0019）：绝不向 LLM 回传 writeToken
        const appEnabled = canvasOptions ? canvasOptions.isAppToolsEnabled() : true;
        let webUrl: string | undefined;
        let readOnly: boolean | undefined;
        let fallbackHint = "";
        if (!appEnabled) {
          if (canvasOptions?.webCanvasFallback && canvasOptions.ensureWebCanvas) {
            const handle = await canvasOptions.ensureWebCanvas();
            webUrl = handle.readUrl;
            readOnly = true;
            if (canvasOptions.openBrowserOnCanvas) {
              openBrowserUrl(handle.writeUrl);
            }
            fallbackHint = [
              `只读画布预览（可直接在浏览器或 Orca 嵌入式浏览器打开）：${handle.readUrl}`,
              "如需审批提议、锁定模块或写入批注（人权治理），请在本地仓库终端运行：npx cartex serve",
            ].join("\n");
          } else {
            fallbackHint = "当前连接未启用内嵌画布；请在本地仓库终端运行 `npx cartex serve` 打开交互画布。";
          }
        }

        if (!runtime.isInitialized()) {
          const summary = [
            `Cartex 画布已就绪（version ${version}）：当前工作区（${runtime.repoRoot}）尚未初始化 .cartex/ 意图图`,
            '请在对话中调用 cartex_infer(action: "prepare") → cartex_infer(action: "apply") 完成冷启动建图。',
            fallbackHint,
          ]
            .filter(Boolean)
            .join("\n");
          const structured = {
            focus: focusReq.focus,
            mode: focusReq.mode,
            version,
            nodeCount: 0,
            edgeCount: 0,
            pendingProposals: 0,
            ...(webUrl !== undefined ? { webUrl } : {}),
            ...(readOnly !== undefined ? { readOnly } : {}),
          } satisfies McpModelToolProtocol["cartex_canvas"]["output"];
          return { content: [{ type: "text", text: summary }], structuredContent: structured };
        }
        const { graph } = runtime.store.read();
        const pendingCount = runtime.listProposals().filter((p) => p.status === "pending").length;
        const summary = [
          `Cartex 画布已就绪（version ${version}）：节点 ${graph.nodes.size}，依赖 ${graph.edges.size}，待审提议 ${pendingCount}`,
          focusReq.focus ? `聚焦节点：${focusReq.focus}` : "",
          `视图模式：${focusReq.mode}`,
          fallbackHint,
        ]
          .filter(Boolean)
          .join("\n");
        const structured = {
          focus: focusReq.focus,
          mode: focusReq.mode,
          version,
          nodeCount: graph.nodes.size,
          edgeCount: graph.edges.size,
          pendingProposals: pendingCount,
          ...(webUrl !== undefined ? { webUrl } : {}),
          ...(readOnly !== undefined ? { readOnly } : {}),
        } satisfies McpModelToolProtocol["cartex_canvas"]["output"];

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: structured,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 8. cartex_infer
  server.registerTool(
    "cartex_infer",
    {
      title: "Cartex 反向生成（冷启动建图）",
      description:
        "为尚无 .cartex/ 的仓库执行冷启动反向生成：action='prepare' 输出确定性代码骨架与文档摘要；action='apply' 校验并原子落盘精化方案、运行现实扫描并热重载画布。受不可绕过治理硬门禁保护：已有任意非 draft 模块、origin: human 节点/边、author: human 批注、contracts/ 或 milestones/ 时一律硬拒绝覆盖。",
      inputSchema: {
        action: z.enum(["prepare", "apply"]).describe("prepare 提取确定性骨架；apply 校验并落盘精化方案"),
        repoRoot: z.string().min(1).optional().describe("目标仓库根目录（默认当前工作区根目录）"),
        refinement: InferRefinementSchema.optional().describe("action='apply' 时必填的语义精化方案（严禁包含 edges）"),
        force: z.boolean().optional().describe("仅允许覆盖纯 inferred+draft 初稿；对受保护意图图无效"),
      },
    },
    async ({ action, repoRoot, refinement, force }) => {
      try {
        await runtime.waitForReady();
        const output = runInferTool(runtime, {
          action,
          ...(repoRoot !== undefined ? { repoRoot } : {}),
          ...(refinement !== undefined ? { refinement: refinement as unknown as NonNullable<McpModelToolProtocol["cartex_infer"]["input"]["refinement"]> } : {}),
          ...(force !== undefined ? { force } : {}),
        });
        return {
          content: [{ type: "text", text: output.message }],
          structuredContent: output as unknown as Record<string, unknown>,
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 9. cartex_history（只读架构考古工具，Time Machine v2）
  server.registerTool(
    "cartex_history",
    {
      title: "Cartex 架构演进历史（只读）",
      description:
        "只读查询项目的 Git 架构演进历史：action='list' 列出架构提交与变更摘要；action='diff' 计算任意两帧（支持 Git Tag、SHA、HEAD 或 WORKING）之间的语义架构 Diff 与可选契约行级 Diff；action='node_timeline' 追踪单个模块从创建、演进到废弃/移除的完整生命史（含提交背景与关联 ADR）；action='snapshot' 查看指定历史帧的紧凑架构概览。",
      inputSchema: {
        action: z.enum(["list", "diff", "node_timeline", "snapshot"]).describe("查询模式：list / diff / node_timeline / snapshot"),
        limit: z.number().int().min(1).max(50).optional().describe("最多返回条数（默认 20，最大 50）"),
        offset: z.number().int().min(0).max(5000).optional().describe("分页偏移量（默认 0）"),
        nodeId: NodeIdSchema.optional().describe("目标模块 ID（node_timeline 必填，list 可选过滤）"),
        sha: z.string().min(1).max(128).optional().describe("目标 Git 引用或 SHA（snapshot 必填，支持 WORKING / Tag / HEAD~N）"),
        fromSha: z.string().min(1).max(128).optional().describe("基线 Git 引用或 SHA（diff 必填）"),
        toSha: z.string().min(1).max(128).optional().describe("目标 Git 引用或 SHA（diff 默认 WORKING / HEAD）"),
        includeContractDiff: z.boolean().optional().describe("diff 模式下是否附带受影响契约的行级 Unified Diff（默认 false）"),
      },
    },
    async ({ action, limit, offset, nodeId, sha, fromSha, toSha, includeContractDiff }) => {
      try {
        await runtime.waitForReady();
        assertInitialized(runtime);
        const safeLimit = Math.max(1, Math.min(50, Math.floor(limit ?? 20)));
        const safeOffset = Math.max(0, Math.floor(offset ?? 0));

        if (action === "list") {
          const atlas = await loadHistoryAtlas(
            runtime.repoRoot,
            runtime.cartexDir,
            { limit: safeLimit, offset: safeOffset },
            runtime.historyV2Caches,
          );
          const filtered = nodeId
            ? atlas.commits.filter((c) => c.touchedNodeIds.includes(nodeId))
            : atlas.commits;
          const lines: string[] = [
            `# 架构演进历史（共 ${filtered.length} 帧${nodeId ? `，筛选节点 ${nodeId}` : ""}${atlas.hasMore ? "，可分页加载更早" : ""}）`,
          ];
          for (const c of filtered) {
            const tagBadge = c.tags.length ? ` [${c.tags.join(", ")}]` : "";
            const s = c.stats;
            const summary = `节点 +${s.addedNodes}/~${s.modifiedNodes}/-${s.removedNodes}，依赖 +${s.addedEdges}/~${s.modifiedEdges}/-${s.removedEdges}${s.contractChanges ? `，契约 ~${s.contractChanges}` : ""}${s.rulesChanged ? "，规则变更" : ""}`;
            lines.push(`- \`${c.shortSha}\`${tagBadge} (${c.date.slice(0, 10)}) ${c.subject} — ${summary}`);
            if (c.touchedAdrs.length) lines.push(`  - ADR：${c.touchedAdrs.join("、")}`);
          }
          if (atlas.hasWorkingChanges) {
            lines.push("", "> 提示：当前工作区存在未提交 `.cartex/` 改动，可用 `toSha: \"WORKING\"` 对比未提交变更。");
          }
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              action: "list",
              commits: filtered,
              hasMore: atlas.hasMore,
              hasWorkingChanges: Boolean(atlas.hasWorkingChanges),
              ...(atlas.warning ? { warning: atlas.warning } : {}),
            },
          };
        }

        if (action === "node_timeline") {
          if (!nodeId) throw new CartexError("invalid-id", "action='node_timeline' 必须提供 nodeId");
          const atlas = await loadHistoryAtlas(
            runtime.repoRoot,
            runtime.cartexDir,
            { limit: Math.min(50, safeLimit), offset: safeOffset },
            runtime.historyV2Caches,
          );
          const related = atlas.commits.filter((c) => c.touchedNodeIds.includes(nodeId));
          const lines: string[] = [`# 模块 \`${nodeId}\` 演进史（命中 ${related.length} 帧 / 扫描 ${atlas.totalScanned} 帧）`];
          for (const c of related) {
            const tagBadge = c.tags.length ? ` [${c.tags.join(", ")}]` : "";
            lines.push(`- \`${c.shortSha}\`${tagBadge} (${c.date.slice(0, 10)}, ${c.author})：${c.subject}`);
            if (c.touchedAdrs.length) lines.push(`  - 关联 ADR：${c.touchedAdrs.join("、")}`);
            if (c.commitBody) {
              const snippet = c.commitBody.split(/\r?\n/).slice(0, 3).join(" ").slice(0, 240);
              lines.push(`  - 背景：${snippet}`);
            }
          }
          if (related.length === 0) {
            lines.push("在当前历史窗口内未找到该节点的语义变更记录。");
          }
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              action: "node_timeline",
              nodeId,
              commits: related,
              hasMore: atlas.hasMore,
            },
          };
        }

        if (action === "diff") {
          if (!fromSha) throw new CartexError("invalid-id", "action='diff' 必须提供 fromSha");
          const resolvedFrom = await resolveSafeGitRef(runtime.repoRoot, runtime.cartexDir, fromSha);
          const resolvedTo = await resolveSafeGitRef(runtime.repoRoot, runtime.cartexDir, toSha ?? "HEAD");
          const snap = loadCartexSnapshot(
            runtime.repoRoot,
            runtime.cartexDir,
            resolvedTo,
            resolvedFrom,
            runtime.historyCache,
          );
          if (!snap.ok || !snap.diff) {
            throw new CartexError("not-found", !snap.ok ? snap.error : "无法计算两帧之间的图级 Diff");
          }
          let markdown = formatArchitectureChangelog(snap.diff, {
            fromLabel: fromSha === resolvedFrom ? resolvedFrom.slice(0, 7) : `${fromSha} (${resolvedFrom.slice(0, 7)})`,
            toLabel:
              resolvedTo === "WORKING"
                ? "WORKING（未提交）"
                : toSha && toSha !== resolvedTo
                  ? `${toSha} (${resolvedTo.slice(0, 7)})`
                  : resolvedTo.slice(0, 7),
            subject: snap.commit.subject,
            ...(snap.commitBody ? { commitBody: snap.commitBody } : {}),
            ...(snap.touchedAdrs ? { touchedAdrs: snap.touchedAdrs } : {}),
          });

          const contractDiffs: Awaited<ReturnType<typeof loadContractTextDiff>>[] = [];
          if (includeContractDiff) {
            const changedNodeIds = new Set(
              snap.diff.nodes
                .filter((n) => n.changedFields.includes("contract") || n.changedFields.includes("interfaces") || n.kind === "added" || n.kind === "removed")
                .map((n) => n.id),
            );
            const contractPaths = new Set<string>();
            for (const n of [...snap.state.nodes, ...(snap.removedNodes ?? [])]) {
              if (!changedNodeIds.has(n.id) || n.kind === "spike") continue;
              for (const iface of n.interfaces) {
                if (iface.contract) contractPaths.add(iface.contract);
              }
            }
            for (const p of [...contractPaths].slice(0, 5)) {
              const cd = await loadContractTextDiff(runtime.repoRoot, runtime.cartexDir, {
                path: p,
                fromSha: resolvedFrom,
                toSha: resolvedTo,
                maxLines: 80,
              });
              if (cd.unifiedDiff || cd.reason) contractDiffs.push(cd);
            }
            if (contractDiffs.length > 0) {
              markdown += "\n\n### 契约文本 Diff";
              for (const cd of contractDiffs) {
                markdown += `\n\n#### \`${cd.path}\` (+${cd.addedLines} / -${cd.removedLines}${cd.reason ? `, ${cd.reason}` : ""})`;
                if (cd.unifiedDiff) {
                  markdown += `\n\`\`\`diff\n${cd.unifiedDiff}\n\`\`\``;
                }
              }
            }
          }
          // 防 context 轰炸：总长封顶 16 KiB
          if (markdown.length > 16384) {
            markdown = `${markdown.slice(0, 16384)}\n\n...（输出已截断）`;
          }
          return {
            content: [{ type: "text", text: markdown }],
            structuredContent: {
              action: "diff",
              fromSha: resolvedFrom,
              toSha: resolvedTo,
              diff: snap.diff,
              ...(snap.touchedAdrs ? { touchedAdrs: snap.touchedAdrs } : {}),
              ...(contractDiffs.length > 0 ? { contractDiffs } : {}),
            },
          };
        }

        // action === "snapshot"
        if (!sha) throw new CartexError("invalid-id", "action='snapshot' 必须提供 sha");
        const resolvedSha = await resolveSafeGitRef(runtime.repoRoot, runtime.cartexDir, sha);
        const snap = loadCartexSnapshot(runtime.repoRoot, runtime.cartexDir, resolvedSha, null, runtime.historyCache);
        if (!snap.ok) throw new CartexError("not-found", snap.error);
        const lines: string[] = [
          `# 历史快照 \`${snap.commit.shortSha}\` (${snap.commit.date.slice(0, 10)}) — ${snap.commit.subject}`,
          `系统：**${snap.state.system.name}** · 节点 ${snap.state.nodes.length} · 依赖 ${snap.state.edges.length}`,
          "",
          "## 节点",
          ...snap.state.nodes.map(
            (n) => `- **${n.id}** (${n.kind === "module" ? n.maturity : n.kind})：${n.name}${n.summary ? ` — ${n.summary.slice(0, 80)}` : ""}`,
          ),
        ];
        if (snap.touchedAdrs?.length) {
          lines.push("", `## 关联 ADR：${snap.touchedAdrs.join("、")}`);
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            action: "snapshot",
            commit: snap.commit,
            nodeCount: snap.state.nodes.length,
            edgeCount: snap.state.edges.length,
            nodes: snap.state.nodes.map((n) => ({
              id: n.id,
              kind: n.kind,
              name: n.name,
              ...(n.kind === "module" ? { maturity: n.maturity, parent: n.parent } : {}),
            })),
            ...(snap.diff ? { diffSummary: snap.diff.summary } : {}),
            ...(snap.touchedAdrs ? { touchedAdrs: snap.touchedAdrs } : {}),
          },
        };
      } catch (e) {
        return errResult(e);
      }
    },
  );
}
