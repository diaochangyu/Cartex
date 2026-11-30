// 读取 `.cartex/` 为内存中的意图图，并按"一实体一文件"写回（ADR-0002）。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse, stringify } from "yaml";
import type { z } from "zod";
import { computeFingerprints, isUsingEdge, realign } from "./alignment.ts";
import { CartexError, type Issue } from "./issues.ts";
import {
  DataNodeSchema,
  EDGE_FILE_SCHEMAS,
  ExternalNodeSchema,
  MilestoneFileSchema,
  ModuleNodeSchema,
  NodeFileSchema,
  NodeIdSchema,
  LocalIdSchema,
  NoteFrontmatterSchema,
  SCHEMA_VERSION,
  SpikeNodeSchema,
  SystemSchema,
  edgeId,
  parseEdgeId,
  type CartexEdge,
  type CartexNode,
  type IntentGraph,
  type Milestone,
  type Note,
  type System,
} from "./schema.ts";

export interface ReadResult {
  graph: IntentGraph;
  /** 读取阶段的问题：解析失败、结构错误、ID 非法或试图修改 ID。 */
  issues: Issue[];
}

const PLACEHOLDER_SYSTEM: System = {
  schema: SCHEMA_VERSION,
  name: "(system.yaml 无效)",
  summary: "(system.yaml 无效)",
  docs: [],
  axes: {},
  rules: [],
  principles: [],
};

function zodIssues(error: z.ZodError, file: string, entity: string): Issue[] {
  return error.issues.map((i) => ({
    code: "schema" as const,
    severity: "error" as const,
    message: `${entity}：字段 ${i.path.length ? i.path.join(".") : "(根)"} ${i.message}`,
    file,
    entity,
  }));
}

function listFiles(root: string, dir: string, ext: string): string[] {
  const full = join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full)
    .filter((f) => f.endsWith(ext))
    .sort();
}

type Raw = Record<string, unknown>;

function readYaml(root: string, file: string, issues: Issue[]): Raw | null {
  let value: unknown;
  try {
    value = parse(readFileSync(join(root, file), "utf8"));
  } catch (e) {
    issues.push({ code: "parse", severity: "error", message: `无法解析 YAML：${(e as Error).message}`, file });
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push({ code: "parse", severity: "error", message: "文件内容必须是 YAML 映射", file });
    return null;
  }
  return value as Raw;
}

/** 文件内容中的 ID 字段只能与文件名一致；不一致即"试图修改 ID"。 */
function stripIdentity(raw: Raw, expected: Record<string, string>, file: string, entity: string, issues: Issue[]): Raw {
  const rest: Raw = { ...raw };
  for (const [key, value] of Object.entries(expected)) {
    if (!(key in rest)) continue;
    const declared = rest[key];
    delete rest[key];
    if (declared !== value) {
      issues.push({
        code: "immutable-id",
        severity: "error",
        message:
          `${entity}：文件内容把 ${key} 写成 ${JSON.stringify(declared)}，与文件名决定的 ${JSON.stringify(value)} 不一致。` +
          `ID 创建后不可修改（ADR-0002）；改名请只修改 name 字段`,
        file,
        entity,
      });
    } else {
      issues.push({
        code: "schema",
        severity: "warning",
        message: `${entity}：${key} 由文件名决定，文件内容中的 ${key} 字段是多余的`,
        file,
        entity,
      });
    }
  }
  return rest;
}

function checkFileId(id: string, file: string, issues: Issue[], what: string): boolean {
  const r = (what === "节点" ? NodeIdSchema : LocalIdSchema).safeParse(id);
  if (r.success) return true;
  issues.push({
    code: "invalid-id",
    severity: "error",
    message: `${what}文件名 ${JSON.stringify(id)} 不是合法 ID：${r.error.issues[0]?.message ?? ""}`,
    file,
    entity: id,
  });
  return false;
}

/** 拆分 `---\nfrontmatter\n---\nbody`。 */
export function splitFrontmatter(text: string): { frontmatter: string; body: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  return m ? { frontmatter: m[1] ?? "", body: m[2] ?? "" } : null;
}

