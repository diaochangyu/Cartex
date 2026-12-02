// 其余 4 大主流 AI 终端的 HostAdapter 实现（Cursor / Codex / VS Code / ChatGPT Desktop，ADR-0020）；Orca 独立于 orca.ts。
import { join } from "node:path";
import { CURSOR_RULE_MDC } from "../core/templates.ts";
import type { HostAdapter } from "../spi.ts";
import {
  GLOBAL_STDIO_MCP_SERVER_ENTRY,
  resolveStdioMcpServerEntry,
  mergeJsonFile,
  writeCodexConfigToml,
  writeGlobalAgentSkill,
  writeGlobalCodexConfigToml,
  writeProjectAgentSkill,
  writeTextIfChanged,
} from "./setup-helpers.ts";
export { orcaAdapter } from "./orca.ts";

export const cursorAdapter: HostAdapter = {
  id: "cursor",
  displayName: "Cursor",
  supportsMcpApps: false,
  setup: {
    applyProjectSetup(ctx) {
      const mcpRel = ".cursor/mcp.json";
      const entry = resolveStdioMcpServerEntry(ctx.repoRoot);
      const mcpAction = mergeJsonFile(
        join(ctx.repoRoot, mcpRel),
        (prev) => {
          const prevServers =
            prev.mcpServers && typeof prev.mcpServers === "object" && !Array.isArray(prev.mcpServers)
              ? (prev.mcpServers as Record<string, unknown>)
              : {};
          return { ...prev, mcpServers: { ...prevServers, cartex: entry } };
        },
        ctx.dryRun,
      );
      ctx.record(mcpRel, mcpAction);
      const ruleRel = ".cursor/rules/cartex.mdc";
      ctx.record(ruleRel, writeTextIfChanged(join(ctx.repoRoot, ruleRel), CURSOR_RULE_MDC, ctx.dryRun));
      writeProjectAgentSkill(ctx);
    },
    applyGlobalSetup(ctx) {
      const homeDir = ctx.homeDir;
      if (!homeDir) return;
      const mcpRel = "~/.cursor/mcp.json";
      const mcpAction = mergeJsonFile(
        join(homeDir, ".cursor", "mcp.json"),
        (prev) => {
          const prevServers =
            prev.mcpServers && typeof prev.mcpServers === "object" && !Array.isArray(prev.mcpServers)
              ? (prev.mcpServers as Record<string, unknown>)
              : {};
          return { ...prev, mcpServers: { ...prevServers, cartex: GLOBAL_STDIO_MCP_SERVER_ENTRY } };
        },
        ctx.dryRun,
      );
      ctx.record(mcpRel, mcpAction);
      writeGlobalAgentSkill(ctx, homeDir);
    },
  },
};

export const codexAdapter: HostAdapter = {
  id: "codex",
  displayName: "Codex",
  supportsMcpApps: false,
  setup: {
    applyProjectSetup(ctx) {
      writeCodexConfigToml(ctx);
      writeProjectAgentSkill(ctx);
    },
    applyGlobalSetup(ctx) {
      const homeDir = ctx.homeDir;
      if (!homeDir) return;
      writeGlobalCodexConfigToml(ctx, homeDir);
      writeGlobalAgentSkill(ctx, homeDir);
    },
  },
};

export const vscodeAdapter: HostAdapter = {
  id: "vscode",
  displayName: "VS Code",
  supportsMcpApps: false,
  setup: {
    applyProjectSetup(ctx) {
      // VS Code `.vscode/mcp.json` 顶层键必须为 "servers" 且显式包含 "type": "stdio"
      const rel = ".vscode/mcp.json";
      const entry = resolveStdioMcpServerEntry(ctx.repoRoot);
      const action = mergeJsonFile(
        join(ctx.repoRoot, rel),
        (prev) => {
          const prevServers =
            prev.servers && typeof prev.servers === "object" && !Array.isArray(prev.servers)
              ? (prev.servers as Record<string, unknown>)
              : {};
          return {
            ...prev,
            servers: {
              ...prevServers,
              cartex: { type: "stdio", ...entry },
            },
          };
        },
        ctx.dryRun,
      );
      ctx.record(rel, action);
      writeProjectAgentSkill(ctx);
    },
  },
};

export const chatgptAdapter: HostAdapter = {
  id: "chatgpt",
  displayName: "ChatGPT Desktop",
  supportsMcpApps: false,
  setup: {
    applyProjectSetup(ctx) {
      ctx.addNote(
        [
          "ChatGPT 桌面版（Developer Mode → MCP Servers）接入指南：",
          "1. 在仓库根目录启动 Streamable HTTP MCP 服务（自动生成 Bearer Token，强制禁用 app-tools）：",
          "   cartex mcp --transport http --port 3847",
          "2. 如需 HTTPS 隧道（例如 cloudflared 或 ngrok）：",
          "   cloudflared tunnel --url http://127.0.0.1:3847",
          "3. 在 ChatGPT Desktop → Settings → Features → Developer mode → MCP Servers 中填入 `<tunnel-url>/mcp` 与终端输出的 Bearer Token。",
          "4. 人权审批画布始终在独立本地端口运行（绝不经隧道暴露公网）：",
          "   cartex serve",
        ].join("\n"),
      );
    },
  },
};
