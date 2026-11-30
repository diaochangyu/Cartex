// 上下文切片：把一个节点需要知道的地图信息压缩成结构化结果与面向 LLM 的 Markdown。
import { edgeAlignment, isUsingEdge, type AlignmentStatus } from "./alignment.ts";
import { CartexError } from "./issues.ts";
import { describeRule } from "./rules.ts";
import {
  isNoteOpen,
  type CartexEdge,
  type CartexNode,
  type Criterion,
  type DocLink,
  type EdgeKind,
  type IntentGraph,
  type Interface,
  type Maturity,
  type NodeId,
  type NodeKind,
  type Note,
  type Origin,
} from "./schema.ts";

export interface SliceNodeRef {
  id: NodeId;
  kind: NodeKind;
  name: string;
  summary?: string;
  maturity?: Maturity;
}

export interface SliceNeighbor {
  edge: string;
  kind: EdgeKind;
  /** depends 的 via 或 accesses 的 mode。 */
  detail?: string;
  node: SliceNodeRef;
  /** 提供方一侧的接口：提供方 = 对方；使用方 = 本节点。 */
  interfaces: Interface[];
  /** 对方是模块时的公开入口（只能通过这些文件引用它）。 */
  public: string[];
  /** 这条依赖的契约对齐状态（ADR-0013）。 */
  alignment: AlignmentStatus;
  /** 契约已变化、尚未重新对齐的接口。 */
  misaligned: string[];
}

export interface SliceSpike {
  edge: string;
  id: NodeId;
  name: string;
  question: string;
  status: string;
  conclusion: string | null;
  evidence?: string;
}

export interface SliceNote {
  id: string;
  status: Note["status"];
  author: Note["author"];
  title?: string;
  /** 挂载点的可读描述，例如 `canvas#bundle`。 */
  on: string;
  body: string;
}

export interface ContextSlice {
  system: { name: string; summary: string; docs: DocLink[] };
  /** 无法自动检测的原则（未检测）。 */
  principles: string[];
  /** 自动检测的规则。 */
  rules: { id: string; description: string; summary?: string }[];
  position: {
    axes: Record<string, string>;
    ancestors: SliceNodeRef[];
    children: SliceNodeRef[];
    /** 按第一个维度分组的全图鸟瞰；没有该维度的节点按种类归入 others。 */
    overview: { axis?: string; groups: { value: string; members: NodeId[]; current: boolean }[]; others: Record<string, NodeId[]> };
  };
  node: SliceNodeRef & {
    origin: Origin;
    reviewed: boolean;
    paths: string[];
    public: string[];
    docs: DocLink[];
    interfaces: Interface[];
    owner?: NodeId;
    question?: string;
    status?: string;
    conclusion?: string | null;
  };
  /** 本节点依赖或访问的提供方，以及用到的接口。 */
  providers: SliceNeighbor[];
  /** 依赖或访问本节点的使用方，以及它们用到的本节点接口。 */
  consumers: SliceNeighbor[];
  /** 指向本节点的 informs 来源。 */
  informedBy: SliceSpike[];
  /** 本节点（探索）启发的模块。 */
  informs: SliceNodeRef[];
  /** 本节点作为属主的数据节点。 */
  ownedData: SliceNodeRef[];
  /** 本节点尚未重新对齐的依赖：提供方契约已变化。 */
  misaligned: { edge: string; provider: NodeId; interfaces: string[] }[];
  /** 未关闭的批注（open / addressed）。 */
  notes: SliceNote[];
  criteria: Criterion[];
  milestones: { id: string; name: string; target: string; due?: string }[];
}

function ref(node: CartexNode): SliceNodeRef {
  const r: SliceNodeRef = { id: node.id, kind: node.kind, name: node.name };
  if (node.summary !== undefined) r.summary = node.summary;
  if (node.kind === "module") r.maturity = node.maturity;
  return r;
}

const interfacesOf = (node: CartexNode): Interface[] => (node.kind === "spike" ? [] : node.interfaces);

function pickInterfaces(provider: CartexNode, uses: string[]): Interface[] {
  const all = interfacesOf(provider);
  return uses.length ? all.filter((i) => uses.includes(i.id)) : all;
}

function detailOf(e: CartexEdge): string | undefined {
  if (e.kind === "depends") return e.via;
  if (e.kind === "accesses") return e.mode;
  return undefined;
}

function noteOn(note: Note): string {
  const t = note.target;
  if (t.system === true) return "[system]";
  if (t.edge !== undefined) return t.edge;
  if (t.interface !== undefined) return `${t.node}#${t.interface}`;
  if (t.criterion !== undefined) return `${t.node} 条款 ${t.criterion}`;
  return t.node ?? "";
}

