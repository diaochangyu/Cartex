// Canonical SessionStart 策略：定位目标仓库 .cartex/，产出宿主无关的紧凑架构上下文或无图冷启动引导提示。
import type { CanonicalHookDecision, CanonicalHookInput } from "../spi.ts";
import {
  countMisalignedEdges,
  findCartexDir,
  loadCartexSnapshot,
  recordActiveWorkspace,
  resolveUninitializedWorkspace,
} from "./cartex-state.ts";

export function resolveWorkspaceRoot(input: { workspacePaths?: string[]; cwd?: string }): string | undefined {
  const candidates: string[] = [];
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === "string" && p.trim().length > 0) candidates.push(p.trim());
    }
  }
  if (typeof input.cwd === "string" && input.cwd.trim().length > 0) {
    candidates.push(input.cwd.trim());
  }
  for (const c of candidates) {
    if (findCartexDir(c)) return c;
  }
  return candidates[0];
}

export function evaluateSessionStart(input: CanonicalHookInput): CanonicalHookDecision {
  const workspaceRoot = resolveWorkspaceRoot(input);
  const loc = findCartexDir(workspaceRoot);

  if (!loc) {
    const uninit = resolveUninitializedWorkspace(workspaceRoot);
    if (uninit) {
      recordActiveWorkspace(uninit, {
        allowGlobalCache: input.allowWorkspacePointer,
        allowOverwriteInitialized: false,
      });
    }
    const repoArg = uninit ? `, repoRoot: ${JSON.stringify(uninit.repoRoot)}` : "";
    return {
      action: "allow",
      modelContext: `Cartex：当前工作区未检测到 .cartex/ 架构地图。如需冷启动建立架构意图图草稿，请在对话中调用 \`cartex_infer(action: "prepare"${repoArg})\` 提取确定性骨架，完成语义精化后调用 \`cartex_infer(action: "apply"${repoArg}, refinement: ...)\` 落盘，再调用 \`cartex_canvas\` 打开画布审阅。`,
    };
  }

  recordActiveWorkspace(loc, { allowGlobalCache: input.allowWorkspacePointer });
  const snapshot = loadCartexSnapshot(loc.cartexDir);
  const modules = [...snapshot.nodes.values()].filter((n) => n.kind === "module");
  const lockedCount = modules.filter((m) => m.maturity === "locked").length;
  const verifiedCount = modules.filter((m) => m.maturity === "verified").length;
  const staleCount = modules.filter((m) => m.maturity === "stale").length;
  const draftCount = modules.filter((m) => m.maturity === "draft").length;

  const pendingProposals = snapshot.proposals.filter((p) => p.status === "pending").length;
  const appliedProposals = snapshot.proposals.filter((p) => p.status === "applied").length;
  const misalignedCount = countMisalignedEdges(snapshot);

  const lines: string[] = [
    `Cartex 架构地图已激活：${snapshot.systemName}`,
    `- 规模：${snapshot.nodes.size} 个节点（模块 ${modules.length}：verified ${verifiedCount} / locked ${lockedCount} / stale ${staleCount} / draft ${draftCount}），${snapshot.edges.length} 条依赖`,
    `- 治理：原则 ${snapshot.principlesCount} 条，规则 ${snapshot.rulesCount} 条；待审提议 ${pendingProposals} 条（draft 待审阅 ${appliedProposals} 条），未对齐依赖 ${misalignedCount} 条`,
    `- 工作流提醒：修改模块前先调用 cartex_slice 获取上下文切片；变更架构边界必须通过 cartex_propose（禁止直接编辑 .cartex/）；完成后运行 cartex_verify 验真。`,
  ];

  return {
    action: "allow",
    modelContext: lines.join("\n"),
  };
}
