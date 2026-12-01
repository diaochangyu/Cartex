// 纯函数图级 Diff：对比两帧 IntentGraph 的节点、依赖边、契约指纹与规则演进，并复用 detectRenames 识别改名/拆分线索。
import { fingerprintKey } from "./alignment.ts";
import type { GraphEdgeDiff, GraphNodeDiff, IntentGraphDiff } from "./mcp-types.ts";
import { detectRenames } from "./renames.ts";
import type { CartexEdge, CartexNode, IntentGraph, Maturity } from "./schema.ts";

function maturityOf(node: CartexNode): Maturity | undefined {
  return node.kind === "module" ? node.maturity : undefined;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function nodeFingerprintText(node: CartexNode): string {
  const lines: string[] = [`kind: ${node.kind}`];
  if (node.summary) lines.push(`summary: ${node.summary}`);
  if (node.kind === "module") {
    if (node.parent) lines.push(`parent: ${node.parent}`);
    for (const p of node.paths) lines.push(`path: ${p}`);
    for (const i of node.interfaces) lines.push(`interface: ${i.id} ${i.summary} ${i.contract ?? ""}`);
    for (const c of node.criteria) lines.push(`criteria: ${c.id} ${c.text}`);
  } else if (node.kind === "data") {
    if (node.owner) lines.push(`owner: ${node.owner}`);
    if (node.store) lines.push(`store: ${node.store}`);
    for (const i of node.interfaces) lines.push(`interface: ${i.id} ${i.summary} ${i.contract ?? ""}`);
  } else if (node.kind === "external") {
    for (const p of node.packages) lines.push(`package: ${p}`);
    for (const i of node.interfaces) lines.push(`interface: ${i.id} ${i.summary} ${i.contract ?? ""}`);
  } else if (node.kind === "spike") {
    lines.push(`question: ${node.question}`);
    if (node.conclusion) lines.push(`conclusion: ${node.conclusion}`);
  }
  return lines.join("\n");
}

function diffNodeFields(prev: IntentGraph, next: IntentGraph, a: CartexNode, b: CartexNode): string[] {
  const changed: string[] = [];
  if (a.kind !== b.kind) {
    changed.push("kind");
    return changed;
  }
  if (a.name !== b.name) changed.push("name");
  if ((a.summary ?? null) !== (b.summary ?? null)) changed.push("summary");
  if (a.reviewed !== b.reviewed) changed.push("reviewed");

  if (a.kind === "module" && b.kind === "module") {
    if (a.maturity !== b.maturity) changed.push("maturity");
    if ((a.parent ?? null) !== (b.parent ?? null)) changed.push("parent");
    if (stableJson(a.axes) !== stableJson(b.axes)) changed.push("axes");
    if (stableJson(a.paths) !== stableJson(b.paths)) changed.push("paths");
    if (stableJson(a.public) !== stableJson(b.public)) changed.push("public");
    if (stableJson(a.docs) !== stableJson(b.docs)) changed.push("docs");
    if (stableJson(a.interfaces) !== stableJson(b.interfaces)) changed.push("interfaces");
    const contractFpChanged = b.interfaces.some((iface) => {
      const key = fingerprintKey(b.id, iface.id);
      return prev.fingerprints.get(key) !== next.fingerprints.get(key);
    });
    if (contractFpChanged) changed.push("contract");
    if (stableJson(a.criteria) !== stableJson(b.criteria)) changed.push("criteria");
    if ((a.verify_cmd ?? null) !== (b.verify_cmd ?? null)) changed.push("verify_cmd");
  } else if (a.kind === "data" && b.kind === "data") {
    if ((a.owner ?? null) !== (b.owner ?? null)) changed.push("owner");
    if ((a.store ?? null) !== (b.store ?? null)) changed.push("store");
    if (stableJson(a.interfaces) !== stableJson(b.interfaces)) changed.push("interfaces");
    const contractFpChanged = b.interfaces.some((iface) => {
      const key = fingerprintKey(b.id, iface.id);
      return prev.fingerprints.get(key) !== next.fingerprints.get(key);
    });
    if (contractFpChanged) changed.push("contract");
  } else if (a.kind === "external" && b.kind === "external") {
    if (stableJson(a.packages) !== stableJson(b.packages)) changed.push("packages");
    if (stableJson(a.interfaces) !== stableJson(b.interfaces)) changed.push("interfaces");
    const contractFpChanged = b.interfaces.some((iface) => {
      const key = fingerprintKey(b.id, iface.id);
      return prev.fingerprints.get(key) !== next.fingerprints.get(key);
    });
    if (contractFpChanged) changed.push("contract");
  } else if (a.kind === "spike" && b.kind === "spike") {
    if (a.question !== b.question) changed.push("question");
    if ((a.conclusion ?? null) !== (b.conclusion ?? null)) changed.push("conclusion");
    if (a.status !== b.status) changed.push("status");
    if (stableJson(a.paths) !== stableJson(b.paths)) changed.push("paths");
  }
  return changed;
}

function diffEdgeFields(a: CartexEdge, b: CartexEdge): string[] {
  const changed: string[] = [];
  if (a.reviewed !== b.reviewed) changed.push("reviewed");
  if (a.origin !== b.origin) changed.push("origin");
  if (a.kind === "depends" && b.kind === "depends") {
    if (a.via !== b.via) changed.push("via");
    if ((a.flow ?? null) !== (b.flow ?? null)) changed.push("flow");
    if (stableJson(a.uses) !== stableJson(b.uses)) changed.push("uses");
    if (stableJson(a.aligned ?? {}) !== stableJson(b.aligned ?? {})) changed.push("aligned");
  } else if (a.kind === "accesses" && b.kind === "accesses") {
    if (a.mode !== b.mode) changed.push("mode");
    if (stableJson(a.uses) !== stableJson(b.uses)) changed.push("uses");
    if (stableJson(a.aligned ?? {}) !== stableJson(b.aligned ?? {})) changed.push("aligned");
  }
  return changed;
}

/**
 * 对比两帧 IntentGraph，返回节点增删改、依赖边增删改、规则变化与可能的改名/拆分线索。
 * 当 `prev === null`（创世提交）时，所有节点与边记为 `added`。
 */
export function diffIntentGraphs(
  prev: IntentGraph | null,
  next: IntentGraph,
  fromSha: string | null,
  toSha: string,
): IntentGraphDiff {
  const nodes: GraphNodeDiff[] = [];
  const edges: GraphEdgeDiff[] = [];

  if (!prev) {
    for (const node of next.nodes.values()) {
      const nextMaturity = maturityOf(node);
      nodes.push({
        id: node.id,
        name: node.name,
        kind: "added",
        ...(nextMaturity !== undefined ? { nextMaturity } : {}),
        changedFields: [],
      });
    }
    for (const edge of next.edges.values()) {
      edges.push({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        edgeKind: edge.kind,
        kind: "added",
        changedFields: [],
      });
    }
    nodes.sort((a, b) => a.id.localeCompare(b.id));
    edges.sort((a, b) => a.id.localeCompare(b.id));
    return {
      fromSha,
      toSha,
      nodes,
      edges,
      rulesChanged: next.system.rules.length > 0,
      renames: [],
      summary: {
        addedNodes: nodes.length,
        removedNodes: 0,
        modifiedNodes: 0,
        addedEdges: edges.length,
        removedEdges: 0,
        modifiedEdges: 0,
      },
    };
  }

  const removedMap = new Map<string, string>();
  const addedMap = new Map<string, string>();

  for (const [id, node] of next.nodes) {
    const oldNode = prev.nodes.get(id);
    if (!oldNode) {
      const nextMaturity = maturityOf(node);
      nodes.push({
        id: node.id,
        name: node.name,
        kind: "added",
        ...(nextMaturity !== undefined ? { nextMaturity } : {}),
        changedFields: [],
      });
      addedMap.set(id, nodeFingerprintText(node));
    } else {
      const changedFields = diffNodeFields(prev, next, oldNode, node);
      if (changedFields.length > 0) {
        const previousMaturity = maturityOf(oldNode);
        const nextMaturity = maturityOf(node);
        nodes.push({
          id: node.id,
          name: node.name,
          kind: "modified",
          ...(previousMaturity !== undefined ? { previousMaturity } : {}),
          ...(nextMaturity !== undefined ? { nextMaturity } : {}),
          changedFields,
        });
      }
    }
  }

  for (const [id, oldNode] of prev.nodes) {
    if (!next.nodes.has(id)) {
      const previousMaturity = maturityOf(oldNode);
      nodes.push({
        id: oldNode.id,
        name: oldNode.name,
        kind: "removed",
        ...(previousMaturity !== undefined ? { previousMaturity } : {}),
        changedFields: [],
      });
      removedMap.set(id, nodeFingerprintText(oldNode));
    }
  }

  for (const [id, edge] of next.edges) {
    const oldEdge = prev.edges.get(id);
    if (!oldEdge) {
      edges.push({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        edgeKind: edge.kind,
        kind: "added",
        changedFields: [],
      });
    } else {
      const changedFields = diffEdgeFields(oldEdge, edge);
      if (changedFields.length > 0) {
        edges.push({
          id: edge.id,
          from: edge.from,
          to: edge.to,
          edgeKind: edge.kind,
          kind: "modified",
          changedFields,
        });
      }
    }
  }

  for (const [id, oldEdge] of prev.edges) {
    if (!next.edges.has(id)) {
      edges.push({
        id: oldEdge.id,
        from: oldEdge.from,
        to: oldEdge.to,
        edgeKind: oldEdge.kind,
        kind: "removed",
        changedFields: [],
      });
    }
  }

  nodes.sort((a, b) => a.id.localeCompare(b.id));
  edges.sort((a, b) => a.id.localeCompare(b.id));

  const renames = removedMap.size > 0 && addedMap.size > 0 ? detectRenames(removedMap, addedMap, 0.55) : [];
  const rulesChanged = stableJson(prev.system.rules) !== stableJson(next.system.rules);

  return {
    fromSha,
    toSha,
    nodes,
    edges,
    rulesChanged,
    renames,
    summary: {
      addedNodes: nodes.filter((n) => n.kind === "added").length,
      removedNodes: nodes.filter((n) => n.kind === "removed").length,
      modifiedNodes: nodes.filter((n) => n.kind === "modified").length,
      addedEdges: edges.filter((e) => e.kind === "added").length,
      removedEdges: edges.filter((e) => e.kind === "removed").length,
      modifiedEdges: edges.filter((e) => e.kind === "modified").length,
    },
  };
}

const MAX_LCS_CELLS = 250_000;

/**
 * 零依赖统一行级文本 Diff（用于契约文件对比）：
 * - 对常规契约文件使用标准 LCS 产出带 3 行上下文的 Unified Diff；
 * - 若两文本行数乘积超过阈值，自动退化为前缀/后缀裁剪的线性差异输出，避免内存爆炸；
 * - 严格按 `maxLines`（默认 120）截断输出行。
 */
export function computeUnifiedTextDiff(
  prevText: string | null,
  nextText: string | null,
  pathLabel: string,
  maxLines = 120,
): { unifiedDiff: string; addedLines: number; removedLines: number; truncated: boolean } {
  const safeMax = Math.max(10, Math.min(500, Math.floor(maxLines)));
  const a = prevText === null ? [] : prevText.replace(/\r\n/g, "\n").split("\n");
  const b = nextText === null ? [] : nextText.replace(/\r\n/g, "\n").split("\n");
  if (a.length === 1 && a[0] === "" && prevText === "") a.length = 0;
  if (b.length === 1 && b[0] === "" && nextText === "") b.length = 0;

  // 先裁掉公共前后缀，大幅缩小 LCS 矩阵
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  type DiffOp = { type: "eq" | "del" | "add"; line: string; oldNo?: number; newNo?: number };
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ type: "eq", line: a[i]!, oldNo: i + 1, newNo: i + 1 });

  if (midA.length === 0 && midB.length === 0) {
    return { unifiedDiff: "", addedLines: 0, removedLines: 0, truncated: false };
  }

  if (midA.length * midB.length <= MAX_LCS_CELLS) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[row + j + 1]!;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: "eq", line: midA[i]!, oldNo: prefix + i + 1, newNo: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ type: "del", line: midA[i]!, oldNo: prefix + i + 1 });
        i++;
      } else {
        ops.push({ type: "add", line: midB[j]!, newNo: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "del", line: midA[i]!, oldNo: prefix + i + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ type: "add", line: midB[j]!, newNo: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < midA.length; i++) ops.push({ type: "del", line: midA[i]!, oldNo: prefix + i + 1 });
    for (let j = 0; j < midB.length; j++) ops.push({ type: "add", line: midB[j]!, newNo: prefix + j + 1 });
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    ops.push({ type: "eq", line: a[oldIdx]!, oldNo: oldIdx + 1, newNo: newIdx + 1 });
  }

  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === "add") addedLines++;
    else if (op.type === "del") removedLines++;
  }

  // 按 3 行上下文归并 hunk
  const CONTEXT = 3;
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.type !== "eq") changeIndices.push(idx);
  }
  const hunks: [number, number][] = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT);
    const end = Math.min(ops.length - 1, idx + CONTEXT);
    const last = hunks[hunks.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  const lines: string[] = [`--- a/${pathLabel}`, `+++ b/${pathLabel}`];
  let truncated = false;
  for (const [start, end] of hunks) {
    const slice = ops.slice(start, end + 1);
    const firstOld = slice.find((o) => o.oldNo !== undefined)?.oldNo ?? 1;
    const firstNew = slice.find((o) => o.newNo !== undefined)?.newNo ?? 1;
    const oldCount = slice.filter((o) => o.type !== "add").length;
    const newCount = slice.filter((o) => o.type !== "del").length;
    lines.push(`@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`);
    for (const o of slice) {
      if (lines.length >= safeMax) {
        truncated = true;
        break;
      }
      const prefixChar = o.type === "add" ? "+" : o.type === "del" ? "-" : " ";
      lines.push(`${prefixChar}${o.line}`);
    }
    if (truncated) break;
  }
  if (truncated) {
    lines.push(`...（已截断，仅展示前 ${safeMax} 行）`);
  }

  return {
    unifiedDiff: lines.join("\n"),
    addedLines,
    removedLines,
    truncated,
  };
}