export function slice(graph: IntentGraph, nodeId: NodeId): ContextSlice {
  const node = graph.nodes.get(nodeId);
  if (!node) throw new CartexError("not-found", `节点 ${nodeId} 不存在`);
  const edges = [...graph.edges.values()];
  const get = (id: NodeId) => graph.nodes.get(id);

  // 全局位置
  const axes = node.kind === "module" ? node.axes : {};
  const ancestors: SliceNodeRef[] = [];
  for (let p = node.kind === "module" ? node.parent : undefined, guard = 0; p !== undefined && guard < 50; guard++) {
    const pn = get(p);
    if (!pn || pn.kind !== "module") break;
    ancestors.unshift(ref(pn));
    p = pn.parent;
  }
  const children = [...graph.nodes.values()].filter((n) => n.kind === "module" && n.parent === nodeId).map(ref);
  const primaryAxis = Object.keys(graph.system.axes)[0];
  const groups =
    primaryAxis === undefined
      ? []
      : (graph.system.axes[primaryAxis]?.values ?? []).map((value) => ({
          value,
          members: [...graph.nodes.values()]
            .filter((n) => n.kind === "module" && n.axes[primaryAxis] === value)
            .map((n) => n.id)
            .sort(),
          current: axes[primaryAxis] === value,
        }));
  const others: Record<string, NodeId[]> = {};
  for (const n of graph.nodes.values()) {
    if (primaryAxis !== undefined && n.kind === "module" && n.axes[primaryAxis] !== undefined) continue;
    (others[n.kind] ??= []).push(n.id);
  }
  for (const list of Object.values(others)) list.sort();

  // 相邻节点
  const providers: SliceNeighbor[] = [];
  const consumers: SliceNeighbor[] = [];
  const informedBy: SliceSpike[] = [];
  const informs: SliceNodeRef[] = [];
  for (const e of edges) {
    if (e.kind === "informs") {
      const spike = get(e.from);
      const target = get(e.to);
      if (e.to === nodeId && spike?.kind === "spike") {
        const s: SliceSpike = { edge: e.id, id: spike.id, name: spike.name, question: spike.question, status: spike.status, conclusion: spike.conclusion };
        if (spike.evidence !== undefined) s.evidence = spike.evidence;
        informedBy.push(s);
      }
      if (e.from === nodeId && target) informs.push(ref(target));
      continue;
    }
    const detail = detailOf(e);
    const a = isUsingEdge(e) ? edgeAlignment(graph, e) : undefined;
    const align = {
      alignment: a?.status ?? ("aligned" as AlignmentStatus),
      misaligned: a ? a.interfaces.filter((i) => i.status === "misaligned").map((i) => i.interface) : [],
    };
    if (e.from === nodeId) {
      const p = get(e.to);
      if (!p) continue;
      providers.push({
        edge: e.id,
        kind: e.kind,
        ...(detail ? { detail } : {}),
        node: ref(p),
        interfaces: pickInterfaces(p, e.uses),
        public: p.kind === "module" ? p.public : [],
        ...align,
      });
    } else if (e.to === nodeId) {
      const c = get(e.from);
      if (!c) continue;
      consumers.push({
        edge: e.id,
        kind: e.kind,
        ...(detail ? { detail } : {}),
        node: ref(c),
        interfaces: pickInterfaces(node, e.uses),
        public: c.kind === "module" ? c.public : [],
        ...align,
      });
    }
  }
  const byId = <T extends { node: SliceNodeRef }>(a: T, b: T) => a.node.id.localeCompare(b.node.id);
  providers.sort(byId);
  consumers.sort(byId);
  informedBy.sort((a, b) => a.id.localeCompare(b.id));

  const ownedData = [...graph.nodes.values()].filter((n) => n.kind === "data" && n.owner === nodeId).map(ref);

  // 批注：挂在本节点（含接口、条款）、相邻依赖以及系统全局的未关闭批注（局部批注排前、全局批注排后）
  const adjacentEdges = new Set(edges.filter((e) => e.from === nodeId || e.to === nodeId).map((e) => e.id));
  const notes: SliceNote[] = [...graph.notes.values()]
    .filter(isNoteOpen)
    .filter(
      (n) =>
        n.target.system === true ||
        n.target.node === nodeId ||
        (n.target.edge !== undefined && adjacentEdges.has(n.target.edge)),
    )
    .sort((a, b) => Number(Boolean(a.target.system)) - Number(Boolean(b.target.system)) || a.id.localeCompare(b.id))
    .map((n) => ({
      id: n.id,
      status: n.status,
      author: n.author,
      ...(n.title !== undefined ? { title: n.title } : {}),
      on: noteOn(n),
      body: n.body.trim(),
    }));

  const milestones = [...graph.milestones.values()]
    .filter((m) => m.targets[nodeId] !== undefined)
    .map((m) => ({ id: m.id, name: m.name, target: m.targets[nodeId]!, ...(m.due !== undefined ? { due: m.due } : {}) }));

  const self: ContextSlice["node"] = {
    ...ref(node),
    origin: node.origin,
    reviewed: node.reviewed,
    paths: node.kind === "module" || node.kind === "spike" ? node.paths : [],
    public: node.kind === "module" ? node.public : [],
    docs: node.kind === "module" ? node.docs : [],
    interfaces: interfacesOf(node),
  };
  if (node.kind === "data" && node.owner !== undefined) self.owner = node.owner;
  if (node.kind === "spike") {
    self.question = node.question;
    self.status = node.status;
    self.conclusion = node.conclusion;
  }

  return {
    system: { name: graph.system.name, summary: graph.system.summary, docs: [...graph.system.docs] },
    principles: [...graph.system.principles],
    rules: graph.system.rules.map((r) => ({ id: r.id, description: describeRule(r), ...(r.summary !== undefined ? { summary: r.summary } : {}) })),
    position: { axes: { ...axes }, ancestors, children, overview: { ...(primaryAxis !== undefined ? { axis: primaryAxis } : {}), groups, others } },
    node: self,
    providers,
    consumers,
    informedBy,
    informs,
    ownedData,
    misaligned: providers.filter((p) => p.misaligned.length).map((p) => ({ edge: p.edge, provider: p.node.id, interfaces: p.misaligned })),
    notes,
    criteria: node.kind === "module" ? node.criteria : [],
    milestones,
  };
}

