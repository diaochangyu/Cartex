// cartex 命令行入口：validate / slice / impact / render / align / scan / verify / infer / eval。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { emitEvalTasks, renderEvalMarkdown, runEval, scoreEvalTasks } from "@cartex/eval";
import { applyInferRefinement, inferRepo, prepareInferTask } from "@cartex/infer";
import {
  CartexRuntime,
  checkForUpdates,
  detectInstallEnvironment,
  openBrowserUrl,
  performSafeUpgrade,
  scanHubWorkspaces,
  startHttpMcpServer,
  startStdioMcpServer,
  startWebCanvasServer,
} from "@cartex/mcp";
import { scan, verify, writeCoverageSnapshot, writeRealitySnapshot } from "@cartex/probes";
import {
  CARTEX_VERSION,
  CartexError,
  IntentStore,
  detectRenames,
  reconcile,
  type AppToolsMode,
  type CoverageMatrix,
  type Diff,
  type Issue,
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
import { baseNodeFiles, currentNodeFiles } from "./git.ts";
import { renderGraphMarkdown } from "./render.ts";
import { runSetup, type SetupTarget } from "./setup.ts";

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
  cartex validate [dir] [--base ref]        校验意图图（默认：向上查找最近的 .cartex/）；
                                            --base 与 Git 基线对比，发现节点文件被改名
  cartex slice <id> [--json] [--dir d]      输出节点的上下文切片
  cartex impact <id>[#interface] [--json] [--dir d]
                                            输出修改节点或接口的影响范围
  cartex render [--out file] [--dir d]      渲染 mermaid 视图与一致性检查结果
  cartex align --missing [--dir d]          为还没有契约指纹的依赖建立基线（不改动已有记录）
  cartex align <edge>... [--confirm-no-impact] [--dir d]
                                            按提供方当前契约重新对齐依赖；使用方已锁定时
                                            需由人加 --confirm-no-impact（ADR-0013）
  cartex scan [--json] [--dir d]            扫描代码得到现实图并与意图图对账；有违规时退出码非零
  cartex verify [node] [--json] [--dir d]   运行 verify_cmd，输出验收覆盖矩阵
  cartex infer <repo> [--out dir] [--emit-task file | --apply file] [--json]
                                            反向生成 .cartex/ 草稿，或导出/应用宿主 Agent 精化任务包
  cartex eval <repo> [--cartex dir] [--emit-tasks dir | --score dir] [--commits n] [--json]
                                            运行三层自动评测，或导出独立盲测任务包/判分汇总
  cartex serve [--port 0] [--hub dir1,dir2] [--public-origin https://...] [--token s] [--no-open] [--dir d]
                                            启动本地 Web 交互画布（--hub 单进程切换多项目；--public-origin 适配 Nginx 443 反代）
  cartex mcp [--transport stdio|http] [--port 3847] [--token s] [--app-tools auto|enabled|disabled] [--dir d]
                                            启动 Cartex MCP Server（默认 stdio；http 供 ChatGPT 桌面版接入）
  cartex setup [--project | --global] [--target claude|cursor|codex|vscode|orca|chatgpt|all] [--dry-run] [--dir d]
                                            幂等生成项目级或用户级全局（--global，一次覆盖本机全部项目）多终端配置
  cartex upgrade [--check] [--version vX.Y.Z] [--tarball file] [--force] [--systemd-unit u] [--json]
                                            自动体检部署形态、检查更新或安全升级全局安装（支持离线 --tarball 与显式重启 systemd 单元）
  cartex --version | -v [--json]            输出当前 Cartex 版本号与本机安装环境信息`;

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

const SEVERITY_ICON = { violation: "❌", hint: "💡", info: "·" } as const;

export function formatScan(
  diffs: readonly Diff[],
  r: { counts: Record<"info" | "hint" | "violation", number>; coverage: { totalFiles: number; unownedFiles: number; ownedRatio: number }; observability: { observable: number; unobservable: number; observableRatio: number } },
  conflicts: readonly { file: string; claimants: string[] }[],
): string {
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const lines = [
    `对账结果：违规 ${r.counts.violation}，提示 ${r.counts.hint}，信息 ${r.counts.info}`,
    `认领覆盖率：${pct(r.coverage.ownedRatio)}（${r.coverage.totalFiles - r.coverage.unownedFiles}/${r.coverage.totalFiles} 个源码文件）`,
    `可观测比例：${pct(r.observability.observableRatio)}（${r.observability.observable}/${r.observability.observable + r.observability.unobservable} 条意图依赖）`,
  ];
  if (conflicts.length) {
    lines.push("", "认领冲突（一个文件只能属于一个节点）：");
    for (const c of conflicts) lines.push(`- ❌ ${c.file}：${c.claimants.join("、")}`);
  }
  for (const sev of ["violation", "hint", "info"] as const) {
    const group = diffs.filter((d) => d.severity === sev);
    if (!group.length) continue;
    lines.push("", { violation: "违规：", hint: "提示：", info: "信息：" }[sev]);
    for (const d of group) {
      const where = d.evidence?.[0] ? `（${d.evidence[0].file}${d.evidence[0].line ? `:${d.evidence[0].line}` : ""}）` : "";
      lines.push(`- ${SEVERITY_ICON[sev]} ${d.message}${where}${d.blocksVerified ? " [不能变绿]" : ""}`);
    }
  }
  return lines.join("\n");
}

const COVERAGE_LABEL = { covered: "✅ 已覆盖", failing: "❌ 测试未通过", uncovered: "⚠️ 无对应测试" } as const;

export function formatCoverage(m: CoverageMatrix): string {
  const lines = [`${m.node}：${m.complete ? "✅ 全部条款已覆盖" : "❌ 未全部覆盖"}（测试 ${m.tests.length} 个，命令退出码 ${m.exitCode}）`];
  if (!m.criteria.length) lines.push("- （没有验收条款）");
  for (const c of m.criteria) {
    const passed = c.tests.filter((t) => t.status === "passed").length;
    lines.push(`- ${c.criterion} ${c.confirmed ? "" : "[待人确认] "}${COVERAGE_LABEL[c.status]}（通过 ${passed}/${c.tests.length}）`);
  }
  for (const u of m.unknownTags) lines.push(`- ⚠️ 测试 "${u.test}" 引用了不存在的条款 ${u.criterion}`);
  return lines.join("\n");
}

/** 运行一条命令，返回退出码。 */
export async function run(argv: readonly string[], io: CliIO = defaultIO): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "--version" || command === "-v" || command === "version") {
    const wantsJson = rest.includes("--json");
    if (wantsJson) {
      io.out(JSON.stringify({ version: CARTEX_VERSION, environment: detectInstallEnvironment() }, null, 2));
    } else {
      io.out(`cartex v${CARTEX_VERSION}`);
    }
    return 0;
  }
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
        base: { type: "string" },
        "emit-task": { type: "string" },
        apply: { type: "string" },
        cartex: { type: "string" },
        "emit-tasks": { type: "string" },
        score: { type: "string" },
        commits: { type: "string" },
        port: { type: "string" },
        hub: { type: "string" },
        "public-origin": { type: "string" },
        transport: { type: "string" },
        token: { type: "string" },
        "allow-unauthenticated": { type: "boolean", default: false },
        "app-tools": { type: "string" },
        "no-open": { type: "boolean", default: false },
        "open-browser": { type: "boolean", default: false },
        "exit-on-stdin-eof": { type: "boolean", default: false },
        "canvas-html": { type: "string" },
        project: { type: "boolean", default: false },
        global: { type: "boolean", default: false },
        target: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        check: { type: "boolean", default: false },
        version: { type: "string" },
        tarball: { type: "string" },
        force: { type: "boolean", default: false },
        "systemd-unit": { type: "string" },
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
        if (values.base) {
          for (const s of detectRenames(baseNodeFiles(dir, values.base), currentNodeFiles(dir))) {
            const issue: Issue = {
              code: "immutable-id",
              severity: "error",
              message: `节点 ${s.from} 似乎被改名为 ${s.to}（与 ${values.base} 相比，内容相似度 ${s.similarity.toFixed(2)}）：ID 创建后不可修改（ADR-0002）；请恢复文件名 nodes/${s.from}.yaml，只修改 name 字段`,
              file: `nodes/${s.to}.yaml`,
              entity: s.to,
            };
            r.issues.push(issue);
            r.ok = false;
          }
        }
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
      case "scan": {
        const dir = dirOf(values.dir);
        const repoRoot = dirname(dir);
        const v = validateDir(dir);
        if (!v.ok) io.err(`⚠️ 意图图存在错误，对账结果可能不完整；运行 cartex validate 查看`);
        const reality = scan(repoRoot, v.graph);
        writeRealitySnapshot(dir, reality);
        const result = reconcile(v.graph, reality);
        const conflicts = reality.claimConflicts ?? [];
        if (values.json) io.out(JSON.stringify({ reality, reconcile: result }, null, 2));
        else io.out(formatScan(result.diffs, result, conflicts));
        return result.counts.violation > 0 || conflicts.length > 0 ? 1 : 0;
      }
      case "verify": {
        const dir = dirOf(values.dir);
        const repoRoot = dirname(dir);
        const { graph } = validateDir(dir);
        const targets = positionals.length
          ? positionals
          : [...graph.nodes.values()]
              .filter((n) => n.kind === "module" && n.maturity !== "deprecated" && n.verify_cmd)
              .map((n) => n.id);
        if (!targets.length) {
          io.err("没有声明 verify_cmd 的模块");
          return 1;
        }
        const matrices = targets.map((id) => {
          const m = verify(repoRoot, graph, id);
          writeCoverageSnapshot(dir, m);
          return m;
        });
        io.out(values.json ? JSON.stringify(matrices, null, 2) : matrices.map(formatCoverage).join("\n\n"));
        return matrices.every((m) => m.complete) ? 0 : 1;
      }
      case "infer": {
        const repoArg = positionals[0];
        if (!repoArg) {
          io.err(`缺少目标仓库路径\n\n${USAGE}`);
          return 2;
        }
        const repoRoot = resolve(io.cwd, repoArg);
        if (values["emit-task"] && values.apply) {
          io.err(`--emit-task 与 --apply 不能同时使用\n\n${USAGE}`);
          return 2;
        }
        if (values["emit-task"]) {
          const task = prepareInferTask(repoRoot);
          const outFile = resolve(io.cwd, values["emit-task"]);
          mkdirSync(dirname(outFile), { recursive: true });
          writeFileSync(outFile, `${JSON.stringify(task, null, 2)}\n`);
          if (values.json) io.out(JSON.stringify({ taskFile: outFile, unitCount: task.units.length, docCount: task.docs.length }, null, 2));
          else io.out(`✅ 已导出反向生成骨架任务包：${outFile}（候选单元 ${task.units.length} 个，文档 ${task.docs.length} 份）`);
          return 0;
        }
        const outOpt = values.out ? { outDir: resolve(io.cwd, values.out) } : {};
        const res = values.apply
          ? applyInferRefinement(repoRoot, JSON.parse(readFileSync(resolve(io.cwd, values.apply), "utf8")), {
              ...outOpt,
              mode: "refined",
            })
          : await inferRepo(repoRoot, outOpt);
        if (values.json) {
          io.out(JSON.stringify(res, null, 2));
        } else {
          io.out(
            `✅ 已生成 ${res.outDir}（模式：${res.mode}，生成者：${res.generatorId}，模块 ${res.moduleCount}，外部节点 ${res.externalCount}，依赖 ${res.edgeCount}）`,
          );
          if (res.droppedDocLinks.length) io.out(`· 已过滤 ${res.droppedDocLinks.length} 条无效文档链接/锚点`);
          if (res.demotedRules.length) io.out(`· 已将 ${res.demotedRules.length} 条与现有代码冲突的候选规则转为 open 批注`);
        }
        return 0;
      }
      case "eval": {
        const repoArg = positionals[0];
        if (!repoArg) {
          io.err(`缺少目标仓库路径\n\n${USAGE}`);
          return 2;
        }
        if (values["emit-tasks"] && values.score) {
          io.err(`--emit-tasks 与 --score 不能同时使用\n\n${USAGE}`);
          return 2;
        }
        const repoRoot = resolve(io.cwd, repoArg);
        const cartexOpt = values.cartex ? { cartexDir: resolve(io.cwd, values.cartex) } : {};
        const commitLimit = values.commits ? Number.parseInt(values.commits, 10) : 10;
        if (!Number.isFinite(commitLimit) || commitLimit < 1) {
          io.err(`--commits 必须是正整数\n\n${USAGE}`);
          return 2;
        }
        if (values["emit-tasks"]) {
          const tasksDir = resolve(io.cwd, values["emit-tasks"]);
          const emitted = emitEvalTasks(repoRoot, { ...cartexOpt, tasksDir, commitLimit });
          if (values.json) {
            io.out(JSON.stringify(emitted, null, 2));
          } else {
            io.out(renderEvalMarkdown(emitted.report));
            io.out(`✅ 已导出盲测任务包：\n- L2 官方文档盲评：${emitted.l2TaskPath}\n- L3 历史变更盲测预测：${emitted.l3TaskPath}`);
          }
          return emitted.report.l1.passed ? 0 : 1;
        }
        const report = values.score
          ? scoreEvalTasks(repoRoot, { ...cartexOpt, tasksDir: resolve(io.cwd, values.score), commitLimit })
          : await runEval(repoRoot, { ...cartexOpt, commitLimit });
        io.out(values.json ? JSON.stringify(report, null, 2) : renderEvalMarkdown(report));
        return report.l1.passed ? 0 : 1;
      }
      case "serve": {
        const hubRaw = values.hub ?? process.env.CARTEX_HUB_DIRS;
        const hubRoots = hubRaw
          ? hubRaw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => resolve(io.cwd, s))
          : [];
        const discovered = hubRoots.length > 0 ? scanHubWorkspaces(hubRoots) : [];
        const explicitTarget = positionals[0] ?? values.dir;
        const dir = explicitTarget
          ? dirOf(explicitTarget)
          : discovered.length > 0
            ? discovered[0]!.cartexDir
            : dirOf(undefined);
        const port = values.port !== undefined ? Number.parseInt(values.port, 10) : 0;
        if (!Number.isFinite(port) || port < 0 || port > 65535) {
          io.err(`--port 必须是 0~65535 的整数`);
          return 2;
        }
        const publicOrigin = values["public-origin"] ?? process.env.CARTEX_PUBLIC_ORIGIN;
        const token = values.token ?? process.env.CARTEX_WEB_TOKEN;
        const canvasHtmlPath = values["canvas-html"] ?? process.env.CARTEX_CANVAS_HTML;
        const runtime = new CartexRuntime(dir, undefined, canvasHtmlPath);
        if (hubRoots.length > 0) {
          runtime.setHubRoots(hubRoots);
        }
        const handle = await startWebCanvasServer(runtime, {
          port,
          ...(publicOrigin !== undefined ? { publicOrigin } : {}),
          ...(token !== undefined ? { token } : {}),
        });
        if (values.json) {
          io.out(
            JSON.stringify({
              ready: true,
              port: handle.port,
              host: handle.host,
              baseUrl: handle.baseUrl,
              writeToken: handle.writeToken,
              readToken: handle.readToken,
              writeUrl: handle.writeUrl,
              readUrl: handle.readUrl,
              hubCount: discovered.length,
            }),
          );
        } else {
          io.out(`Cartex Web 画布已启动（监听 127.0.0.1:${handle.port}${hubRoots.length > 0 ? `，Hub 已发现 ${discovered.length} 个项目` : ""}）：`);
          io.out(`  人权治理链接：${handle.writeUrl}`);
          io.out(`  只读预览链接：${handle.readUrl}`);
          io.out(`按 Ctrl+C 停止服务。`);
        }
        if (!values["no-open"] && !values.json && !publicOrigin && process.env.CARTEX_NO_OPEN !== "1") {
          openBrowserUrl(handle.writeUrl);
        }
        await new Promise<void>((resolveStop) => {
          let stopped = false;
          const shutdown = () => {
            if (stopped) return;
            stopped = true;
            process.removeListener("SIGINT", shutdown);
            process.removeListener("SIGTERM", shutdown);
            if (values["exit-on-stdin-eof"]) {
              process.stdin.removeListener("end", shutdown);
              process.stdin.removeListener("close", shutdown);
            }
            void handle.close().finally(resolveStop);
          };
          process.on("SIGINT", shutdown);
          process.on("SIGTERM", shutdown);
          if (values["exit-on-stdin-eof"]) {
            process.stdin.resume();
            process.stdin.on("end", shutdown);
            process.stdin.on("close", shutdown);
          }
        });
        return 0;
      }
      case "mcp": {
        const explicitDir = positionals[0] ?? values.dir ?? process.env.CARTEX_DIR;
        const dir = explicitDir ? resolve(io.cwd, explicitDir) : findCartexDir(io.cwd);
        const transport = (values.transport ?? process.env.CARTEX_MCP_TRANSPORT ?? "stdio").toLowerCase();
        if (transport === "http") {
          const port = values.port !== undefined ? Number.parseInt(values.port, 10) : 3847;
          if (!Number.isFinite(port) || port < 0 || port > 65535) {
            io.err(`--port 必须是 0~65535 的整数`);
            return 2;
          }
          const token = values.token ?? process.env.CARTEX_HTTP_TOKEN;
          const handle = await startHttpMcpServer({
            cartexDir: dir,
            port,
            ...(token !== undefined ? { token } : {}),
            allowUnauthenticated: Boolean(values["allow-unauthenticated"]),
          });
          io.err(`Cartex Streamable HTTP MCP Server listening on ${handle.endpointUrl}`);
          if (handle.authToken) {
            io.err(`Authorization: Bearer ${handle.authToken}`);
          } else {
            io.err("WARNING: Running without Bearer token (--allow-unauthenticated). Do NOT expose via public tunnel!");
          }
          io.err("Human governance canvas (local-only, isolated port): run `cartex serve`");
          await new Promise<void>((resolveStop) => {
            const onSignal = () => {
              process.removeListener("SIGINT", onSignal);
              process.removeListener("SIGTERM", onSignal);
              void handle.close().finally(resolveStop);
            };
            process.on("SIGINT", onSignal);
            process.on("SIGTERM", onSignal);
          });
          return 0;
        }
        const rawMode = values["app-tools"] ?? process.env.CARTEX_APP_TOOLS;
        const appToolsMode: AppToolsMode =
          rawMode === "enabled" || rawMode === "disabled" || rawMode === "auto" ? rawMode : "auto";
        const canvasHtmlPath = values["canvas-html"] ?? process.env.CARTEX_CANVAS_HTML;
        const instance = await startStdioMcpServer({
          cartexDir: dir,
          allowDynamicRoots: explicitDir === undefined,
          appToolsMode,
          openBrowserOnCanvas: Boolean(values["open-browser"]),
          ...(canvasHtmlPath !== undefined ? { canvasHtmlPath } : {}),
        });
        await new Promise<void>((resolveStop) => {
          const onSignal = () => {
            process.removeListener("SIGINT", onSignal);
            process.removeListener("SIGTERM", onSignal);
            void instance.close().finally(resolveStop);
          };
          process.on("SIGINT", onSignal);
          process.on("SIGTERM", onSignal);
        });
        return 0;
      }
      case "setup": {
        const VALID_TARGETS = new Set<SetupTarget>([
          "project",
          "claude",
          "cursor",
          "codex",
          "vscode",
          "orca",
          "chatgpt",
          "all",
        ]);
        const targetRaw = values.target ?? (values.project ? "project" : "project");
        if (!VALID_TARGETS.has(targetRaw as SetupTarget)) {
          io.err(`不支持的 --target：${targetRaw}（可选：project, claude, cursor, codex, vscode, orca, chatgpt, all）`);
          return 2;
        }
        const repoRoot = values.dir ? resolve(io.cwd, values.dir) : io.cwd;
        const scope: "project" | "global" = values.global ? "global" : "project";
        const res = runSetup(repoRoot, targetRaw as SetupTarget, { dryRun: Boolean(values["dry-run"]), scope });
        if (values.json) {
          io.out(JSON.stringify(res, null, 2));
        } else {
          io.out(
            `${res.dryRun ? "[dry-run] " : ""}Cartex 多终端配置（scope: ${scope}，target: ${res.target}，目录: ${res.repoRoot}）：`,
          );
          if (res.files.length === 0) {
            io.out("  （无文件写入）");
          } else {
            for (const f of res.files) {
              const tag = f.action === "create" ? "新增" : f.action === "update" ? "更新" : "未变更";
              io.out(`  - [${tag}] ${f.relPath}`);
            }
          }
          for (const note of res.notes) {
            io.out("");
            io.out(note);
          }
        }
        return 0;
      }
      case "upgrade": {
        if (values.check) {
          const info = await checkForUpdates({ force: true });
          if (values.json) {
            io.out(JSON.stringify(info, null, 2));
          } else if (info.disabled) {
            io.out(`已通过 CARTEX_NO_UPDATE_CHECK 禁用版本检测（当前 v${info.currentVersion}，形态：${info.environment.mode}）。`);
          } else if (info.offline) {
            io.out(`⚠️ 无法连接 GitHub Releases（当前 v${info.currentVersion}，形态：${info.environment.mode}）。可配置 HTTPS_PROXY / CARTEX_GITHUB_MIRROR 或使用 --tarball 离线升级。`);
          } else if (info.updateAvailable && info.latestVersion) {
            io.out(`发现新版本：v${info.currentVersion} → v${info.latestVersion}`);
            if (info.releaseUrl) io.out(`发布说明：${info.releaseUrl}`);
            io.out(
              `本机形态：${info.environment.mode}${info.environment.npmPrefix ? ` (${info.environment.npmPrefix})` : ""}${info.environment.canAutoUpgrade ? " · 可直接运行 `cartex upgrade`" : ""}`,
            );
            if (!info.environment.canAutoUpgrade && info.environment.manualCommand) {
              io.out(`建议命令：${info.environment.manualCommand}`);
            }
          } else {
            io.out(`✅ 当前已是最新版本 v${info.currentVersion}（形态：${info.environment.mode}）。`);
          }
          return 0;
        }
        const res = await performSafeUpgrade({
          ...(values.version !== undefined ? { targetVersion: values.version } : {}),
          ...(values.tarball !== undefined ? { tarballPath: resolve(io.cwd, values.tarball) } : {}),
          ...(values["systemd-unit"] !== undefined ? { systemdUnitOverride: values["systemd-unit"] } : {}),
          force: Boolean(values.force),
          allowRestart: Boolean(values["systemd-unit"]),
        });
        if (values.json) {
          io.out(JSON.stringify(res, null, 2));
        } else {
          io.out(`${res.ok ? "✅" : "❌"} ${res.message}`);
          if (!res.ok && res.manualCommand) {
            io.out(`手动升级参考：${res.manualCommand}`);
          }
        }
        return res.ok ? 0 : 1;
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
