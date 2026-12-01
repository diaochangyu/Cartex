// cartex_infer 的目标仓库合法性校验、不可绕过治理硬门禁与 prepare/apply 执行逻辑。
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CartexError, IntentStore, readIntentGraph, type McpModelToolProtocol } from "@cartex/core";
import { applyInferRefinement, prepareInferTask } from "@cartex/infer";
import { scan, writeRealitySnapshot } from "@cartex/probes";
import type { CartexRuntime } from "./state.ts";

const PROJECT_MARKERS = [
  ".git",
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "pnpm-workspace.yaml",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "go.mod",
  "go.work",
  "Cargo.toml",
] as const;

function canonicalDir(dir: string): string {
  const abs = resolve(dir);
  if (!existsSync(abs)) return abs;
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** 强校验目标 repoRoot：必须为已存在的项目目录，拒绝 `/`、`$HOME` 以及不含项目标记的普通目录。 */
export function validateInferRepoRoot(rawRepoRoot: string | undefined, fallbackRepoRoot: string): string {
  const target = canonicalDir(rawRepoRoot && rawRepoRoot.trim() ? rawRepoRoot.trim() : fallbackRepoRoot);
  if (!existsSync(target) || !statSync(target).isDirectory()) {
    throw new CartexError("invalid-repo-root", `目标仓库目录不存在或不是目录：${target}`);
  }
  if (dirname(target) === target) {
    throw new CartexError("invalid-repo-root", `拒绝在文件系统根目录 ${target} 上运行 cartex_infer`);
  }
  const home = canonicalDir(homedir());
  if (target === home) {
    throw new CartexError("invalid-repo-root", `拒绝在用户主目录 ${target} 上运行 cartex_infer`);
  }
  const hasMarker = PROJECT_MARKERS.some((m) => existsSync(join(target, m)));
  if (!hasMarker) {
    throw new CartexError(
      "invalid-repo-root",
      `目录 ${target} 未包含任何项目根标记（${PROJECT_MARKERS.join(" / ")}），拒绝执行反向生成以防误扫非项目目录`,
    );
  }
  return target;
}

function hasNonEmptyDir(dir: string): boolean {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return false;
  try {
    return readdirSync(dir).filter((f) => !f.startsWith(".")).length > 0;
  } catch {
    return false;
  }
}

/**
 * 不可绕过的治理硬门禁：检测目标 `.cartex/` 是否包含任何受保护的成熟/人工资产。
 * 只要命中任意一项，即使 `force: true` 也一律硬拒绝覆盖，必须改走 `cartex_propose`。
 */
export function inspectProtectedCartex(cartexDir: string): { exists: boolean; protectedReasons: string[] } {
  const sysPath = join(cartexDir, "system.yaml");
  const hasSystem = existsSync(sysPath) && statSync(sysPath).isFile();
  const reasons: string[] = [];

  if (hasNonEmptyDir(join(cartexDir, "contracts"))) {
    reasons.push("存在契约文件目录 contracts/");
  }
  if (hasNonEmptyDir(join(cartexDir, "milestones"))) {
    reasons.push("存在里程碑定义目录 milestones/");
  }
  if (!hasSystem) {
    for (const sub of ["nodes", "edges", "notes"] as const) {
      if (hasNonEmptyDir(join(cartexDir, sub))) {
        reasons.push(`缺少 system.yaml 但 ${sub}/ 非空（Fail-closed 保护）`);
      }
    }
  }

  if (hasSystem) {
    const { graph, issues } = new IntentStore(cartexDir).read();
    const readErrors = issues.filter((i) => i.severity === "error");
    if (readErrors.length > 0) {
      reasons.push(`现有 .cartex/ 存在 ${readErrors.length} 处解析错误（Fail-closed 保护，请先人工修复）`);
    }

    const nonDraftModules = [...graph.nodes.values()]
      .filter((n): n is Extract<typeof n, { kind: "module" }> => n.kind === "module" && n.maturity !== "draft")
      .map((n) => `${n.id}(${n.maturity})`);
    if (nonDraftModules.length > 0) {
      reasons.push(`存在非 draft 模块：${nonDraftModules.slice(0, 6).join("、")}`);
    }

    const humanNodes = [...graph.nodes.values()].filter((n) => n.origin === "human").map((n) => n.id);
    if (humanNodes.length > 0) {
      reasons.push(`存在人工创建的节点（origin: human）：${humanNodes.slice(0, 6).join("、")}`);
    }

    const humanEdges = [...graph.edges.values()].filter((e) => e.origin === "human").map((e) => e.id);
    if (humanEdges.length > 0) {
      reasons.push(`存在人工创建的依赖（origin: human）：${humanEdges.slice(0, 6).join("、")}`);
    }

    const reviewedNodes = [...graph.nodes.values()].filter((n) => n.reviewed).map((n) => n.id);
    const reviewedEdges = [...graph.edges.values()].filter((e) => e.reviewed).map((e) => e.id);
    if (reviewedNodes.length > 0 || reviewedEdges.length > 0) {
      reasons.push(`存在人工已审阅实体（reviewed: true）：节点 ${reviewedNodes.length} 个、依赖 ${reviewedEdges.length} 条`);
    }

    const humanNotes = [...graph.notes.values()].filter((n) => n.author === "human").map((n) => n.id);
    if (humanNotes.length > 0) {
      reasons.push(`存在人工批注（author: human）：${humanNotes.slice(0, 6).join("、")}`);
    }

    if (graph.milestones.size > 0 && !reasons.some((r) => r.includes("milestones/"))) {
      reasons.push(`存在 ${graph.milestones.size} 个里程碑定义`);
    }
  }

  return { exists: hasSystem || reasons.length > 0, protectedReasons: reasons };
}

export function runInferTool(
  runtime: CartexRuntime,
  input: McpModelToolProtocol["cartex_infer"]["input"],
): McpModelToolProtocol["cartex_infer"]["output"] {
  const targetRoot = validateInferRepoRoot(input.repoRoot, runtime.repoRoot);
  const outDir = join(targetRoot, ".cartex");
  const protection = inspectProtectedCartex(outDir);

  if (input.action === "prepare") {
    const task = prepareInferTask(targetRoot);
    const hasProtectedCartex = protection.protectedReasons.length > 0;
    const message = hasProtectedCartex
      ? `警告：目标仓库 ${targetRoot} 已存在受保护的成熟意图图（${protection.protectedReasons.join("；")}）。请勿尝试用 cartex_infer(apply) 覆盖（即使 force: true 也会被硬拒绝），如需调整架构请改用 cartex_propose。`
      : protection.exists
        ? `目标仓库 ${targetRoot} 存在纯 inferred+draft 初稿，已产出确定性骨架（${task.units.length} 个候选单元、${task.candidateExternals.length} 个候选外部包）；如需重建初稿请在 apply 时显式传 force: true。`
        : task.units.length === 0
          ? `已为 ${targetRoot} 扫描完成：检测到 ${task.docs.length} 份核心文档、0 个 TS/JS/Python/Go/Rust 代码单元（纯文档/设计先行阶段或暂未内置探针的语言）。你可以直接依据文档规划概念模块（叶子模块传 unitIds: []），再调用 cartex_infer(action: "apply") 落盘设计期 draft 架构图。`
          : `已为 ${targetRoot} 产出确定性代码骨架（${task.units.length} 个候选单元、${task.unitEdges.length} 条单元间引用、${task.candidateExternals.length} 个候选外部包、${task.docs.length} 份核心文档）。请按 task.instructions 完成语义精化（可组织任意深度的纯容器 parent 与 shallowDirs），再调用 cartex_infer(action: "apply") 落盘。`;

    return {
      action: "prepare",
      repoRoot: targetRoot,
      hasProtectedCartex,
      ...(hasProtectedCartex ? { protectedReasons: protection.protectedReasons } : {}),
      task,
      message,
    };
  }

  // action === "apply"
  if (protection.protectedReasons.length > 0) {
    throw new CartexError(
      "protected-cartex",
      `拒绝覆盖受保护的意图图（不可绕过，force: true 无效）：${protection.protectedReasons.join("；")}。请改用 cartex_propose 提交增量架构提议。`,
    );
  }
  if (protection.exists && input.force !== true) {
    throw new CartexError(
      "already-initialized",
      `目标仓库 ${targetRoot} 已存在纯 inferred+draft 初稿；如确认要重新生成初稿，请显式传入 force: true。`,
    );
  }
  if (!input.refinement) {
    throw new CartexError("missing-refinement", `cartex_infer(action: "apply") 必须提供 refinement 参数`);
  }

  const { result, reality } = runtime.withScanLock(() => {
    const res = applyInferRefinement(targetRoot, input.refinement, { outDir, mode: "refined" });
    const { graph } = readIntentGraph(outDir);
    const real = scan(targetRoot, graph);
    writeRealitySnapshot(outDir, real);
    return { result: res, reality: real };
  });

  const retargeted = runtime.retarget(outDir, targetRoot);
  if (!retargeted) runtime.bumpVersion();

  const message = `已为 ${targetRoot} 完成冷启动建图与现实扫描：${result.moduleCount} 个模块、${result.externalCount} 个外部节点、${result.edgeCount} 条确定性依赖（源码 ${reality.totalFiles} 个，未归属 ${reality.unownedFiles.length} 个）。现在可调用 cartex_canvas 打开架构画布供用户审阅。`;
  return {
    action: "apply",
    repoRoot: targetRoot,
    result,
    reality: {
      totalFiles: reality.totalFiles,
      unownedFiles: reality.unownedFiles.length,
      dependencyCount: reality.dependencies.length,
    },
    message,
  };
}
