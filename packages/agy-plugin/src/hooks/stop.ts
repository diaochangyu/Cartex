// Stop Hook：严格首行检查 continuationActive === true 立即放行防死循环；
// 默认仅做温和收尾提醒（提示未验证的 locked/stale 模块或待审提议），不强制阻断停止。
import type { StopInput, StopOutput } from "../types.ts";
import { findCartexDir, loadCartexSnapshot } from "./cartex-state.ts";
import { resolveWorkspaceRoot } from "./session-start.ts";

const IMMEDIATE_ALLOW_REASONS = new Set<string>([
  "USER_CANCELED",
  "ERROR",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
]);

export function handleStop(input: StopInput): StopOutput {
  // 严格首行防死循环：若当前已处于 Stop hook 续跑轮次，立即放行
  if (input.continuationActive === true) {
    return { decision: "allow" };
  }

  if (input.terminationReason && IMMEDIATE_ALLOW_REASONS.has(input.terminationReason)) {
    return { decision: "allow" };
  }

  const workspaceRoot = resolveWorkspaceRoot(input);
  const loc = findCartexDir(workspaceRoot);
  if (!loc) {
    return { decision: "allow" };
  }

  const snapshot = loadCartexSnapshot(loc.cartexDir);
  const unverifiedLocked: string[] = [];
  const staleModules: string[] = [];
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== "module") continue;
    if (node.maturity === "locked") unverifiedLocked.push(node.id);
    else if (node.maturity === "stale") staleModules.push(node.id);
  }

  const pendingProposals = snapshot.proposals.filter((p) => p.status === "pending").map((p) => p.id);
  const appliedProposals = snapshot.proposals.filter((p) => p.status === "applied").map((p) => p.id);

  const notes: string[] = [];
  if (staleModules.length > 0) {
    notes.push(`存在 ${staleModules.length} 个 stale 模块（${staleModules.join(", ")}）需重对齐或验证`);
  }
  if (unverifiedLocked.length > 0) {
    notes.push(`存在 ${unverifiedLocked.length} 个未验真的 locked 模块（${unverifiedLocked.join(", ")}），可运行 cartex_verify`);
  }
  if (pendingProposals.length > 0) {
    notes.push(`存在 ${pendingProposals.length} 条待审批 locked 提议（${pendingProposals.join(", ")}），请在 Cartex 画布审阅`);
  }
  if (appliedProposals.length > 0) {
    notes.push(`存在 ${appliedProposals.length} 条已生效待审阅 draft 提议（${appliedProposals.join(", ")}）`);
  }

  if (notes.length === 0) {
    return { decision: "allow" };
  }

  return {
    decision: "allow",
    reason: `Cartex 收尾提醒：${notes.join("；")}。`,
  };
}
