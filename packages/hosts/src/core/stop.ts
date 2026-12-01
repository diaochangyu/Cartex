// Canonical Stop 策略：严格首行检查 continuationActive === true 立即放行防死循环。
import type { CanonicalHookDecision, CanonicalHookInput } from "../spi.ts";

export function evaluateStop(input: CanonicalHookInput): CanonicalHookDecision {
  if (input.continuationActive === true) {
    return { action: "allow" };
  }
  return { action: "allow" };
}
