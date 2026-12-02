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
  onOpenSearch?: () => void;
  readOnly?: boolean;
  timelineOpen?: boolean;
  onToggleTimeline?: () => void;
  hasPersonalLayoutOverride?: boolean;
  onSaveSharedLayout?: () => void;
  onResetPersonalLayout?: () => void;
  verifying?: boolean;
  onVerifyAll?: () => void;
  moreMenuOpen?: boolean;
  onMoreMenuOpenChange?: (open: boolean) => void;
  cartexVersion?: string;
  updateAvailableVersion?: string | null;
  onOpenUpgradeMenu?: () => void;
  error?: string | null;
}

const MODES: { id: CanvasMode; label: string; title: string }[] = [
  { id: "overview", label: "概览", title: "概览模式：查看意图图全局模块、成熟度与依赖关系" },
  { id: "impact", label: "影响", title: "影响模式：点击任意节点高亮下游受影响模块（直接过期/未对齐/间接波及）" },
  { id: "diff", label: "对账", title: "对账模式（意图 ⇄ 现实）：比对意图图与代码现实图，标出未落地、无法观测与违规依赖" },
  { id: "proposals", label: "提议", title: "提议模式：高亮 AI 待审提议涉及的模块与依赖" },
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
  onOpenSearch,
  readOnly = false,
  timelineOpen = false,
  onToggleTimeline,
  hasPersonalLayoutOverride = false,
  onSaveSharedLayout,
  onResetPersonalLayout,
  verifying = false,
  onVerifyAll,
  moreMenuOpen,
  onMoreMenuOpenChange,
  cartexVersion,
  updateAvailableVersion,
  onOpenUpgradeMenu,
  error,
}: ToolbarProps) {
  const [internalMenuOpen, setInternalMenuOpen] = useState(false);
  const compactHeaderRef = useRef<HTMLElement | null>(null);
  const isControlledMenu = moreMenuOpen !== undefined && onMoreMenuOpenChange !== undefined;
  const menuOpen = isControlledMenu ? moreMenuOpen : internalMenuOpen;
  const setMenuOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const val = typeof next === "function" ? next(menuOpen) : next;
    if (isControlledMenu) {
      onMoreMenuOpenChange(val);
    } else {
      setInternalMenuOpen(val);
    }
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && compactHeaderRef.current?.contains(target)) return;
      if (isControlledMenu) {
        onMoreMenuOpenChange(false);
      } else {
        setInternalMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !isControlledMenu) {
        setInternalMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    if (!isControlledMenu) {
      window.addEventListener("keydown", onKeyDown);
    }
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      if (!isControlledMenu) {
        window.removeEventListener("keydown", onKeyDown);
      }
    };
  }, [menuOpen, isControlledMenu, onMoreMenuOpenChange]);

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
            {MODES.map((m) => {
              const disabledInHistory = readOnly && (m.id === "diff" || m.id === "proposals");
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`cx-tab ${mode === m.id ? "active" : ""}`}
                  disabled={disabledInHistory}
                  title={disabledInHistory ? "历史只读快照仅支持概览与影响分析模式" : m.title}
                  onClick={() => {
                    if (disabledInHistory) return;
                    setMenuOpen(false);
                    onModeChange(m.id);
                  }}
                >
                  {m.label}
                  {!readOnly && m.id === "diff" && violations > 0 ? (
                    <span className="cx-pill cx-pill-danger" title={`存在 ${violations} 项对账违规`}>
                      {violations}
                    </span>
                  ) : null}
                  {!readOnly && m.id === "proposals" && activeProposals > 0 ? (
                    <span className="cx-pill" title={`存在 ${activeProposals} 条待审或待阅提议`}>
                      {activeProposals}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div className="cx-toolbar-right">
            {onToggleTimeline ? (
              <button
                type="button"
                className={`cx-btn cx-btn-icon ${timelineOpen ? "active" : ""}`}
                aria-label="切换架构历史时间轴"
                aria-pressed={timelineOpen}
                title={timelineOpen ? "退出历史时间轴" : "打开架构历史时间轴（只读回放 Git 提交）"}
                onClick={() => {
                  setMenuOpen(false);
                  onToggleTimeline();
                }}
              >
                🕒
              </button>
            ) : null}
            {onOpenSearch ? (
              <button
                type="button"
                className="cx-btn cx-btn-icon"
                data-search-trigger="true"
                aria-label="快速定位节点"
                title="快速定位节点（支持折叠子模块，快捷键 /）"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSearch();
                }}
              >
                🔍
              </button>
            ) : null}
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
              title="展开维度筛选、自动布局、批注与系统信息"
              onClick={() => setMenuOpen((o) => !o)}
            >
              ⋯
            </button>
          </div>
        </div>

        {menuOpen ? (
          <div className="cx-more-menu" data-no-selection-note="true">
            <div className="cx-more-row">
              <strong>{state.system.name}</strong>
              <span className="cx-muted">
                节点 {state.nodes.length} · 依赖 {state.edges.length}
                {cartexVersion ? (
                  <>
                    {" · "}
                    {onOpenUpgradeMenu ? (
                      <button
                        type="button"
                        className="cx-link"
                        title="查看 Cartex 版本与更新状态"
                        onClick={() => {
                          setMenuOpen(false);
                          onOpenUpgradeMenu();
                        }}
                      >
                        Cartex v{cartexVersion}
                        {updateAvailableVersion ? ` ↑ v${updateAvailableVersion}` : ""}
                      </button>
                    ) : (
                      `Cartex v${cartexVersion}`
                    )}
                  </>
                ) : null}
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
                title="按节点类型或自定义轴筛选高亮节点"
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
              {!readOnly ? (
                <button
                  type="button"
                  className="cx-btn"
                  title="使用 ELK 自动重排当前视图中的节点位置（支持撤销）"
                  onClick={() => {
                    onAutoLayout();
                    setMenuOpen(false);
                  }}
                >
                  自动布局
                </button>
              ) : null}
            </div>
            {!readOnly && (onVerifyAll || onSaveSharedLayout || (hasPersonalLayoutOverride && onResetPersonalLayout)) ? (
              <div className="cx-more-row">
                {onVerifyAll ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-primary"
                    disabled={verifying}
                    title="原地运行全仓探针验真（cartex_verify），自动流转成熟度并重新对齐"
                    onClick={() => {
                      onVerifyAll();
                      setMenuOpen(false);
                    }}
                  >
                    {verifying ? "验真中…" : "▶ 全仓验真"}
                  </button>
                ) : null}
                {onSaveSharedLayout ? (
                  <button
                    type="button"
                    className="cx-btn"
                    title="将当前节点坐标写入团队共享的 .cartex/layout.json 并清除个人覆盖"
                    onClick={() => {
                      onSaveSharedLayout();
                      setMenuOpen(false);
                    }}
                  >
                    💾 保存为共享布局
                  </button>
                ) : null}
                {hasPersonalLayoutOverride && onResetPersonalLayout ? (
                  <button
                    type="button"
                    className="cx-btn"
                    title="清除个人布局覆盖（.runtime/ui-state.json），恢复团队共享 layout.json"
                    onClick={() => {
                      onResetPersonalLayout();
                      setMenuOpen(false);
                    }}
                  >
                    ↺ 重置为共享布局
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="cx-more-row">
              <button
                type="button"
                className={`cx-btn ${sideTab === "inspector" ? "active" : ""}`}
                title="打开详情检查器（查看节点、连线或系统信息）"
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
                title="打开 AI 提议审阅面板"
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
                title="打开全部批注收件箱"
                onClick={() => {
                  onToggleSideTab("notes");
                  setMenuOpen(false);
                }}
              >
                批注({openNotes})
              </button>
              {!readOnly && onOpenGlobalNote ? (
                <button
                  type="button"
                  className="cx-btn"
                  title="添加系统级全局批注（不绑定特定节点或连线）"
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
                  <span
                    key={m.id}
                    className="cx-milestone"
                    title={`里程碑 ${m.name}：已达成 ${m.reached}/${m.total} 个目标节点`}
                  >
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
        <strong className="cx-brand" title={state.system.summary ?? state.system.name}>
          {state.system.name}
        </strong>
        <nav className="cx-tabs" aria-label="视图模式">
          {MODES.map((m) => {
            const disabledInHistory = readOnly && (m.id === "diff" || m.id === "proposals");
            return (
              <button
                key={m.id}
                type="button"
                className={`cx-tab ${mode === m.id ? "active" : ""}`}
                disabled={disabledInHistory}
                title={disabledInHistory ? "历史只读快照仅支持概览与影响分析模式" : m.title}
                onClick={() => {
                  if (!disabledInHistory) onModeChange(m.id);
                }}
              >
                {m.label}
                {!readOnly && m.id === "diff" && violations > 0 ? (
                  <span className="cx-pill cx-pill-danger" title={`存在 ${violations} 项对账违规`}>
                    {violations}
                  </span>
                ) : null}
                {!readOnly && m.id === "proposals" && activeProposals > 0 ? (
                  <span className="cx-pill" title={`存在 ${activeProposals} 条待审或待阅提议`}>
                    {activeProposals}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <select
          className="cx-select"
          aria-label="按维度筛选"
          title="按节点类型或自定义轴筛选高亮节点"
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

        {onOpenSearch ? (
          <button
            type="button"
            className="cx-btn cx-btn-icon"
            data-search-trigger="true"
            aria-label="快速定位节点"
            title="快速定位节点（支持折叠子模块，快捷键 /）"
            onClick={onOpenSearch}
          >
            🔍
          </button>
        ) : null}

        {onToggleDirection ? (
          <button
            type="button"
            className="cx-btn"
            title={direction === "DOWN" ? "当前为纵向布局，点击切换为横向布局" : "当前为横向布局，点击切换为纵向布局"}
            onClick={onToggleDirection}
          >
            {direction === "DOWN" ? "↓ 纵向" : "→ 横向"}
          </button>
        ) : null}

        {onToggleTimeline ? (
          <button
            type="button"
            className={`cx-btn ${timelineOpen ? "active" : ""}`}
            aria-pressed={timelineOpen}
            title={timelineOpen ? "退出历史时间轴，返回实时状态" : "打开架构历史时间轴（只读回放 Git 提交）"}
            onClick={onToggleTimeline}
          >
            🕒 时间轴
          </button>
        ) : null}

        {!readOnly ? (
          <button
            type="button"
            className="cx-btn"
            title="使用 ELK 自动重排节点位置（支持 Cmd/Ctrl+Z 撤销）"
            onClick={onAutoLayout}
          >
            自动布局
          </button>
        ) : null}

        {!readOnly && onVerifyAll ? (
          <button
            type="button"
            className="cx-btn cx-btn-primary"
            disabled={verifying}
            title="原地运行全仓探针验真（cartex_verify），零 AI Token 消耗"
            onClick={onVerifyAll}
          >
            {verifying ? "验真中…" : "▶ 验真"}
          </button>
        ) : null}

        {!readOnly && onSaveSharedLayout ? (
          <button
            type="button"
            className="cx-btn"
            title="将当前节点坐标保存为团队共享布局（.cartex/layout.json）"
            onClick={onSaveSharedLayout}
          >
            💾 保存为共享布局
          </button>
        ) : null}

        {!readOnly && hasPersonalLayoutOverride && onResetPersonalLayout ? (
          <button
            type="button"
            className="cx-btn"
            title="清除个人布局覆盖（.runtime/ui-state.json），恢复团队共享 layout.json"
            onClick={onResetPersonalLayout}
          >
            ↺ 重置为共享布局
          </button>
        ) : null}

        {!readOnly && onOpenGlobalNote ? (
          <button
            type="button"
            className="cx-btn"
            title="添加系统级全局批注（不绑定特定节点或连线）"
            onClick={onOpenGlobalNote}
          >
            💬 全局批注
          </button>
        ) : null}

        <div className="cx-side-switcher">
          <button
            type="button"
            className={`cx-btn ${sideTab === "inspector" ? "active" : ""}`}
            title="切换至详情面板（节点 / 连线 / 系统）"
            onClick={() => onToggleSideTab("inspector")}
          >
            详情
          </button>
          <button
            type="button"
            className={`cx-btn ${sideTab === "proposals" ? "active" : ""}`}
            title="切换至 AI 提议审阅面板"
            onClick={() => onToggleSideTab("proposals")}
          >
            提议({activeProposals})
          </button>
          <button
            type="button"
            className={`cx-btn ${sideTab === "notes" ? "active" : ""}`}
            title="切换至全部批注收件箱"
            onClick={() => onToggleSideTab("notes")}
          >
            批注({openNotes})
          </button>
        </div>
      </div>

      <div className="cx-toolbar-meta">
        <span title="当前画布状态快照版本号">v{state.version}</span>
        <span title="意图图中的节点总数">节点 {state.nodes.length}</span>
        <span title="意图图中的声明依赖总数">依赖 {state.edges.length}</span>
        {state.reconcile ? (
          <span title="意图图与代码现实图的对账摘要">
            对账 违规:{state.reconcile.counts.violation} 覆盖:{Math.round(state.reconcile.coverage.ownedRatio * 100)}%
          </span>
        ) : null}
        {state.milestones.map((m) => (
          <span
            key={m.id}
            className="cx-milestone"
            title={`里程碑 ${m.name}：已达成 ${m.reached}/${m.total} 个目标节点`}
          >
            {m.name} {m.reached}/{m.total}
          </span>
        ))}
        {error ? <span className="cx-error">{error}</span> : null}
      </div>
    </header>
  );
}