export function readIntentGraph(root: string, repoRoot?: string): ReadResult {
  const issues: Issue[] = [];
  const graph: IntentGraph = {
    system: PLACEHOLDER_SYSTEM,
    nodes: new Map(),
    edges: new Map(),
    milestones: new Map(),
    notes: new Map(),
    fingerprints: new Map(),
  };

  if (!existsSync(root)) {
    issues.push({ code: "parse", severity: "error", message: `目录 ${root} 不存在` });
    return { graph, issues };
  }

  // system
  if (!existsSync(join(root, "system.yaml"))) {
    issues.push({ code: "parse", severity: "error", message: "缺少 system.yaml", file: "system.yaml" });
  } else {
    const raw = readYaml(root, "system.yaml", issues);
    if (raw) {
      const r = SystemSchema.safeParse(raw);
      if (r.success) graph.system = r.data;
      else issues.push(...zodIssues(r.error, "system.yaml", "system"));
    }
  }

  // nodes
  for (const f of listFiles(root, "nodes", ".yaml")) {
    const file = `nodes/${f}`;
    const id = basename(f, ".yaml");
    const raw = readYaml(root, file, issues);
    if (!raw || !checkFileId(id, file, issues, "节点")) continue;
    const content = stripIdentity(raw, { id }, file, `节点 ${id}`, issues);
    const r = NodeFileSchema.safeParse(content);
    if (!r.success) {
      issues.push(...zodIssues(r.error, file, `节点 ${id}`));
      continue;
    }
    graph.nodes.set(id, { ...r.data, id } as CartexNode);
  }

  graph.fingerprints = computeFingerprints(graph.nodes.values(), root, undefined, repoRoot);

  // edges
  for (const f of listFiles(root, "edges", ".yaml")) {
    const file = `edges/${f}`;
    const id = basename(f, ".yaml");
    const raw = readYaml(root, file, issues);
    if (!raw) continue;
    const ends = parseEdgeId(id);
    if (!ends) {
      issues.push({
        code: "invalid-id",
        severity: "error",
        message: `依赖文件名 ${JSON.stringify(id)} 必须是 <from>--<kind>--<to>，kind 为 depends / accesses / informs`,
        file,
        entity: id,
      });
      continue;
    }
    const content = stripIdentity(raw, { id, from: ends.from, kind: ends.kind, to: ends.to }, file, `依赖 ${id}`, issues);
    const r = EDGE_FILE_SCHEMAS[ends.kind].safeParse(content);
    if (!r.success) {
      issues.push(...zodIssues(r.error, file, `依赖 ${id}`));
      continue;
    }
    graph.edges.set(id, { ...r.data, ...ends, id } as CartexEdge);
  }

  // milestones
  for (const f of listFiles(root, "milestones", ".yaml")) {
    const file = `milestones/${f}`;
    const id = basename(f, ".yaml");
    const raw = readYaml(root, file, issues);
    if (!raw || !checkFileId(id, file, issues, "里程碑")) continue;
    const content = stripIdentity(raw, { id }, file, `里程碑 ${id}`, issues);
    const r = MilestoneFileSchema.safeParse(content);
    if (!r.success) issues.push(...zodIssues(r.error, file, `里程碑 ${id}`));
    else graph.milestones.set(id, { ...r.data, id });
  }

  // notes
  for (const f of listFiles(root, "notes", ".md")) {
    const file = `notes/${f}`;
    const id = basename(f, ".md");
    if (!checkFileId(id, file, issues, "批注")) continue;
    const parts = splitFrontmatter(readFileSync(join(root, file), "utf8"));
    if (!parts) {
      issues.push({ code: "parse", severity: "error", message: `批注 ${id} 缺少 --- 包围的 frontmatter`, file, entity: id });
      continue;
    }
    let fm: unknown;
    try {
      fm = parse(parts.frontmatter);
    } catch (e) {
      issues.push({ code: "parse", severity: "error", message: `批注 ${id} 的 frontmatter 无法解析：${(e as Error).message}`, file });
      continue;
    }
    const content = fm && typeof fm === "object" ? stripIdentity(fm as Raw, { id }, file, `批注 ${id}`, issues) : fm;
    const r = NoteFrontmatterSchema.safeParse(content);
    if (!r.success) issues.push(...zodIssues(r.error, file, `批注 ${id}`));
    else graph.notes.set(id, { ...r.data, id, body: parts.body });
  }

  return { graph, issues };
}

function pickSchemaKeys(raw: Raw, shape: Record<string, unknown>): Raw {
  const out: Raw = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k in shape) out[k] = v;
  }
  return out;
}

function normalizeLenientNode(raw: Raw): Raw {
  const base: Raw = { ...raw };
  if (base.origin === undefined) base.origin = "human";
  if (base.kind === "module") return pickSchemaKeys(base, ModuleNodeSchema.shape);
  if (base.kind === "data") return pickSchemaKeys(base, DataNodeSchema.shape);
  if (base.kind === "external") return pickSchemaKeys(base, ExternalNodeSchema.shape);
  if (base.kind === "spike") return pickSchemaKeys(base, SpikeNodeSchema.shape);
  return base;
}

