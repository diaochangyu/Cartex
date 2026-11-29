// Hook 事件分发器：统一将 CLI 参数或 stdin 中的 hookEventName 路由至对应处理器。
import type {
  HookEventName,
  HookOutput,
  PreToolUseInput,
  SessionStartInput,
  StopInput,
} from "../types.ts";
import { handlePreToolUse } from "./pre-tool-use.ts";
import { handleSessionStart } from "./session-start.ts";
import { handleStop } from "./stop.ts";

export function normalizeEventName(raw?: string): HookEventName {
  const key = (raw ?? "").trim().toLowerCase().replace(/[-_]/g, "");
  if (key === "sessionstart") return "SessionStart";
  if (key === "pretooluse") return "PreToolUse";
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
    case "Stop":
      return handleStop(obj as StopInput);
  }
}

export function runHookFromStdin(eventArg?: string, stdinText = ""): string {
  let payload: Record<string, unknown> = {};
  const trimmed = stdinText.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // 非法 JSON 时按空负载安全降级，避免 Hook 崩溃阻塞宿主
    }
  }
  const eventName =
    eventArg && eventArg.trim().length > 0
      ? eventArg
      : typeof payload.hookEventName === "string"
        ? payload.hookEventName
        : "PreToolUse";
  const output = dispatchHook(eventName, payload);
  return JSON.stringify(output);
}
