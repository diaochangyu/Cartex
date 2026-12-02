import React, { useEffect, useMemo, useState } from "react";
import type { ProjectWorktreeOverlayResult, WorktreeActivityItem } from "@cartex/core";

export const WORKTREE_COLORS = [
  "#38bdf8",
  "#a855f7",
  "#22c55e",
  "#f97316",
  "#ec4899",
  "#eab308",
] as const;

export function getWorktreeColor(index: number): string {
  return WORKTREE_COLORS[((index % WORKTREE_COLORS.length) + WORKTREE_COLORS.length) % WORKTREE_COLORS.length]!;
}

export function buildWorktreeColorMap(worktrees: readonly WorktreeActivityItem[]): Map<string, string> {
  const map = new Map<string, string>();
  worktrees.forEach((wt, idx) => {
    map.set(wt.repoRoot, getWorktreeColor(idx));
  });
  return map;
}

export function isWorktreeAgentActive(state: WorktreeActivityItem["agentState"]): boolean {
  return state === "working" || state === "blocked" || state === "waiting";
}

export function formatWorktreeLabel(wt: Pick<WorktreeActivityItem, "name" | "branch">): string {
  return wt.branch && wt.branch !== "HEAD" ? wt.branch : wt.name;
}

export interface WorktreeOverlayBarProps {
  overlay: ProjectWorktreeOverlayResult | null;
  isHistoryMode?: boolean;
  selectedWorktrees: ReadonlySet<string>;
  conflictFilterActive: boolean;
  refreshing?: boolean;
  compact?: boolean;
  onToggleWorktree: (repoRoot: string) => void;
  onClearSelection: () => void;
  onToggleConflictFilter: () => void;
  onSwitchToBaseline?: (repoRoot: string) => void;
  onDrillIntoWorktree?: (repoRoot: string) => void;
  onRefresh: (force: boolean) => void;
}

