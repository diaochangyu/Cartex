import React from "react";
import type { CanvasMode, CanvasState } from "@cartex/core";

export interface ToolbarProps {
  state: CanvasState;
  mode: CanvasMode;
  onModeChange: (mode: CanvasMode) => void;
  axisFilter: string;
  onAxisFilterChange: (axis: string) => void;
  onAutoLayout: () => void;
  onToggleSideTab: (tab: "inspector" | "proposals" | "notes") => void;
  sideTab: "inspector" | "proposals" | "notes";
  error?: string | null;
}

const MODES: { id: CanvasMode; label: string }[] = [
  { id: "overview", label: "概览" },
  { id: "impact", label: "影响" },
  { id: "diff", label: "对账" },
  { id: "proposals", label: "提议" },
];

export function Toolbar({
  state,
  mode,
  onModeChange,
  axisFilter,
  onAxisFilterChange,
  onAutoLayout,
  onToggleSideTab,
  sideTab,
  error,
}: ToolbarProps) {
  const activeProposals = state.proposals.filter((p) => p.status === "pending" || p.status === "applied").length;
  const openNotes = state.notes.filter((n) => n.status === "open" || n.status === "addressed").length;

  const axisOptions: string[] = ["kind:module", "kind:data", "kind:external", "kind:spike"];
  for (const [axis, def] of Object.entries(state.system.axes)) {
    for (const v of def.values) axisOptions.push(`${axis}:${v}`);
  }

  return (
    <header className="cx-toolbar">
      <div className="cx-toolbar-row">
        <strong className="cx-brand">{state.system.name}</strong>
        <nav className="cx-tabs" aria-label="视图模式">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`cx-tab ${mode === m.id ? "active" : ""}`}
              onClick={() => onModeChange(m.id)}
            >
              {m.label}
              {m.id === "proposals" && activeProposals > 0 ? <span className="cx-pill">{activeProposals}</span> : null}
            </button>
          ))}
        </nav>

        <select
          className="cx-select"
          aria-label="按维度筛选"
          value={axisFilter}
          onChange={(e) => onAxisFilterChange(e.target.value)}
        >
          <option value="">全部维度</option>
          {axisOptions.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>

        <button type="button" className="cx-btn" onClick={onAutoLayout}>
          自动布局
        </button>

        <div className="cx-side-switcher">
          <button
            type="button"
            className={`cx-btn ${sideTab === "inspector" ? "active" : ""}`}
            onClick={() => onToggleSideTab("inspector")}
          >
            详情
          </button>
          <button
            type="button"
            className={`cx-btn ${sideTab === "proposals" ? "active" : ""}`}
            onClick={() => onToggleSideTab("proposals")}
          >
            提议({activeProposals})
          </button>
          <button
            type="button"
            className={`cx-btn ${sideTab === "notes" ? "active" : ""}`}
            onClick={() => onToggleSideTab("notes")}
          >
            批注({openNotes})
          </button>
        </div>
      </div>

      <div className="cx-toolbar-meta">
        <span>v{state.version}</span>
        <span>节点 {state.nodes.length}</span>
        <span>依赖 {state.edges.length}</span>
        {state.reconcile ? (
          <span>
            对账 违规:{state.reconcile.counts.violation} 覆盖:{Math.round(state.reconcile.coverage.ownedRatio * 100)}%
          </span>
        ) : null}
        {state.milestones.map((m) => (
          <span key={m.id} className="cx-milestone">
            {m.name} {m.reached}/{m.total}
          </span>
        ))}
        {error ? <span className="cx-error">{error}</span> : null}
      </div>
    </header>
  );
}
