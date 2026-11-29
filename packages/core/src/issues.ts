/** 校验与读取时发现的问题。 */
export type IssueCode =
  | "parse" // 文件不是合法的 YAML / frontmatter
  | "schema" // 字段结构不符合 cartex/v0
  | "invalid-id" // 文件名不是合法 ID
  | "immutable-id" // 文件内容试图修改 ID
  | "dangling-edge" // 依赖的某一端节点不存在
  | "unknown-interface" // uses 引用了提供方上不存在的接口
  | "relation-kind" // 关系类型与两端节点种类不匹配（含方向写反）
  | "rule-forbid" // 违反 forbid 规则
  | "rule-only" // 违反 only 规则
  | "rule-selector" // 规则选择器引用了不存在的节点或维度
  | "axis" // 节点的维度标签未声明
  | "data-owner" // 数据节点没有属主或属主无效
  | "milestone-ref" // 里程碑引用了不存在的节点
  | "note-target" // 批注挂在不存在的目标上
  | "duplicate" // 同一作用域内 ID 重复
  | "hierarchy" // 模块层级问题
  | "contract-file" // 声明的契约文件不存在
  | "doc-link" // 声明的文档链接或标题锚点不存在
  | "spike" // 探索的状态与结论不一致
  | "alignment"; // 契约指纹缺失、多余或未对齐

export type Severity = "error" | "warning";

export interface Issue {
  code: IssueCode;
  severity: Severity;
  message: string;
  /** 相对 `.cartex/` 的文件路径。 */
  file?: string;
  /** 涉及的节点、依赖、里程碑或批注 ID。 */
  entity?: string;
}

export function hasErrors(issues: readonly Issue[]): boolean {
  return issues.some((i) => i.severity === "error");
}

/** 一行一个问题的可读文本。 */
export function formatIssue(issue: Issue): string {
  const icon = issue.severity === "error" ? "❌" : "⚠️";
  const where = issue.file ? ` (${issue.file})` : "";
  return `${icon} [${issue.code}] ${issue.message}${where}`;
}

/** core 主动抛出的错误，例如 store 拒绝修改 ID。 */
export class CartexError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CartexError";
    this.code = code;
  }
}