export function WorktreeOverlayBar({
  overlay,
  isHistoryMode = false,
  selectedWorktrees,
  conflictFilterActive,
  refreshing = false,
  compact = false,
  onToggleWorktree,
  onClearSelection,
  onToggleConflictFilter,
  onSwitchToBaseline,
  onDrillIntoWorktree,
  onRefresh,
}: WorktreeOverlayBarProps) {
  const worktrees = overlay?.worktrees ?? [];
  const conflicts = overlay?.conflicts ?? [];
  const hasConflicts = conflicts.length > 0;
  const hasActiveAgents = worktrees.some((w) => isWorktreeAgentActive(w.agentState));
  const isQuietCompact = compact && !hasConflicts && !hasActiveAgents;

  const [expanded, setExpanded] = useState(!isQuietCompact);

  useEffect(() => {
    if (hasConflicts || hasActiveAgents || selectedWorktrees.size > 0 || conflictFilterActive) {
      setExpanded(true);
    } else if (!compact) {
      setExpanded(true);
    }
  }, [hasConflicts, hasActiveAgents, selectedWorktrees.size, conflictFilterActive, compact]);

  const colorMap = useMemo(() => buildWorktreeColorMap(worktrees), [worktrees]);

  if (!overlay || worktrees.length < 2 || isHistoryMode) {
    return null;
  }

  const hasErrorConflict = conflicts.some((c) => c.severity === "error");
  const showBaselineSwitch =
    Boolean(onSwitchToBaseline) &&
    overlay.baselineInitialized &&
    overlay.activeRepoRoot !== overlay.baselineRepoRoot;
  const singleSelectedRepo =
    selectedWorktrees.size === 1 ? ([...selectedWorktrees][0] ?? null) : null;
  const canDrillSingle =
    Boolean(onDrillIntoWorktree) &&
    singleSelectedRepo !== null &&
    singleSelectedRepo !== overlay.activeRepoRoot;
  const hasAnyFilter = selectedWorktrees.size > 0 || conflictFilterActive;

  const handleOverviewPillClick = () => {
    if (!expanded) {
      setExpanded(true);
      return;
    }
    if (hasAnyFilter) {
      onClearSelection();
      return;
    }
    if (isQuietCompact) {
      setExpanded(false);
    }
  };

  return (
    <div
      className="cx-wt-bar"
      role="region"
      aria-label="项目并发全貌叠加栏"
      data-no-selection-note="true"
    >
      <div className="cx-wt-bar-pinned">
        <button
          type="button"
          className={`cx-wt-pill cx-wt-pill-overview ${hasAnyFilter ? "active" : ""}`}
          title={
            !expanded
              ? `展开 ${worktrees.length} 个并发 Worktree`
              : hasAnyFilter
                ? "清除 Worktree 与冲突筛选，恢复查看全部节点"
                : `当前项目共 ${worktrees.length} 个并发 Worktree`
          }
          onClick={handleOverviewPillClick}
        >
          <span>🌐 全貌({worktrees.length})</span>
          {isQuietCompact ? <span className="cx-wt-caret">{expanded ? "▾" : "▸"}</span> : null}
        </button>

        {hasConflicts ? (
          <button
            type="button"
            className={`cx-wt-pill ${
              hasErrorConflict ? "cx-wt-pill-error" : "cx-wt-pill-warn"
            } ${conflictFilterActive ? "active" : ""}`}
            aria-pressed={conflictFilterActive}
            title={`检测到 ${conflicts.length} 项跨 Worktree 冲突/契约波及，点击仅高亮冲突节点`}
            onClick={onToggleConflictFilter}
          >
            ⚔ {conflicts.length}
          </button>
        ) : null}

        {showBaselineSwitch ? (
          <button
            type="button"
            className="cx-wt-pill cx-wt-pill-baseline"
            title={`当前工作区偏离项目基线，点击切至主干基线：${overlay.baselineRepoRoot}`}
            onClick={() => onSwitchToBaseline?.(overlay.baselineRepoRoot)}
          >
            切至主干基线
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className="cx-wt-chips" role="group" aria-label="并发 Worktree 筛选">
          {worktrees.map((wt, idx) => {
            const color = colorMap.get(wt.repoRoot) ?? getWorktreeColor(idx);
            const selected = selectedWorktrees.has(wt.repoRoot);
            const isActive = wt.repoRoot === overlay.activeRepoRoot;
            const label = formatWorktreeLabel(wt);
            const badgeParts: string[] = [];
            if (wt.aheadCount > 0) badgeParts.push(`+${wt.aheadCount}`);
            if (wt.dirtyCount > 0) badgeParts.push(`*${wt.dirtyCount}`);
            const agentLabel =
              wt.agentState === "working"
                ? "Agent 工作中"
                : wt.agentState === "blocked"
                  ? "Agent 阻塞"
                  : wt.agentState === "waiting"
                    ? "Agent 等待输入"
                    : wt.agentState === "done"
                      ? "Agent 已完成"
                      : "";

            return (
              <button
                key={wt.repoRoot}
                type="button"
                className={`cx-wt-chip ${selected ? "selected" : ""} ${isActive ? "is-active" : ""}`}
                aria-pressed={selected}
                title={[
                  `${wt.name}${wt.branch ? ` (${wt.branch})` : ""}`,
                  isActive ? "当前画布工作区" : "双击钻取切换至此工作区",
                  wt.touchedNodes.length > 0 ? `触及 ${wt.touchedNodes.length} 个模块` : "无模块变更",
                  badgeParts.length > 0 ? badgeParts.join(" ") : "",
                  agentLabel ? `${agentLabel}${wt.agentName ? ` · ${wt.agentName}` : ""}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                onClick={() => onToggleWorktree(wt.repoRoot)}
                onDoubleClick={(ev) => {
                  ev.stopPropagation();
                  onDrillIntoWorktree?.(wt.repoRoot);
                }}
              >
                <span className="cx-wt-dot" style={{ backgroundColor: color }} />
                {isWorktreeAgentActive(wt.agentState) ? (
                  <span
                    className={`cx-wt-agent-dot cx-wt-agent-${wt.agentState}`}
                    aria-label={agentLabel}
                  />
                ) : null}
                <span className="cx-wt-chip-label">{label}</span>
                {badgeParts.length > 0 ? (
                  <span className="cx-wt-chip-stat">{badgeParts.join(" ")}</span>
                ) : null}
              </button>
            );
          })}

          {canDrillSingle && singleSelectedRepo ? (
            <button
              type="button"
              className="cx-wt-pill cx-wt-pill-drill"
              title="钻取进入选中的 Worktree 工作区"
              onClick={() => onDrillIntoWorktree?.(singleSelectedRepo)}
            >
              🔬 钻取
            </button>
          ) : null}
        </div>
      ) : null}

      <button
        type="button"
        className="cx-wt-refresh"
        aria-label="刷新并发全貌"
        title="强制重新扫描全部并发 Worktree 与冲突雷达"
        disabled={refreshing}
        onClick={() => onRefresh(true)}
      >
        {refreshing ? "…" : "↻"}
      </button>
    </div>
  );
}
