// Stop Hook：严格首行检查 continuationActive === true 立即放行防死循环；
// 收尾提醒已迁至 PostInvocation（metadata.user_markdown 零额外轮次），Stop 始终安全放行不阻塞停止。
import type { StopInput, StopOutput } from "../types.ts";

export function handleStop(input: StopInput): StopOutput {
  if (input.continuationActive === true) {
    return { decision: "allow" };
  }
  return { decision: "allow" };
}
