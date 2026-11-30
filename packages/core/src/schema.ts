// cartex/v0 的全部结构定义。术语见仓库根目录 GLOSSARY.md。
// 文件中的字段用 zod 校验；ID 来自文件名，不出现在文件内容里（ADR-0002）。
import { z } from "zod";

export const SCHEMA_VERSION = "cartex/v0";

// ---------- 基础 ----------

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 节点 ID：小写字母、数字与单个连字符，不能包含 `--`（`--` 用于拼接依赖 ID）。 */
export const NodeIdSchema = z
  .string()
  .regex(ID_PATTERN, "ID 只能由小写字母、数字和单个连字符组成，例如 core、reality-snapshot");
/** 接口 ID、验收条款 ID、规则 ID 使用与节点 ID 相同的格式。 */
export const LocalIdSchema = NodeIdSchema;

export const MaturitySchema = z.enum(["draft", "locked", "verified", "stale", "deprecated"]);
export const OriginSchema = z.enum(["human", "ai", "inferred"]);
export const ContractLevelSchema = z.enum(["L0", "L1", "L2", "L3"]);

export const InterfaceSchema = z.strictObject({
  id: LocalIdSchema,
  level: ContractLevelSchema,
  summary: z.string().min(1),
  /** L2/L3 契约文件，优先相对 `.cartex/`（如 `contracts/core/schema.ts`），也可指向仓库内相对协议文件（如 `api/openapi.yaml`、`proto/svc.proto`）。 */
  contract: z.string().min(1).optional(),
});

export const CriterionSchema = z.strictObject({
  id: LocalIdSchema,
  /** 可观察的行为陈述。 */
  text: z.string().min(1),
  /** 是否已由人确认（锁定前必须确认）。 */
  confirmed: z.boolean().default(false),
});

export const DocLinkSchema = z.strictObject({
  /** 相对仓库根目录的文档路径，例如 `README.md`、`docs/adr/0001.md`。 */
  path: z.string().min(1),
  /** Markdown 标题锚点（不含前导 `#`）。 */
  anchor: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
});

const governance = {
  origin: OriginSchema,
  reviewed: z.boolean().default(false),
};

// ---------- 节点 ----------

export const ModuleNodeSchema = z.strictObject({
  kind: z.literal("module"),
  name: z.string().min(1),
  summary: z.string().min(1),
  maturity: MaturitySchema,
  ...governance,
  /** 父模块 ID。只有叶子模块直接认领文件。 */
  parent: NodeIdSchema.optional(),
  axes: z.record(z.string(), z.string()).default({}),
  /** 认领的源文件（glob）。 */
  paths: z.array(z.string().min(1)).default([]),
  /** 公开入口：允许其他模块直接引用的文件。 */
  public: z.array(z.string().min(1)).default([]),
  /** 关联的设计或架构文档及标题锚点。 */
  docs: z.array(DocLinkSchema).default([]),
  interfaces: z.array(InterfaceSchema).default([]),
  criteria: z.array(CriterionSchema).default([]),
  /** 必须输出 JUnit XML（ADR-0006）。 */
  verify_cmd: z.string().min(1).optional(),
});

export const DataNodeSchema = z.strictObject({
  kind: z.literal("data"),
  name: z.string().min(1),
  summary: z.string().min(1),
  ...governance,
  /** 属主：唯一可以修改其结构的模块。缺失由 validate 报告，以便给出具体信息。 */
  owner: NodeIdSchema.optional(),
  /** 存放形式的说明，例如 "git-tracked files"。 */
  store: z.string().optional(),
  interfaces: z.array(InterfaceSchema).default([]),
});

export const ExternalNodeSchema = z.strictObject({
  kind: z.literal("external"),
  name: z.string().min(1),
  summary: z.string().min(1),
  ...governance,
  /** 对应的第三方包名，探针据此识别对外部节点的现实依赖。 */
  packages: z.array(z.string().min(1)).default([]),
  interfaces: z.array(InterfaceSchema).default([]),
});

export const SpikeNodeSchema = z.strictObject({
  kind: z.literal("spike"),
  name: z.string().min(1),
  summary: z.string().optional(),
  question: z.string().min(1),
  status: z.enum(["open", "concluded", "archived"]),
  conclusion: z.string().nullable().default(null),
  evidence: z.string().optional(),
  paths: z.array(z.string().min(1)).default([]),
  ...governance,
});

