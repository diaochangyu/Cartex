// 提议引擎：按区域生效（ADR-0007）、文件哈希基线校验、内存预演校验、审阅与一键撤回。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import {
  CartexError,
  EDGE_FILE_SCHEMAS,
  NodeFileSchema,
  NodeIdSchema,
  SystemSchema,
  computeFingerprints,
  edgeId,
  formatIssue,
  hasErrors,
  isUsingEdge,
  parseEdgeId,
  validate,
  type CartexEdge,
  type CartexNode,
  type IntentGraph,
  type ModuleNode,
  type NodeId,
  type Proposal,
  type ProposalOp,
  type ProposalZone,
  type System,
} from "@cartex/core";
import type { CartexRuntime } from "./state.ts";
import type { ProposeResult, ReviewProposalResult } from "./types.ts";

export const ABSENT_HASH = "absent";

/** 计算单个文件的 12 位内容哈希（规范化换行）；不存在时返回 `"absent"`。 */
export function fileHash(cartexDir: string, relPath: string): string {
  const full = join(cartexDir, relPath);
  if (!existsSync(full)) return ABSENT_HASH;
  const text = readFileSync(full, "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** 校验契约文件路径安全且位于 `contracts/` 下。 */
export function normalizeContractPath(cartexDir: string, relPath: string): string {
  const norm = normalize(relPath).replace(/\\/g, "/");
  if (!norm.startsWith("contracts/") || norm.includes("..")) {
    throw new CartexError("bad-target", `契约文件路径必须位于 contracts/ 下且不含 ..：${relPath}`);
  }
  const full = resolve(cartexDir, norm);
  const rel = relative(resolve(cartexDir), full).replace(/\\/g, "/");
  if (!rel.startsWith("contracts/")) {
    throw new CartexError("bad-target", `契约文件路径越界：${relPath}`);
  }
  return rel;
}

/** 计算一组提议操作涉及的全部 `.cartex/` 相对文件路径。 */
export function touchedFiles(cartexDir: string, ops: readonly ProposalOp[]): string[] {
  const files = new Set<string>();
  for (const op of ops) {
    switch (op.op) {
      case "create_node": {
        const id = (op.node as { id?: unknown }).id;
        if (typeof id === "string" && id.length > 0) files.add(`nodes/${id}.yaml`);
        break;
      }
      case "update_node":
      case "delete_node":
        files.add(`nodes/${op.id}.yaml`);
        break;
      case "create_edge": {
        const e = op.edge as { id?: unknown; from?: unknown; kind?: unknown; to?: unknown };
        const id = typeof e.id === "string" ? e.id : `${String(e.from ?? "")}--${String(e.kind ?? "")}--${String(e.to ?? "")}`;
        if (id) files.add(`edges/${id}.yaml`);
        break;
      }
      case "update_edge":
      case "delete_edge":
        files.add(`edges/${op.id}.yaml`);
        break;
      case "update_system":
        files.add("system.yaml");
        break;
      case "write_contract":
        files.add(normalizeContractPath(cartexDir, op.path));
        break;
    }
  }
  return [...files].sort();
}

export function captureHashes(cartexDir: string, relPaths: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of relPaths) out[rel] = fileHash(cartexDir, rel);
  return out;
}

/** 校验当前磁盘哈希是否与期望基线一致，返回已过期的文件列表。 */
export function findStaleHashes(cartexDir: string, baseHashes: Record<string, string>): string[] {
  const stale: string[] = [];
  for (const [rel, expected] of Object.entries(baseHashes)) {
    const actual = fileHash(cartexDir, rel);
    if (actual !== expected) stale.push(`${rel}（基线 ${expected}，当前 ${actual}）`);
  }
  return stale;
}

function isLockedOrHigher(node: CartexNode | undefined): boolean {
  if (!node) return false;
  if (node.kind === "module") return node.maturity !== "draft";
  return false;
}

/**
 * 判定提议生效区域（ADR-0007 + P4 已确认决定）：
 * - 触及 system.yaml、contracts/**、修改已有节点的 interfaces、修改/删除 locked+ 模块、
 *   修改/删除已有 data/external 节点、或变更 locked+ 使用方发出的边 → `locked`（先审后生效）；
 * - 其余（如新建 draft 节点含初始 L0 接口、修改 draft 模块非契约字段、修改 draft 边等）→ `draft`（先生效后审）。
 */
export function classifyProposalZone(graph: IntentGraph, ops: readonly ProposalOp[]): ProposalZone {
  for (const op of ops) {
    if (op.op === "update_system" || op.op === "write_contract") return "locked";
    if (op.op === "update_node" || op.op === "delete_node") {
      const existing = graph.nodes.get(op.id);
      if (existing) {
        if (existing.kind === "data" || existing.kind === "external") return "locked";
        if (isLockedOrHigher(existing)) return "locked";
        if (op.op === "update_node" && "interfaces" in op.patch) return "locked";
      }
    }
    if (op.op === "create_edge") {
      const from = (op.edge as { from?: unknown }).from;
      if (typeof from === "string" && isLockedOrHigher(graph.nodes.get(from))) return "locked";
    }
    if (op.op === "update_edge" || op.op === "delete_edge") {
      const existing = graph.edges.get(op.id);
      const from = existing?.from ?? parseEdgeId(op.id)?.from;
      if (from && isLockedOrHigher(graph.nodes.get(from))) return "locked";
    }
  }
  return "draft";
}

function cloneGraph(graph: IntentGraph): IntentGraph {
  return {
    system: structuredClone(graph.system),
    nodes: new Map([...graph.nodes.entries()].map(([k, v]) => [k, structuredClone(v)])),
    edges: new Map([...graph.edges.entries()].map(([k, v]) => [k, structuredClone(v)])),
    milestones: new Map([...graph.milestones.entries()].map(([k, v]) => [k, structuredClone(v)])),
    notes: new Map([...graph.notes.entries()].map(([k, v]) => [k, structuredClone(v)])),
    fingerprints: new Map(graph.fingerprints),
  };
}

interface ApplyOptions {
  /** true 表示 AI 提交阶段（执行 AI 权限边界，强制 reviewed: false）；false 表示人审阅批准（reviewed: true）。 */
  asAi: boolean;
}

interface DryRunResult {
  nextGraph: IntentGraph;
  createdNodes: CartexNode[];
  updatedNodes: CartexNode[];
  deletedNodes: NodeId[];
  createdEdges: CartexEdge[];
  updatedEdges: CartexEdge[];
  deletedEdges: string[];
  systemChanged: boolean;
  contracts: { path: string; content: string }[];
}

function assertAiMaturityAllowed(nodeId: string, nextMaturity: unknown, prevMaturity?: string): void {
  if (nextMaturity === undefined) return;
  if (prevMaturity === undefined) {
    if (nextMaturity !== "draft") {
      throw new CartexError("forbidden-maturity", `拒绝：AI 新建模块 ${nodeId} 的成熟度只能为 draft，不能为 ${String(nextMaturity)}（ADR-0003）`);
    }
    return;
  }
  if (nextMaturity !== prevMaturity) {
    throw new CartexError(
      "forbidden-maturity",
      `拒绝：AI 不能修改模块 ${nodeId} 的成熟度（${prevMaturity} → ${String(nextMaturity)}）；锁定、解冻、废弃由人执行，verified 由探针设置（ADR-0003）`,
    );
  }
}

function normalizeNodeForWrite(raw: Record<string, unknown>, expectedId: string): CartexNode {
  NodeIdSchema.parse(expectedId);
  const { id: declaredId, ...body } = raw;
  if (declaredId !== undefined && declaredId !== expectedId) {
    throw new CartexError("immutable-id", `拒绝把节点 ID 从 ${expectedId} 改为 ${String(declaredId)}（ADR-0002）`);
  }
  const parsed = NodeFileSchema.parse(body);
  return { ...parsed, id: expectedId } as CartexNode;
}

function normalizeEdgeForWrite(raw: Record<string, unknown>, expectedId?: string): CartexEdge {
  const from = raw.from;
  const kind = raw.kind;
  const to = raw.to;
  const declaredId = raw.id;
  if (typeof from !== "string" || typeof kind !== "string" || typeof to !== "string") {
    throw new CartexError("invalid-id", "依赖必须包含字符串类型的 from、kind、to 字段");
  }
  const computed = edgeId(from, kind as CartexEdge["kind"], to);
  const parsedId = parseEdgeId(computed);
  if (!parsedId) throw new CartexError("invalid-id", `依赖 ID ${computed} 格式无效`);
  if (declaredId !== undefined && declaredId !== computed) {
    throw new CartexError("immutable-id", `依赖 ID ${String(declaredId)} 与 from/kind/to 拼接结果 ${computed} 不一致`);
  }
  if (expectedId !== undefined && expectedId !== computed) {
    throw new CartexError("immutable-id", `拒绝把依赖 ${expectedId} 改为 ${computed}（ADR-0002）`);
  }
  const { id: _id, from: _f, kind: _k, to: _t, ...body } = raw;
  const parsedBody = EDGE_FILE_SCHEMAS[parsedId.kind].parse(body);
  return { ...parsedBody, ...parsedId, id: computed } as CartexEdge;
}

function dryRunOps(cartexDir: string, repoRoot: string, baseGraph: IntentGraph, ops: readonly ProposalOp[], options: ApplyOptions): DryRunResult {
  const g = cloneGraph(baseGraph);
  const createdNodeIds = new Set<NodeId>();
  const updatedNodeIds = new Set<NodeId>();
  const deletedNodeIds = new Set<NodeId>();
  const createdEdgeIds = new Set<string>();
  const updatedEdgeIds = new Set<string>();
  const deletedEdgeIds = new Set<string>();
  let systemChanged = false;
  const contracts: { path: string; content: string }[] = [];

  for (const op of ops) {
    switch (op.op) {
      case "create_node": {
        const raw = { ...(op.node as Record<string, unknown>) };
        const id = raw.id;
        if (typeof id !== "string") throw new CartexError("invalid-id", "create_node 必须提供字符串 id");
        if (g.nodes.has(id)) throw new CartexError("id-exists", `节点 ${id} 已存在`);
        if (raw.kind === "module") {
          if (raw.maturity === undefined) raw.maturity = "draft";
          assertAiMaturityAllowed(id, raw.maturity);
        }
        raw.origin = "ai";
        raw.reviewed = !options.asAi;
        const node = normalizeNodeForWrite(raw, id);
        g.nodes.set(id, node);
        deletedNodeIds.delete(id);
        createdNodeIds.add(id);
        break;
      }
      case "update_node": {
        const existing = g.nodes.get(op.id);
        if (!existing) throw new CartexError("not-found", `节点 ${op.id} 不存在`);
        if ("id" in op.patch && op.patch.id !== op.id) {
          throw new CartexError("immutable-id", `拒绝修改节点 ${op.id} 的 ID（ADR-0002）`);
        }
        if ("origin" in op.patch && op.patch.origin !== existing.origin) {
          throw new CartexError("immutable-origin", `拒绝修改节点 ${op.id} 的来源（origin 创建后不可修改）`);
        }
        if ("kind" in op.patch && op.patch.kind !== existing.kind) {
          throw new CartexError("invalid-kind", `拒绝修改节点 ${op.id} 的种类（${existing.kind} → ${String(op.patch.kind)}）`);
        }
        if (existing.kind === "module" && "maturity" in op.patch) {
          assertAiMaturityAllowed(op.id, op.patch.maturity, existing.maturity);
        }
        const merged: Record<string, unknown> = {
          ...(existing as unknown as Record<string, unknown>),
          ...op.patch,
          id: existing.id,
          origin: existing.origin,
          reviewed: !options.asAi,
        };
        const updated = normalizeNodeForWrite(merged, op.id);
        g.nodes.set(op.id, updated);
        if (!createdNodeIds.has(op.id)) updatedNodeIds.add(op.id);
        break;
      }
      case "delete_node": {
        const existing = g.nodes.get(op.id);
        if (!existing) throw new CartexError("not-found", `节点 ${op.id} 不存在`);
        if (existing.kind === "module" && existing.maturity !== "draft" && options.asAi) {
          // locked+ 节点删除须入待审队列，但在人批准时同样受限于不可删除已锁定节点（应使用废弃）
          // 此处允许入队或由人审批决定
        }
        g.nodes.delete(op.id);
        if (createdNodeIds.has(op.id)) {
          createdNodeIds.delete(op.id);
        } else {
          updatedNodeIds.delete(op.id);
          deletedNodeIds.add(op.id);
        }
        break;
      }
      case "create_edge": {
        const raw = { ...(op.edge as unknown as Record<string, unknown>) };
        raw.origin = "ai";
        raw.reviewed = !options.asAi;
        delete raw.aligned; // 契约指纹只能由工具写入（ADR-0013）
        const edge = normalizeEdgeForWrite(raw);
        if (g.edges.has(edge.id)) throw new CartexError("id-exists", `依赖 ${edge.id} 已存在`);
        g.edges.set(edge.id, edge);
        deletedEdgeIds.delete(edge.id);
        createdEdgeIds.add(edge.id);
        break;
      }
      case "update_edge": {
        const existing = g.edges.get(op.id);
        if (!existing) throw new CartexError("not-found", `依赖 ${op.id} 不存在`);
        if ("id" in op.patch && op.patch.id !== existing.id) {
          throw new CartexError("immutable-id", `拒绝修改依赖 ${op.id} 的 ID（ADR-0002）`);
        }
        if (("from" in op.patch && op.patch.from !== existing.from) || ("to" in op.patch && op.patch.to !== existing.to) || ("kind" in op.patch && op.patch.kind !== existing.kind)) {
          throw new CartexError("immutable-id", `拒绝修改依赖 ${op.id} 的两端或关系类型（ADR-0002）`);
        }
        if ("origin" in op.patch && op.patch.origin !== existing.origin) {
          throw new CartexError("immutable-origin", `拒绝修改依赖 ${op.id} 的来源`);
        }
        if ("aligned" in op.patch) {
          throw new CartexError("forbidden-field", "拒绝：契约指纹 aligned 只能由工具写入（ADR-0013）");
        }
        const merged: Record<string, unknown> = {
          ...(existing as unknown as Record<string, unknown>),
          ...op.patch,
          id: existing.id,
          from: existing.from,
          kind: existing.kind,
          to: existing.to,
          origin: existing.origin,
          reviewed: !options.asAi,
        };
        const updated = normalizeEdgeForWrite(merged, op.id);
        g.edges.set(op.id, updated);
        if (!createdEdgeIds.has(op.id)) updatedEdgeIds.add(op.id);
        break;
      }
      case "delete_edge": {
        if (!g.edges.has(op.id)) throw new CartexError("not-found", `依赖 ${op.id} 不存在`);
        g.edges.delete(op.id);
        if (createdEdgeIds.has(op.id)) {
          createdEdgeIds.delete(op.id);
        } else {
          updatedEdgeIds.delete(op.id);
          deletedEdgeIds.add(op.id);
        }
        break;
      }
      case "update_system": {
        if ("schema" in op.patch && op.patch.schema !== g.system.schema) {
          throw new CartexError("invalid-schema", "拒绝修改 system.yaml 的 schema 版本");
        }
        const merged: System = SystemSchema.parse({ ...g.system, ...op.patch, schema: g.system.schema });
        g.system = merged;
        systemChanged = true;
        break;
      }
      case "write_contract": {
        const rel = normalizeContractPath(cartexDir, op.path);
        contracts.push({ path: rel, content: op.content });
        break;
      }
    }
  }

  g.fingerprints = computeFingerprints(g.nodes.values(), cartexDir);

  // 校验整个意图图（若同时新建了契约文件，忽略这些即将写入的契约文件的"不存在"报错）
  const pendingContracts = new Set(contracts.map((c) => c.path));
  const issues = validate(g, { root: cartexDir, repoRoot }).filter(
    (issue) => !(issue.code === "contract-file" && [...pendingContracts].some((p) => issue.message.includes(p))),
  );
  if (hasErrors(issues)) {
    const errors = issues.filter((i) => i.severity === "error").map(formatIssue).join("\n");
    throw new CartexError("validation-failed", `提议未通过意图图校验：\n${errors}`);
  }

  return {
    nextGraph: g,
    createdNodes: [...createdNodeIds].map((id) => g.nodes.get(id)!),
    updatedNodes: [...updatedNodeIds].map((id) => g.nodes.get(id)!),
    deletedNodes: [...deletedNodeIds],
    createdEdges: [...createdEdgeIds].map((id) => g.edges.get(id)!),
    updatedEdges: [...updatedEdgeIds].map((id) => g.edges.get(id)!),
    deletedEdges: [...deletedEdgeIds],
    systemChanged,
    contracts,
  };
}

function commitDryRun(runtime: CartexRuntime, plan: DryRunResult): void {
  // 先写契约文件，再写节点/系统/边，最后删节点与边，确保中间状态尽量一致
  for (const c of plan.contracts) {
    const full = join(runtime.cartexDir, c.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, c.content, "utf8");
  }
  if (plan.systemChanged) runtime.store.saveSystem(plan.nextGraph.system);
  for (const n of plan.createdNodes) runtime.store.createNode(n);
  for (const n of plan.updatedNodes) runtime.store.updateNode(n.id, n);
  for (const e of plan.createdEdges) runtime.store.createEdge(e);
  for (const e of plan.updatedEdges) runtime.store.updateEdge(e.id, e);
  for (const id of plan.deletedEdges) runtime.store.deleteEdge(id);
  for (const id of plan.deletedNodes) runtime.store.deleteNode(id);

  // 为新建的 depends / accesses 边建立初始契约指纹基线
  const newUsingEdges = plan.createdEdges.filter(isUsingEdge).map((e) => e.id);
  if (newUsingEdges.length) runtime.store.align(newUsingEdges, "missing");
}

function captureSnapshots(cartexDir: string, relPaths: readonly string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const rel of relPaths) {
    const full = join(cartexDir, rel);
    out[rel] = existsSync(full) ? readFileSync(full, "utf8") : null;
  }
  return out;
}

