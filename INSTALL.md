# Cartex Agent Auto-Install Protocol (`INSTALL.md`)

This document is designed for AI coding agents (Antigravity, Claude Code, Orca, Cursor, Codex, VS Code, ChatGPT Desktop) to install and configure Cartex safely and deterministically.

## Safety Rules for Agents

1. **NEVER hand-edit user global config files** (such as `~/.cursor/mcp.json`, `~/.codex/config.toml`, or `~/.claude/settings.json`) unless the user explicitly asks you to.
2. **Do NOT run `npx cartex` from npmjs.org** — an unrelated package owns the unscoped `cartex` name on npmjs.org. Always install the official Cartex tarball from GitHub Releases (`https://github.com/diaochangyu/Cartex/releases`).
3. **Always prefer the deterministic, idempotent CLI command** `cartex setup` which writes project-level config files only, preserves existing entries, and never writes `.js`/`.ts`/`.mjs` files into the user's repository.
4. **Never directly edit `.cartex/`** after initialization. Use `cartex_infer` for cold-start and `cartex_propose` for intent graph changes.

---

## Step 1: Install Official Cartex Binary (Once per Machine)

Requires **Node.js >= 22.18**. Check if `cartex --help` already works; if not, install the official `v0.1.0` bundle from GitHub Releases:

```bash
npm i -g https://github.com/diaochangyu/Cartex/releases/download/v0.1.0/cartex-0.1.0.tgz
```

(Alternatively, for a project-local devDependency instead of global install: `npm i -D https://github.com/diaochangyu/Cartex/releases/download/v0.1.0/cartex-0.1.0.tgz`, then run `./node_modules/.bin/cartex setup ...`.)

---

## Step 2: Run Deterministic Project Setup

Choose the command matching the user's terminal:

```bash
# Generic project setup (.mcp.json + .codex/config.toml + .agents/skills/cartex/SKILL.md)
cartex setup --project

# Specific terminal targets:
cartex setup --target orca
cartex setup --target codex
cartex setup --target claude
cartex setup --target cursor
cartex setup --target vscode
cartex setup --target chatgpt
cartex setup --target all
```

Preview changes first without writing files:

```bash
cartex setup --project --dry-run
```

---

## Step 3: Native Plugins (Optional, Full Hook Governance)

- **Antigravity**: Download and extract `cartex-agy-plugin-v0.1.0.tar.gz` from [GitHub Releases](https://github.com/diaochangyu/Cartex/releases/tag/v0.1.0) into `~/.gemini/config/plugins/cartex/`:
  ```bash
  mkdir -p ~/.gemini/config/plugins/cartex && \
    curl -fSL https://github.com/diaochangyu/Cartex/releases/download/v0.1.0/cartex-agy-plugin-v0.1.0.tar.gz \
    | tar -xz -C ~/.gemini/config/plugins/cartex
  ```
- **Claude Code**: Download and extract `cartex-claude-plugin-v0.1.0.tar.gz` from [GitHub Releases](https://github.com/diaochangyu/Cartex/releases/tag/v0.1.0), or run `cartex setup --target claude` after Step 1 (it automatically detects global/local `cartex-hook` and wires `.claude/settings.json`).

---

## Step 4: Cold-Start an Existing Repository

Once the Cartex MCP server is connected:

1. Call `cartex_infer(action: "prepare")` to extract the deterministic code skeleton (TS/JS, Python, Go, Rust).
2. Organize modules and call `cartex_infer(action: "apply", refinement: ...)` to create `.cartex/`.
3. Open the interactive canvas:
   - **Antigravity**: call `cartex_canvas`.
   - **Orca**: run `cartex serve` and open the URL in Orca's embedded browser via `orca tab create --url "<url>" --split right --json`.
   - **Other terminals**: run `cartex serve` in the repository root.
