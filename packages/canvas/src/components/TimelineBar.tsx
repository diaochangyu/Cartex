import React, { useMemo, useRef, useState } from "react";
import type { HistoryCommit, HistoryCommitSummary, IntentGraphDiff, NodeId } from "@cartex/core";

export interface TimelineBarProps {
  /** 提交列表（最新在前，下标 0 为最新提交，length - 1 为最早提交）。 */
  commits: readonly HistoryCommit[];
  /** 可选 Time Machine v2 增强提交摘要（含变更烈度、Git Tags、touchedNodeIds）。 */
  atlasCommits?: readonly HistoryCommitSummary[];
  /** 当前锚定的提交 SHA（支持 "WORKING"）。 */
  selectedSha: string | null;
  /** 单步演进 vs A⇄B 跨版本对比。 */
  compareMode?: "step" | "range";
  /** A⇄B 模式下的基线 SHA。 */
  baselineSha?: string | null;
  onSelectBaselineSha?: (sha: string | null) => void;
  /** 工作区存在未提交 .cartex/ 变更时，轨道右侧提供 WORKING 端点。 */
  hasWorkingChanges?: boolean;
  /** 仅看关键帧开关。 */
  keyFramesOnly?: boolean;
  /** 单模块考古筛选节点 ID。 */
  filterNodeId?: NodeId | null;
  /** 自动播放态与倍速。 */
  playing?: boolean;
  onTogglePlay?: () => void;
  playbackSpeed?: 0.5 | 1 | 2;
  onCycleSpeed?: () => void;
  /** 分页加载更早历史。 */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /** 挂载位置：top（嵌入顶部统一时光机面板，浮卡向下弹出）或 bottom（独立底部 Dock，浮卡向上弹出）。 */
  placement?: "top" | "bottom";
  /** 窄侧边栏紧凑模式。 */
  compact?: boolean;
  /** 竖屏 Inspector 展开时自动收折为 32px 单行迷你步进条，支持边看详情边翻帧。 */
  miniMode?: boolean;
  onExpandDock?: () => void;
  /** 兼容旧版独立渲染（若外部未挂载 TimeMachineHeader，则显示内置返回按钮）。 */
  showExitButton?: boolean;
  loading: boolean;
  error?: string | null;
  warning?: string | null;
  shallowBoundary?: boolean;
  hasNewCommits?: boolean;
  diff?: IntentGraphDiff | null;
  onSelectSha: (sha: string) => void;
  onExitHistory: () => void;
}

function formatCommitDate(iso: string, compact = false): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (compact) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface TrackFrame {
  sha: string;
  shortSha: string;
  date: string;
  author: string;
  subject: string;
  tags: string[];
  intensity: number;
  tone: "add" | "mod" | "del" | "muted";
  matchesFilter: boolean;
  isWorking?: boolean;
  summaryText?: string;
}