// ---------- Markdown ----------

const KIND_LABEL: Record<NodeKind, string> = { module: "模块", data: "数据节点", external: "外部节点", spike: "探索" };
const code = (s: string) => `\`${s}\``;
const title = (n: SliceNodeRef) => `${n.name}（${code(n.id)}，${KIND_LABEL[n.kind]}${n.maturity ? ` · ${n.maturity}` : ""}）`;
const ifaceLine = (i: Interface) => `  - ${code(i.id)}（契约等级 ${i.level}）：${i.summary}${i.contract ? `，契约文件 ${code(i.contract)}` : ""}`;

function neighborBlock(n: SliceNeighbor, side: "provider" | "consumer"): string[] {
  const rel = `${n.kind}${n.detail ? ` · ${n.detail}` : ""}`;
  const lines = [`- **${title(n.node)}** — ${code(n.edge)}（${rel}）`];
  if (n.node.summary) lines.push(`  - 职责：${n.node.summary}`);
  if (n.node.maturity === "deprecated") lines.push("  - ⚠️ 已废弃：不要新增对它的使用");
  if (n.misaligned.length) {
    const who = side === "provider" ? "本节点" : n.node.id;
    lines.push(`  - ⚠️ 未对齐：${n.misaligned.map(code).join("、")} 的契约已变化，${who} 需要按新契约重新对齐`);
  } else if (n.alignment === "unrecorded") lines.push("  - 尚未记录契约指纹（运行 cartex align --missing）");
  if (side === "provider" && n.public.length) lines.push(`  - 公开入口（只能引用这些文件）：${n.public.map(code).join("、")}`);
  if (n.interfaces.length) {
    lines.push(side === "provider" ? "  - 用到的接口：" : "  - 它用到的本节点接口：");
    lines.push(...n.interfaces.map((i) => `  ${ifaceLine(i)}`));
  }
  return lines;
}

