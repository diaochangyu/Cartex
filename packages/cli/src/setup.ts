// `cartex setup`：为 7 大主流 AI 编码终端生成确定性、幂等、项目级的 Cartex 接入配置（ADR-0019）。
// 安全红线：
// 1. 仅写入目标仓库内的项目级配置文件，绝不擅自修改用户全局 `~/` 配置；
// 2. 合并已有 JSON / TOML 文件，不破坏用户无关条目；
// 3. 严禁向目标仓库写入任何 `.mjs/.js/.ts` 源码文件（防破坏 100% 认领覆盖率）。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type SetupTarget = "project" | "claude" | "cursor" | "codex" | "vscode" | "orca" | "chatgpt" | "all";

export interface SetupFileChange {
  relPath: string;
  action: "create" | "update" | "unchanged";
}

export interface SetupResult {
  repoRoot: string;
  target: SetupTarget;
  dryRun: boolean;
  files: SetupFileChange[];
  notes: string[];
}

const CARTEX_SKILL_MD = `---
name: cartex
description: >-
  Use Cartex MCP tools to inspect the repository architecture map (.cartex/), read module context
  slices before editing code, analyze contract impact, submit intent graph proposals, record notes,
  and run deterministic probe verification.
---

# Cartex Architecture Governance

Follow these rules whenever working in a repository that has \`.cartex/\`:

1. **Never edit \`.cartex/\` directly** (including \`.cartex/.runtime/\`).
   - Cold-start a repo without \`.cartex/\` via \`cartex_infer(action: "prepare")\` → \`cartex_infer(action: "apply")\`.
   - Propose all intent graph changes via \`cartex_propose\`; discuss or annotate via \`cartex_note\`.
2. **Read the slice before editing code**: call \`cartex_slice(nodeId)\` before changing any module; call \`cartex_impact(target)\` before changing a public contract.
3. **Respect locked boundaries & pending proposals**: wait for human approval on the Cartex Canvas before editing source files covered by a pending \`locked\` proposal.
4. **Verify with probes**: after editing code or tests, call \`cartex_verify\` (never claim \`verified\` manually).
5. **Interactive Canvas**:
   - In Antigravity: \`cartex_canvas\` opens the native side-pane canvas.
   - In Orca: call \`cartex_canvas\` to obtain the local preview URL, or open the human governance URL from \`npx cartex serve\` inside Orca's embedded browser via:
     \`orca tab create --url "<url>" --split right --json\`
   - In Claude Code / Cursor / Codex / VS Code / ChatGPT Desktop: run \`npx cartex serve\` in your terminal to open the interactive human governance canvas in a local browser.
`;

const CURSOR_RULE_MDC = `---
description: Cartex architecture governance rules for repositories with .cartex/
alwaysApply: true
---

# Cartex Architecture Governance

- Never directly edit \`.cartex/\` or \`.cartex/.runtime/\`. Use \`cartex_propose\` for intent graph changes, \`cartex_note\` for annotations, and \`cartex_infer\` for cold-start initialization.
- Always call \`cartex_slice(nodeId)\` before modifying a module, and \`cartex_impact(target)\` before changing exported contracts.
- Do not modify source code belonging to a module with a pending \`locked\` proposal until a human approves it on the Cartex Canvas (\`npx cartex serve\`).
- Run \`cartex_verify\` after code or test edits; only deterministic probes may mark a module \`verified\`.
`;

function mergeJsonFile(
  fullPath: string,
  updater: (prev: Record<string, unknown>) => Record<string, unknown>,
  dryRun: boolean,
): "create" | "update" | "unchanged" {
  const existed = existsSync(fullPath);
  let prev: Record<string, unknown> = {};
  let prevRaw = "";
  if (existed) {
    prevRaw = readFileSync(fullPath, "utf8");
    try {
      const parsed = JSON.parse(prevRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        prev = parsed as Record<string, unknown>;
      }
    } catch {
      // 无法解析旧 JSON 时不覆盖破坏，抛出明确错误
      throw new Error(`现有配置文件不是合法 JSON，拒绝覆盖：${fullPath}`);
    }
  }
  const next = updater(prev);
  const nextRaw = `${JSON.stringify(next, null, 2)}\n`;
  if (existed && prevRaw === nextRaw) return "unchanged";
  if (!dryRun) {
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, nextRaw, "utf8");
  }
  return existed ? "update" : "create";
}