function restoreSnapshots(cartexDir: string, snapshots: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(snapshots)) {
    const full = join(cartexDir, rel);
    if (content === null) {
      if (existsSync(full)) rmSync(full);
    } else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
  }
}

function makeProposalId(): string {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `prop-${ts}-${randomBytes(3).toString("hex")}`;
}

export function submitProposal(
  runtime: CartexRuntime,
  input: { reason: string; ops: ProposalOp[]; baseHashes?: Record<string, string> },
  onContractMutated: () => NodeId[],
): ProposeResult {
  const { graph } = runtime.store.read();
  const files = touchedFiles(runtime.cartexDir, input.ops);

  // 若调用方显式传入 baseHashes，立即校验是否过期
  if (input.baseHashes) {
    const stale = findStaleHashes(runtime.cartexDir, input.baseHashes);
    if (stale.length) {
      throw new CartexError("stale-proposal", `提议基线已过期，请基于最新文件重新生成提议：${stale.join("；")}`);
    }
  }
  const baseHashes = input.baseHashes ? { ...captureHashes(runtime.cartexDir, files), ...input.baseHashes } : captureHashes(runtime.cartexDir, files);

  const zone = classifyProposalZone(graph, input.ops);
  // 内存预演校验（即使入待审队列，也不接受明显违背 schema / 规则 / 不可变 ID 的提议）
  const plan = dryRunOps(runtime.cartexDir, runtime.repoRoot, graph, input.ops, { asAi: true });

  const id = makeProposalId();
  const createdAt = new Date().toISOString();

  if (zone === "draft") {
    const rollbackSnapshots = captureSnapshots(runtime.cartexDir, files);
    commitDryRun(runtime, plan);
    const appliedHashes = captureHashes(runtime.cartexDir, files);
    const stalePropagated = onContractMutated();
    const proposal: Proposal = {
      id,
      createdAt,
      author: "ai",
      reason: input.reason,
      zone,
      status: "applied",
      ops: input.ops,
      baseHashes,
      rollbackSnapshots,
      appliedHashes,
    };
    runtime.writeProposal(proposal);
    runtime.bumpVersion();
    return {
      proposal,
      stalePropagated,
      message: `提议 ${id} 仅涉及 draft 区域，已生效并标记为待审（reviewed: false），可在画布中审阅或一键撤回。`,
    };
  }

  const proposal: Proposal = {
    id,
    createdAt,
    author: "ai",
    reason: input.reason,
    zone,
    status: "pending",
    ops: input.ops,
    baseHashes,
  };
  runtime.writeProposal(proposal);
  runtime.bumpVersion();
  return {
    proposal,
    stalePropagated: [],
    message: `提议 ${id} 涉及 locked 区域、契约或全局规则，已存入待审队列（.cartex/.runtime/proposals/${id}.json），等待人在画布中批准后生效。`,
  };
}

