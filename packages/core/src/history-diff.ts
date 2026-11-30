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