function writeTextIfChanged(fullPath: string, content: string, dryRun: boolean): "create" | "update" | "unchanged" {
  const existed = existsSync(fullPath);
  if (existed && readFileSync(fullPath, "utf8") === content) return "unchanged";
  if (!dryRun) {
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
  return existed ? "update" : "create";
}

/** 区块级幂等合并 `.codex/config.toml` 中的 `[mcp_servers.cartex]`，绝不破坏其他 TOML 配置。 */
function mergeCodexToml(fullPath: string, dryRun: boolean): "create" | "update" | "unchanged" {
  const block = [
    "[mcp_servers.cartex]",
    'command = "npx"',
    'args = ["-y", "cartex", "mcp", "--dir", "."]',
  ].join("\n");

  const existed = existsSync(fullPath);
  const prevRaw = existed ? readFileSync(fullPath, "utf8") : "";
  // JS RegExp 不支持 Python 的 \Z，必须用 (?![\s\S]) 匹配全文末尾，避免多行模式下 $ 提前截断或重复追加
  const sectionRe = /^\[mcp_servers\.cartex\][^\r\n]*(?:\r?\n|$)[\s\S]*?(?=^\[|(?![\s\S]))/m;
  let nextRaw: string;
  if (sectionRe.test(prevRaw)) {
    nextRaw = prevRaw.replace(sectionRe, `${block}\n\n`).replace(/\n{3,}$/, "\n").replace(/\n\n$/, "\n");
  } else if (prevRaw.trim().length === 0) {
    nextRaw = `${block}\n`;
  } else {
    nextRaw = `${prevRaw.trimEnd()}\n\n${block}\n`;
  }
  if (existed && prevRaw === nextRaw) return "unchanged";
  if (!dryRun) {
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, nextRaw, "utf8");
  }
  return existed ? "update" : "create";
}

function hasInstalledCartexHook(repoRoot: string): string | null {
  const localBin = join(repoRoot, "node_modules", ".bin", "cartex-hook");
  if (existsSync(localBin)) return "./node_modules/.bin/cartex-hook";
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const resolved = execFileSync(cmd, ["cartex-hook"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (resolved) return "cartex-hook";
  } catch {
    // not globally installed
  }
  return null;
}

export function runSetup(
  repoRootInput: string,
  target: SetupTarget = "project",
  options: { dryRun?: boolean } = {},
): SetupResult {
  const repoRoot = resolve(repoRootInput);
  const dryRun = Boolean(options.dryRun);
  const files: SetupFileChange[] = [];
  const notes: string[] = [];

  const record = (relPath: string, action: "create" | "update" | "unchanged") => {
    const existing = files.find((f) => f.relPath === relPath);
    if (!existing) files.push({ relPath, action });
  };

  const stdioServerEntry = {
    command: "npx",
    args: ["-y", "cartex", "mcp", "--dir", "."],
  };

  const writeMcpJson = () => {
    const rel = ".mcp.json";
    const action = mergeJsonFile(
      join(repoRoot, rel),
      (prev) => {
        const prevServers =
          prev.mcpServers && typeof prev.mcpServers === "object" && !Array.isArray(prev.mcpServers)
            ? (prev.mcpServers as Record<string, unknown>)
            : {};
        return { ...prev, mcpServers: { ...prevServers, cartex: stdioServerEntry } };
      },
      dryRun,
    );
    record(rel, action);
  };

  const writeAgentSkill = () => {
    const rel = ".agents/skills/cartex/SKILL.md";
    record(rel, writeTextIfChanged(join(repoRoot, rel), CARTEX_SKILL_MD, dryRun));
  };

  const writeCodex = () => {
    const rel = ".codex/config.toml";
    record(rel, mergeCodexToml(join(repoRoot, rel), dryRun));
    writeAgentSkill();
  };

  const writeCursor = () => {
    const mcpRel = ".cursor/mcp.json";
    const mcpAction = mergeJsonFile(
      join(repoRoot, mcpRel),
      (prev) => {
        const prevServers =
          prev.mcpServers && typeof prev.mcpServers === "object" && !Array.isArray(prev.mcpServers)
            ? (prev.mcpServers as Record<string, unknown>)
            : {};
        return { ...prev, mcpServers: { ...prevServers, cartex: stdioServerEntry } };
      },
      dryRun,
    );
    record(mcpRel, mcpAction);
    const ruleRel = ".cursor/rules/cartex.mdc";
    record(ruleRel, writeTextIfChanged(join(repoRoot, ruleRel), CURSOR_RULE_MDC, dryRun));
    writeAgentSkill();
  };

  const writeVsCode = () => {
    // VS Code `.vscode/mcp.json` 顶层键必须为 "servers" 且显式包含 "type": "stdio"
    const rel = ".vscode/mcp.json";
    const action = mergeJsonFile(
      join(repoRoot, rel),
      (prev) => {
        const prevServers =
          prev.servers && typeof prev.servers === "object" && !Array.isArray(prev.servers)
            ? (prev.servers as Record<string, unknown>)
            : {};
        return {
          ...prev,
          servers: {
            ...prevServers,
            cartex: { type: "stdio", ...stdioServerEntry },
          },
        };
      },
      dryRun,
    );
    record(rel, action);
    writeAgentSkill();
  };

  const writeClaude = () => {
    writeMcpJson();
    writeAgentSkill();
    const hookCmd = hasInstalledCartexHook(repoRoot);
    if (hookCmd) {
      const settingsRel = ".claude/settings.json";
      const settingsAction = mergeJsonFile(
        join(repoRoot, settingsRel),
        (prev) => {
          const prevHooks =
            prev.hooks && typeof prev.hooks === "object" && !Array.isArray(prev.hooks)
              ? (prev.hooks as Record<string, unknown>)
              : {};
          return {
            ...prev,
            hooks: {
              ...prevHooks,
              SessionStart: [
                {
                  hooks: [{ type: "command", command: `${hookCmd} --host=claude session-start`, timeout: 10 }],
                },
              ],
              PreToolUse: [
                {
                  matcher: "*",
                  hooks: [{ type: "command", command: `${hookCmd} --host=claude pre-tool-use`, timeout: 10 }],
                },
              ],
            },
          };
        },
        dryRun,
      );
      record(settingsRel, settingsAction);
    } else {
      notes.push(
        "Claude Code Hooks 未写入 .claude/settings.json（未检测到本地安装的 cartex-hook；避免在每次 PreToolUse 触发离线高延迟的 npx -y 导致 Fail-Closed）。建议安装 cartex-claude-plugin 或运行 `npm i -D cartex` 后重跑 `cartex setup --target claude`。",
      );
    }
  };

  const writeOrca = () => {
    writeMcpJson();
    writeCodex();
    notes.push(
      'Orca 提示：.mcp.json、.codex/config.toml 与 .agents/skills/cartex/SKILL.md 会随 Git / worktree 自动继承。打开画布时可运行 `npx cartex serve`，并用 `orca tab create --url "<url>" --split right --json` 在 Orca 嵌入式浏览器中直接打开。',
    );
  };

  const appendChatGptNotes = () => {
    notes.push(
      [
        "ChatGPT 桌面版（Developer Mode → MCP Servers）接入指南：",
        "1. 在仓库根目录启动 Streamable HTTP MCP 服务（自动生成 Bearer Token，强制禁用 app-tools）：",
        "   npx -y cartex mcp --transport http --port 3847",
        "2. 如需 HTTPS 隧道（例如 cloudflared 或 ngrok）：",
        "   cloudflared tunnel --url http://127.0.0.1:3847",
        "3. 在 ChatGPT Desktop → Settings → Features → Developer mode → MCP Servers 中填入 `<tunnel-url>/mcp` 与终端输出的 Bearer Token。",
        "4. 人权审批画布始终在独立本地端口运行（绝不经隧道暴露公网）：",
        "   npx -y cartex serve",
      ].join("\n"),
    );
  };

  switch (target) {
    case "project":
      writeMcpJson();
      writeCodex();
      break;
    case "claude":
      writeClaude();
      break;
    case "cursor":
      writeCursor();
      break;
    case "codex":
      writeCodex();
      break;
    case "vscode":
      writeVsCode();
      break;
    case "orca":
      writeOrca();
      break;
    case "chatgpt":
      appendChatGptNotes();
      break;
    case "all":
      writeClaude();
      writeCursor();
      writeCodex();
      writeVsCode();
      writeOrca();
      appendChatGptNotes();
      break;
  }

  return { repoRoot, target, dryRun, files, notes };
}
