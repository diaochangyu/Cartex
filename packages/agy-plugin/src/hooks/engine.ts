// Hook 事件分发器：统一将 CLI 参数或 stdin 中的 hookEventName 路由至对应处理器。
// 对 PreToolUse 在 stdin 解析失败时坚持 Fail-Closed，避免安全门禁被畸形输入绕过。
import type {
  HookEventName,
  HookOutput,
  PostInvocationInput,
  PreToolUseInput,
  SessionStartInput,
  StopInput,
} from "../types.ts";
import { handlePostInvocation } from "./post-invocation.ts";
import { handlePreToolUse } from "./pre-tool-use.ts";
import { handleSessionStart } from "./session-start.ts";
import { handleStop } from "./stop.ts";

export function normalizeEventName(raw?: string): HookEventName {
  const key = (raw ?? "").trim().toLowerCase().replace(/[-_]/g, "");
  if (key === "sessionstart") return "SessionStart";
  if (key === "pretooluse") return "PreToolUse";
  if (key === "postinvocation") return "PostInvocation";
  if (key === "stop") return "Stop";
  throw new Error(`不支持的 Hook 事件类型：${raw ?? "(empty)"}`);
}

export function dispatchHook(event: HookEventName | string, payload: unknown): HookOutput {
  const obj =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const resolvedEvent = normalizeEventName(
    event || (typeof obj.hookEventName === "string" ? obj.hookEventName : undefined),
  );

  switch (resolvedEvent) {
    case "SessionStart":
      return handleSessionStart(obj as SessionStartInput);
    case "PreToolUse":
      return handlePreToolUse(obj as PreToolUseInput);
    case "PostInvocation":
      return handlePostInvocation(obj as PostInvocationInput);
    case "Stop":
      return handleStop(obj as StopInput);
  }
}

export function runHookFromStdin(eventArg?: string, stdinText = ""): string {
  const trimmed = stdinText.trim();
  let payload: Record<string, unknown> = {};
  let parseFailed = false;

  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      } else {
        parseFailed = true;
      }
    } catch {
      parseFailed = true;
    }
  }

  const eventName =
    eventArg && eventArg.trim().length > 0
      ? eventArg
      : typeof payload.hookEventName === "string"
        ? payload.hookEventName
        : "PreToolUse";

  let resolvedEvent: HookEventName;
  try {
    resolvedEvent = normalizeEventName(eventName);
  } catch {
    return JSON.stringify({
      decision: "deny",
      reason: `Cartex Hook 收到未知事件类型（${eventName}），基于安全默认策略拒绝。`,
    });
  }

  if (parseFailed && resolvedEvent === "PreToolUse") {
    return JSON.stringify({
      decision: "deny",
      reason: "Cartex Hook 无法解析 PreToolUse 负载，基于安全默认策略拒绝执行（Fail-Closed）。",
    });
  }

  const output = dispatchHook(resolvedEvent, payload);
  return JSON.stringify(output);
}