/** 面向 LLM 的 Markdown 渲染：原则与规则置顶。 */
export function renderSliceMarkdown(s: ContextSlice): string {
  const out: string[] = [];
  const n = s.node;
  out.push(`# 上下文切片：${n.name}（${code(n.id)}）`, "");

  out.push("## 原则（未检测）", "", "以下原则无法自动检测，Cartex 不会检查它们，请自觉遵守：", "");
  out.push(...(s.principles.length ? s.principles.map((p) => `- ${p}`) : ["- （无）"]), "");

  out.push("## 规则（由 `cartex validate` 与对账自动检测）", "");
  out.push(...(s.rules.length ? s.rules.map((r) => `- ${code(r.id)}：${r.description}${r.summary ? `。${r.summary}` : ""}`) : ["- （无）"]), "");

  out.push("## 全局位置", "", `系统：**${s.system.name}** — ${s.system.summary}`, "");
  const axes = Object.entries(s.position.axes);
  if (axes.length) out.push(`- 维度：${axes.map(([k, v]) => `${k} = ${v}`).join("，")}`);
  if (s.position.ancestors.length) out.push(`- 上级模块：${s.position.ancestors.map((a) => code(a.id)).join(" › ")}`);
  if (s.position.children.length) out.push(`- 子模块：${s.position.children.map((c) => code(c.id)).join("、")}`);
  const ov = s.position.overview;
  if (ov.axis !== undefined) {
    for (const g of ov.groups) {
      const members = g.members.map((m) => (m === n.id ? `**${m}**（本节点）` : m)).join("、") || "（空）";
      out.push(`- ${ov.axis}: ${g.value} — ${members}`);
    }
  }
  for (const [kind, ids] of Object.entries(ov.others)) {
    out.push(`- ${KIND_LABEL[kind as NodeKind]}：${ids.map((m) => (m === n.id ? `**${m}**（本节点）` : m)).join("、")}`);
  }
  out.push("");

  out.push(`## 本节点：${title(n)}`, "");
  if (n.summary) out.push(`职责：${n.summary}`, "");
  out.push(`- 来源：${n.origin}${n.reviewed ? "（已由人审阅）" : "（未经人审阅）"}`);
  if (n.owner) out.push(`- 属主：${code(n.owner)}`);
  if (n.question) out.push(`- 问题：${n.question}`, `- 状态：${n.status ?? ""}`, `- 结论：${n.conclusion ?? "（尚无）"}`);
  out.push(`- 领地 paths：${n.paths.length ? n.paths.map(code).join("、") : "（无）"}`);
  if (n.kind === "module") out.push(`- 公开入口 public：${n.public.length ? n.public.map(code).join("、") : "（无）"}`);
  if (n.docs.length) {
    out.push(
      `- 关联文档：${n.docs.map((d) => `${code(`${d.path}${d.anchor ? `#${d.anchor}` : ""}`)}${d.summary ? `（${d.summary}）` : ""}`).join("、")}`,
    );
  }
  if (n.interfaces.length) out.push("- 对外接口：", ...n.interfaces.map(ifaceLine));
  if (s.ownedData.length) out.push(`- 作为属主的数据节点：${s.ownedData.map((d) => code(d.id)).join("、")}`);
  out.push("");

  if (s.misaligned.length) {
    out.push("## ⚠️ 未对齐的依赖", "", "以下提供方的契约在本节点上次对齐之后发生了变化，请先按新契约检查本节点的代码与设计：", "");
    for (const m of s.misaligned) out.push(`- ${code(m.edge)}：${m.interfaces.map((i) => code(`${m.provider}#${i}`)).join("、")}`);
    out.push("");
  }

  out.push("## 提供方（本节点依赖或访问的节点）", "");
  out.push("相邻节点的代码非必要不读；只通过它们的公开入口和接口使用它们。", "");
  out.push(...(s.providers.length ? s.providers.flatMap((p) => neighborBlock(p, "provider")) : ["- （无）"]), "");

  out.push("## 使用方（依赖或访问本节点的节点）", "");
  out.push("修改下列接口的契约会让这些使用方变为 stale。", "");
  out.push(...(s.consumers.length ? s.consumers.flatMap((c) => neighborBlock(c, "consumer")) : ["- （无）"]), "");

  if (s.informedBy.length) {
    out.push("## 启发来源（informs）", "");
    for (const sp of s.informedBy) {
      out.push(`- **${sp.name}**（${code(sp.id)}，${sp.status}）— ${code(sp.edge)}`);
      out.push(`  - 问题：${sp.question}`);
      out.push(`  - 结论：${sp.conclusion ?? "（尚无）"}`);
      if (sp.evidence) out.push(`  - 证据：${code(sp.evidence)}`);
    }
    out.push("");
  }
  if (s.informs.length) out.push("## 启发的模块", "", ...s.informs.map((m) => `- ${title(m)}`), "");

  out.push("## 未关闭的批注", "");
  if (!s.notes.length) out.push("- （无）");
  for (const note of s.notes) {
    const loc = note.on === "[system]" ? "[全局]" : `挂在 ${code(note.on)}`;
    out.push(`- ${code(note.id)} [${note.status}] ${loc}，作者 ${note.author}${note.title ? `：${note.title}` : ""}`);
    if (note.body) out.push(...note.body.split("\n").map((l) => `  > ${l}`));
  }
  out.push("");

  out.push("## 验收条款", "");
  if (!s.criteria.length) out.push("- （无）");
  for (const c of s.criteria) out.push(`- ${code(c.id)} ${c.confirmed ? "[已确认]" : "[待人确认]"} ${c.text}（测试名需包含 ${code(`[AC:${c.id}]`)}）`);
  out.push("");

  if (s.milestones.length) {
    out.push("## 里程碑", "", ...s.milestones.map((m) => `- ${code(m.id)} ${m.name}：目标 ${m.target}${m.due ? `，截止 ${m.due}` : ""}`), "");
  }
  return out.join("\n");
}
