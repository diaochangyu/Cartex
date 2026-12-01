import React, { useEffect, useRef, useState } from "react";
import type { CanvasMode, NodeId } from "@cartex/core";
import type { LayoutDirection } from "../layout/elk.ts";

export interface TimeMachineHeaderProps {
  compact: boolean;
  /** 嵌入统一顶部时光机容器（.cx-tm-studio）时以 div 渲染，避免嵌套 header。 */
  embedded?: boolean;
  compareMode: "step" | "range";
  onCompareModeChange: (next: "step" | "range") => void;
  layoutMode: "unified" | "native";
  onLayoutModeChange: (next: "unified" | "native") => void;
  direction: LayoutDirection;
  onToggleDirection: () => void;
  keyFramesOnly: boolean;
  onToggleKeyFramesOnly: () => void;
  filterNodeId: NodeId | null;
  onClearFilterNode: () => void;
  mode: CanvasMode;
  onToggleImpactMode: () => void;
  hasNewCommits: boolean;
  canAskAi: boolean;
  onCopyChangelog: () => void;
  onAskAiAnalyze: () => void;
  onExitHistory: () => void;
}

/**
 * Time Machine v2 顶栏（38px 单行）：进入时光机时原地替换普通 Toolbar，
 * 消除双层叠压并为 360~460px 窄侧边栏释放 ~100px 黄金画布高度。
 */
export function TimeMachineHeader({
  compact,
  embedded = false,
  compareMode,
  onCompareModeChange,
  layoutMode,
  onLayoutModeChange,
  direction,
  onToggleDirection,
  keyFramesOnly,
  onToggleKeyFramesOnly,
  filterNodeId,
  onClearFilterNode,
  mode,
  onToggleImpactMode,
  hasNewCommits,
  canAskAi,
  onCopyChangelog,
  onAskAiAnalyze,
  onExitHistory,
}: TimeMachineHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [menuOpen]);

  const Container = embedded ? "div" : "header";

  return (
    <Container className={`cx-toolbar cx-tm-header ${compact ? "cx-toolbar-compact" : ""}`} data-no-selection-note="true">
      <div className="cx-toolbar-row cx-toolbar-row-compact">
        <div className="cx-tm-header-left">
          <span className="cx-badge cx-badge-warn" title="只读架构时光机模式：所有写操作已锁定保护">
            {compact ? "🕒" : "🕒 时光机"}
          </span>

          <div className="cx-tabs" role="tablist" aria-label="对比模式">
            <button
              type="button"
              role="tab"
              aria-selected={compareMode === "step"}
              className={`cx-tab ${compareMode === "step" ? "active" : ""}`}
              title="单步演进：对比每帧相对上一架构提交的变化"
              onClick={() => onCompareModeChange("step")}
            >
              单步
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={compareMode === "range"}
              className={`cx-tab ${compareMode === "range" ? "active" : ""}`}
              title="A⇄B 跨版本对比：对比任意基线 A（如 Tag）到目标帧 B（含 WORKING）的净演进"
              onClick={() => onCompareModeChange("range")}
            >
              A⇄B
            </button>
          </div>

          {!compact ? (
            <button
              type="button"
              className={`cx-btn cx-btn-sm ${keyFramesOnly ? "active" : ""}`}
              aria-pressed={keyFramesOnly}
              title="仅在节点增删、契约/规则变更、成熟度跃迁或打 Tag 的关键帧停留"
              onClick={onToggleKeyFramesOnly}
            >
              ★ 关键帧
            </button>
          ) : null}

          {filterNodeId ? (
            <button
              type="button"
              className="cx-btn cx-btn-sm cx-btn-has-dot"
              title={`当前仅查看与模块 ${filterNodeId} 相关的演进帧，点击清除筛选`}
              onClick={onClearFilterNode}
            >
              {compact ? `${filterNodeId} ×` : `模块: ${filterNodeId} ×`}
            </button>
          ) : null}
        </div>

        <div ref={menuRef} className="cx-toolbar-right">
          {!compact ? (
            <>
              <button
                type="button"
                className="cx-btn cx-btn-sm"
                title={
                  layoutMode === "unified"
                    ? "当前为统一时空舞台（零跳动）；点击切到当年原始布局"
                    : "当前为当年原始布局；点击切回统一时空舞台（零跳动）"
                }
                onClick={() => onLayoutModeChange(layoutMode === "unified" ? "native" : "unified")}
              >
                {layoutMode === "unified" ? "统一舞台" : "当年布局"}
              </button>
              <button
                type="button"
                className="cx-btn cx-btn-sm"
                title="切换画布布局方向（纵向 / 横向）"
                onClick={onToggleDirection}
              >
                {direction === "DOWN" ? "↓ 纵向" : "→ 横向"}
              </button>
            </>
          ) : null}

          <button
            type="button"
            className={`cx-btn cx-btn-icon ${menuOpen ? "active" : ""}`}
            aria-label="时光机更多选项"
            aria-expanded={menuOpen}
            title="更多时光机操作（导出变更日志、交给 AI 分析、关键帧与布局）"
            onClick={() => setMenuOpen((v) => !v)}
          >
            ⋯
          </button>

          <button
            type="button"
            className="cx-btn cx-btn-sm cx-btn-primary"
            aria-label="返回最新（HEAD）"
            title={hasNewCommits ? "工作区已产生新提交，点击退出时光机返回最新状态" : "退出历史时光机，返回最新实时状态"}
            onClick={onExitHistory}
          >
            {compact ? "返回最新" : "返回最新（HEAD）"}
            {hasNewCommits ? <span className="cx-tm-new-dot" aria-label="有新提交" /> : null}
          </button>

          {menuOpen ? (
            <div className="cx-tm-menu" role="menu" aria-label="时光机菜单">
              {compact ? (
                <>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={keyFramesOnly}
                    className="cx-context-item"
                    onClick={() => {
                      onToggleKeyFramesOnly();
                      setMenuOpen(false);
                    }}
                  >
                    {keyFramesOnly ? "✓ " : "　"}★ 仅看关键帧
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="cx-context-item"
                    onClick={() => {
                      onLayoutModeChange(layoutMode === "unified" ? "native" : "unified");
                      setMenuOpen(false);
                    }}
                  >
                    布局：{layoutMode === "unified" ? "统一舞台 → 切当年布局" : "当年布局 → 切统一舞台"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="cx-context-item"
                    onClick={() => {
                      onToggleDirection();
                      setMenuOpen(false);
                    }}
                  >
                    方向：{direction === "DOWN" ? "纵向 → 切横向" : "横向 → 切纵向"}
                  </button>
                  <div className="cx-ws-popover-divider" />
                </>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="cx-context-item"
                onClick={() => {
                  onCopyChangelog();
                  setMenuOpen(false);
                }}
              >
                📋 复制架构变更日志 (Markdown)
              </button>
              {canAskAi ? (
                <button
                  type="button"
                  role="menuitem"
                  className="cx-context-item"
                  onClick={() => {
                    onAskAiAnalyze();
                    setMenuOpen(false);
                  }}
                >
                  🤖 交给 AI 分析此区间演进
                </button>
              ) : null}
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={mode === "impact"}
                className="cx-context-item"
                onClick={() => {
                  onToggleImpactMode();
                  setMenuOpen(false);
                }}
              >
                {mode === "impact" ? "✓ " : "　"}历史影响分析视图
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </Container>
  );
}
