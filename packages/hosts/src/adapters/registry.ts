// HostAdapter 注册表与统一配置生成器（支持项目级 --project 与用户级 --global，ADR-0020）。
import { homedir } from "node:os";
import { resolve } from "node:path";
import type {
  HostAdapter,
  HostId,
  HostSetupContext,
  HostSetupFileChange,
  HostSetupResult,
  HostSetupTarget,
} from "../spi.ts";
import { antigravityAdapter } from "./antigravity.ts";
import { claudeCodeAdapter } from "./claude-code.ts";
import { chatgptAdapter, codexAdapter, cursorAdapter, vscodeAdapter } from "./editors.ts";
import { orcaAdapter } from "./orca.ts";
import { writeCodexConfigToml, writeProjectAgentSkill, writeProjectMcpJson } from "./setup-helpers.ts";

const BUILTIN_ADAPTERS: readonly HostAdapter[] = [
  antigravityAdapter,
  claudeCodeAdapter,
  cursorAdapter,
  codexAdapter,
  vscodeAdapter,
  orcaAdapter,
  chatgptAdapter,
];

const ADAPTER_MAP = new Map<string, HostAdapter>();
for (const adapter of BUILTIN_ADAPTERS) {
  ADAPTER_MAP.set(adapter.id, adapter);
  for (const alias of adapter.aliases ?? []) {
    ADAPTER_MAP.set(alias.toLowerCase(), adapter);
  }
}

export function listHostAdapters(): readonly HostAdapter[] {
  return BUILTIN_ADAPTERS;
}

export function getHostAdapter(idOrAlias: string): HostAdapter | undefined {
  return ADAPTER_MAP.get(idOrAlias.trim().toLowerCase());
}

/** 按 stdin 原始负载自动探测匹配的 Hook 宿主适配器（优先 Claude snake_case，其次 Antigravity camelCase）。 */
export function detectHostAdapter(raw: Record<string, unknown>): HostAdapter {
  if (claudeCodeAdapter.hooks?.matchesPayload(raw)) return claudeCodeAdapter;
  return antigravityAdapter;
}

/** 统一运行多终端确定性配置生成（支持项目级与用户级 --global，供 `@cartex/cli` 的 `cartex setup` 调用）。 */
export function runHostSetup(
  repoRootInput: string,
  target: HostSetupTarget = "project",
  options: { dryRun?: boolean; scope?: "project" | "global"; homeDir?: string } = {},
): HostSetupResult {
  const scope = options.scope ?? "project";
  const homeDir = resolve(options.homeDir ?? homedir());
  const repoRoot = scope === "global" ? homeDir : resolve(repoRootInput);
  const dryRun = Boolean(options.dryRun);
  const files: HostSetupFileChange[] = [];
  const notes: string[] = [];

  const ctx: HostSetupContext = {
    repoRoot,
    ...(scope === "global" ? { homeDir } : {}),
    dryRun,
    record(relPath, action) {
      if (!files.some((f) => f.relPath === relPath)) {
        files.push({ relPath, action });
      }
    },
    addNote(note) {
      if (!notes.includes(note)) notes.push(note);
    },
  };

  if (scope === "global") {
    const globalTargetIds: HostId[] =
      target === "project"
        ? ["orca"]
        : target === "all"
          ? ["orca", "cursor", "chatgpt"]
          : target === "claude"
            ? ["claude-code"]
            : [target];

    for (const id of globalTargetIds) {
      const adapter = getHostAdapter(id);
      if (adapter?.setup?.applyGlobalSetup) {
        adapter.setup.applyGlobalSetup(ctx);
      } else if (id === "vscode") {
        ctx.addNote("VS Code MCP 建议按工作区使用 `cartex setup --target vscode`（生成 .vscode/mcp.json）。");
      } else if (id === "chatgpt") {
        adapter?.setup?.applyProjectSetup(ctx);
      }
    }
    return { repoRoot, target, scope, dryRun, files, notes };
  }

  if (target === "project") {
    writeProjectMcpJson(ctx);
    writeCodexConfigToml(ctx);
    writeProjectAgentSkill(ctx);
    return { repoRoot, target, scope, dryRun, files, notes };
  }

  const targetIds: HostId[] =
    target === "all"
      ? ["claude-code", "cursor", "codex", "vscode", "orca", "chatgpt"]
      : target === "claude"
        ? ["claude-code"]
        : [target];

  for (const id of targetIds) {
    getHostAdapter(id)?.setup?.applyProjectSetup(ctx);
  }

  return { repoRoot, target, scope, dryRun, files, notes };
}