/** 将架构图级 Diff 格式化为可直接粘贴进 PR 描述或 Release Notes 的精炼 Markdown 变更日志。 */
export function formatArchitectureChangelog(
  diff: IntentGraphDiff,
  options: {
    fromLabel?: string;
    toLabel?: string;
    subject?: string;
    commitBody?: string;
    touchedAdrs?: readonly string[];
  } = {},
): string {
  const fromText = options.fromLabel ?? (diff.fromSha ? diff.fromSha.slice(0, 7) : "初始基线");
  const toText = options.toLabel ?? (diff.toSha === "WORKING" ? "WORKING（未提交）" : diff.toSha.slice(0, 7));
  const lines: string[] = [];
  lines.push(`## 架构演进变更日志（\`${fromText}\` → \`${toText}\`）`);
  if (options.subject) {
    lines.push("", `> ${options.subject}`);
  }

  const { summary } = diff;
  const totalChanges =
    summary.addedNodes +
    summary.removedNodes +
    summary.modifiedNodes +
    summary.addedEdges +
    summary.removedEdges +
    summary.modifiedEdges +
    (diff.rulesChanged ? 1 : 0);

  if (totalChanges === 0) {
    lines.push("", "此区间内无架构语义变更（模块、依赖与规则均未变化）。");
    return lines.join("\n");
  }

  lines.push(
    "",
    `- **摘要**：节点 +${summary.addedNodes} / ~${summary.modifiedNodes} / -${summary.removedNodes}；依赖 +${summary.addedEdges} / ~${summary.modifiedEdges} / -${summary.removedEdges}${diff.rulesChanged ? "；全局规则已变更" : ""}`,
  );

  const addedNodes = diff.nodes.filter((n) => n.kind === "added");
  const removedNodes = diff.nodes.filter((n) => n.kind === "removed");
  const modifiedNodes = diff.nodes.filter((n) => n.kind === "modified");

  if (addedNodes.length > 0) {
    lines.push("", "### 新增节点");
    for (const n of addedNodes) {
      lines.push(`- **${n.name}** (\`${n.id}\`)${n.nextMaturity ? ` [${n.nextMaturity}]` : ""}`);
    }
  }

  if (modifiedNodes.length > 0) {
    lines.push("", "### 变更与成熟度跃迁");
    for (const n of modifiedNodes) {
      const matTransition =
        n.previousMaturity && n.nextMaturity && n.previousMaturity !== n.nextMaturity
          ? `（${n.previousMaturity} → ${n.nextMaturity}）`
          : "";
      const fields = n.changedFields.length > 0 ? `：${n.changedFields.join("、")}` : "";
      lines.push(`- **${n.name}** (\`${n.id}\`)${matTransition}${fields}`);
    }
  }

  if (removedNodes.length > 0) {
    lines.push("", "### 移除节点");
    for (const n of removedNodes) {
      lines.push(`- ~~${n.name}~~ (\`${n.id}\`)${n.previousMaturity ? ` [原 ${n.previousMaturity}]` : ""}`);
    }
  }

  if (diff.renames.length > 0) {
    lines.push("", "### 疑似模块更名 / 迁移");
    for (const r of diff.renames) {
      lines.push(`- \`${r.from}\` → \`${r.to}\`（相似度 ${Math.round(r.similarity * 100)}%）`);
    }
  }

  if (diff.edges.length > 0) {
    lines.push("", "### 依赖关系变更（使用方 → 提供方）");
    for (const e of diff.edges) {
      const prefix = e.kind === "added" ? "+" : e.kind === "removed" ? "-" : "~";
      const detail = e.changedFields.length > 0 ? `（${e.changedFields.join("、")}）` : "";
      lines.push(`- ${prefix} \`${e.from}\` → \`${e.to}\` (${e.edgeKind})${detail}`);
    }
  }

  if (diff.rulesChanged) {
    lines.push("", "### 全局规则", "- `.cartex/system.yaml` 中的架构规则已更新。");
  }

  if (options.touchedAdrs && options.touchedAdrs.length > 0) {
    lines.push("", "### 关联架构决策（ADR）");
    for (const adr of options.touchedAdrs) {
      lines.push(`- \`${adr}\``);
    }
  }

  if (options.commitBody && options.commitBody.trim()) {
    lines.push("", "### 提交背景", options.commitBody.trim());
  }

  return lines.join("\n");
}
