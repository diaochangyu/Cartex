# Cartex Agent Auto-Install Protocol (`INSTALL.md`)

This document is designed for AI coding agents (Antigravity, Claude Code, Orca, Cursor, Codex, VS Code, ChatGPT Desktop) to install and configure Cartex safely and deterministically.

## Safety Rules for Agents

1. **NEVER hand-edit user global config files** (such as `~/.cursor/mcp.json`, `~/.codex/config.toml`, or `~/.claude/settings.json`) unless the user explicitly asks you to.
2. **Always prefer the deterministic, idempotent CLI command** `npx -y cartex setup` which writes project-level config files only, preserves existing entries, and never writes `.js`/`.ts`/`.mjs` files into the user's repository.
3. **Never directly edit `.cartex/`** after initialization. Use `cartex_infer` for cold-start and `cartex_propose` for intent graph changes.

---

## Step 1: Run Deterministic Project Setup

Choose the command matching the user's terminal:

```bash
# Generic project setup (.mcp.json + .codex/config.toml + .agents/skills/cartex/SKILL.md)
npx -y cartex setup --project

# Specific terminal targets:
npx -y cartex setup --target claude
npx -y cartex setup --target orca
npx -y cartex setup --target cursor
npx -y cartex setup --target codex
npx -y cartex setup --target vscode
npx -y cartex setup --target chatgpt
npx -y cartex setup --target all
```

Preview changes first without writing files:

```bash
npx -y cartex setup --project --dry-run
```

---

## Step 2: Native Plugins (Optional, Full Hook Governance)

- **Antigravity**: Install `cartex-agy-plugin-v0.1.0.tar.gz` from GitHub Releases into `~/.gemini/config/plugins/cartex/` (or from a local checkout: `node packages/hosts/scripts/install.mjs --host agy --scope global`). Supports `SessionStart`, `PreToolUse`, `PostInvocation` (`user_markdown`), and `Stop` hooks.
- **Claude Code**: Install `cartex-claude-plugin-v0.1.0.tar.gz` from GitHub Releases (or from a local checkout: `node packages/hosts/scripts/install.mjs --host claude --target <dir>`), or run `npm i -D cartex && npx cartex setup --target claude` to enable local PreToolUse/SessionStart governance hooks without offline `npx` latency.

---

## Step 3: Cold-Start an Existing Repository

Once the Cartex MCP server is connected:

1. Call `cartex_infer(action: "prepare")` to extract the deterministic code skeleton (TS/JS, Python, Go, Rust).
2. Organize modules and call `cartex_infer(action: "apply", refinement: ...)` to create `.cartex/`.
3. Open the interactive canvas:
   - **Antigravity**: call `cartex_canvas`.
   - **Orca**: run `npx -y cartex serve` and open the URL in Orca's embedded browser via `orca tab create --url "<url>" --split right --json`.
   - **Other terminals**: run `npx -y cartex serve` in the repository root.
