// 提议引擎：按区域生效（ADR-0007、ADR-0018）、文件哈希基线校验、内存预演校验、审阅与一键撤回。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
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
  type ProposeResult,
  type ReviewProposalResult,
  type System,
} from "@cartex/core";
import { scan } from "@cartex/probes";
import type { CartexRuntime } from "./state.ts";

export const ABSENT_HASH = "absent";

/** 校验并规范化 `.cartex/` 内的相对文件路径，禁止绝对路径与 `..` 路径穿越。 */
export function safeCartexRelPath(cartexDir: string, relPath: string): string {
  if (!relPath || isAbsolute(relPath)) {
    throw new CartexError("bad-target", `文件路径必须是 .cartex/ 内的相对路径：${relPath}`);
  }
  const norm = normalize(relPath).replace(/\\/g, "/");
  if (norm === "." || norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    throw new CartexError("bad-target", `文件路径不得越界：${relPath}`);
  }
  const rootAbs = resolve(cartexDir);
  const full = resolve(rootAbs, norm);
  const rel = relative(rootAbs, full).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new CartexError("bad-target", `文件路径越界：${relPath}`);
  }
  return rel;
}

/** 计算单个文件的 12 位内容哈希（规范化换行）；不存在时返回 `"absent"`。 */
export function fileHash(cartexDir: string, relPath: string): string {
  const safeRel = safeCartexRelPath(cartexDir, relPath);
  const full = join(cartexDir, safeRel);
  if (!existsSync(full)) return ABSENT_HASH;
  if (!statSync(full).isFile()) throw new CartexError("bad-target", `路径 ${safeRel} 不是常规文件`);
  const text = readFileSync(full, "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** 校验契约文件路径安全且位于 `contracts/` 下。 */
export function normalizeContractPath(cartexDir: string, relPath: string): string {
  const rel = safeCartexRelPath(cartexDir, relPath);
  if (!rel.startsWith("contracts/")) {
    throw new CartexError("bad-target", `契约文件路径必须位于 contracts/ 下：${relPath}`);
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
        if (typeof id === "string" && id.length > 0) {
          NodeIdSchema.parse(id);
          files.add(`nodes/${id}.yaml`);
        }
        break;
      }
      case "update_node":
      case "delete_node":
        NodeIdSchema.parse(op.id);
        files.add(`nodes/${op.id}.yaml`);
        break;
      case "create_edge": {
        const e = op.edge as unknown as { id?: unknown; from?: unknown; kind?: unknown; to?: unknown };
        const id = typeof e.id === "string" ? e.id : `${String(e.from ?? "")}--${String(e.kind ?? "")}--${String(e.to ?? "")}`;
        if (id) {
          if (!parseEdgeId(id)) throw new CartexError("invalid-id", `依赖 ID ${id} 格式无效`);
          files.add(`edges/${id}.yaml`);
        }
        break;
      }
      case "update_edge":
      case "delete_edge":
        if (!parseEdgeId(op.id)) throw new CartexError("invalid-id", `依赖 ID ${op.id} 格式无效`);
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
    const safeRel = safeCartexRelPath(cartexDir, rel);
    const actual = fileHash(cartexDir, safeRel);
    if (actual !== expected) stale.push(`${safeRel}（基线 ${expected}，当前 ${actual}）`);
  }
  return stale;
}

function isLockedOrHigher(node: CartexNode | undefined): boolean {
  if (!node) return false;
  if (node.kind === "module") return node.maturity !== "draft";
  return false;
}

function hasHighLevelContract(interfaces: unknown): boolean {
  if (!Array.isArray(interfaces)) return false;
  return interfaces.some(
    (i) =>
      i &&
      typeof i === "object" &&
      ("contract" in i || (i as { level?: unknown }).level === "L2" || (i as { level?: unknown }).level === "L3"),
  );
}

/**
 * 判定提议生效区域（ADR-0007、ADR-0018）：
 * - 触及 `system.yaml`、`contracts/**`、`verify_cmd`（可执行命令）、修改已有节点 `interfaces`、
 *   新建 `data`/`external` 或含 L2/L3 契约文件的节点、修改/删除 `locked+` 模块或已有 `data`/`external`
 *   或已 `concluded` 的探索节点、删除含接口的节点、或变更 `locked+` 使用方发出的边 → `locked`（先审后生效）；
 * - 其余（如新建 draft 模块含初始 L0 接口、修改 draft 模块非契约/非命令字段、修改 draft 边等）→ `draft`（先生效后审）。
 */
export function classifyProposalZone(graph: IntentGraph, ops: readonly ProposalOp[]): ProposalZone {
  for (const op of ops) {
    if (op.op === "update_system" || op.op === "write_contract") return "locked";
    if (op.op === "create_node") {
      const raw = op.node as unknown as Record<string, unknown>;
      if (raw.kind === "data" || raw.kind === "external") return "locked";
      if (raw.kind === "spike" && raw.status !== undefined && raw.status !== "open") return "locked";
      if (raw.kind === "module" && raw.verify_cmd !== undefined) return "locked";
      if (hasHighLevelContract(raw.interfaces)) return "locked";
    }
    if (op.op === "update_node" || op.op === "delete_node") {
      const existing = graph.nodes.get(op.id);
      if (existing) {
        if (existing.kind === "data" || existing.kind === "external") return "locked";
        if (isLockedOrHigher(existing)) return "locked";
        if (existing.kind === "spike" && existing.status !== "open") return "locked";
        if (op.op === "update_node" && ("interfaces" in op.patch || "verify_cmd" in op.patch)) return "locked";
        if (op.op === "delete_node" && existing.kind !== "spike" && existing.interfaces.length > 0) return "locked";
      }
    }
    if (op.op === "create_edge") {
      const e = op.edge as unknown as { from?: unknown; kind?: unknown; to?: unknown };
      if (typeof e.from === "string" && isLockedOrHigher(graph.nodes.get(e.from))) return "locked";
      if (e.kind === "informs" && typeof e.to === "string" && isLockedOrHigher(graph.nodes.get(e.to))) return "locked";
    }
    if (op.op === "update_edge" || op.op === "delete_edge") {
      const existing = graph.edges.get(op.id);
      const parsed = parseEdgeId(op.id);
      const from = existing?.from ?? parsed?.from;
      const to = existing?.to ?? parsed?.to;
      const kind = existing?.kind ?? parsed?.kind;
      if (from && isLockedOrHigher(graph.nodes.get(from))) return "locked";
      if (kind === "informs" && to && isLockedOrHigher(graph.nodes.get(to))) return "locked";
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
  normalizedOps: ProposalOp[];
  createdNodes: CartexNode[];
  updatedNodes: CartexNode[];
  deletedNodes: NodeId[];
  createdEdges: CartexEdge[];
  updatedEdges: CartexEdge[];
  deletedEdges: string[];
  systemChanged: boolean;
  contracts: { path: string; content: string }[];
  /** 仅归属已删除节点且位于 `.cartex/contracts/**` 下的孤立契约相对路径，随 `delete_node` 落盘清理。 */
  deletedContracts: string[];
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

/** 校验验收条款权限：AI 严禁自确认（confirmed: true），修改已有条款文本时重置 confirmed: false。 */
function sanitizeCriteria(
  nodeId: string,
  incoming: unknown,
  existing: ModuleNode["criteria"] | undefined,
  asAi: boolean,
): unknown {
  if (!Array.isArray(incoming)) return incoming;
  const existingMap = new Map((existing ?? []).map((c) => [c.id, c]));
  return incoming.map((item) => {
    if (!item || typeof item !== "object") return item;
    const c = item as Record<string, unknown>;
    const prev = typeof c.id === "string" ? existingMap.get(c.id) : undefined;
    const textChanged = !prev || prev.text !== c.text;
    if (asAi && c.confirmed === true && (!prev || !prev.confirmed || textChanged)) {
      throw new CartexError(
        "forbidden-field",
        `拒绝：AI 不能将模块 ${nodeId} 的验收条款 ${String(c.id ?? "")} 设为 confirmed: true；验收条款只能由人在画布上确认（ADR-0003 / ADR-0009）`,
      );
    }
    if (textChanged) {
      return { ...c, confirmed: false };
    }
    return { ...c, confirmed: prev.confirmed };
  });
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
  const normalizedOps: ProposalOp[] = [];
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
        const raw = { ...(op.node as unknown as Record<string, unknown>) };
        const id = raw.id;
        if (typeof id !== "string") throw new CartexError("invalid-id", "create_node 必须提供字符串 id");
        if (deletedNodeIds.has(id)) {
          throw new CartexError("immutable-origin", `拒绝在单次提议中先删后建同一节点 ${id}（可能绕过 origin/kind 不可变约束）`);
        }
        if (g.nodes.has(id)) throw new CartexError("id-exists", `节点 ${id} 已存在`);
        if (raw.kind === "module") {
          if (raw.maturity === undefined) raw.maturity = "draft";
          assertAiMaturityAllowed(id, raw.maturity);
          if ("criteria" in raw) raw.criteria = sanitizeCriteria(id, raw.criteria, undefined, options.asAi);
        }
        raw.origin = "ai";
        raw.reviewed = !options.asAi;
        const node = normalizeNodeForWrite(raw, id);
        g.nodes.set(id, node);
        createdNodeIds.add(id);
        normalizedOps.push({ op: "create_node", node });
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
        const patchCopy: Record<string, unknown> = { ...op.patch };
        if (existing.kind === "module") {
          if ("maturity" in patchCopy) {
            assertAiMaturityAllowed(op.id, patchCopy.maturity, existing.maturity);
          }
          if ("criteria" in patchCopy) {
            patchCopy.criteria = sanitizeCriteria(op.id, patchCopy.criteria, existing.criteria, options.asAi);
          }
        }
        const merged: Record<string, unknown> = {
          ...(existing as unknown as Record<string, unknown>),
          ...patchCopy,
          id: existing.id,
          origin: existing.origin,
          reviewed: !options.asAi,
        };
        if ("verify_cmd" in patchCopy && (patchCopy.verify_cmd === "" || patchCopy.verify_cmd === null)) {
          delete merged.verify_cmd;
        }
        // ADR-0003：已 verified 模块若修改了验证要素（criteria / paths / public / verify_cmd），自动退回 locked 待探针重验
        if (
          existing.kind === "module" &&
          existing.maturity === "verified" &&
          ("criteria" in patchCopy || "paths" in patchCopy || "public" in patchCopy || "verify_cmd" in patchCopy)
        ) {
          merged.maturity = "locked";
        }
        const updated = normalizeNodeForWrite(merged, op.id);
        g.nodes.set(op.id, updated);
        if (!createdNodeIds.has(op.id)) updatedNodeIds.add(op.id);
        normalizedOps.push({ op: "update_node", id: op.id, patch: patchCopy });
        break;
      }
      case "delete_node": {
        const existing = g.nodes.get(op.id);
        if (!existing) throw new CartexError("not-found", `节点 ${op.id} 不存在`);
        if (existing.kind === "module" && (existing.maturity === "locked" || existing.maturity === "verified" || existing.maturity === "stale")) {
          throw new CartexError(
            "forbidden-delete",
            `拒绝物理删除处于 ${existing.maturity} 状态的模块 ${op.id}；请先由人在画布上解冻或废弃（ADR-0003）`,
          );
        }
        g.nodes.delete(op.id);
        if (createdNodeIds.has(op.id)) {
          createdNodeIds.delete(op.id);
        } else {
          updatedNodeIds.delete(op.id);
          deletedNodeIds.add(op.id);
        }
        normalizedOps.push({ op: "delete_node", id: op.id });
        break;
      }
      case "create_edge": {
        const raw = { ...(op.edge as unknown as Record<string, unknown>) };
        raw.origin = "ai";
        raw.reviewed = !options.asAi;
        delete raw.aligned; // 契约指纹只能由工具写入（ADR-0013）
        const edge = normalizeEdgeForWrite(raw);
        if (deletedEdgeIds.has(edge.id)) {
          throw new CartexError("immutable-origin", `拒绝在单次提议中先删后建同一依赖 ${edge.id}`);
        }
        if (g.edges.has(edge.id)) throw new CartexError("id-exists", `依赖 ${edge.id} 已存在`);
        g.edges.set(edge.id, edge);
        createdEdgeIds.add(edge.id);
        normalizedOps.push({ op: "create_edge", edge });
        break;
      }
      case "update_edge": {
        const existing = g.edges.get(op.id);
        if (!existing) throw new CartexError("not-found", `依赖 ${op.id} 不存在`);
        if ("id" in op.patch && op.patch.id !== existing.id) {
          throw new CartexError("immutable-id", `拒绝修改依赖 ${op.id} 的 ID（ADR-0002）`);
        }
        if (
          ("from" in op.patch && op.patch.from !== existing.from) ||
          ("to" in op.patch && op.patch.to !== existing.to) ||
          ("kind" in op.patch && op.patch.kind !== existing.kind)
        ) {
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
        normalizedOps.push({ op: "update_edge", id: op.id, patch: { ...op.patch } });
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
        normalizedOps.push({ op: "delete_edge", id: op.id });
        break;
      }
      case "update_system": {
        if ("schema" in op.patch && op.patch.schema !== g.system.schema) {
          throw new CartexError("invalid-schema", "拒绝修改 system.yaml 的 schema 版本");
        }
        const merged: System = SystemSchema.parse({ ...g.system, ...op.patch, schema: g.system.schema });
        g.system = merged;
        systemChanged = true;
        normalizedOps.push({ op: "update_system", patch: { ...op.patch } });
        break;
      }
      case "write_contract": {
        const rel = normalizeContractPath(cartexDir, op.path);
        contracts.push({ path: rel, content: op.content });
        normalizedOps.push({ op: "write_contract", path: rel, content: op.content });
        break;
      }
    }
  }

  g.fingerprints = computeFingerprints(g.nodes.values(), cartexDir, undefined, repoRoot);

  // 校验整个意图图（若同时新建了契约文件，忽略这些即将写入的契约文件的"不存在"报错）
  const pendingContracts = new Set(contracts.map((c) => c.path));
  const issues = validate(g, { root: cartexDir, repoRoot }).filter(
    (issue) => !(issue.code === "contract-file" && [...pendingContracts].some((p) => issue.message.includes(p))),
  );
  if (hasErrors(issues)) {
    const errors = issues.filter((i) => i.severity === "error").map(formatIssue).join("\n");
    throw new CartexError("validation-failed", `提议未通过意图图校验：\n${errors}`);
  }

  // 若提议涉及 paths 变更，检查是否在当前仓库引入新的文件认领冲突（防止 draft 抢占已锁定模块文件）
  const touchesPaths = ops.some(
    (op) =>
      (op.op === "create_node" && Array.isArray((op.node as { paths?: unknown }).paths) && ((op.node as { paths: unknown[] }).paths.length > 0)) ||
      (op.op === "update_node" && "paths" in op.patch),
  );
  if (touchesPaths && existsSync(repoRoot)) {
    const beforeConflicts = new Set((scan(repoRoot, baseGraph).claimConflicts ?? []).map((c) => `${c.file}:${c.claimants.join(",")}`));
    const afterConflicts = (scan(repoRoot, g).claimConflicts ?? []).filter(
      (c) => !beforeConflicts.has(`${c.file}:${c.claimants.join(",")}`),
    );
    if (afterConflicts.length) {
      const desc = afterConflicts.slice(0, 5).map((c) => `${c.file}（${c.claimants.join("、")}）`).join("；");
      throw new CartexError("claim-conflict", `提议引入了文件认领冲突（同一文件只能归属一个节点）：${desc}`);
    }
  }

  // 收集仅归属被删除节点且位于 `.cartex/contracts/**` 下的孤立契约文件（绝不触碰源码仓库文件或仍被其他节点引用的契约）
  const survivingContracts = new Set<string>();
  for (const n of g.nodes.values()) {
    if (n.kind === "spike") continue;
    for (const iface of n.interfaces) {
      if (iface.contract) survivingContracts.add(normalize(iface.contract).replace(/\\/g, "/"));
    }
  }
  for (const c of contracts) {
    survivingContracts.add(normalize(c.path).replace(/\\/g, "/"));
  }
  const deletedContractsSet = new Set<string>();
  for (const id of deletedNodeIds) {
    const prev = baseGraph.nodes.get(id);
    if (!prev || prev.kind === "spike") continue;
    for (const iface of prev.interfaces) {
      if (!iface.contract) continue;
      const clean = normalize(iface.contract).replace(/\\/g, "/");
      if (!clean.startsWith("contracts/") || clean.startsWith("contracts/..") || isAbsolute(clean)) continue;
      if (survivingContracts.has(clean)) continue;
      deletedContractsSet.add(safeCartexRelPath(cartexDir, clean));
    }
  }

  return {
    nextGraph: g,
    normalizedOps,
    createdNodes: [...createdNodeIds].map((id) => g.nodes.get(id)!),
    updatedNodes: [...updatedNodeIds].map((id) => g.nodes.get(id)!),
    deletedNodes: [...deletedNodeIds],
    createdEdges: [...createdEdgeIds].map((id) => g.edges.get(id)!),
    updatedEdges: [...updatedEdgeIds].map((id) => g.edges.get(id)!),
    deletedEdges: [...deletedEdgeIds],
    systemChanged,
    contracts,
    deletedContracts: [...deletedContractsSet],
  };
}

function commitDryRun(runtime: CartexRuntime, plan: DryRunResult): void {
  for (const c of plan.contracts) {
    const full = join(runtime.cartexDir, c.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, c.content, "utf8");
  }
  if (plan.systemChanged) runtime.store.saveSystem(plan.nextGraph.system);
  for (const id of plan.deletedEdges) runtime.store.deleteEdge(id);
  for (const id of plan.deletedNodes) runtime.store.deleteNode(id);
  const contractsRoot = resolve(runtime.cartexDir, "contracts");
  for (const rel of plan.deletedContracts) {
    const full = resolve(runtime.cartexDir, safeCartexRelPath(runtime.cartexDir, rel));
    if (full.startsWith(`${contractsRoot}/`) && existsSync(full)) {
      rmSync(full, { force: true });
      // 自底向上裁剪 `.cartex/contracts/` 下因删除孤立契约而产生的空目录
      let parent = dirname(full);
      while (parent !== contractsRoot && parent.startsWith(`${contractsRoot}/`)) {
        if (!existsSync(parent) || readdirSync(parent).length > 0) break;
        rmdirSync(parent);
        parent = dirname(parent);
      }
    }
  }
  for (const n of plan.createdNodes) runtime.store.createNode(n);
  for (const n of plan.updatedNodes) runtime.store.updateNode(n.id, n);
  for (const e of plan.createdEdges) runtime.store.createEdge(e);
  for (const e of plan.updatedEdges) runtime.store.updateEdge(e.id, e);

  // 为新建与更新（例如新增 uses）的 depends / accesses 边补齐缺失的契约指纹基线
  const alignTargets = [...plan.createdEdges, ...plan.updatedEdges].filter(isUsingEdge).map((e) => e.id);
  if (alignTargets.length) runtime.store.align([...new Set(alignTargets)], "missing");
}

function captureSnapshots(cartexDir: string, relPaths: readonly string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const rel of relPaths) {
    const safeRel = safeCartexRelPath(cartexDir, rel);
    const full = join(cartexDir, safeRel);
    out[safeRel] = existsSync(full) ? readFileSync(full, "utf8") : null;
  }
  return out;
}

function restoreSnapshots(cartexDir: string, snapshots: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(snapshots)) {
    const safeRel = safeCartexRelPath(cartexDir, rel);
    const full = join(cartexDir, safeRel);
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

  // 若调用方显式传入 baseHashes，校验路径安全性与是否过期
  if (input.baseHashes) {
    const stale = findStaleHashes(runtime.cartexDir, input.baseHashes);
    if (stale.length) {
      throw new CartexError("stale-proposal", `提议基线已过期，请基于最新文件重新生成提议：${stale.join("；")}`);
    }
  }
  const normalizedBaseHashes: Record<string, string> = captureHashes(runtime.cartexDir, files);
  if (input.baseHashes) {
    for (const [k, v] of Object.entries(input.baseHashes)) {
      normalizedBaseHashes[safeCartexRelPath(runtime.cartexDir, k)] = v;
    }
  }

  const zone = classifyProposalZone(graph, input.ops);
  const plan = dryRunOps(runtime.cartexDir, runtime.repoRoot, graph, input.ops, { asAi: true });

  const id = makeProposalId();
  const createdAt = new Date().toISOString();

  if (zone === "draft") {
    const snapshotFiles = [...new Set([...files, ...plan.deletedContracts])];
    const rollbackSnapshots = captureSnapshots(runtime.cartexDir, snapshotFiles);
    commitDryRun(runtime, plan);
    const appliedHashes = captureHashes(runtime.cartexDir, snapshotFiles);
    const stalePropagated = onContractMutated();
    const proposal: Proposal = {
      id,
      createdAt,
      author: "ai",
      reason: input.reason,
      zone,
      status: "applied",
      ops: plan.normalizedOps,
      baseHashes: normalizedBaseHashes,
      rollbackSnapshots,
      appliedHashes,
    };
    runtime.writeProposal(proposal);
    runtime.bumpVersion();
    return {
      proposal: stripRollbackSnapshots(proposal),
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
    ops: plan.normalizedOps,
    baseHashes: normalizedBaseHashes,
  };
  runtime.writeProposal(proposal);
  runtime.bumpVersion();
  return {
    proposal,
    stalePropagated: [],
    message: `提议 ${id} 涉及 locked 区域、契约或全局规则，已存入待审队列（.cartex/.runtime/proposals/${id}.json），等待人在画布中批准后生效。`,
  };
}

function stripRollbackSnapshots(proposal: Proposal): Proposal {
  if (proposal.rollbackSnapshots === undefined) return proposal;
  const { rollbackSnapshots: _omit, ...slim } = proposal;
  return slim;
}

function markProposalEntitiesReviewed(runtime: CartexRuntime, ops: readonly ProposalOp[]): void {
  const { graph } = runtime.store.read();
  for (const op of ops) {
    if (op.op === "create_node" || op.op === "update_node") {
      const id = op.op === "create_node" ? op.node.id : op.id;
      const n = id ? graph.nodes.get(id) : undefined;
      if (n && !n.reviewed) runtime.store.updateNode(n.id, { ...n, reviewed: true });
    } else if (op.op === "create_edge" || op.op === "update_edge") {
      const id =
        op.op === "create_edge"
          ? op.edge.id ?? edgeId(op.edge.from, op.edge.kind, op.edge.to)
          : op.id;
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
    const stalePropagated = onContractMutated();
    const updated: Proposal = {
      ...proposal,
      status: "reverted",
      review: { decision: "revert", decidedAt, ...(input.comment !== undefined ? { comment: input.comment } : {}) },
    };
    runtime.writeProposal(updated);
    runtime.bumpVersion();
    return { proposal: stripRollbackSnapshots(updated), stalePropagated, message: `已一键撤回提议 ${proposal.id} 并恢复相关文件。` };
  }

  if (input.decision === "reject") {
    let stalePropagated: NodeId[] = [];
    if (proposal.status === "applied") {
      if (proposal.rollbackSnapshots) {
        if (!input.force && proposal.appliedHashes) {
          const changed = findStaleHashes(runtime.cartexDir, proposal.appliedHashes);
          if (changed.length) {
            throw new CartexError("revert-conflict", `驳回撤回冲突：以下文件已被后续修改：${changed.join("；")}`);
          }
        }
        restoreSnapshots(runtime.cartexDir, proposal.rollbackSnapshots);
      }
      stalePropagated = onContractMutated();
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
    return { proposal: stripRollbackSnapshots(updated), stalePropagated, message: `已驳回提议 ${proposal.id}。` };
  }

  // approve 或 approve_partial
  if (proposal.status === "applied") {
    if (input.decision === "approve_partial") {
      throw new CartexError("invalid-state", `提议 ${proposal.id} 已整体先生效，不支持部分批准；请整体批准或一键撤回`);
    }
    if (!input.force && proposal.appliedHashes) {
      const changed = findStaleHashes(runtime.cartexDir, proposal.appliedHashes);
      if (changed.length) {
        throw new CartexError("stale-proposal", `审阅冲突：以下文件在提议生效后又被修改过，传 force: true 可强制确认：${changed.join("；")}`);
      }
    }
    markProposalEntitiesReviewed(runtime, proposal.ops);
    const stalePropagated = onContractMutated();
    const updated: Proposal = {
      ...proposal,
      status: "approved",
      review: { decision: "approve", decidedAt, ...(input.comment !== undefined ? { comment: input.comment } : {}) },
    };
    runtime.writeProposal(updated);
    runtime.bumpVersion();
    return { proposal: stripRollbackSnapshots(updated), stalePropagated, message: `已审阅确认 draft 提议 ${proposal.id}，相关实体已标记为 reviewed: true。` };
  }

  if (proposal.status !== "pending") {
    throw new CartexError("invalid-state", `提议 ${proposal.id} 当前状态为 ${proposal.status}，无法批准`);
  }

  let selectedOps = proposal.ops;
  let approvedOpIndices: number[] | undefined;
  let hashesToCheck = proposal.baseHashes;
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
    // 部分批准只校验被选中操作触及的文件基线
    const selectedFiles = new Set(touchedFiles(runtime.cartexDir, selectedOps));
    hashesToCheck = Object.fromEntries(Object.entries(proposal.baseHashes).filter(([k]) => selectedFiles.has(k)));
  }

  const stale = findStaleHashes(runtime.cartexDir, hashesToCheck);
  if (stale.length) {
    throw new CartexError("stale-proposal", `提议 ${proposal.id} 的文件哈希基线已过期，必须重新生成：${stale.join("；")}`);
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

export function isModuleNode(node: CartexNode | undefined): node is ModuleNode {
  return node?.kind === "module";
}
