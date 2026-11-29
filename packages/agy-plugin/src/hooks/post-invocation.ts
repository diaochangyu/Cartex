// PostInvocation Hook：通过 metadata.user_markdown 向用户内联展示轻量收尾提醒，
// systemMessage 留空不向模型注入上下文，实现零额外模型轮次提示（见 agy-customizations/docs/hooks.md）。
import type { PostInvocationInput, PostInvocationOutput } from "../types.ts";
import { findCartexDir, loadCartexSnapshot, recordActiveWorkspace } from "./cartex-state.ts";
import { resolveWorkspaceRoot } from "./session-start.ts";

export function handlePostInvocation(input: PostInvocationInput): PostInvocationOutput {
  const workspaceRoot = resolveWorkspaceRoot(input);
  const loc = findCartexDir(workspaceRoot);
  if (!loc) return {};
  recordActiveWorkspace(loc);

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
    notes.push(`存在 ${staleModules.length} 个 \`stale\` 模块（${staleModules.join(", ")}）需重对齐或验证`);
  }
  if (unverifiedLocked.length > 0) {
    notes.push(`存在 ${unverifiedLocked.length} 个未验真 \`locked\` 模块（${unverifiedLocked.join(", ")}），可运行 \`cartex_verify\``);
  }
  if (pendingProposals.length > 0) {
    notes.push(`存在 ${pendingProposals.length} 条待审批 \`locked\` 提议（${pendingProposals.join(", ")}），请在 Cartex 画布审阅`);
  }
  if (appliedProposals.length > 0) {
    notes.push(`存在 ${appliedProposals.length} 条已生效待审阅 \`draft\` 提议（${appliedProposals.join(", ")}）`);
  }

  if (notes.length === 0) return {};

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: `> **Cartex 治理提醒**：${notes.join("；")}。`,
          },
        },
      },
    ],
  };
}
