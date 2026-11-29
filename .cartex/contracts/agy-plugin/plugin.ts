// agy-plugin#plugin（L2 契约）：Antigravity 原生插件构建产物路径、Hook 引擎入口与插件结构校验接口。
import type {
  CartexHookSnapshot,
  HookEventName,
  HookOutput,
  PLUGIN_ALLOWED_FIELDS,
  PLUGIN_BUNDLE_REL_DIR,
  PluginManifest,
  PluginValidationResult,
  PreToolUseInput,
  PreToolUseOutput,
  SessionStartInput,
  SessionStartOutput,
  StopInput,
  StopOutput,
  dispatchHook,
  handlePreToolUse,
  handleSessionStart,
  handleStop,
  runHookFromStdin,
  validatePluginBundle,
} from "../../../packages/agy-plugin/src/index.ts";

export type {
  CartexHookSnapshot,
  HookEventName,
  HookOutput,
  PluginManifest,
  PluginValidationResult,
  PreToolUseInput,
  PreToolUseOutput,
  SessionStartInput,
  SessionStartOutput,
  StopInput,
  StopOutput,
};

export interface AgyPluginContract {
  readonly PLUGIN_BUNDLE_REL_DIR: typeof PLUGIN_BUNDLE_REL_DIR;
  readonly PLUGIN_ALLOWED_FIELDS: typeof PLUGIN_ALLOWED_FIELDS;
  handleSessionStart: typeof handleSessionStart;
  handlePreToolUse: typeof handlePreToolUse;
  handleStop: typeof handleStop;
  dispatchHook: typeof dispatchHook;
  runHookFromStdin: typeof runHookFromStdin;
  validatePluginBundle: typeof validatePluginBundle;
}