function buildTrackFrames(
  commits: readonly HistoryCommit[],
  atlasCommits: readonly HistoryCommitSummary[] | undefined,
  filterNodeId: NodeId | null | undefined,
  keyFramesOnly: boolean,
  includeWorking: boolean,
): TrackFrame[] {
  const atlasMap = new Map<string, HistoryCommitSummary>((atlasCommits ?? []).map((c) => [c.sha, c]));
  const chronological = [...commits].reverse();

  const frames: TrackFrame[] = chronological.map((c) => {
    const a = atlasMap.get(c.sha);
    const s = a?.stats;
    const total = s
      ? s.addedNodes * 3 +
        s.removedNodes * 3 +
        s.modifiedNodes +
        s.addedEdges +
        s.removedEdges +
        s.modifiedEdges +
        s.contractChanges * 3 +
        (s.rulesChanged ? 4 : 0) +
        s.maturityTransitions * 2
      : 2;
    const intensity = Math.max(0.22, Math.min(1, total / 14));
    let tone: TrackFrame["tone"] = "muted";
    if (s) {
      if (s.removedNodes > 0 || s.rulesChanged) tone = "del";
      else if (s.addedNodes > 0) tone = "add";
      else if (s.contractChanges > 0 || s.maturityTransitions > 0 || s.modifiedNodes > 0 || s.addedEdges > 0) tone = "mod";
    }
    const matchesNode = !filterNodeId || (a ? a.touchedNodeIds.includes(filterNodeId) : true);
    const matchesKey = !keyFramesOnly || (a ? a.isMilestoneFrame : true);
    const parts: string[] = [];
    if (s) {
      if (s.addedNodes) parts.push(`+${s.addedNodes}节点`);
      if (s.modifiedNodes) parts.push(`~${s.modifiedNodes}节点`);
      if (s.removedNodes) parts.push(`-${s.removedNodes}节点`);
      if (s.contractChanges) parts.push(`~${s.contractChanges}契约`);
      if (s.addedEdges) parts.push(`+${s.addedEdges}边`);
      if (s.removedEdges) parts.push(`-${s.removedEdges}边`);
      if (s.rulesChanged) parts.push("规则变更");
    }
    return {
      sha: c.sha,
      shortSha: c.shortSha,
      date: c.date,
      author: c.author,
      subject: c.subject,
      tags: a?.tags ?? [],
      intensity,
      tone,
      matchesFilter: matchesNode && matchesKey,
      ...(parts.length > 0 ? { summaryText: parts.join(" · ") } : {}),
    };
  });

  if (includeWorking) {
    frames.push({
      sha: "WORKING",
      shortSha: "WORKING",
      date: new Date().toISOString(),
      author: "working-tree",
      subject: "当前工作区（未提交变更）",
      tags: [],
      intensity: 0.9,
      tone: "mod",
      matchesFilter: true,
      isWorking: true,
      summaryText: "未提交工作区",
    });
  }
  return frames;
}