export const NodeKindSchema = z.enum(["module", "data", "external", "spike"]);

export const NodeFileSchema = z.discriminatedUnion("kind", [
  ModuleNodeSchema,
  DataNodeSchema,
  ExternalNodeSchema,
  SpikeNodeSchema,
]);

// ---------- 关系 ----------

export const EdgeKindSchema = z.enum(["depends", "accesses", "informs"]);

/** 契约指纹：契约内容 sha256 的前 12 位十六进制（见 ADR-0013）。 */
export const FingerprintSchema = z.string().regex(/^[0-9a-f]{12}$/, "契约指纹必须是 12 位十六进制，由 cartex align 写入");

/** 使用方对齐时记录的提供方契约指纹：接口 ID → 指纹。只能由工具写入。 */
const AlignedSchema = z.record(LocalIdSchema, FingerprintSchema);

export const DependsEdgeFileSchema = z.strictObject({
  /** call 普通调用；implements 插件实现扩展点；data 使用产物；rpc 跨进程/跨语言 RPC/HTTP；event 订阅事件。 */
  via: z.enum(["call", "implements", "data", "rpc", "event"]).default("call"),
  uses: z.array(LocalIdSchema).default([]),
  /** 数据实际流向（ADR-0001）：不写表示未说明。 */
  flow: z.enum(["to-consumer", "to-provider", "both"]).optional(),
  ...governance,
  aligned: AlignedSchema.optional(),
});

export const AccessesEdgeFileSchema = z.strictObject({
  mode: z.enum(["read", "write", "readwrite"]),
  /** 用到数据节点的哪些接口；为空表示整体。 */
  uses: z.array(LocalIdSchema).default([]),
  ...governance,
  aligned: AlignedSchema.optional(),
});

export const InformsEdgeFileSchema = z.strictObject({
  ...governance,
});

export const EDGE_FILE_SCHEMAS = {
  depends: DependsEdgeFileSchema,
  accesses: AccessesEdgeFileSchema,
  informs: InformsEdgeFileSchema,
} as const;

// ---------- system ----------

/** 选择器：节点 ID，或 `<维度>:<值>`；`kind` 是所有节点都有的内置维度（ADR-0014）。 */
export const SelectorSchema = z.string().regex(/^[a-z0-9-]+(?::[a-z0-9-]+)?$/, "选择器必须是节点 ID 或 <维度>:<值>");
/** 内置维度名，不能用作自定义维度。 */
export const BUILTIN_KIND_AXIS = "kind";
const SelectorsSchema = z.union([SelectorSchema, z.array(SelectorSchema).min(1)]);

export const RuleSchema = z
  .strictObject({
    id: LocalIdSchema,
    summary: z.string().optional(),
    /** 禁止 from 匹配的节点依赖 to 匹配的节点。 */
    forbid: z.strictObject({ from: SelectorsSchema, to: SelectorsSchema }).optional(),
    /** 只允许 from 匹配的节点依赖 to 匹配的节点。 */
    only: z.strictObject({ to: SelectorsSchema, from: SelectorsSchema }).optional(),
  })
  .refine((r) => (r.forbid ? 1 : 0) + (r.only ? 1 : 0) === 1, "规则必须且只能包含 forbid 或 only 之一");

export const AxisSchema = z.strictObject({
  values: z.array(z.string().regex(/^[a-z0-9-]+$/)).min(1),
  summary: z.string().optional(),
});

export const SystemSchema = z.strictObject({
  schema: z.literal(SCHEMA_VERSION),
  name: z.string().min(1),
  summary: z.string().min(1),
  docs: z.array(DocLinkSchema).default([]),
  axes: z.record(z.string().regex(/^[a-z0-9-]+$/), AxisSchema).default({}),
  rules: z.array(RuleSchema).default([]),
  principles: z.array(z.string().min(1)).default([]),
});

// ---------- milestone ----------

export const MilestoneFileSchema = z.strictObject({
  name: z.string().min(1),
  summary: z.string().optional(),
  due: z.string().optional(),
  targets: z.record(z.string(), z.enum(["draft", "locked", "verified"])),
});

// ---------- note ----------

export const NoteStatusSchema = z.enum(["open", "addressed", "closed", "wontfix"]);

