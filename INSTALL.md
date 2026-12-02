# Cartex Agent Auto-Install Protocol (`INSTALL.md`)

This document is designed for AI coding agents (**Antigravity**, **Claude Code**, **Orca**, **Cursor**, **Codex**, **VS Code**, **ChatGPT Desktop**) to install and configure Cartex safely and deterministically.

## Safety & Scope Rules for Agents

1. **Do NOT run `npx cartex` from npmjs.org** — an unrelated package owns the unscoped `cartex` name on npmjs.org. Always install the official Cartex tarball from GitHub Releases (`https://github.com/diaochangyu/Cartex/releases`).
2. **Choose the right scope based on the user's intent**:
   - **Global (machine-wide, covers ALL projects & Orca worktrees)**: run `cartex setup --global` (or `--global --target orca|codex|claude|cursor|all`). Only modifies user-level MCP/Skill/Hook configs (`~/.codex/config.toml`, `~/.claude.json`, `~/.agents/skills/cartex/SKILL.md`, etc.) idempotently while preserving all existing entries.
   - **Project-level (team-shared in Git)**: run `cartex setup --project` (or `--target orca|codex|claude|cursor|vscode|all`) inside the target repository. Never writes `.js`/`.ts`/`.mjs` source files into the user's repo.
3. **Do NOT silently initialize `.cartex/` during installation** — cold-start should happen only when the user actually wants to map a specific repository (interactively via the Cartex Canvas empty-state button, `cartex infer .`, or an explicit user request).
4. **Never directly edit `.cartex/`** after initialization. Always use `cartex_infer` for cold-start and `cartex_propose` / `cartex_note` for changes.

---

## Step 1: Install Official Cartex Binary (Once per Machine)

Requires **Node.js >= 22.18**. Check if `cartex --help` already works; if not (or to upgrade to `v0.1.6`), install from GitHub Releases:

```bash
npm i -g https://github.com/diaochangyu/Cartex/releases/download/v0.1.6/cartex-0.1.6.tgz
```

This installs both `cartex` (CLI + MCP Server + Web Canvas) and `cartex-hook` (governance hook binary) globally.

---

## Step 2: Register MCP Server & Skill

### Option A — Global Setup (Recommended for Orca / Codex / Claude Code: One Install Covers All Projects)

```bash
# Covers Orca (both Codex & Claude Code worktrees) across all repositories on this machine
cartex setup --global

# Or target specific terminals globally:
cartex setup --global --target orca      # ~/.codex/config.toml + ~/.claude.json + global Skills & Claude hooks
cartex setup --global --target codex     # ~/.codex/config.toml + ~/.agents/skills/cartex/SKILL.md
cartex setup --global --target claude    # ~/.claude.json + ~/.claude/skills + ~/.claude/settings.json hooks
cartex setup --global --target cursor    # ~/.cursor/mcp.json + ~/.agents/skills/cartex/SKILL.md
cartex setup --global --target all       # All supported global configs
```

> Global registration uses `args = ["mcp"]` (no hardcoded `--dir`), so every project or Orca worktree automatically binds to its own repository root and supports dynamic MCP `roots`.

### Option B — Project-Level Setup (Commit to Git for Team Sharing)

```bash
cartex setup --project                   # .mcp.json + .codex/config.toml + .agents/skills/cartex/SKILL.md
cartex setup --target claude             # or: orca | codex | cursor | vscode | chatgpt | all
cartex setup --project --dry-run         # Preview without writing files
```

### Option C — Native Plugins (Full Hook & Side-Pane Support)

- **Orca Desktop** (native right-sidebar Canvas, Multi-Worktree Overlay + Conflict Radar, dual local/remote Hub router, and `agent.tool.before` / `editor.save.before` governance hooks):
  ```bash
  mkdir -p /tmp/orca-cartex && \
    curl -fSL https://github.com/diaochangyu/Cartex/releases/download/v0.1.6/cartex-orca-plugin-v0.1.6.tar.gz \
    | tar -xz -C /tmp/orca-cartex && \
    orca plugin install /tmp/orca-cartex
  ```
- **Antigravity** (global, covers all projects with native MCP Apps side pane + full Hooks):
  ```bash
  mkdir -p ~/.gemini/config/plugins/cartex && \
    curl -fSL https://github.com/diaochangyu/Cartex/releases/download/v0.1.6/cartex-agy-plugin-v0.1.6.tar.gz \
    | tar -xz -C ~/.gemini/config/plugins/cartex
  ```
- **Claude Code**: `cartex setup --global --target claude` automatically wires `~/.claude/settings.json` hooks once `cartex-hook` is installed in Step 1 (or extract `cartex-claude-plugin-v0.1.6.tar.gz` from [Releases](https://github.com/diaochangyu/Cartex/releases/tag/v0.1.6)).

### Option D — Headless Linux Server Single-Port Hub (Behind Nginx 443)

Run **one** permanent Cartex Canvas process for all repositories on a headless server behind an existing HTTPS reverse proxy (supports both subdomain `https://cartex.example.com` and subpath `https://example.com/cartex`):

```bash
cartex serve --no-open --port 4173 \
  --hub ~/workspace \
  --public-origin https://example.com/cartex \
  --token "<your-32-char-secret>"
```

---

## Step 3: Verify Installation & Stop

1. Confirm `cartex --help` succeeds and report the exact config files created/updated.
2. Tell the user how to start using Cartex whenever they are ready to map a project:
   - Run `cartex serve` (or call `cartex_canvas` in Antigravity) to open the interactive Canvas — if the repo has no `.cartex/` yet, the Canvas shows a one-click **Cold-Start** prompt card and automatically hot-reloads once `.cartex/` is created.
   - In **Orca**, open the `cartex serve` URL in Orca's embedded browser:
     ```bash
     orca tab create --url "<url-from-cartex-serve>" --split right --json
     ```