function markProposalEntitiesReviewed(runtime: CartexRuntime, ops: readonly ProposalOp[]): void {
  const { graph } = runtime.store.read();
  for (const op of ops) {
    if (op.op === "create_node" || op.op === "update_node") {
      const id = op.op === "create_node" ? (op.node as { id?: string }).id : op.id;
      const n = id ? graph.nodes.get(id) : undefined;
      if (n && !n.reviewed) runtime.store.updateNode(n.id, { ...n, reviewed: true });
    } else if (op.op === "create_edge" || op.op === "update_edge") {
      const id = op.op === "create_edge" ? (op.edge as { id?: string }).id : op.id;
      const e = id ? graph.edges.get(id) : undefined;
      if (e && !e.reviewed) runtime.store.updateEdge(e.id, { ...e, reviewed: true });
    }
  }
}

export function reviewProposal(
  runtime: CartexRuntime,
  input: {
    proposalId: string;
    decision: "approve" | "approve_partial" | "reject" | "revert";
    opIndices?: number[];
    comment?: string;
    force?: boolean;
  },
  onContractMutated: () => NodeId[],
): ReviewProposalResult {
  const proposal = runtime.readProposal(input.proposalId);
  if (!proposal) throw new CartexError("not-found", `提议 ${input.proposalId} 不存在`);

  const decidedAt = new Date().toISOString();

  if (input.decision === "revert") {
    if (proposal.status !== "applied") {
      throw new CartexError("invalid-state", `提议 ${proposal.id} 当前状态为 ${proposal.status}，只有已先生效（applied）的 draft 提议支持一键撤回`);
    }
    if (!proposal.rollbackSnapshots) {
      throw new CartexError("invalid-state", `提议 ${proposal.id} 缺少回滚快照，无法撤回`);
    }
    if (!input.force && proposal.appliedHashes) {
      const changed = findStaleHashes(runtime.cartexDir, proposal.appliedHashes);
      if (changed.length) {
        throw new CartexError(
          "revert-conflict",
          `撤回冲突：以下文件在提议应用后又被修改过，传 force: true 可强制覆盖回滚：${changed.join("；")}`,
        );
      }
    }
    restoreSnapshots(runtime.cartexDir, proposal.rollbackSnapshots);
    const updated: Proposal = {
      ...proposal,
      status: "reverted",
      review: { decision: "revert", decidedAt, ...(input.comment !== undefined ? { comment: input.comment } : {}) },
    };
    runtime.writeProposal(updated);
    runtime.bumpVersion();
    return { proposal: updated, stalePropagated: [], message: `已一键撤回提议 ${proposal.id} 并恢复相关文件。` };
  }

  if (input.decision === "reject") {
    if (proposal.status === "applied") {
      // 驳回已先生效的 draft 提议等同于撤回并标记为 rejected
      if (proposal.rollbackSnapshots) {
        if (!input.force && proposal.appliedHashes) {
          const changed = findStaleHashes(runtime.cartexDir, proposal.appliedHashes);
          if (changed.length) {
            throw new CartexError("revert-conflict", `驳回撤回冲突：以下文件已被后续修改：${changed.join("；")}`);
          }
        }
        restoreSnapshots(runtime.cartexDir, proposal.rollbackSnapshots);
      }
    } else if (proposal.status !== "pending") {
      throw new CartexError("invalid-state", `提议 ${proposal.id} 当前状态为 ${proposal.status}，无法驳回`);
    }
    const updated: Proposal = {
      ...proposal,
      status: "rejected",
      review: { decision: "reject", decidedAt, ...(input.comment !== undefined ? { comment: input.comment } : {}) },
    };
    runtime.writeProposal(updated);
    runtime.bumpVersion();
    return { proposal: updated, stalePropagated: [], message: `已驳回提议 ${proposal.id}。` };
  }

  // approve 或 approve_partial
  if (proposal.status === "applied") {
    if (input.decision === "approve_partial") {
      throw new CartexError("invalid-state", `提议 ${proposal.id} 已整体先生效，不支持部分批准；请整体批准或一键撤回`);
    }
    markProposalEntitiesReviewed(runtime, proposal.ops);
    const updated: Proposal = {
      ...proposal,
      status: "approved",
      review: { decision: "approve", decidedAt, ...(input.comment !== undefined ? { comment: input.comment } : {}) },
    };
    runtime.writeProposal(updated);
    runtime.bumpVersion();
    return { proposal: updated, stalePropagated: [], message: `已审阅确认 draft 提议 ${proposal.id}，相关实体已标记为 reviewed: true。` };
  }

  if (proposal.status !== "pending") {
    throw new CartexError("invalid-state", `提议 ${proposal.id} 当前状态为 ${proposal.status}，无法批准`);
  }

  // 批准 pending 提议前必须校验文件哈希基线（ADR-0007）
  const stale = findStaleHashes(runtime.cartexDir, proposal.baseHashes);
  if (stale.length) {
    throw new CartexError("stale-proposal", `提议 ${proposal.id} 的文件哈希基线已过期，必须重新生成：${stale.join("；")}`);
  }

  let selectedOps = proposal.ops;
  let approvedOpIndices: number[] | undefined;
  if (input.decision === "approve_partial") {
    if (!input.opIndices?.length) {
      throw new CartexError("bad-target", "部分批准（approve_partial）必须提供非空的 opIndices");
    }
    const unique = [...new Set(input.opIndices)].sort((a, b) => a - b);
    for (const idx of unique) {
      if (idx < 0 || idx >= proposal.ops.length) {
        throw new CartexError("bad-target", `opIndices 中的下标 ${idx} 越界（共 ${proposal.ops.length} 条操作）`);
      }
    }
    selectedOps = unique.map((i) => proposal.ops[i]!);
    approvedOpIndices = unique;
  }

  const { graph } = runtime.store.read();
  const plan = dryRunOps(runtime.cartexDir, runtime.repoRoot, graph, selectedOps, { asAi: false });
  commitDryRun(runtime, plan);
  const stalePropagated = onContractMutated();

  const updated: Proposal = {
    ...proposal,
    status: input.decision === "approve_partial" ? "partial" : "approved",
    review: {
      decision: input.decision,
      decidedAt,
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
      ...(approvedOpIndices !== undefined ? { approvedOpIndices } : {}),
    },
  };
  runtime.writeProposal(updated);
  runtime.bumpVersion();

  const staleNote = stalePropagated.length ? `；已将一跳直接使用方置为 stale：${stalePropagated.join("、")}` : "";
  return {
    proposal: updated,
    stalePropagated,
    message: `已${input.decision === "approve_partial" ? "部分" : ""}批准并落盘提议 ${proposal.id}${staleNote}。`,
  };
}

/** 仅允许在已确认的模块对象上安全读取模块列表。 */
export function isModuleNode(node: CartexNode | undefined): node is ModuleNode {
  return node?.kind === "module";
}
