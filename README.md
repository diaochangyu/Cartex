# Cartex

**A shared architecture map for humans and AI coding agents.**

[中文文档 (README.zh-CN.md)](./README.zh-CN.md) · [Agent Auto-Install Guide (INSTALL.md)](./INSTALL.md) · [GitHub Releases](https://github.com/diaochangyu/Cartex/releases)

Cartex maintains a version-controlled **Intent Graph** (`.cartex/`) alongside a deterministic **Reality Graph** derived directly from your codebase and test suites. It gives AI coding agents compact, boundary-aware context slices before they touch code, gates architectural changes behind human approval, and verifies locked modules with deterministic probes.

---

## Why Cartex?

- **Intent vs. Reality Reconciliation**: Deterministic static probes scan **TypeScript/JavaScript**, **Python**, **Go**, and **Rust** repositories to detect undeclared dependencies, rule violations, contract drift, and unowned source files.
- **Human-in-the-Loop Governance (ADR-0003 & ADR-0019)**:
  - AI agents read slices (`cartex_slice`), inspect contract impact (`cartex_impact`), query Git architecture history (`cartex_history`), propose graph changes (`cartex_propose`), and run probes (`cartex_verify`) — they **cannot** directly edit `.cartex/`, lock modules, or self-approve locked proposals.
  - Human governance tools (`cartex_app_*`) are strictly isolated from non-MCP-App hosts (Fail-Closed by default) and protected by separate read/write tokens in local Web Canvas mode.
- **Interactive Architecture Canvas & Time Machine v2**:
  - React Flow + ELK nested layout with persistent bottom status bar, workspace switcher/pin lock, proposal review, and single/batch note submission to AI.
  - **Time Machine v2**: Top-unified studio bar with heat-track scrubbing, **Canonical Super-Graph** zero-jump layout across Git commits, **A⇄B** cross-version & `WORKING` uncommitted diff, clickable **Ghost** removed-node snapshots, lazy inline **contract unified diff**, single-module archaeology, and AI-accessible `cartex_history`.
- **HostAdapter SPI Across 7 AI Coding Terminals (ADR-0020)**: Antigravity, Claude Code, Orca, Cursor, Codex, VS Code, and ChatGPT Desktop.

---

## Quick Start (1 Minute)

Requires **Node.js >= 22.18**.

### Step 1: Install Cartex CLI & Hook Binary from GitHub Releases

> Note: We distribute `v0.1.0` directly via GitHub Releases (do **not** run `npx cartex` from npmjs.org, where an unrelated package owns that name).

```bash
npm i -g https://github.com/diaochangyu/Cartex/releases/download/v0.1.0/cartex-0.1.0.tgz
```

This installs both `cartex` (CLI + MCP Server + Web Canvas) and `cartex-hook` (governance hook binary) globally, enabling instant offline startup across all terminals.

### Step 2: Configure Your Repository

```bash
# Generic project setup (.mcp.json + .codex/config.toml + .agents/skills/cartex/SKILL.md)
cartex setup --project

# Or target a specific terminal:
cartex setup --target orca     # Orca (Codex/Claude worktrees + embedded browser)
cartex setup --target codex    # Codex (.codex/config.toml + Skill)
cartex setup --target claude   # Claude Code (.mcp.json + Hooks + Skill)
cartex setup --target cursor   # Cursor (.cursor/mcp.json + Rules + Skill)
cartex setup --target vscode   # VS Code (.vscode/mcp.json + Skill)
cartex setup --target all      # All project-level configs
```

Or hand installation directly to your AI coding agent:

> Read `https://raw.githubusercontent.com/diaochangyu/Cartex/main/INSTALL.md` and install/configure Cartex for this repository.

### Step 3: Cold-Start & Open the Interactive Canvas

1. Ask your agent to run `cartex_infer(action: "prepare")` followed by `cartex_infer(action: "apply", ...)` to create `.cartex/`.
2. Open the interactive architecture canvas:

```bash
cartex serve
```

- **Antigravity**: Install `cartex-agy-plugin-v0.1.0.tar.gz` into `~/.gemini/config/plugins/cartex/` — the Cartex Canvas opens natively inside the side pane via MCP Apps (`cartex_canvas`).
- **Orca**: Open the local `cartex serve` URL directly inside Orca's embedded browser:
  ```bash
  orca tab create --url "<url-from-cartex-serve>" --split right --json
  ```

---

## Multi-Terminal Support Matrix

| Terminal | MCP Transport | Governance Hooks / Rules | Interactive Canvas |
| :--- | :--- | :--- | :--- |
| **Antigravity** | `stdio` (`--app-tools=enabled`) | Native Hooks (`PreToolUse`/`SessionStart`/`PostInvocation`/`Stop`) + Rules + Skill | Native MCP Apps Side Pane |
| **Claude Code** | `stdio` (`--app-tools=auto`) | Claude Code Hooks (`cartex-hook --host=claude`) + Skill | `cartex serve` / read-only `cartex_canvas` URL |
| **Orca** | `stdio` (`--app-tools=auto`) | Project `.mcp.json` + `.codex/config.toml` + `.agents/skills/cartex/` | `cartex serve` + `orca tab create` (dynamic port per worktree) |
| **Cursor** | `stdio` (`--app-tools=auto`) | `.cursor/mcp.json` + `.cursor/rules/cartex.mdc` + Skill | `cartex serve` |
| **Codex** | `stdio` (`--app-tools=auto`) | `.codex/config.toml` + `.agents/skills/cartex/SKILL.md` | `cartex serve` |
| **VS Code** | `stdio` (`--app-tools=auto`) | `.vscode/mcp.json` (`servers`) + Skill | `cartex serve` |
| **ChatGPT Desktop** | Streamable HTTP (`cartex mcp --transport http`) | Auto-generated Bearer Token + `app-tools` disabled | Local-only `cartex serve` (isolated port, never exposed via tunnel) |

---

## Core CLI Commands

```bash
cartex validate [dir] [--base ref]      # Validate .cartex/ intent graph & detect ID renames
cartex scan [--dir d]                   # Scan TS/JS, Python, Go, Rust dependencies & reconcile
cartex verify [node] [--dir d]          # Run verify_cmd probes & update verified maturity
cartex slice <id> [--dir d]             # Print compact module context slice
cartex impact <id>[#iface] [--dir d]    # Compute one-hop stale & transitive impact
cartex infer <repo>                     # Cold-start .cartex/ draft from an existing codebase
cartex serve [--port 0] [--dir d]       # Launch local HTTP/SSE interactive canvas
cartex mcp [--transport stdio|http]     # Start Cartex MCP Server
cartex setup [--target ...] [--dry-run] # Idempotent project-level multi-terminal setup
```

---

## Development (Monorepo)

```bash
pnpm install
pnpm -r build
pnpm run build:release
pnpm typecheck
pnpm test
pnpm exec cartex validate && pnpm exec cartex scan
```

## License

[MIT](./LICENSE)
