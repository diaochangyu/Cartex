// cartex 命令行入口：validate / slice / impact / render。
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CartexError,
  IntentStore,
  ROLE_LABEL,
  edgeAlignment,
  formatIssue,
  isUsingEdge,
  impact,
  renderSliceMarkdown,
  slice,
  validateDir,
  type ImpactEntry,
  type ImpactResult,
} from "@cartex/core";
import { renderGraphMarkdown } from "./render.ts";

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  cwd: string;
}

const defaultIO: CliIO = {
  out: (t) => process.stdout.write(t.endsWith("\n") ? t : `${t}\n`),
  err: (t) => process.stderr.write(t.endsWith("\n") ? t : `${t}\n`),
  cwd: process.cwd(),
};

export const USAGE = `用法：
  cartex validate [dir]                     校验意图图（默认：向上查找最近的 .cartex/）
  cartex slice <id> [--json] [--dir d]      输出节点的上下文切片
  cartex impact <id>[#interface] [--json] [--dir d]
                                            输出修改节点或接口的影响范围
  cartex render [--out file] [--dir d]      渲染 mermaid 视图与一致性检查结果
  cartex align --missing [--dir d]          为还没有契约指纹的依赖建立基线（不改动已有记录）
  cartex align <edge>... [--confirm-no-impact] [--dir d]
                                            按提供方当前契约重新对齐依赖；使用方已锁定时
                                            需由人加 --confirm-no-impact（ADR-0013）`;

/** 从 cwd 向上查找 `.cartex/`；找不到时返回 cwd/.cartex。 */
export function findCartexDir(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const candidate = join(dir, ".cartex");
    if (existsSync(join(candidate, "system.yaml"))) return candidate;
    if (dirname(dir) === dir) return join(resolve(cwd), ".cartex");
  }
}

const EFFECT_LABEL = { stale: "将变为 stale", misaligned: "draft，将被标为未对齐", none: "不处理" } as const;

function entryLine(e: ImpactEntry, direct: boolean): string {
  const roles = e.roles.map((r) => ROLE_LABEL[r]).join("、");
  const uses = direct && e.uses.length ? `，用到 ${e.uses.join("、")}` : "";
  const hop = direct ? `${EFFECT_LABEL[e.effect]}，` : `第 ${e.distance} 跳，`;
  return `- ${e.node}（${hop}${roles}，经 ${e.via.join("、")}${uses}）`;
}

export function formatImpact(r: ImpactResult): string {
  const target = r.target.interface ? `${r.target.node}#${r.target.interface}` : r.target.node;
  const lines = [
    `修改 ${target} 的影响范围`,
    "",
    "直接使用方（依赖方、访问方、实现方；已锁定者将变为 stale，draft 将被标为未对齐）：",
  ];
  lines.push(...(r.direct.length ? r.direct.map((e) => entryLine(e, true)) : ["- （无）"]));
  lines.push("", "可能受影响（更远的使用方，只提示，不改变状态）：");
  lines.push(...(r.mayBeAffected.length ? r.mayBeAffected.map((e) => entryLine(e, false)) : ["- （无）"]));
  return lines.join("\n");
}

/** 运行一条命令，返回退出码。 */
export async function run(argv: readonly string[], io: CliIO = defaultIO): Promise<number> {
  const [command, ...rest] = argv;
  let parsed;
  try {
    parsed = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        dir: { type: "string" },
        out: { type: "string" },
        missing: { type: "boolean", default: false },
        "confirm-no-impact": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    io.err(`${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const dirOf = (explicit: string | undefined) => (explicit ? resolve(io.cwd, explicit) : findCartexDir(io.cwd));

  if (!command || command === "help" || command === "--help" || command === "-h" || values.help) {
    io.out(USAGE);
    return command ? 0 : 2;
  }

  try {
    switch (command) {
      case "validate": {
        const dir = dirOf(positionals[0] ?? values.dir);
        const r = validateDir(dir);
        for (const i of r.issues) io.out(formatIssue(i));
        const errors = r.issues.filter((i) => i.severity === "error").length;
        const warnings = r.issues.length - errors;
        io.out(`${r.ok ? "✅" : "❌"} ${dir}：节点 ${r.graph.nodes.size}，依赖 ${r.graph.edges.size}，错误 ${errors}，警告 ${warnings}`);
        return r.ok ? 0 : 1;
      }
      case "slice":
      case "impact": {
        const id = positionals[0];
        if (!id) {
          io.err(`缺少节点 ID\n\n${USAGE}`);
          return 2;
        }
        const r = validateDir(dirOf(values.dir));
        if (!r.ok) io.err(`⚠️ 意图图存在 ${r.issues.filter((i) => i.severity === "error").length} 个错误，结果可能不完整；运行 cartex validate 查看`);
        if (command === "slice") {
          const s = slice(r.graph, id);
          io.out(values.json ? JSON.stringify(s, null, 2) : renderSliceMarkdown(s));
        } else {
          const result = impact(r.graph, id);
          io.out(values.json ? JSON.stringify(result, null, 2) : formatImpact(result));
        }
        return 0;
      }
      case "render": {
        const r = validateDir(dirOf(values.dir));
        const md = renderGraphMarkdown(r.graph, r.issues);
        if (values.out) {
          writeFileSync(resolve(io.cwd, values.out), md);
          io.err(`已写入 ${values.out}`);
        } else io.out(md);
        io.err(`nodes=${r.graph.nodes.size} edges=${r.graph.edges.size} problems=${r.issues.length}`);
        return r.ok ? 0 : 1;
      }
      case "align": {
        const dir = dirOf(values.dir);
        const store = new IntentStore(dir);
        if (values.missing) {
          if (positionals.length) {
            io.err(`--missing 不能与依赖 ID 同时使用\n\n${USAGE}`);
            return 2;
          }
          const changed = store.align("all-edges", "missing");
          for (const id of changed) io.out(`已建立基线：${id}`);
          io.out(`✅ 为 ${changed.length} 条依赖建立了契约指纹基线`);
          return 0;
        }
        if (!positionals.length) {
          io.err(`缺少依赖 ID，或使用 --missing\n\n${USAGE}`);
          return 2;
        }
        const { graph } = store.read();
        for (const id of positionals) {
          const edge = graph.edges.get(id);
          if (!edge || !isUsingEdge(edge)) throw new CartexError("not-found", `依赖 ${id} 不存在，或不是 depends / accesses`);
          const a = edgeAlignment(graph, edge);
          const consumer = graph.nodes.get(edge.from);
          const m = consumer?.kind === "module" ? consumer.maturity : undefined;
          if (a.status === "misaligned" && (m === "locked" || m === "verified" || m === "stale") && !values["confirm-no-impact"]) {
            io.err(
              `❌ ${id} 的使用方 ${edge.from} 是 ${m}：对它重新对齐等同于人确认"无影响"（Q12 (b)）或探针验证通过。` +
                `如果你是人并已确认，请加 --confirm-no-impact；成熟度的恢复仍需另行由人执行。`,
            );
            return 1;
          }
        }
        const changed = store.align(positionals, "all");
        for (const id of positionals) io.out(changed.includes(id) ? `已重新对齐：${id}` : `无需改动：${id}`);
        return 0;
      }
      default:
        io.err(`未知命令 ${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof CartexError) {
      io.err(`❌ ${e.message}`);
      return 1;
    }
    throw e;
  }
}
