// 规则（rules）的选择器匹配与违规检测，validate 与 reconcile 共用。
import { BUILTIN_KIND_AXIS, NodeKindSchema, type IntentGraph, type NodeId, type Rule, type Selector } from "./schema.ts";

export function toList(sel: Selector | Selector[]): Selector[] {
  return Array.isArray(sel) ? sel : [sel];
}

/** 选择器是节点 ID 或 `<维度>:<值>`；`kind:<种类>` 匹配所有该种类的节点。 */
export function matchesSelector(graph: IntentGraph, sel: Selector, nodeId: NodeId): boolean {
  const i = sel.indexOf(":");
  if (i < 0) return sel === nodeId;
  const node = graph.nodes.get(nodeId);
  if (!node) return false;
  const axis = sel.slice(0, i);
  const value = sel.slice(i + 1);
  if (axis === BUILTIN_KIND_AXIS) return node.kind === value;
  return node.kind === "module" && node.axes[axis] === value;
}

function matchesAny(graph: IntentGraph, sel: Selector | Selector[], nodeId: NodeId): boolean {
  return toList(sel).some((s) => matchesSelector(graph, s, nodeId));
}

export interface RuleViolation {
  rule: Rule;
  code: "rule-forbid" | "rule-only";
  /** 规则本身的可读描述。 */
  explanation: string;
}

const fmt = (sel: Selector | Selector[]) => toList(sel).join("、");

/** 规则的可读描述，用于切片与报错。 */
export function describeRule(rule: Rule): string {
  if (rule.forbid) return `禁止 ${fmt(rule.forbid.from)} 依赖 ${fmt(rule.forbid.to)}`;
  if (rule.only) return `只允许 ${fmt(rule.only.from)} 依赖 ${fmt(rule.only.to)}`;
  return "(空规则)";
}

/** 检查一条 from → to 的依赖违反了哪些规则。 */
export function ruleViolations(graph: IntentGraph, from: NodeId, to: NodeId): RuleViolation[] {
  const out: RuleViolation[] = [];
  for (const rule of graph.system.rules) {
    if (rule.forbid && matchesAny(graph, rule.forbid.from, from) && matchesAny(graph, rule.forbid.to, to)) {
      out.push({ rule, code: "rule-forbid", explanation: describeRule(rule) });
    }
    if (rule.only && matchesAny(graph, rule.only.to, to) && !matchesAny(graph, rule.only.from, from)) {
      out.push({ rule, code: "rule-only", explanation: describeRule(rule) });
    }
  }
  return out;
}

/** 选择器引用的节点或维度是否存在；返回问题描述。 */
export function selectorProblem(graph: IntentGraph, sel: Selector): string | null {
  const i = sel.indexOf(":");
  if (i < 0) return graph.nodes.has(sel) ? null : `节点 ${sel} 不存在`;
  const axis = sel.slice(0, i);
  const value = sel.slice(i + 1);
  if (axis === BUILTIN_KIND_AXIS) {
    const kinds = NodeKindSchema.options;
    return (kinds as readonly string[]).includes(value) ? null : `节点种类 ${value} 不存在（可选：${kinds.join("、")}）`;
  }
  const def = graph.system.axes[axis];
  if (!def) return `维度 ${axis} 未在 system.yaml 的 axes 中声明`;
  if (!def.values.includes(value)) return `维度 ${axis} 没有取值 ${value}（可选：${def.values.join("、")}）`;
  return null;
}