function parseYamlText(text: string, file: string, issues: Issue[]): Raw | null {
  let value: unknown;
  try {
    value = parse(text);
  } catch (e) {
    issues.push({ code: "parse", severity: "error", message: `无法解析 YAML：${(e as Error).message}`, file });
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push({ code: "parse", severity: "error", message: "文件内容必须是 YAML 映射", file });
    return null;
  }
  return value as Raw;
}

/**
 * 从内存文件映射（相对 `.cartex/` 的路径 → 文件文本）直接解析意图图与契约指纹，零磁盘访问。
 * 当 `lenient: true` 时启用历史快照宽松归一化：剥离已废弃的未知字段（如早期边上的旧 `maturity`），缺失 `origin` 默认补 `"human"`。
 */
export function parseIntentGraphFromMemory(
  files: ReadonlyMap<string, string>,
  options: { lenient?: boolean } = {},
): ReadResult {
  const lenient = options.lenient === true;
  const issues: Issue[] = [];
  const graph: IntentGraph = {
    system: PLACEHOLDER_SYSTEM,
    nodes: new Map(),
    edges: new Map(),
    milestones: new Map(),
    notes: new Map(),
    fingerprints: new Map(),
  };

  // system
  const sysText = files.get("system.yaml");
  if (sysText === undefined) {
    issues.push({ code: "parse", severity: "error", message: "缺少 system.yaml", file: "system.yaml" });
  } else {
    const raw = parseYamlText(sysText, "system.yaml", issues);
    if (raw) {
      const normalized = lenient ? pickSchemaKeys(raw, SystemSchema.shape) : raw;
      const r = SystemSchema.safeParse(normalized);
      if (r.success) graph.system = r.data;
      else issues.push(...zodIssues(r.error, "system.yaml", "system"));
    }
  }

  const keys = [...files.keys()].sort();

  // nodes
  for (const file of keys) {
    if (!file.startsWith("nodes/") || !file.endsWith(".yaml") || file.slice(6).includes("/")) continue;
    const id = basename(file, ".yaml");
    const raw = parseYamlText(files.get(file)!, file, issues);
    if (!raw || !checkFileId(id, file, issues, "节点")) continue;
    const stripped = stripIdentity(raw, { id }, file, `节点 ${id}`, issues);
    const content = lenient ? normalizeLenientNode(stripped) : stripped;
    const r = NodeFileSchema.safeParse(content);
    if (!r.success) {
      issues.push(...zodIssues(r.error, file, `节点 ${id}`));
      continue;
    }
    graph.nodes.set(id, { ...r.data, id } as CartexNode);
  }

  graph.fingerprints = computeFingerprints(graph.nodes.values(), undefined, (rel) => files.get(rel));

  // edges
  for (const file of keys) {
    if (!file.startsWith("edges/") || !file.endsWith(".yaml") || file.slice(6).includes("/")) continue;
    const id = basename(file, ".yaml");
    const raw = parseYamlText(files.get(file)!, file, issues);
    if (!raw) continue;
    const ends = parseEdgeId(id);
    if (!ends) {
      issues.push({
        code: "invalid-id",
        severity: "error",
        message: `依赖文件名 ${JSON.stringify(id)} 必须是 <from>--<kind>--<to>，kind 为 depends / accesses / informs`,
        file,
        entity: id,
      });
      continue;
    }
    const stripped = stripIdentity(raw, { id, from: ends.from, kind: ends.kind, to: ends.to }, file, `依赖 ${id}`, issues);
    const schema = EDGE_FILE_SCHEMAS[ends.kind];
    const content = lenient
      ? pickSchemaKeys({ origin: "human", ...stripped }, schema.shape)
      : stripped;
    const r = schema.safeParse(content);
    if (!r.success) {
      issues.push(...zodIssues(r.error, file, `依赖 ${id}`));
      continue;
    }
    graph.edges.set(id, { ...r.data, ...ends, id } as CartexEdge);
  }

  // milestones
  for (const file of keys) {
    if (!file.startsWith("milestones/") || !file.endsWith(".yaml") || file.slice(11).includes("/")) continue;
    const id = basename(file, ".yaml");
    const raw = parseYamlText(files.get(file)!, file, issues);
    if (!raw || !checkFileId(id, file, issues, "里程碑")) continue;
    const stripped = stripIdentity(raw, { id }, file, `里程碑 ${id}`, issues);
    const content = lenient ? pickSchemaKeys(stripped, MilestoneFileSchema.shape) : stripped;
    const r = MilestoneFileSchema.safeParse(content);
    if (!r.success) issues.push(...zodIssues(r.error, file, `里程碑 ${id}`));
    else graph.milestones.set(id, { ...r.data, id });
  }

  // notes
  for (const file of keys) {
    if (!file.startsWith("notes/") || !file.endsWith(".md") || file.slice(6).includes("/")) continue;
    const id = basename(file, ".md");
    if (!checkFileId(id, file, issues, "批注")) continue;
    const parts = splitFrontmatter(files.get(file)!);
    if (!parts) {
      issues.push({ code: "parse", severity: "error", message: `批注 ${id} 缺少 --- 包围的 frontmatter`, file, entity: id });
      continue;
    }
    let fm: unknown;
    try {
      fm = parse(parts.frontmatter);
    } catch (e) {
      issues.push({ code: "parse", severity: "error", message: `批注 ${id} 的 frontmatter 无法解析：${(e as Error).message}`, file });
      continue;
    }
    const stripped = fm && typeof fm === "object" ? stripIdentity(fm as Raw, { id }, file, `批注 ${id}`, issues) : fm;
    const content = lenient && stripped && typeof stripped === "object"
      ? pickSchemaKeys(stripped as Raw, NoteFrontmatterSchema.shape)
      : stripped;
    const r = NoteFrontmatterSchema.safeParse(content);
    if (!r.success) issues.push(...zodIssues(r.error, file, `批注 ${id}`));
    else graph.notes.set(id, { ...r.data, id, body: parts.body });
  }

  return { graph, issues };
}

