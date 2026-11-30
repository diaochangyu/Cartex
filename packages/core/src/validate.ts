// validate：在读取阶段的结构校验之上，做跨实体的一致性检查。
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { alignmentReport } from "./alignment.ts";
import { markdownHasAnchor } from "./docs-anchor.ts";
import { hasErrors, type Issue } from "./issues.ts";
import { ruleViolations, selectorProblem, toList } from "./rules.ts";
import { BUILTIN_KIND_AXIS, edgeId, type CartexEdge, type CartexNode, type DocLink, type IntentGraph, type ModuleNode } from "./schema.ts";
import { readIntentGraph } from "./store.ts";

export interface ValidateOptions {
  /** `.cartex/` 目录；提供时检查契约文件是否存在。 */
  root?: string;
  /** 仓库根目录（默认取 `root` 的父目录）；提供时检查 `docs` 文档链接与标题锚点是否存在。 */
  repoRoot?: string;
}

const KIND_LABEL: Record<CartexNode["kind"], string> = {
  module: "模块",
  data: "数据节点",
  external: "外部节点",
  spike: "探索",
};

/** 各关系类型允许的两端节点种类。 */
export const RELATION_ENDS = {
  depends: { from: ["module"], to: ["module", "external"] },
  accesses: { from: ["module"], to: ["data"] },
  informs: { from: ["spike"], to: ["module"] },
} as const satisfies Record<CartexEdge["kind"], { from: readonly string[]; to: readonly string[] }>;

const MAX_DEPTH = 5;
const MAX_CHILDREN = 12;

function relationProblem(edge: CartexEdge, from: CartexNode, to: CartexNode): string | null {
  const ends = RELATION_ENDS[edge.kind];
  const okFrom = (ends.from as readonly string[]).includes(from.kind);
  const okTo = (ends.to as readonly string[]).includes(to.kind);
  if (okFrom && okTo) return null;
  const reversedOk =
    (ends.from as readonly string[]).includes(to.kind) && (ends.to as readonly string[]).includes(from.kind);
  const actual = `${edge.from}（${KIND_LABEL[from.kind]}）→ ${edge.to}（${KIND_LABEL[to.kind]}）`;
  const expected = `${ends.from.map((k) => KIND_LABEL[k]).join("/")} → ${ends.to.map((k) => KIND_LABEL[k]).join("/")}`;
  if (reversedOk) {
    return `依赖 ${edge.id} 方向写反了：${edge.kind} 必须是 ${expected}，实际是 ${actual}；应为 ${edgeId(edge.to, edge.kind, edge.from)}`;
  }
  let hint = "";
  if (edge.kind === "depends" && to.kind === "data") hint = `；模块使用数据节点请用 ${edgeId(edge.from, "accesses", edge.to)}`;
  if (edge.kind === "depends" && (to.kind === "spike" || from.kind === "spike")) hint = "；探索与模块之间请用 informs（探索 → 模块）";
  return `依赖 ${edge.id} 的关系类型与节点种类不匹配：${edge.kind} 必须是 ${expected}，实际是 ${actual}${hint}`;
}

