// hosts#adapters（L2 契约）：HostAdapter SPI、Canonical Hook 治理引擎、多终端配置生成与 Antigravity / Claude / Orca 原生插件构建校验公开 API（ADR-0020）。
import type {
  AGY_PLUGIN_BUNDLE_REL_DIR,
  CLAUDE_PLUGIN_BUNDLE_REL_DIR,
  CanonicalHookDecision,
  CanonicalHookEvent,
  CanonicalHookInput,
  CartexHookSnapshot,
  HostAdapter,
  HostId,
  HostSetupResult,
  HostSetupTarget,
  ORCA_PLUGIN_BUNDLE_REL_DIR,
  PluginValidationResult,
  detectHostAdapter,
  dispatchCanonicalHook,
  getHostAdapter,
  listHostAdapters,
  runHookFromStdin,
  runHostSetup,
  validateAntigravityPluginBundle,
  validateClaudePluginBundle,
  validateOrcaPluginBundle,
} from "../../../packages/hosts/src/index.ts";

export type {
  CanonicalHookDecision,
  CanonicalHookEvent,
  CanonicalHookInput,
  CartexHookSnapshot,
  HostAdapter,
  HostId,
  HostSetupResult,
  HostSetupTarget,
  PluginValidationResult,
};

export interface HostsAdaptersContract {
  readonly AGY_PLUGIN_BUNDLE_REL_DIR: typeof AGY_PLUGIN_BUNDLE_REL_DIR;
  readonly CLAUDE_PLUGIN_BUNDLE_REL_DIR: typeof CLAUDE_PLUGIN_BUNDLE_REL_DIR;
  readonly ORCA_PLUGIN_BUNDLE_REL_DIR: typeof ORCA_PLUGIN_BUNDLE_REL_DIR;
  getHostAdapter: typeof getHostAdapter;
  listHostAdapters: typeof listHostAdapters;
  detectHostAdapter: typeof detectHostAdapter;
  dispatchCanonicalHook: typeof dispatchCanonicalHook;
  runHookFromStdin: typeof runHookFromStdin;
  runHostSetup: typeof runHostSetup;
  validateAntigravityPluginBundle: typeof validateAntigravityPluginBundle;
  validateClaudePluginBundle: typeof validateClaudePluginBundle;
  validateOrcaPluginBundle: typeof validateOrcaPluginBundle;
}