// ---------- 写回 ----------

function withoutKeys<T extends object>(obj: T, keys: string[]): Raw {
  const out: Raw = {};
  for (const [k, v] of Object.entries(obj)) if (!keys.includes(k) && v !== undefined) out[k] = v;
  return out;
}

/**
 * 意图图目录的读写入口。写入时保证一实体一文件，并拒绝修改已有 ID 与来源。
 * 这里只保证存储层的不变量；谁有权写（ADR-0003 / ADR-0007）由上层工具负责。
 */
export class IntentStore {
  readonly root: string;
  readonly repoRoot?: string;

  constructor(root: string, repoRoot?: string) {
    this.root = root;
    if (repoRoot !== undefined) this.repoRoot = repoRoot;
  }

  read(): ReadResult {
    return readIntentGraph(this.root, this.repoRoot);
  }

  private write(file: string, text: string): void {
    const full = join(this.root, file);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  }

  private readExisting(file: string): Raw | null {
    const full = join(this.root, file);
    if (!existsSync(full)) return null;
    const v: unknown = parse(readFileSync(full, "utf8"));
    return v && typeof v === "object" ? (v as Raw) : {};
  }

  saveSystem(system: System): void {
    const r = SystemSchema.parse(system);
    this.write("system.yaml", stringify(r));
  }

  /** 新建节点；ID 已存在时拒绝。 */
  createNode(node: CartexNode): void {
    NodeIdSchema.parse(node.id);
    if (existsSync(join(this.root, "nodes", `${node.id}.yaml`))) {
      throw new CartexError("id-exists", `节点 ${node.id} 已存在，不能重复创建`);
    }
    this.writeNode(node);
  }

  /** 更新已有节点。`node.id` 必须等于 `id`：ID 创建后不可修改；来源（origin）同样不可修改。 */
  updateNode(id: string, node: CartexNode): void {
    if (node.id !== id) {
      throw new CartexError(
        "immutable-id",
        `拒绝把节点 ID 从 ${id} 改为 ${node.id}：ID 创建后不可修改（ADR-0002），改名请修改 name 字段`,
      );
    }
    const existing = this.readExisting(`nodes/${id}.yaml`);
    if (!existing) throw new CartexError("not-found", `节点 ${id} 不存在，无法更新`);
    if (existing.origin !== undefined && existing.origin !== node.origin) {
      throw new CartexError("immutable-origin", `拒绝修改节点 ${id} 的来源（${String(existing.origin)} → ${node.origin}）：来源创建后不可修改`);
    }
    this.writeNode(node);
  }

  private writeNode(node: CartexNode): void {
    const content = NodeFileSchema.parse(withoutKeys(node, ["id"]));
    this.write(`nodes/${node.id}.yaml`, stringify(content));
  }

