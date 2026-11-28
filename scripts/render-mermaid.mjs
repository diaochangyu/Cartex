// 把 .cartex/ 渲染成 mermaid，并做最基本的一致性检查。
// 这是 P0 的临时工具，P1 由 packages/core 取代。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { parse } from "yaml";

const root = process.argv[2] ?? ".cartex";
const out = process.argv[3];
const load = (dir) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => ({ id: basename(f, ".yaml"), ...parse(readFileSync(join(root, dir, f), "utf8")) }));

const system = parse(readFileSync(join(root, "system.yaml"), "utf8"));
const nodes = new Map(load("nodes").map((n) => [n.id, n]));
const edges = load("edges").map((e) => {
  const [from, kind, to] = e.id.split("--");
  return { ...e, from, kind, to };
});
const milestones = load("milestones");

// ---- 一致性检查 ----
const problems = [];
const matches = (sel, id) => {
  const n = nodes.get(id);
  if (sel.includes(":")) {
    const [axis, value] = sel.split(":");
    return n?.axes?.[axis] === value;
  }
  return sel === id;
};
const any = (sel, id) => [sel].flat().some((s) => matches(s, id));

for (const e of edges) {
  for (const end of [e.from, e.to]) if (!nodes.has(end)) problems.push(`依赖 ${e.id} 指向不存在的节点 ${end}`);
  const to = nodes.get(e.to);
  for (const u of e.uses ?? []) {
    if (!to?.interfaces?.some((i) => i.id === u)) problems.push(`依赖 ${e.id} 引用了 ${e.to} 上不存在的接口 ${u}`);
  }
  const expect = { depends: ["module"], accesses: ["module"], informs: ["spike"] }[e.kind];
  if (!expect) problems.push(`依赖 ${e.id} 的关系类型 ${e.kind} 未知`);
  else if (!expect.includes(nodes.get(e.from)?.kind)) problems.push(`依赖 ${e.id}：${e.kind} 不能从 ${nodes.get(e.from)?.kind} 发出`);
  if (e.kind === "accesses" && nodes.get(e.to)?.kind !== "data") problems.push(`依赖 ${e.id}：accesses 只能指向数据节点`);
  if (e.kind !== "depends") continue;
  for (const r of system.rules ?? []) {
    if (r.forbid && any(r.forbid.from, e.from) && any(r.forbid.to, e.to)) problems.push(`依赖 ${e.id} 违反规则 ${r.id}`);
    if (r.only && any(r.only.to, e.to) && !any(r.only.from, e.from)) problems.push(`依赖 ${e.id} 违反规则 ${r.id}`);
  }
}
for (const n of nodes.values()) {
  if (n.kind === "data" && !nodes.has(n.owner)) problems.push(`数据节点 ${n.id} 的属主 ${n.owner} 不存在`);
}
for (const m of milestones) for (const t of Object.keys(m.targets ?? {})) if (!nodes.has(t)) problems.push(`里程碑 ${m.id} 引用了不存在的节点 ${t}`);

// ---- mermaid ----
const label = (n) => `${n.name}${n.kind === "module" ? ` · ${n.maturity}` : ""}`;
const mid = (id) => id.replaceAll("-", "_");
const shape = (n) =>
  ({
    module: `${mid(n.id)}["${label(n)}"]`,
    data: `${mid(n.id)}[("${label(n)}")]`,
    external: `${mid(n.id)}{{"${label(n)}"}}`,
    spike: `${mid(n.id)}(["${n.status === "concluded" ? "✔" : "🔬"} ${label(n)}"])`,
  })[n.kind];

const lines = ["flowchart BT"];
const layers = system.axes?.layer?.values ?? [];
for (const layer of layers) {
  lines.push(`  subgraph L_${layer}["layer: ${layer}"]`);
  for (const n of nodes.values()) if (n.axes?.layer === layer) lines.push(`    ${shape(n)}`);
  lines.push("  end");
}
for (const n of nodes.values()) if (!n.axes?.layer) lines.push(`  ${shape(n)}`);
for (const e of edges) {
  const tag = e.kind === "depends" ? (e.via === "call" ? "" : e.via) : e.kind === "accesses" ? e.mode : "informs";
  const arrow = e.kind === "informs" || e.via === "implements" || e.via === "event" ? "-.->" : e.kind === "accesses" ? "==>" : "-->";
  lines.push(`  ${mid(e.from)} ${arrow}${tag ? `|${tag}|` : ""} ${mid(e.to)}`);
}
lines.push(
  "  classDef draft fill:#fff6d5,stroke:#c9a400,color:#1f1f1f",
  "  classDef locked fill:#dbe9ff,stroke:#2f6fd6,color:#1f1f1f",
  "  classDef verified fill:#dcf5e3,stroke:#2e9d55,color:#1f1f1f",
  "  classDef stale fill:#ffe3c2,stroke:#d97a00,color:#1f1f1f",
  "  classDef data fill:#eef,stroke:#669,color:#1f1f1f",
  "  classDef external fill:#f2f2f2,stroke:#888,color:#1f1f1f",
  "  classDef spike fill:#f3e8ff,stroke:#8a4fd6,color:#1f1f1f,stroke-dasharray:4 3",
);
for (const n of nodes.values()) lines.push(`  class ${mid(n.id)} ${n.kind === "module" ? n.maturity : n.kind}`);

const mermaid = lines.join("\n");
const report = problems.length ? problems.map((p) => `- ❌ ${p}`).join("\n") : "- ✅ 未发现问题";
const md = `\`\`\`mermaid\n${mermaid}\n\`\`\`\n\n**一致性检查**\n\n${report}\n`;
if (out) writeFileSync(out, md);
else console.log(md);
console.error(`nodes=${nodes.size} edges=${edges.length} problems=${problems.length}`);
process.exitCode = problems.length ? 1 : 0;
