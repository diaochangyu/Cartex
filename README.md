# Cartex

**A shared architecture map for humans and AI coding agents.**

[中文文档 (README.zh-CN.md)](./README.zh-CN.md) · [Agent Auto-Install Protocol (INSTALL.md)](./INSTALL.md) · [GitHub Releases](https://github.com/diaochangyu/Cartex/releases)

> Keep an explicit, version-controlled **Intent Graph** (`.cartex/`) in sync with a deterministic **Reality Graph** scanned from your code and tests — so AI agents read compact architectural slices before coding, humans approve boundary & contract changes on a visual canvas, and deterministic probes verify every locked module.

![Cartex Interactive Architecture Canvas & Governance Inspector](./docs/assets/canvas-overview.png)

---

## 1-Sentence Install (Recommended — Let Your AI Agent Install It)

Copy and paste this single sentence into **Antigravity**, **Orca**, **Codex**, **Claude Code**, or **Cursor**:

```text
Read https://raw.githubusercontent.com/diaochangyu/Cartex/main/INSTALL.md and install Cartex globally on this machine for my current terminal.
```

> **One install covers every project**: Global setup (`cartex setup --global`) registers `cartex mcp` without a hardcoded `--dir`, so every repository and **Orca worktree** (Codex & Claude Code) automatically gets Cartex MCP + Skill + Hooks. Cold-start is **not** forced during install — when you first open Cartex in a repo without `.cartex/`, the Canvas guides you with a one-click cold-start flow.

<details>
<summary><b>Manual 2-Command Install (Node.js &gt;= 22.18)</b></summary>

> Note: We distribute directly via GitHub Releases (do **not** run `npx cartex` from npmjs.org, where an unrelated package owns that name).

```bash
# 1. Install `cartex` and `cartex-hook` globally (once per machine)
npm i -g https://github.com/diaochangyu/Cartex/releases/download/v0.1.7/cartex-0.1.7.tgz

# 2. Register globally across all projects (Orca / Codex / Claude Code)
cartex setup --global
# Or per-repo (team-shared in Git): cartex setup --project
# Or target a specific terminal: cartex setup --global --target orca|codex|claude|cursor|all
```

For **Orca Desktop** native sidebar plugin (Multi-Worktree Project Overlay + Conflict Radar + dual local/remote Hub router + governance Hooks):

```bash
mkdir -p /tmp/orca-cartex && \
  curl -fSL https://github.com/diaochangyu/Cartex/releases/download/v0.1.7/cartex-orca-plugin-v0.1.7.tar.gz \
  | tar -xz -C /tmp/orca-cartex && \
  orca plugin install /tmp/orca-cartex
```

For **Antigravity** native side-pane plugin (MCP Apps + Hooks):

```bash
mkdir -p ~/.gemini/config/plugins/cartex && \
  curl -fSL https://github.com/diaochangyu/Cartex/releases/download/v0.1.7/cartex-agy-plugin-v0.1.7.tar.gz \
  | tar -xz -C ~/.gemini/config/plugins/cartex
```

</details>

---

## Why Cartex?

### 1. Time Machine v2 — Zero-Jump Architecture Evolution & Contract Diff
Replay how your system architecture evolved across Git commits on a **Canonical Super-Graph** unified stage (surviving nodes stay rock-steady while scrubbing), compare **A⇄B** ranges or uncommitted `WORKING` changes, click **Ghost** removed nodes, and expand lazy line-level **Contract Unified Diffs** — all from a top-unified studio bar that never collides with the Inspector.

![Cartex Time Machine v2: Top-Unified Heat Track, A⇄B Range Diff, Ghost Removed Nodes & Inline Contract Diff](./docs/assets/canvas-timemachine.png)

### 2. Human-in-the-Loop Governance & Deterministic Reconciliation

```mermaid
flowchart LR
  A["Codebase & Tests<br/>(TS/JS · Python · Go · Rust)"] -->|cartex scan & verify| B["Reality Graph<br/>(Deterministic Probes)"]
  C["Intent Graph<br/>(.cartex/)"] <-->|Reconcile & Drift Detection| B
  C -->|cartex_slice / impact / history| D["AI Coding Agent<br/>(Codex · Claude · Orca · AGY · Cursor)"]
  D -->|cartex_propose / cartex_note| E["Cartex Canvas<br/>(Human Approval & Maturity Lock)"]
  E -->|Approved Graph Updates| C
```

- **Multi-Language Static Probes (`LanguageProbe` SPI)**: Scans **TypeScript/JavaScript**, **Python**, **Go**, and **Rust** repositories to catch undeclared imports, architecture layer violations, unowned source files, and stale contracts.
- **Strict Permission Isolation (ADR-0003 & ADR-0019)**:
  - AI agents call `cartex_overview`, `cartex_slice`, `cartex_impact`, `cartex_history`, `cartex_propose`, `cartex_note`, `cartex_verify`, `cartex_infer`, `cartex_canvas` — they **cannot** directly edit `.cartex/`, lock modules, or self-approve locked proposals.
  - Human governance tools (`cartex_app_*`) are Fail-Closed hidden on non-MCP-App hosts, and local Web Canvas (`cartex serve`) isolates read-only share links from write governance tokens.
- **Interactive Cold-Start When You Need It**: Open `cartex serve` (or `cartex_canvas` in Antigravity) inside any uninitialized repo to trigger cold-start by clicking directly in the Canvas UI — the canvas automatically hot-reloads once `.cartex/` lands.

---

## Multi-Terminal Support Matrix (HostAdapter SPI · ADR-0020)

| Terminal | Global (All Projects) | Project-Level (Git) | Interactive Canvas |
| :--- | :--- | :--- | :--- |
| **Antigravity** | Native plugin (`~/.gemini/config/plugins/cartex/`) | — | Native MCP Apps Side Pane (`cartex_canvas`) |
| **Orca** | Native plugin (`cartex-orca-plugin`) + `cartex setup --global --target orca` | `cartex setup --target orca` | Native Orca Sidebar Panel (Multi-Worktree Overlay + Remote Hub Router) |
| **Codex** | `cartex setup --global --target codex` | `cartex setup --target codex` | `cartex serve` |
| **Claude Code** | `cartex setup --global --target claude` (auto-wires `cartex-hook`) | `cartex setup --target claude` | `cartex serve` / read-only `cartex_canvas` URL |
| **Cursor** | `cartex setup --global --target cursor` | `cartex setup --target cursor` | `cartex serve` |
| **VS Code** | — | `cartex setup --target vscode` | `cartex serve` |
| **ChatGPT Desktop** | `cartex mcp --transport http --port 3847` (Bearer Token, `app-tools` off) | — | Local-only `cartex serve` (never exposed via tunnel) |

---

## Core CLI Commands

```bash
cartex setup --global [--target ...]    # Machine-wide setup covering all repos & Orca worktrees
cartex setup --project [--target ...]   # Idempotent per-repo setup (commit to Git for teams)
cartex serve [--port 0] [--dir d]       # Launch local interactive Canvas & Time Machine v2
cartex infer <repo>                     # Quick deterministic cold-start draft (.cartex/)
cartex validate [dir] [--base ref]      # Validate .cartex/ intent graph & detect ID renames
cartex scan [--dir d]                   # Scan TS/JS, Python, Go, Rust dependencies & reconcile
cartex verify [node] [--dir d]          # Run verify_cmd probes & update verified maturity
cartex slice <id> [--dir d]             # Print compact module context slice
cartex impact <id>[#iface] [--dir d]    # Compute one-hop stale & transitive impact
cartex mcp [--transport stdio|http]     # Start Cartex MCP Server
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