  /** 删除节点文件；节点不存在时报错。权限控制（如仅允许删除 draft 或撤回）由上层负责。 */
  deleteNode(id: string): void {
    NodeIdSchema.parse(id);
    const full = join(this.root, "nodes", `${id}.yaml`);
    if (!existsSync(full)) throw new CartexError("not-found", `节点 ${id} 不存在，无法删除`);
    rmSync(full);
  }

  createEdge(edge: CartexEdge): void {
    this.checkEdgeId(edge);
    if (existsSync(join(this.root, "edges", `${edge.id}.yaml`))) {
      throw new CartexError("id-exists", `依赖 ${edge.id} 已存在，不能重复创建`);
    }
    this.writeEdge(edge);
  }

  /** 依赖 ID 由两端与关系类型拼成，因此 from / kind / to 都不可修改。 */
  updateEdge(id: string, edge: CartexEdge): void {
    if (edge.id !== id || edgeId(edge.from, edge.kind, edge.to) !== id) {
      throw new CartexError(
        "immutable-id",
        `拒绝把依赖 ${id} 改为 ${edgeId(edge.from, edge.kind, edge.to)}：依赖的两端与关系类型构成其 ID，不可修改；请删除后新建`,
      );
    }
    const existing = this.readExisting(`edges/${id}.yaml`);
    if (!existing) throw new CartexError("not-found", `依赖 ${id} 不存在，无法更新`);
    if (existing.origin !== undefined && existing.origin !== edge.origin) {
      throw new CartexError("immutable-origin", `拒绝修改依赖 ${id} 的来源：来源创建后不可修改`);
    }
    this.writeEdge(edge);
  }

  private checkEdgeId(edge: CartexEdge): void {
    const expected = edgeId(edge.from, edge.kind, edge.to);
    if (edge.id !== expected || !parseEdgeId(expected)) {
      throw new CartexError("invalid-id", `依赖 ID 必须是 ${expected}，收到 ${edge.id}`);
    }
  }

  private writeEdge(edge: CartexEdge): void {
    const content = EDGE_FILE_SCHEMAS[edge.kind].parse(withoutKeys(edge, ["id", "kind", "from", "to"]));
    this.write(`edges/${edge.id}.yaml`, stringify(content));
  }

  /** 删除依赖文件；依赖不存在时报错。 */
  deleteEdge(id: string): void {
    if (!parseEdgeId(id)) throw new CartexError("invalid-id", `依赖 ID ${id} 格式无效`);
    const full = join(this.root, "edges", `${id}.yaml`);
    if (!existsSync(full)) throw new CartexError("not-found", `依赖 ${id} 不存在，无法删除`);
    rmSync(full);
  }

  /**
   * 把依赖上记录的契约指纹更新为提供方当前的契约（ADR-0013）。
   * mode = "all"：整体重新对齐；mode = "missing"：只补上还没有记录的接口，保留已有记录（用于建立基线）。
   * 返回实际改动过的依赖 ID。谁有权对已锁定使用方的依赖重新对齐，由上层工具决定。
   */
  align(edgeIds: readonly string[] | "all-edges", mode: "all" | "missing" = "all"): string[] {
    const { graph } = this.read();
    const ids = edgeIds === "all-edges" ? [...graph.edges.values()].filter(isUsingEdge).map((e) => e.id) : edgeIds;
    const changed: string[] = [];
    for (const id of ids) {
      const edge = graph.edges.get(id);
      if (!edge) throw new CartexError("not-found", `依赖 ${id} 不存在`);
      if (!isUsingEdge(edge)) throw new CartexError("bad-target", `依赖 ${id} 是 ${edge.kind}，没有契约可对齐`);
      const next = realign(graph, id, mode);
      if (JSON.stringify(next) === JSON.stringify(edge.aligned ?? {})) continue;
      this.updateEdge(id, { ...edge, aligned: next });
      changed.push(id);
    }
    return changed;
  }

  saveMilestone(milestone: Milestone): void {
    LocalIdSchema.parse(milestone.id);
    const content = MilestoneFileSchema.parse(withoutKeys(milestone, ["id"]));
    this.write(`milestones/${milestone.id}.yaml`, stringify(content));
  }

  saveNote(note: Note): void {
    LocalIdSchema.parse(note.id);
    const fm = NoteFrontmatterSchema.parse(withoutKeys(note, ["id", "body"]));
    this.write(`notes/${note.id}.md`, `---\n${stringify(fm)}---\n${note.body}`);
  }
}
