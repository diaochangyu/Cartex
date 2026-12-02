// L2 契约编译校验：确保 .cartex/contracts/hosts/adapters.ts 与 packages/hosts/src/index.ts 保持类型一致。
import { describe, expect, it } from "vitest";
import type { HostsAdaptersContract } from "../../../.cartex/contracts/hosts/adapters.ts";
import {
  AGY_PLUGIN_BUNDLE_REL_DIR,
  CLAUDE_PLUGIN_BUNDLE_REL_DIR,
  ORCA_PLUGIN_BUNDLE_REL_DIR,
  detectHostAdapter,
  dispatchCanonicalHook,
  getHostAdapter,
  listHostAdapters,
  runHookFromStdin,
  runHostSetup,
  validateAntigravityPluginBundle,
  validateClaudePluginBundle,
  validateOrcaPluginBundle,
} from "../src/index.ts";

describe("hosts L2 contract", () => {
  it("[AC:hosts-1] exports match .cartex/contracts/hosts/adapters.ts", () => {
    const contract: HostsAdaptersContract = {
      AGY_PLUGIN_BUNDLE_REL_DIR,
      CLAUDE_PLUGIN_BUNDLE_REL_DIR,
      ORCA_PLUGIN_BUNDLE_REL_DIR,
      getHostAdapter,
      listHostAdapters,
      detectHostAdapter,
      dispatchCanonicalHook,
      runHookFromStdin,
      runHostSetup,
      validateAntigravityPluginBundle,
      validateClaudePluginBundle,
      validateOrcaPluginBundle,
    };
    expect(contract.listHostAdapters().length).toBe(7);
  });
});
