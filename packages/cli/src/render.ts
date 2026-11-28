// mermaid 渲染：沿用 P0 的形状、配色与图例约定。节点文字固定为深色，在浅色填充上可读，
// 因此在深色主题下同样可读。
import type { CartexEdge, CartexNode, IntentGraph, Issue } from "@cartex/core";
import { formatIssue } from "@cartex/core";

const mid = (id: string) => id.replaceAll("-", "_");
const esc = (s: string) => s.replaceAll('"', "#quot;");

function label(n: CartexNode): string {
  return esc(`${n.name}${n.kind === "module" ? ` · ${n.maturity}` : ""}`);
}

function shape(n: CartexNode): string {
  switch (n.kind) {
    case "module":
      return `${mid(n.id)}["${label(n)}"]`;
    case "data":
      return `${mid(n.id)}[("${label(n)}")]`;
    case "external":
      return `${mid(n.id)}{{"${label(n)}"}}`;
    case "spike":
      return `${mid(n.id)}(["${n.status === "concluded" ? "✔" : "🔬"} ${label(n)}"])`;
  }
}

/** 数据流向标注（ADR-0001）：只在依赖上写了 flow 时显示。 */
const FLOW_LABEL = { "to-consumer": "数据流向使用方", "to-provider": "数据流向提供方", both: "数据双向" } as const;

function edgeLine(e: CartexEdge): string {
  let tag = "";
  let arrow = "-->";
  if (e.kind === "depends") {
    const flow = e.flow ? FLOW_LABEL[e.flow] : "";
    tag = [e.via === "call" ? "" : e.via, flow].filter(Boolean).join(" · ");
    if (e.via === "implements" || e.via === "event") arrow = "-.->";
  } else if (e.kind === "accesses") {
    tag = e.mode;
    arrow = "==>";
  } else {
    tag = "informs";
    arrow = "-.->";
  }
  return `  ${mid(e.from)} ${arrow}${tag ? `|${tag}|` : ""} ${mid(e.to)}`;
}

/** 节点与文字配色：浅色填充 + 深色文字（color:#1f1f1f），深浅主题下都可读。 */
export const CLASS_DEFS = [
  "  classDef draft fill:#fff6d5,stroke:#c9a400,color:#1f1f1f",
  "  classDef locked fill:#dbe9ff,stroke:#2f6fd6,color:#1f1f1f",
  "  classDef verified fill:#dcf5e3,stroke:#2e9d55,color:#1f1f1f",
  "  classDef stale fill:#ffe3c2,stroke:#d97a00,color:#1f1f1f",
  "  classDef deprecated fill:#e6e6e6,stroke:#777,color:#1f1f1f,stroke-dasharray:2 2",
  "  classDef data fill:#eef,stroke:#669,color:#1f1f1f",
  "  classDef external fill:#f2f2f2,stroke:#888,color:#1f1f1f",
  "  classDef spike fill:#f3e8ff,stroke:#8a4fd6,color:#1f1f1f,stroke-dasharray:4 3",
];

export const LEGEND =
  "**图例**：矩形是模块（黄色 = draft、蓝色 = locked、绿色 = verified、橙色 = stale、灰色虚线 = deprecated）、" +
  "圆柱是数据节点、六边形是外部节点、紫色虚线圆角是探索（✔ = 已得出结论）；" +
  "`==>` 表示访问（read/write），虚线箭头表示 implements、event 或 informs。箭头一律是使用方 → 提供方（ADR-0001）；" +
  "依赖上的\"数据流向使用方 / 数据流向提供方 / 数据双向\"标注数据实际流向，未标注表示未说明。";

/** 按第一个维度分组画子图，其余节点画在外面。 */
export function renderMermaid(graph: IntentGraph): string {
  const lines = ["flowchart BT"];
  const nodes = [...graph.nodes.values()];
  const axis = Object.keys(graph.system.axes)[0];
  const values = axis === undefined ? [] : (graph.system.axes[axis]?.values ?? []);
  const inGroup = (n: CartexNode) => axis !== undefined && n.kind === "module" && n.axes[axis] !== undefined && values.includes(n.axes[axis]!);
  for (const value of values) {
    lines.push(`  subgraph ${mid(`L-${value}`)}["${axis}: ${value}"]`);
    for (const n of nodes) if (n.kind === "module" && n.axes[axis!] === value) lines.push(`    ${shape(n)}`);
    lines.push("  end");
  }
  for (const n of nodes) if (!inGroup(n)) lines.push(`  ${shape(n)}`);
  for (const e of graph.edges.values()) lines.push(edgeLine(e));
  lines.push(...CLASS_DEFS);
  for (const n of nodes) lines.push(`  class ${mid(n.id)} ${n.kind === "module" ? n.maturity : n.kind}`);
  return lines.join("\n");
}

/** 完整的 Markdown：mermaid 图、图例与一致性检查结果。 */
export function renderGraphMarkdown(graph: IntentGraph, issues: readonly Issue[]): string {
  const report = issues.length ? issues.map((i) => `- ${formatIssue(i)}`).join("\n") : "- ✅ 未发现问题";
  return `\`\`\`mermaid\n${renderMermaid(graph)}\n\`\`\`\n\n${LEGEND}\n\n**一致性检查**\n\n${report}\n`;
}
