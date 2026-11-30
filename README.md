# Cartex

**A shared architecture map for humans and AI coding agents.**

[中文文档 (README.zh-CN.md)](./README.zh-CN.md) · [Agent Auto-Install Guide (INSTALL.md)](./INSTALL.md)

Cartex maintains a version-controlled **Intent Graph** (`.cartex/`) alongside a deterministic **Reality Graph** derived directly from your codebase and test suites. It gives AI coding agents compact, boundary-aware context slices before they touch code, gates architectural changes behind human approval, and verifies locked modules with deterministic probes.

---

## Why Cartex?

- **Intent vs. Reality Reconciliation**: Deterministic static probes scan **TypeScript/JavaScript**, **Python**, **Go**, and **Rust** repositories to detect undeclared dependencies, rule violations, contract drift, and unowned source files.
- **Human-in-the-Loop Governance (ADR-0003 & ADR-0019)**:
  - AI agents read slices (`cartex_slice`), inspect contract impact (`cartex_impact`), propose graph changes (`cartex_propose`), and run probes (`cartex_verify`) — they **cannot** directly edit `.cartex/`, lock modules, or self-approve locked proposals.
  - Human governance tools (`cartex_app_*`) are strictly isolated from non-MCP-App hosts (Fail-Closed by default) and protected by separate read/write tokens in local Web Canvas mode.
- **Interactive Architecture Canvas & Time Machine**: React Flow + ELK nested layout, proposal review, inline & batch note submission to AI, and read-only Git history replay with structural graph diffs.
- **Works Across 7 AI Coding Terminals**: Antigravity, Claude Code, Orca, Cursor, Codex, VS Code, and ChatGPT Desktop.

---

## Quick Start (1 Minute)

Requires **Node.js >= 22.18**.

### Option 1: One-Command Project Setup

```bash
npx -y cartex setup --project
```

Or target a specific terminal:

```bash
npx -y cartex setup --target claude   # or: cursor | codex | vscode | orca | chatgpt | all
```

### Option 2: 1-Sentence Agent Auto-Install

Paste this into your AI coding agent:

> Read `INSTALL.md` in the Cartex repository and configure Cartex for this project using `npx -y cartex setup`.

### Open the Interactive Canvas

```bash
npx -y cartex serve
```

In **Antigravity**, the Cartex Canvas opens natively inside the side pane via MCP Apps.  
In **Orca**, you can open the local canvas URL directly inside Orca's embedded browser:

```bash
orca tab create --url "<url-from-cartex-serve>" --split right --json
```

---

## Multi-Terminal Support Matrix

| Terminal | MCP Transport | Governance Hooks / Rules | Interactive Canvas |
| :--- | :--- | :--- | :--- |
| **Antigravity** | `stdio` (`--app-tools=enabled`) | Native Hooks (`PreToolUse`/`SessionStart`/`Stop`) + Rules + Skill | Native MCP Apps Side Pane |
| **Claude Code** | `stdio` (`--app-tools=auto`) | Claude Code Hooks (`cartex-hook --host=claude`) + Skill | `npx cartex serve` / read-only `cartex_canvas` URL |
| **Orca** | `stdio` (`--app-tools=auto`) | Project `.mcp.json` + `.codex/config.toml` + `.agents/skills/cartex/` | `npx cartex serve` + `orca tab create` (dynamic port per worktree) |
| **Cursor** | `stdio` (`--app-tools=auto`) | `.cursor/mcp.json` + `.cursor/rules/cartex.mdc` + Skill | `npx cartex serve` |
| **Codex** | `stdio` (`--app-tools=auto`) | `.codex/config.toml` + `.agents/skills/cartex/SKILL.md` | `npx cartex serve` |
| **VS Code** | `stdio` (`--app-tools=auto`) | `.vscode/mcp.json` (`servers`) + Skill | `npx cartex serve` |
| **ChatGPT Desktop** | Streamable HTTP (`cartex mcp --transport http`) | Auto-generated Bearer Token + `app-tools` disabled | Local-only `npx cartex serve` (isolated port, never exposed via tunnel) |

---

## Core CLI Commands

```bash
cartex validate [dir] [--base ref]     # Validate .cartex/ intent graph & detect ID renames
cartex scan [--dir d]                  # Scan TS/JS, Python, Go, Rust dependencies & reconcile
cartex verify [node] [--dir d]         # Run verify_cmd probes & update verified maturity
cartex slice <id> [--dir d]            # Print compact module context slice
cartex impact <id>[#iface] [--dir d]   # Compute one-hop stale & transitive impact
cartex infer <repo>                    # Cold-start .cartex/ draft from an existing codebase
cartex serve [--port 0] [--dir d]      # Launch local HTTP/SSE interactive canvas
cartex mcp [--transport stdio|http]    # Start Cartex MCP Server
cartex setup [--target ...] [--dry-run]# Idempotent project-level multi-terminal setup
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
