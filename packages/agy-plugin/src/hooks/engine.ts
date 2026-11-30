// Hook 事件分发器：统一支持 Antigravity（camelCase）与 Claude Code（snake_case）双宿主协议。
// 对 PreToolUse 在 stdin 解析失败时坚持 Fail-Closed，避免安全门禁被畸形输入绕过。
import type {
  HookEventName,
  HookHostKind,
  HookOutput,
  PostInvocationInput,
  PreToolUseInput,
  PreToolUseOutput,
  SessionStartInput,
  SessionStartOutput,
  StopInput,
  StopOutput,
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

function detectHostFromPayload(raw: Record<string, unknown>): HookHostKind {
  if (
    typeof raw.hook_event_name === "string" ||
    typeof raw.tool_name === "string" ||
    "tool_input" in raw ||
    "stop_hook_active" in raw
  ) {
    return "claude";
  }
  return "agy";
}

function normalizePayloadForEngine(raw: Record<string, unknown>, host: HookHostKind): Record<string, unknown> {
  if (host !== "claude") return raw;
  const out: Record<string, unknown> = { ...raw };
  if (typeof raw.hook_event_name === "string" && !out.hookEventName) {
    out.hookEventName = raw.hook_event_name;
  }
  if (typeof raw.tool_name === "string" && !out.toolName) {
    out.toolName = raw.tool_name;
  }
  if (raw.tool_input && typeof raw.tool_input === "object" && !Array.isArray(raw.tool_input) && !out.toolInput) {
    out.toolInput = raw.tool_input;
  }
  if (typeof raw.stop_hook_active === "boolean" && out.continuationActive === undefined) {
    out.continuationActive = raw.stop_hook_active;
  }
  if (typeof raw.session_id === "string" && !out.conversationId) {
    out.conversationId = raw.session_id;
  }
  if (typeof raw.transcript_path === "string" && !out.transcriptPath) {
    out.transcriptPath = raw.transcript_path;
  }
  return out;
}

export function formatHookOutputForHost(
  host: HookHostKind,
  event: HookEventName,
  output: HookOutput,
): Record<string, unknown> {
  if (host === "agy") {
    return output as unknown as Record<string, unknown>;
  }

  // Claude Code Hooks JSON 规范（hookSpecificOutput.hookEventName 必填，Stop 放行返回 {}）
  switch (event) {
    case "PreToolUse": {
      const pre = output as PreToolUseOutput;
      const permissionDecision = pre.decision === "deny" ? "deny" : pre.decision === "ask" || pre.decision === "force_ask" ? "ask" : "allow";
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision,
          ...(pre.reason ? { permissionDecisionReason: pre.reason } : {}),
        },
      };
    }
    case "SessionStart": {
      const start = output as SessionStartOutput;
      const context = (start.injectSteps ?? [])
        .map((s) => s.systemMessage?.systemMessage)
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .join("\n\n");
      if (!context) return {};
      return {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: context,
        },
      };
    }
    case "Stop": {
      const stop = output as StopOutput;
      if (stop.decision === "continue") {
        return {
          decision: "block",
          ...(stop.reason ? { reason: stop.reason } : {}),
        };
      }
      return {};
    }
    case "PostInvocation":
      return {};
  }
}

export function formatFailClosedDeny(host: HookHostKind, reason: string): string {
  return JSON.stringify(
    formatHookOutputForHost(host, "PreToolUse", {
      decision: "deny",
      reason,
    }),
  );
}

export function dispatchHook(event: HookEventName | string, payload: unknown): HookOutput {
  const obj =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const host = detectHostFromPayload(obj);
  const normalized = normalizePayloadForEngine(obj, host);
  const resolvedEvent = normalizeEventName(
    event || (typeof normalized.hookEventName === "string" ? normalized.hookEventName : undefined),
  );

  switch (resolvedEvent) {
    case "SessionStart":
      return handleSessionStart(normalized as SessionStartInput);
    case "PreToolUse":
      return handlePreToolUse(normalized as PreToolUseInput);
    case "PostInvocation":
      return handlePostInvocation(normalized as PostInvocationInput);
    case "Stop":
      return handleStop(normalized as StopInput);
  }
}

export function runHookFromStdin(eventArg?: string, stdinText = "", explicitHost?: HookHostKind): string {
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

  const host: HookHostKind = explicitHost ?? detectHostFromPayload(payload);
  const normalized = normalizePayloadForEngine(payload, host);

  const eventName =
    eventArg && eventArg.trim().length > 0
      ? eventArg
      : typeof normalized.hookEventName === "string"
        ? normalized.hookEventName
        : "PreToolUse";

  let resolvedEvent: HookEventName;
  try {
    resolvedEvent = normalizeEventName(eventName);
  } catch {
    return formatFailClosedDeny(host, `Cartex Hook 收到未知事件类型（${eventName}），基于安全默认策略拒绝。`);
  }

  if (parseFailed && resolvedEvent === "PreToolUse") {
    return formatFailClosedDeny(host, "Cartex Hook 无法解析 PreToolUse 负载，基于安全默认策略拒绝执行（Fail-Closed）。");
  }

  const output = dispatchHook(resolvedEvent, normalized);
  return JSON.stringify(formatHookOutputForHost(host, resolvedEvent, output));
}
