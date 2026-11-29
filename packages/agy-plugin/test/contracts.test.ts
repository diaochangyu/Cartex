import { describe, expect, it } from "vitest";
import type { AgyPluginContract } from "../../../.cartex/contracts/agy-plugin/plugin.ts";
import * as agyPlugin from "../src/index.ts";

describe("agy-plugin L2 contract", () => {
  it("satisfies agy-plugin#plugin L2 contract", () => {
    const contract: AgyPluginContract = agyPlugin;
    expect(contract.PLUGIN_BUNDLE_REL_DIR).toBe("dist/plugin");
    expect(typeof contract.handleSessionStart).toBe("function");
    expect(typeof contract.handlePreToolUse).toBe("function");
    expect(typeof contract.handlePostInvocation).toBe("function");
    expect(typeof contract.handleStop).toBe("function");
    expect(typeof contract.validatePluginBundle).toBe("function");
  });
});
