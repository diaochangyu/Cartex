import React, { useEffect, useRef, useState } from "react";
import type { CanvasMode, CanvasState } from "@cartex/core";
import type { LayoutDirection } from "../layout/elk.ts";

export interface ToolbarProps {
  state: CanvasState;
  mode: CanvasMode;
  onModeChange: (mode: CanvasMode) => void;
  axisFilter: string;
  onAxisFilterChange: (axis: string) => void;
  onAutoLayout: () => void;
  onToggleSideTab: (tab: "inspector" | "proposals" | "notes") => void;
  sideTab: "inspector" | "proposals" | "notes";
  compact?: boolean;
  direction?: LayoutDirection;
  onToggleDirection?: () => void;
  onOpenGlobalNote?: () => void;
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
  compact = false,
  direction = "RIGHT",
  onToggleDirection,
  onOpenGlobalNote,
  error,
}: ToolbarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const compactHeaderRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && compactHeaderRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const activeProposals = state.proposals.filter((p) => p.status === "pending" || p.status === "applied").length;
  const openNotes = state.notes.filter((n) => n.status === "open" || n.status === "addressed").length;
  const violations = state.reconcile?.counts.violation ?? 0;

  const axisOptions: string[] = ["kind:module", "kind:data", "kind:external", "kind:spike"];
  for (const [axis, def] of Object.entries(state.system.axes)) {
    for (const v of def.values) axisOptions.push(`${axis}:${v}`);
  }

  if (compact) {
    return (
      <header ref={compactHeaderRef} className="cx-toolbar cx-toolbar-compact">
        <div className="cx-toolbar-row cx-toolbar-row-compact">
          <nav className="cx-tabs" aria-label="视图模式">
            {MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`cx-tab ${mode === m.id ? "active" : ""}`}
                onClick={() => {
                  setMenuOpen(false);
                  onModeChange(m.id);
                }}
              >
                {m.label}
                {m.id === "diff" && violations > 0 ? <span className="cx-pill cx-pill-danger">{violations}</span> : null}
                {m.id === "proposals" && activeProposals > 0 ? <span className="cx-pill">{activeProposals}</span> : null}
              </button>
            ))}
          </nav>

          <div className="cx-toolbar-right">
            {onToggleDirection ? (
              <button
                type="button"
                className="cx-btn cx-btn-icon"
                title={direction === "DOWN" ? "当前纵向布局，点击切横向" : "当前横向布局，点击切纵向"}
                onClick={onToggleDirection}
              >
                {direction === "DOWN" ? "↓" : "→"}
              </button>
            ) : null}
            <button
              type="button"
              className={`cx-btn cx-btn-icon ${menuOpen || axisFilter || openNotes > 0 ? "cx-btn-has-dot" : ""}`}
              aria-label="更多操作与系统信息"
              title="筛选、布局、批注与系统信息"
              onClick={() => setMenuOpen((o) => !o)}
            >
              ⋯
            </button>
          </div>
        </div>

        {menuOpen ? (
          <div className="cx-more-menu">
            <div className="cx-more-row">
              <strong>{state.system.name}</strong>
              <span className="cx-muted">
                v{state.version} · 节点 {state.nodes.length} · 依赖 {state.edges.length}
              </span>
            </div>
            {state.reconcile ? (
              <div className="cx-muted">
                对账：违规 {state.reconcile.counts.violation} · 认领覆盖 {Math.round(state.reconcile.coverage.ownedRatio * 100)}%
              </div>
            ) : null}
            <div className="cx-more-row">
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
              <button
                type="button"
                className="cx-btn"
                onClick={() => {
                  onAutoLayout();
                  setMenuOpen(false);
                }}
              >
                自动布局
              </button>
            </div>
            <div className="cx-more-row">
              <button
                type="button"
                className={`cx-btn ${sideTab === "inspector" ? "active" : ""}`}
                onClick={() => {
                  onToggleSideTab("inspector");
                  setMenuOpen(false);
                }}
              >
                详情面板
              </button>
              <button
                type="button"
                className={`cx-btn ${sideTab === "proposals" ? "active" : ""}`}
                onClick={() => {
                  onToggleSideTab("proposals");
                  setMenuOpen(false);
                }}
              >
                提议({activeProposals})
              </button>
              <button
                type="button"
                className={`cx-btn ${sideTab === "notes" ? "active" : ""}`}
                onClick={() => {
                  onToggleSideTab("notes");
                  setMenuOpen(false);
                }}
              >
                批注({openNotes})
              </button>
              {onOpenGlobalNote ? (
                <button
                  type="button"
                  className="cx-btn"
                  onClick={() => {
                    onOpenGlobalNote();
                    setMenuOpen(false);
                  }}
                >
                  💬 全局批注
                </button>
              ) : null}
            </div>
            {state.milestones.length > 0 ? (
              <div className="cx-more-milestones">
                {state.milestones.map((m) => (
                  <span key={m.id} className="cx-milestone">
                    {m.name} {m.reached}/{m.total}
                  </span>
                ))}
              </div>
            ) : null}
            {state.system.principles.length > 0 ? (
              <details className="cx-more-details">
                <summary className="cx-muted">系统原则（{state.system.principles.length}）</summary>
                <ul className="cx-list">
                  {state.system.principles.map((p, i) => (
                    <li key={i} className="cx-muted">
                      · {p}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
        ) : null}

        {error ? <div className="cx-error-banner">{error}</div> : null}
      </header>
    );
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
              {m.id === "diff" && violations > 0 ? <span className="cx-pill cx-pill-danger">{violations}</span> : null}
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

        {onToggleDirection ? (
          <button
            type="button"
            className="cx-btn"
            title="切换纵向 / 横向布局"
            onClick={onToggleDirection}
          >
            {direction === "DOWN" ? "↓ 纵向" : "→ 横向"}
          </button>
        ) : null}

        <button type="button" className="cx-btn" onClick={onAutoLayout}>
          自动布局
        </button>

        {onOpenGlobalNote ? (
          <button type="button" className="cx-btn" onClick={onOpenGlobalNote}>
            💬 全局批注
          </button>
        ) : null}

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