export const NoteTargetSchema = z
  .strictObject({
    system: z.literal(true).optional(),
    node: NodeIdSchema.optional(),
    edge: z.string().min(1).optional(),
    interface: LocalIdSchema.optional(),
    criterion: LocalIdSchema.optional(),
  })
  .refine(
    (t) => (t.system ? 1 : 0) + (t.node ? 1 : 0) + (t.edge ? 1 : 0) === 1,
    "批注目标必须且只能指定 system: true、node 或 edge 之一",
  )
  .refine((t) => !(t.interface && t.criterion), "批注目标不能同时指定 interface 与 criterion")
  .refine((t) => t.node || (!t.interface && !t.criterion), "interface / criterion 必须与 node 一起使用");

/** `notes/<id>.md` 的 frontmatter；正文是讨论串。 */
export const NoteFrontmatterSchema = z.strictObject({
  target: NoteTargetSchema,
  status: NoteStatusSchema.default("open"),
  author: z.enum(["human", "ai"]),
  title: z.string().optional(),
  created: z.string().optional(),
});

// ---------- 推导出的类型 ----------

export type NodeId = string;
export type Maturity = z.infer<typeof MaturitySchema>;
export type Origin = z.infer<typeof OriginSchema>;
export type ContractLevel = z.infer<typeof ContractLevelSchema>;
export type Interface = z.infer<typeof InterfaceSchema>;
export type Criterion = z.infer<typeof CriterionSchema>;
export type DocLink = z.infer<typeof DocLinkSchema>;
export type NodeKind = z.infer<typeof NodeKindSchema>;
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export type ModuleNode = z.infer<typeof ModuleNodeSchema> & { id: NodeId };
export type DataNode = z.infer<typeof DataNodeSchema> & { id: NodeId };
export type ExternalNode = z.infer<typeof ExternalNodeSchema> & { id: NodeId };
export type SpikeNode = z.infer<typeof SpikeNodeSchema> & { id: NodeId };
export type CartexNode = ModuleNode | DataNode | ExternalNode | SpikeNode;

interface EdgeEnds<K extends EdgeKind> {
  /** `<from>--<kind>--<to>` */
  id: string;
  kind: K;
  from: NodeId;
  to: NodeId;
}
export type DependsEdge = z.infer<typeof DependsEdgeFileSchema> & EdgeEnds<"depends">;
export type AccessesEdge = z.infer<typeof AccessesEdgeFileSchema> & EdgeEnds<"accesses">;
export type InformsEdge = z.infer<typeof InformsEdgeFileSchema> & EdgeEnds<"informs">;
export type CartexEdge = DependsEdge | AccessesEdge | InformsEdge;

export type Selector = z.infer<typeof SelectorSchema>;
export type Rule = z.infer<typeof RuleSchema>;
export type Axis = z.infer<typeof AxisSchema>;
export type System = z.infer<typeof SystemSchema>;
export type Milestone = z.infer<typeof MilestoneFileSchema> & { id: string };
export type NoteStatus = z.infer<typeof NoteStatusSchema>;
export type NoteTarget = z.infer<typeof NoteTargetSchema>;
export type Note = z.infer<typeof NoteFrontmatterSchema> & { id: string; body: string };

/** 内存中的意图图。 */
export interface IntentGraph {
  system: System;
  nodes: Map<NodeId, CartexNode>;
  edges: Map<string, CartexEdge>;
  milestones: Map<string, Milestone>;
  notes: Map<string, Note>;
  /** 每个接口当前的契约指纹，键为 `<节点ID>#<接口ID>`；读取时由 store 计算。 */
  fingerprints: Map<string, string>;
}

// ---------- 依赖 ID ----------

export function edgeId(from: NodeId, kind: EdgeKind, to: NodeId): string {
  return `${from}--${kind}--${to}`;
}

/** 解析 `<from>--<kind>--<to>`；格式不对返回 null。 */
export function parseEdgeId(id: string): { from: NodeId; kind: EdgeKind; to: NodeId } | null {
  const parts = id.split("--");
  if (parts.length !== 3) return null;
  const [from, kind, to] = parts as [string, string, string];
  const k = EdgeKindSchema.safeParse(kind);
  if (!k.success || !ID_PATTERN.test(from) || !ID_PATTERN.test(to)) return null;
  return { from, kind: k.data, to };
}

/** 未关闭的批注：open 与 addressed。 */
export function isNoteOpen(note: Note): boolean {
  return note.status === "open" || note.status === "addressed";
}
