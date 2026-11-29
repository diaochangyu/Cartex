// MCP Server 运行时状态：定位 .cartex/、维护单调版本号、加载运行时快照与构建画布状态。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  IntentStore,
  alignmentReport,
  reconcile,
  validate,
  type CanvasState,
  type CoverageMatrix,
  type IntentGraph,
  type LayoutData,
  type Maturity,
  type MilestoneProgress,
  type Proposal,
  type RealityGraph,
  type ReconcileResult,
} from "@cartex/core";

const MATURITY_RANK: Record<Maturity, number> = {
  draft: 0,
  stale: 1,
  locked: 2,
  verified: 3,
  deprecated: -1,
};

/** 从给定路径定位 `.cartex/`：接受 `.cartex` 目录本身、仓库根目录，或向上查找。 */
export function resolveCartexDir(inputDir?: string): string {
  const start = resolve(inputDir ?? process.cwd());
  if (existsSync(join(start, "system.yaml"))) return start;
  if (existsSync(join(start, ".cartex", "system.yaml"))) return join(start, ".cartex");
  for (let dir = start; ; dir = dirname(dir)) {
    const candidate = join(dir, ".cartex");
    if (existsSync(join(candidate, "system.yaml"))) return candidate;
    if (dirname(dir) === dir) return join(start, ".cartex");
  }
}

export function computeMilestoneProgress(graph: IntentGraph): MilestoneProgress[] {
  const out: MilestoneProgress[] = [];
  for (const m of [...graph.milestones.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const remaining: MilestoneProgress["remaining"] = [];
    let reached = 0;
    const entries = Object.entries(m.targets).sort(([a], [b]) => a.localeCompare(b));
    for (const [nodeId, target] of entries) {
      const node = graph.nodes.get(nodeId);
      if (!node || node.kind !== "module") {
        remaining.push({ node: nodeId, current: "missing", target });
        continue;
      }
      if (MATURITY_RANK[node.maturity] >= MATURITY_RANK[target]) {
        reached++;
      } else {
        remaining.push({ node: nodeId, current: node.maturity, target });
      }
    }
    out.push({
      id: m.id,
      name: m.name,
      ...(m.summary !== undefined ? { summary: m.summary } : {}),
      ...(m.due !== undefined ? { due: m.due } : {}),
      total: entries.length,
      reached,
      remaining,
    });
  }
  return out;
}

function collectDiskDigest(dir: string, relBase = "", parts: string[] = []): string[] {
  if (!existsSync(dir)) return parts;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const full = join(dir, e.name);
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    if (e.isDirectory()) {
      collectDiskDigest(full, rel, parts);
    } else if (e.isFile()) {
      const st = statSync(full);
      parts.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    }
  }
  return parts;
}

export class CartexRuntime {
  readonly cartexDir: string;
  readonly repoRoot: string;
  readonly store: IntentStore;
  readonly canvasHtmlPath?: string;

  private _version = 1;
  private _lastDigest = "";

  constructor(cartexDir: string, repoRoot?: string, canvasHtmlPath?: string) {
    this.cartexDir = resolve(cartexDir);
    this.repoRoot = resolve(repoRoot ?? dirname(this.cartexDir));
    this.store = new IntentStore(this.cartexDir);
    if (canvasHtmlPath !== undefined) this.canvasHtmlPath = canvasHtmlPath;
    this._lastDigest = this.computeDiskDigest();
  }

  get proposalsDir(): string {
    return join(this.cartexDir, ".runtime", "proposals");
  }

  get verifyDir(): string {
    return join(this.cartexDir, ".runtime", "verify");
  }

  get realityPath(): string {
    return join(this.cartexDir, ".runtime", "reality.json");
  }

  get layoutPath(): string {
    return join(this.cartexDir, "layout.json");
  }

  private computeDiskDigest(): string {
    const parts = collectDiskDigest(this.cartexDir);
    return createHash("sha1").update(parts.join("\n")).digest("hex");
  }

  /** 主动递增版本号（写操作后调用）。 */
  bumpVersion(): number {
    this._version += 1;
    this._lastDigest = this.computeDiskDigest();
    return this._version;
  }

  /** 读取当前版本号；若磁盘上发生外部修改（如 CLI 或手工编辑），自动递增版本号。 */
  getVersion(): number {
    const digest = this.computeDiskDigest();
    if (digest !== this._lastDigest) {
      this._lastDigest = digest;
      this._version += 1;
    }
    return this._version;
  }

  readLayout(): LayoutData {
    if (!existsSync(this.layoutPath)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.layoutPath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as LayoutData) : {};
    } catch {
      return {};
    }
  }

  saveLayout(layout: LayoutData): void {
    mkdirSync(this.cartexDir, { recursive: true });
    writeFileSync(this.layoutPath, `${JSON.stringify(layout, null, 2)}\n`, "utf8");
    this.bumpVersion();
  }

  readReality(): RealityGraph | undefined {
    if (!existsSync(this.realityPath)) return undefined;
    try {
      return JSON.parse(readFileSync(this.realityPath, "utf8")) as RealityGraph;
    } catch {
      return undefined;
    }
  }

  readCoverageAll(): Record<string, CoverageMatrix> {
    const out: Record<string, CoverageMatrix> = {};
    if (!existsSync(this.verifyDir)) return out;
    for (const f of readdirSync(this.verifyDir).filter((x) => x.endsWith(".json")).sort()) {
      try {
        const m = JSON.parse(readFileSync(join(this.verifyDir, f), "utf8")) as CoverageMatrix;
        if (m && typeof m.node === "string") out[m.node] = m;
      } catch {
        // 忽略损坏的运行时缓存文件
      }
    }
    return out;
  }

  listProposals(): Proposal[] {
    if (!existsSync(this.proposalsDir)) return [];
    const out: Proposal[] = [];
    for (const f of readdirSync(this.proposalsDir).filter((x) => x.endsWith(".json")).sort()) {
      try {
        out.push(JSON.parse(readFileSync(join(this.proposalsDir, f), "utf8")) as Proposal);
      } catch {
        // 忽略损坏的提议文件
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  readProposal(id: string): Proposal | null {
    const file = join(this.proposalsDir, `${id}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8")) as Proposal;
  }

  writeProposal(proposal: Proposal): void {
    mkdirSync(this.proposalsDir, { recursive: true });
    writeFileSync(join(this.proposalsDir, `${proposal.id}.json`), `${JSON.stringify(proposal, null, 2)}\n`, "utf8");
  }

  buildCanvasState(): CanvasState {
    const version = this.getVersion();
    const { graph, issues: readIssues } = this.store.read();
    const valIssues = validate(graph, { root: this.cartexDir, repoRoot: this.repoRoot });
    const alignment = alignmentReport(graph);
    const reality = this.readReality();
    const rec: ReconcileResult | undefined = reality ? reconcile(graph, reality) : undefined;
    return {
      version,
      system: graph.system,
      nodes: [...graph.nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: [...graph.edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
      milestones: computeMilestoneProgress(graph),
      notes: [...graph.notes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      alignment,
      ...(reality ? { reality } : {}),
      ...(rec ? { reconcile: rec } : {}),
      coverage: this.readCoverageAll(),
      proposals: this.listProposals(),
      layout: this.readLayout(),
      issues: [...readIssues, ...valIssues],
    };
  }
}
