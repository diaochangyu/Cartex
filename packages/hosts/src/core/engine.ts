// 统一 Hook 事件分发器：完全基于 HostAdapter SPI + Canonical Hook IR，未知宿主与畸形负载坚持 Fail-Closed。
import { antigravityAdapter } from "../adapters/antigravity.ts";
import { detectHostAdapter, getHostAdapter } from "../adapters/registry.ts";
import {
  normalizeCanonicalEvent,
  type CanonicalHookDecision,
  type CanonicalHookEvent,
  type HostAdapter,
} from "../spi.ts";
import { evaluateCanonicalHook } from "./policy.ts";

export function formatFailClosedDeny(adapter: HostAdapter | undefined, reason: string): string {
  const target = adapter?.hooks ? adapter : antigravityAdapter;
  return JSON.stringify(target.hooks!.formatHookOutput("before_tool", { action: "deny", reason }));
}

export function dispatchCanonicalHook(
  eventArg: string | undefined,
  payload: unknown,
  explicitHost?: string,
): { adapter: HostAdapter; event: CanonicalHookEvent; decision: CanonicalHookDecision; formatted: Record<string, unknown> } {
  const obj =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};

  let adapter: HostAdapter | undefined;
  if (explicitHost !== undefined) {
    adapter = getHostAdapter(explicitHost);
    if (!adapter || !adapter.hooks) {
      throw new Error(`未知或不支持 Hook 的宿主类型：${explicitHost}`);
    }
  } else {
    adapter = detectHostAdapter(obj);
  }

  const canonicalInput = adapter.hooks!.parseHookInput(eventArg, obj);
  const decision = evaluateCanonicalHook(canonicalInput);
  const formatted = adapter.hooks!.formatHookOutput(canonicalInput.event, decision);
  return { adapter, event: canonicalInput.event, decision, formatted };
}

export function runHookFromStdin(eventArg?: string, stdinText = "", explicitHost?: string): string {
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

  // 解析宿主适配器：未知 --host 在 PreToolUse 下坚持 Fail-Closed（P1-1）
  let adapter: HostAdapter | undefined;
  if (explicitHost !== undefined) {
    adapter = getHostAdapter(explicitHost);
    if (!adapter || !adapter.hooks) {
      return formatFailClosedDeny(
        undefined,
        `Cartex Hook 收到未知或不支持的宿主参数（--host=${explicitHost}），基于安全默认策略拒绝（Fail-Closed）。`,
      );
    }
  } else {
    adapter = detectHostAdapter(payload);
  }

  const rawEvent =
    eventArg && eventArg.trim().length > 0
      ? eventArg
      : typeof payload.hook_event_name === "string"
        ? payload.hook_event_name
        : typeof payload.hookEventName === "string"
          ? payload.hookEventName
          : "PreToolUse";

  let canonicalEvent: CanonicalHookEvent;
  try {
    canonicalEvent = normalizeCanonicalEvent(rawEvent);
  } catch {
    return formatFailClosedDeny(adapter, `Cartex Hook 收到未知事件类型（${rawEvent}），基于安全默认策略拒绝。`);
  }

  if (parseFailed && canonicalEvent === "before_tool") {
    return formatFailClosedDeny(adapter, "Cartex Hook 无法解析 PreToolUse 负载，基于安全默认策略拒绝执行（Fail-Closed）。");
  }

  const canonicalInput = adapter.hooks!.parseHookInput(eventArg, payload);
  const decision = evaluateCanonicalHook(canonicalInput);
  return JSON.stringify(adapter.hooks!.formatHookOutput(canonicalInput.event, decision));
}
