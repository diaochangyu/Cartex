// 宿主无关的 Canonical Hook 策略入口（ADR-0020）。
import type { CanonicalHookDecision, CanonicalHookInput } from "../spi.ts";
import { evaluateAfterTurn } from "./post-invocation.ts";
import { evaluateBeforeTool } from "./pre-tool-use.ts";
import { evaluateSessionStart } from "./session-start.ts";
import { evaluateStop } from "./stop.ts";

export function evaluateCanonicalHook(input: CanonicalHookInput): CanonicalHookDecision {
  switch (input.event) {
    case "session_start":
      return evaluateSessionStart(input);
    case "before_tool":
      return evaluateBeforeTool(input);
    case "after_turn":
      return evaluateAfterTurn(input);
    case "stop":
      return evaluateStop(input);
  }
}