export function TimelineBar({
  commits,
  atlasCommits,
  selectedSha,
  compareMode = "step",
  baselineSha = null,
  onSelectBaselineSha,
  hasWorkingChanges = false,
  keyFramesOnly = false,
  filterNodeId = null,
  playing = false,
  onTogglePlay,
  playbackSpeed = 1,
  onCycleSpeed,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  placement = "bottom",
  compact = false,
  miniMode = false,
  onExpandDock,
  showExitButton = true,
  loading,
  error,
  warning,
  shallowBoundary = false,
  hasNewCommits = false,
  diff,
  onSelectSha,
  onExitHistory,
}: TimelineBarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const frames = useMemo(
    () => buildTrackFrames(commits, atlasCommits, filterNodeId, keyFramesOnly, hasWorkingChanges || compareMode === "range"),
    [commits, atlasCommits, filterNodeId, keyFramesOnly, hasWorkingChanges, compareMode],
  );

  const currentIdx = selectedSha ? frames.findIndex((f) => f.sha === selectedSha) : frames.length - 1;
  const safeIdx = currentIdx >= 0 ? currentIdx : Math.max(0, frames.length - 1);
  const currentFrame = frames[safeIdx];

  const baselineIdx = baselineSha ? frames.findIndex((f) => f.sha === baselineSha) : -1;

  // 支持按筛选条件步进上一帧 / 下一帧
  const prevMatchIdx = useMemo(() => {
    for (let i = safeIdx - 1; i >= 0; i--) {
      if (frames[i]!.matchesFilter) return i;
    }
    return -1;
  }, [frames, safeIdx]);

  const nextMatchIdx = useMemo(() => {
    for (let i = safeIdx + 1; i < frames.length; i++) {
      if (frames[i]!.matchesFilter) return i;
    }
    return -1;
  }, [frames, safeIdx]);

  const pickIndexFromPointer = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || frames.length === 0) return safeIdx;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return safeIdx;
    const ratio = Math.max(0, Math.min(0.9999, (clientX - rect.left) / rect.width));
    return Math.min(frames.length - 1, Math.floor(ratio * frames.length));
  };

  const hoveredFrame = hoveredIdx !== null ? frames[hoveredIdx] : null;
  const hoverPct = hoveredIdx !== null && frames.length > 0 ? ((hoveredIdx + 0.5) / frames.length) * 100 : 50;

  // 竖屏展开 Inspector 时自动收折为 32px 单行步进条（支持边看模块详情边逐帧翻页）
  if (miniMode) {
    return (
      <footer className="cx-tm-mini-bar" role="region" aria-label="架构历史时间轴" data-no-selection-note="true">
        <button
          type="button"
          className="cx-btn cx-btn-sm"
          aria-label="上一帧（较早提交）"
          disabled={prevMatchIdx === -1 || loading}
          onClick={() => {
            const target = frames[prevMatchIdx];
            if (target) onSelectSha(target.sha);
          }}
        >
          ◀
        </button>
        <div className="cx-tm-mini-meta">
          <code className="cx-timeline-sha">{currentFrame?.shortSha ?? "—"}</code>
          <span className="cx-tm-mini-pos">
            {safeIdx + 1}/{frames.length}
          </span>
          {currentFrame ? (
            <span className="cx-tm-mini-subj" title={currentFrame.subject}>
              {currentFrame.subject}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="cx-btn cx-btn-sm"
          aria-label="下一帧（较新提交）"
          disabled={nextMatchIdx === -1 || loading}
          onClick={() => {
            const target = frames[nextMatchIdx];
            if (target) onSelectSha(target.sha);
          }}
        >
          ▶
        </button>
        {onExpandDock ? (
          <button type="button" className="cx-btn cx-btn-sm" title="收起详情面板并展开完整时间轨" onClick={onExpandDock}>
            展开轨道
          </button>
        ) : null}
      </footer>
    );
  }

  const rangeStartPct =
    compareMode === "range" && baselineIdx >= 0 && frames.length > 0
      ? (Math.min(baselineIdx, safeIdx) / frames.length) * 100
      : 0;
  const rangeWidthPct =
    compareMode === "range" && baselineIdx >= 0 && frames.length > 0
      ? ((Math.abs(safeIdx - baselineIdx) + 1) / frames.length) * 100
      : 0;

  const DockTag = placement === "top" ? "div" : "footer";

  return (
    <DockTag
      className={`cx-tm-dock ${placement === "top" ? "cx-tm-dock-top" : ""} ${compact ? "cx-tm-dock-compact" : ""}`}
      role="region"
      aria-label="架构历史时间轴"
      data-no-selection-note="true"
    >
      {/* 第一行：提交元数据、A⇄B 基线与语义变更胶囊 */}
      <div className="cx-tm-dock-meta">
        {currentFrame ? (
          <>
            <code className="cx-timeline-sha">{currentFrame.shortSha}</code>
            {currentFrame.tags.slice(0, 2).map((t) => (
              <span key={t} className="cx-badge cx-badge-info" title={`Git Tag: ${t}`}>
                🏷 {t}
              </span>
            ))}
            <strong className="cx-tm-dock-subject" title={currentFrame.subject}>
              {currentFrame.subject}
            </strong>
            {!compact ? (
              <span className="cx-muted cx-tm-dock-author">
                {currentFrame.author} · {formatCommitDate(currentFrame.date, true)}
              </span>
            ) : null}
            <span className="cx-muted cx-tm-dock-counter">
              {safeIdx + 1}/{frames.length}
            </span>
          </>
        ) : (
          <span className="cx-muted">{warning ?? "暂无可回放的架构提交记录"}</span>
        )}

        {shallowBoundary && safeIdx === 0 ? (
          <span className="cx-badge" title="当前为浅克隆仓库的历史边界，更早提交未拉取到本地">
            浅克隆边界
          </span>
        ) : null}
        {loading ? <span className="cx-muted">加载中…</span> : null}

        {compareMode === "range" && onSelectBaselineSha && frames.length > 1 ? (
          <label className="cx-tm-baseline-picker" title="选择 A⇄B 跨版本对比的基线提交 A">
            <span className="cx-muted">基线A:</span>
            <select
              className="cx-select cx-select-sm"
              aria-label="选择对比基线 A"
              value={baselineSha ?? ""}
              onChange={(ev) => onSelectBaselineSha(ev.target.value || null)}
            >
              {frames
                .filter((f) => f.sha !== "WORKING")
                .map((f) => (
                  <option key={f.sha} value={f.sha}>
                    {f.tags[0] ? `${f.tags[0]} (${f.shortSha})` : f.shortSha} · {f.subject.slice(0, 18)}
                  </option>
                ))}
            </select>
          </label>
        ) : null}

        {diff ? (
          <div className="cx-tm-diff-pills">
            {diff.summary.addedNodes > 0 ? <span className="cx-badge cx-badge-added">+{diff.summary.addedNodes}</span> : null}
            {diff.summary.modifiedNodes > 0 ? (
              <span className="cx-badge cx-badge-modified">~{diff.summary.modifiedNodes}</span>
            ) : null}
            {diff.summary.removedNodes > 0 ? (
              <span className="cx-badge cx-badge-removed">-{diff.summary.removedNodes}</span>
            ) : null}
            {!compact && diff.summary.addedEdges > 0 ? (
              <span className="cx-badge cx-badge-added">+{diff.summary.addedEdges}边</span>
            ) : null}
            {!compact && diff.summary.removedEdges > 0 ? (
              <span className="cx-badge cx-badge-removed">-{diff.summary.removedEdges}边</span>
            ) : null}
            {diff.rulesChanged ? <span className="cx-badge cx-badge-modified">规则</span> : null}
          </div>
        ) : null}

        {showExitButton ? (
          <div className="cx-timeline-exit">
            {hasNewCommits ? <span className="cx-badge cx-badge-info">有新提交</span> : null}
            <button
              type="button"
              className="cx-btn cx-btn-sm cx-btn-primary"
              aria-label="返回最新（HEAD）"
              title="退出历史时间轴，返回最新工作区实时状态"
              onClick={onExitHistory}
            >
              返回最新（HEAD）
            </button>
          </div>
        ) : null}
      </div>

      {error ? <div className="cx-error-banner">{error}</div> : null}

      {/* 第二行：播放控制 + 交互热力时间轨（支持拖刷 Scrubbing 与悬停浮卡） */}
      {frames.length > 0 ? (
        <div className="cx-tm-dock-controls">
          <div className="cx-tm-transport">
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              aria-label="上一帧（较早提交）"
              title="切换到更早一帧（快捷键 ←）"
              disabled={prevMatchIdx === -1 || loading}
              onClick={() => {
                const target = frames[prevMatchIdx];
                if (target) onSelectSha(target.sha);
              }}
            >
              ◀
            </button>
            {onTogglePlay ? (
              <button
                type="button"
                className={`cx-btn cx-btn-sm ${playing ? "cx-btn-primary" : ""}`}
                aria-label={playing ? "暂停播放架构演进" : "自动播放架构演进"}
                title={playing ? "暂停自动播放" : "自动播放架构演进电影"}
                disabled={frames.length <= 1}
                onClick={onTogglePlay}
              >
                {playing ? "⏸" : "▶"}
              </button>
            ) : null}
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              aria-label="下一帧（较新提交）"
              title="切换到更新一帧（快捷键 →）"
              disabled={nextMatchIdx === -1 || loading}
              onClick={() => {
                const target = frames[nextMatchIdx];
                if (target) onSelectSha(target.sha);
              }}
            >
              ▶
            </button>
            {!compact && onCycleSpeed ? (
              <button
                type="button"
                className="cx-btn cx-btn-sm"
                title="切换自动播放倍速（0.5x / 1x / 2x）"
                onClick={onCycleSpeed}
              >
                {playbackSpeed}x
              </button>
            ) : null}
          </div>

          <div className="cx-tm-track-wrap">
            {hoveredFrame ? (
              <div
                className={`cx-tm-tooltip ${placement === "top" ? "cx-tm-tooltip-down" : ""}`}
                style={{ left: `${Math.max(12, Math.min(88, hoverPct))}%` }}
                role="tooltip"
              >
                <div className="cx-tm-tooltip-head">
                  <code>{hoveredFrame.shortSha}</code>
                  {hoveredFrame.tags.map((t) => (
                    <span key={t} className="cx-badge cx-badge-info">
                      🏷 {t}
                    </span>
                  ))}
                  <span className="cx-muted">{formatCommitDate(hoveredFrame.date, true)}</span>
                </div>
                <div className="cx-tm-tooltip-subj">{hoveredFrame.subject}</div>
                {hoveredFrame.summaryText ? <div className="cx-muted">{hoveredFrame.summaryText}</div> : null}
              </div>
            ) : null}

            <div
              ref={trackRef}
              className="cx-tm-track"
              onPointerDown={(ev) => {
                if (ev.button !== 0) return;
                scrubbingRef.current = true;
                ev.currentTarget.setPointerCapture?.(ev.pointerId);
                const idx = pickIndexFromPointer(ev.clientX);
                setHoveredIdx(idx);
                const f = frames[idx];
                if (f && f.sha !== selectedSha) onSelectSha(f.sha);
              }}
              onPointerMove={(ev) => {
                const idx = pickIndexFromPointer(ev.clientX);
                setHoveredIdx(idx);
                if (scrubbingRef.current) {
                  const f = frames[idx];
                  if (f && f.sha !== selectedSha) onSelectSha(f.sha);
                }
              }}
              onPointerUp={(ev) => {
                scrubbingRef.current = false;
                ev.currentTarget.releasePointerCapture?.(ev.pointerId);
              }}
              onPointerLeave={() => {
                if (!scrubbingRef.current) setHoveredIdx(null);
              }}
            >
              {compareMode === "range" && baselineIdx >= 0 ? (
                <div
                  className="cx-tm-range-band"
                  style={{ left: `${rangeStartPct}%`, width: `${rangeWidthPct}%` }}
                />
              ) : null}

              {frames.map((f, idx) => {
                const isSelected = idx === safeIdx;
                const isBaseline = compareMode === "range" && idx === baselineIdx;
                return (
                  <button
                    key={f.sha}
                    type="button"
                    className={`cx-tm-tick cx-tm-tick-${f.tone} ${isSelected ? "is-selected" : ""} ${isBaseline ? "is-baseline" : ""} ${!f.matchesFilter ? "is-dimmed" : ""} ${f.isWorking ? "is-working" : ""}`}
                    aria-label={`${f.shortSha}: ${f.subject}`}
                    onContextMenu={(ev) => {
                      if (!onSelectBaselineSha || f.isWorking) return;
                      ev.preventDefault();
                      onSelectBaselineSha(f.sha);
                    }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onSelectSha(f.sha);
                    }}
                  >
                    {!compact && f.tags.length > 0 ? <span className="cx-tm-tag-dot" title={`Tag: ${f.tags.join(", ")}`} /> : null}
                    <span className="cx-tm-bar" style={{ height: `${Math.round(f.intensity * 100)}%` }} />
                  </button>
                );
              })}
            </div>

            {/* 保留语义化 range 控件供无障碍键盘操作与自动化测试 */}
            <input
              type="range"
              className="cx-sr-only"
              aria-label="架构历史时间轴滑块"
              min={0}
              max={Math.max(0, frames.length - 1)}
              value={safeIdx}
              disabled={frames.length <= 1}
              onChange={(ev) => {
                const idx = Number(ev.target.value);
                const target = frames[idx];
                if (target) onSelectSha(target.sha);
              }}
            />
          </div>

          {hasMore && onLoadMore ? (
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              disabled={loadingMore}
              title="分页加载更早的 50 条架构提交"
              onClick={onLoadMore}
            >
              {loadingMore ? "加载中…" : "更早"}
            </button>
          ) : null}
        </div>
      ) : null}
    </DockTag>
  );
}