export function validate(graph: IntentGraph, options: ValidateOptions = {}): Issue[] {
  const issues: Issue[] = [];
  const err = (code: Issue["code"], message: string, entity?: string, file?: string) =>
    issues.push({ code, severity: "error", message, ...(entity ? { entity } : {}), ...(file ? { file } : {}) });
  const warn = (code: Issue["code"], message: string, entity?: string, file?: string) =>
    issues.push({ code, severity: "warning", message, ...(entity ? { entity } : {}), ...(file ? { file } : {}) });

  const { nodes, edges, system } = graph;
  const nodeFile = (id: string) => `nodes/${id}.yaml`;
  const edgeFile = (id: string) => `edges/${id}.yaml`;

  // ---- system：保留维度名、规则选择器、规则 ID ----
  if (BUILTIN_KIND_AXIS in system.axes) {
    err("axis", `维度名 ${BUILTIN_KIND_AXIS} 是内置维度（按节点种类选择，如 kind:external），不能自定义`, "system", "system.yaml");
  }
  const ruleIds = new Set<string>();
  for (const rule of system.rules) {
    if (ruleIds.has(rule.id)) err("duplicate", `规则 ID ${rule.id} 重复`, rule.id, "system.yaml");
    ruleIds.add(rule.id);
    const body = rule.forbid ?? rule.only;
    if (!body) continue;
    for (const sel of [...toList(body.from), ...toList(body.to)]) {
      const p = selectorProblem(graph, sel);
      if (p) err("rule-selector", `规则 ${rule.id} 的选择器 ${sel} 无效：${p}`, rule.id, "system.yaml");
    }
  }

  // ---- 节点 ----
  const criterionOwner = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const node of nodes.values()) {
    const file = nodeFile(node.id);
    const ifaceIds = new Set<string>();
    for (const i of node.kind === "spike" ? [] : node.interfaces) {
      if (ifaceIds.has(i.id)) err("duplicate", `节点 ${node.id} 的接口 ID ${i.id} 重复`, node.id, file);
      ifaceIds.add(i.id);
      if (i.contract) {
        const norm = normalize(i.contract).replace(/\\/g, "/");
        if (isAbsolute(i.contract) || !norm.startsWith("contracts/") || norm.includes("..")) {
          err("contract-file", `节点 ${node.id} 的接口 ${i.id} 声明的契约路径 ${i.contract} 必须位于 contracts/ 下且不得包含 ..`, node.id, file);
        } else if (options.root) {
          const rootAbs = resolve(options.root);
          const full = resolve(rootAbs, norm);
          const rel = relative(rootAbs, full).replace(/\\/g, "/");
          if (!rel.startsWith("contracts/") || rel.startsWith("..") || !existsSync(full) || !statSync(full).isFile()) {
            err("contract-file", `节点 ${node.id} 的接口 ${i.id} 声明的契约文件 ${i.contract} 不存在或不是常规文件`, node.id, file);
          }
        }
      }
      if ((i.level === "L2" || i.level === "L3") && !i.contract) {
        warn("contract-file", `节点 ${node.id} 的接口 ${i.id} 为 ${i.level}，但没有声明契约文件 contract`, node.id, file);
      }
    }

    if (node.kind === "module") {
      for (const [axis, value] of Object.entries(node.axes)) {
        const def = system.axes[axis];
        if (!def) err("axis", `模块 ${node.id} 使用了未声明的维度 ${axis}`, node.id, file);
        else if (!def.values.includes(value)) {
          err("axis", `模块 ${node.id} 的维度 ${axis}=${value} 不在可选值内（${def.values.join("、")}）`, node.id, file);
        }
      }
      for (const c of node.criteria) {
        const prev = criterionOwner.get(c.id);
        if (prev) err("duplicate", `验收条款 ID ${c.id} 在 ${prev} 与 ${node.id} 中重复；条款 ID 必须全局唯一（测试名用 [AC:${c.id}] 引用）`, node.id, file);
        criterionOwner.set(c.id, node.id);
      }
      if (node.parent !== undefined) {
        const parent = nodes.get(node.parent);
        if (!parent) err("hierarchy", `模块 ${node.id} 的父模块 ${node.parent} 不存在`, node.id, file);
        else if (parent.kind !== "module") err("hierarchy", `模块 ${node.id} 的父节点 ${node.parent} 不是模块`, node.id, file);
        else children.set(node.parent, [...(children.get(node.parent) ?? []), node.id]);
      }
    }

    if (node.kind === "data") {
      if (!node.owner) {
        err("data-owner", `数据节点 ${node.id} 没有属主：必须用 owner 指定唯一可以修改其结构的模块`, node.id, file);
      } else {
        const owner = nodes.get(node.owner);
        if (!owner) err("data-owner", `数据节点 ${node.id} 的属主 ${node.owner} 不存在`, node.id, file);
        else if (owner.kind !== "module") {
          err("data-owner", `数据节点 ${node.id} 的属主 ${node.owner} 是${KIND_LABEL[owner.kind]}，属主必须是模块`, node.id, file);
        }
      }
    }

    if (node.kind === "spike" && node.status === "concluded" && !node.conclusion) {
      warn("spike", `探索 ${node.id} 已标记为 concluded，但没有写结论 conclusion`, node.id, file);
    }
  }

  // ---- 模块层级 ----
  for (const node of nodes.values()) {
    if (node.kind !== "module") continue;
    const kids = children.get(node.id) ?? [];
    if (kids.length && node.paths.length) {
      err("hierarchy", `模块 ${node.id} 有子模块（${kids.join("、")}），只有叶子模块可以用 paths 认领文件`, node.id, nodeFile(node.id));
    }
    if (kids.length > MAX_CHILDREN) {
      warn("hierarchy", `模块 ${node.id} 有 ${kids.length} 个子模块（超过 ${MAX_CHILDREN}），考虑用维度代替嵌套（ADR-0004）`, node.id);
    }
    const seen = new Set<string>([node.id]);
    let cur: ModuleNode = node;
    let depth = 1;
    while (cur.parent !== undefined) {
      const p = nodes.get(cur.parent);
      if (!p || p.kind !== "module") break;
      if (seen.has(p.id)) {
        err("hierarchy", `模块层级存在环：${[...seen, p.id].join(" → ")}`, node.id, nodeFile(node.id));
        break;
      }
      seen.add(p.id);
      cur = p;
      depth++;
    }
    if (depth > MAX_DEPTH) warn("hierarchy", `模块 ${node.id} 位于第 ${depth} 层（超过 ${MAX_DEPTH}），考虑用维度代替嵌套（ADR-0004）`, node.id);
  }

  // ---- 依赖 ----
  for (const edge of edges.values()) {
    const file = edgeFile(edge.id);
    if (edge.from === edge.to) err("relation-kind", `依赖 ${edge.id} 的两端是同一个节点`, edge.id, file);
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from) err("dangling-edge", `依赖 ${edge.id} 的起点 ${edge.from} 不存在`, edge.id, file);
    if (!to) err("dangling-edge", `依赖 ${edge.id} 的终点 ${edge.to} 不存在`, edge.id, file);
    if (!from || !to) continue;

    const problem = relationProblem(edge, from, to);
    if (problem) {
      err("relation-kind", problem, edge.id, file);
      continue;
    }

    if (edge.kind === "depends" || edge.kind === "accesses") {
      const declared = to.kind === "spike" ? [] : to.interfaces.map((i) => i.id);
      for (const u of edge.uses) {
        if (!declared.includes(u)) {
          err(
            "unknown-interface",
            `依赖 ${edge.id} 引用了 ${edge.to} 上不存在的接口 ${u}（${edge.to} 声明的接口：${declared.join("、") || "无"}）`,
            edge.id,
            file,
          );
        }
      }
      if (edge.kind === "depends" && edge.uses.length === 0 && declared.length > 0) {
        warn("unknown-interface", `依赖 ${edge.id} 没有通过 uses 指明用到 ${edge.to} 的哪些接口`, edge.id, file);
      }
      for (const v of ruleViolations(graph, edge.from, edge.to)) {
        err(v.code, `依赖 ${edge.id} 违反规则 ${v.rule.id}（${v.explanation}）`, edge.id, file);
      }
    }
  }

  // ---- 契约对齐（ADR-0013）----
  const report = alignmentReport(graph);
  const maturityOf = (id: string) => {
    const n = nodes.get(id);
    return n?.kind === "module" ? n.maturity : undefined;
  };
  for (const a of report.edges) {
    const file = edgeFile(a.edge);
    if (!nodes.has(a.consumer) || !nodes.has(a.provider)) continue;
    if (a.extraneous.length) warn("alignment", `依赖 ${a.edge} 记录了已不再使用的接口指纹：${a.extraneous.join("、")}；运行 cartex align ${a.edge}`, a.edge, file);
    const missing = a.interfaces.filter((i) => i.status === "unrecorded").map((i) => i.interface);
    if (missing.length) warn("alignment", `依赖 ${a.edge} 缺少接口 ${missing.join("、")} 的契约指纹；运行 cartex align --missing 建立基线`, a.edge, file);
    const changed = a.interfaces.filter((i) => i.status === "misaligned").map((i) => `${a.provider}#${i.interface}`);
    if (!changed.length) continue;
    const m = maturityOf(a.consumer);
    const consequence =
      m === "locked" || m === "verified"
        ? `${a.consumer} 是 ${m}，传播规则应将其置为 stale`
        : m === "stale"
          ? `${a.consumer} 已是 stale`
          : `${a.consumer} 是 ${m ?? "非模块"}，只标记为未对齐，成熟度不变`;
    warn("alignment", `依赖 ${a.edge} 未对齐：${changed.join("、")} 的契约已变化（${consequence}）`, a.edge, file);
  }
  for (const id of report.staleResolved) {
    warn("alignment", `模块 ${id} 是 stale，但已没有未对齐的依赖：可由人恢复为 locked，或由探针验证为 verified`, id, nodeFile(id));
  }

  // ---- 里程碑 ----
  for (const m of graph.milestones.values()) {
    const file = `milestones/${m.id}.yaml`;
    for (const target of Object.keys(m.targets)) {
      const node = nodes.get(target);
      if (!node) err("milestone-ref", `里程碑 ${m.id} 引用了不存在的节点 ${target}`, m.id, file);
      else if (node.kind !== "module") {
        err("milestone-ref", `里程碑 ${m.id} 引用的 ${target} 是${KIND_LABEL[node.kind]}；只有模块有成熟度`, m.id, file);
      }
    }
  }

  // ---- 批注 ----
  for (const note of graph.notes.values()) {
    const file = `notes/${note.id}.md`;
    const t = note.target;
    if (t.system === true) continue;
    if (t.edge !== undefined) {
      if (!edges.has(t.edge)) err("note-target", `批注 ${note.id} 挂在不存在的依赖 ${t.edge} 上`, note.id, file);
      continue;
    }
    const node = t.node !== undefined ? nodes.get(t.node) : undefined;
    if (!node) {
      err("note-target", `批注 ${note.id} 挂在不存在的节点 ${t.node ?? ""} 上`, note.id, file);
      continue;
    }
    if (t.interface !== undefined && (node.kind === "spike" || !node.interfaces.some((i) => i.id === t.interface))) {
      err("note-target", `批注 ${note.id} 挂在 ${node.id} 上不存在的接口 ${t.interface} 上`, note.id, file);
    }
    if (t.criterion !== undefined && (node.kind !== "module" || !node.criteria.some((c) => c.id === t.criterion))) {
      err("note-target", `批注 ${note.id} 挂在 ${node.id} 上不存在的验收条款 ${t.criterion} 上`, note.id, file);
    }
  }

  // ---- 文档链接（docs）----
  const repoRoot = options.repoRoot ?? (options.root ? dirname(options.root) : undefined);
  const checkDocs = (docs: readonly DocLink[], ownerLabel: string, entity: string, file: string) => {
    for (const d of docs) {
      const clean = normalize(d.path).replace(/\\/g, "/");
      if (d.path.startsWith("/") || clean.startsWith("../") || clean === "..") {
        err("doc-link", `${ownerLabel} 的文档链接 ${d.path} 必须是仓库内的相对路径`, entity, file);
        continue;
      }
      if (!repoRoot) continue;
      const full = join(repoRoot, d.path);
      if (!existsSync(full) || !statSync(full).isFile()) {
        err("doc-link", `${ownerLabel} 引用了不存在的文档 ${d.path}`, entity, file);
        continue;
      }
      if (d.anchor !== undefined && /\.(?:md|mdx)$/i.test(d.path)) {
        const text = readFileSync(full, "utf8");
        if (!markdownHasAnchor(text, d.anchor)) {
          err("doc-link", `${ownerLabel} 引用的文档 ${d.path} 中不存在标题锚点 #${d.anchor}`, entity, file);
        }
      }
    }
  };
  checkDocs(system.docs, "system", "system", "system.yaml");
  for (const node of nodes.values()) {
    if (node.kind === "module" && node.docs.length) {
      checkDocs(node.docs, `模块 ${node.id}`, node.id, nodeFile(node.id));
    }
  }

  return issues;
}

export interface ValidateDirResult {
  graph: IntentGraph;
  issues: Issue[];
  /** 没有 error 级问题。 */
  ok: boolean;
}

/** 读取并校验一个 `.cartex/` 目录。 */
export function validateDir(root: string, options: Omit<ValidateOptions, "root"> = {}): ValidateDirResult {
  const { graph, issues } = readIntentGraph(root);
  const all = [...issues, ...validate(graph, { root, ...options })];
  return { graph, issues: all, ok: !hasErrors(all) };
}
