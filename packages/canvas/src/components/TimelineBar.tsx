import React from "react";
import type { HistoryCommit, IntentGraphDiff } from "@cartex/core";

export interface TimelineBarProps {
  /** 提交列表（最新在前，下标 0 为最新提交，length - 1 为最早提交）。 */
  commits: readonly HistoryCommit[];
  /** 当前锚定的提交 SHA（严禁用数组下标锚定）。 */
  selectedSha: string | null;
  loading: boolean;
  error?: string | null;
  warning?: string | null;
  shallowBoundary?: boolean;
  hasNewCommits?: boolean;
  diff?: IntentGraphDiff | null;
  onSelectSha: (sha: string) => void;
  onExitHistory: () => void;
}

function formatCommitDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function TimelineBar({
  commits,
  selectedSha,
  loading,
  error,
  warning,
  shallowBoundary = false,
  hasNewCommits = false,
  diff,
  onSelectSha,
  onExitHistory,
}: TimelineBarProps) {
  // 按时间正序（旧 → 新）映射滑块位置
  const chronological = [...commits].reverse();
  const currentIdx = selectedSha ? chronological.findIndex((c) => c.sha === selectedSha) : chronological.length - 1;
  const safeIdx = currentIdx >= 0 ? currentIdx : Math.max(0, chronological.length - 1);
  const currentCommit = chronological[safeIdx];
  const canStepOlder = safeIdx > 0;
  const canStepNewer = safeIdx < chronological.length - 1;
  const removedNodes = diff ? diff.nodes.filter((n) => n.kind === "removed") : [];

  return (
    <div className="cx-timeline-bar" role="region" aria-label="架构历史时间轴" data-no-selection-note="true">
      <div className="cx-timeline-top">
        <span className="cx-badge cx-badge-warn">历史只读</span>
        {currentCommit ? (
          <>
            <code className="cx-timeline-sha">{currentCommit.shortSha}</code>
            <strong className="cx-timeline-subject" title={currentCommit.subject}>
              {currentCommit.subject}
            </strong>
            <span className="cx-muted">
              {currentCommit.author} · {formatCommitDate(currentCommit.date)} · 第 {safeIdx + 1}/{chronological.length} 帧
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
        {loading ? <span className="cx-muted">加载快照中…</span> : null}

        <div className="cx-timeline-exit">
          {hasNewCommits ? (
            <span className="cx-badge cx-badge-info" title="工作区已产生新提交，点击右侧按钮返回最新实时状态">
              有新提交
            </span>
          ) : null}
          <button
            type="button"
            className="cx-btn cx-btn-sm cx-btn-primary"
            title="退出历史时间轴，返回最新工作区实时状态"
            onClick={onExitHistory}
          >
            返回最新（HEAD）
          </button>
        </div>
      </div>

      {chronological.length > 0 ? (
        <div className="cx-timeline-controls">
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            aria-label="上一帧（较早提交）"
            title="切换到更早一帧提交（快捷键 ←）"
            disabled={!canStepOlder || loading}
            onClick={() => {
              const target = chronological[safeIdx - 1];
              if (target) onSelectSha(target.sha);
            }}
          >
            ← 较早
          </button>
          <input
            type="range"
            className="cx-timeline-slider"
            aria-label="架构历史时间轴滑块"
            min={0}
            max={Math.max(0, chronological.length - 1)}
            value={safeIdx}
            disabled={chronological.length <= 1}
            onChange={(ev) => {
              const idx = Number(ev.target.value);
              const target = chronological[idx];
              if (target) onSelectSha(target.sha);
            }}
          />
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            aria-label="下一帧（较新提交）"
            title="切换到更新一帧提交（快捷键 →）"
            disabled={!canStepNewer || loading}
            onClick={() => {
              const target = chronological[safeIdx + 1];
              if (target) onSelectSha(target.sha);
            }}
          >
            较新 →
          </button>
        </div>
      ) : null}

      {error ? <div className="cx-error-banner">{error}</div> : null}

      {!diff && shallowBoundary && safeIdx === 0 ? (
        <div className="cx-timeline-diff">
          <span className="cx-muted">本帧位于浅克隆历史边界，父提交未在本地，已省略相对前驱的差异标注。</span>
        </div>
      ) : null}

      {diff ? (
        <div className="cx-timeline-diff">
          <span className="cx-muted">本帧变更：</span>
          {diff.summary.addedNodes > 0 ? <span className="cx-badge cx-badge-added">+{diff.summary.addedNodes} 节点</span> : null}
          {diff.summary.modifiedNodes > 0 ? <span className="cx-badge cx-badge-modified">~{diff.summary.modifiedNodes} 节点</span> : null}
          {diff.summary.removedNodes > 0 ? <span className="cx-badge cx-badge-removed">-{diff.summary.removedNodes} 节点</span> : null}
          {diff.summary.addedEdges > 0 ? <span className="cx-badge cx-badge-added">+{diff.summary.addedEdges} 依赖</span> : null}
          {diff.summary.removedEdges > 0 ? <span className="cx-badge cx-badge-removed">-{diff.summary.removedEdges} 依赖</span> : null}
          {diff.summary.modifiedEdges > 0 ? <span className="cx-badge cx-badge-modified">~{diff.summary.modifiedEdges} 依赖</span> : null}
          {diff.rulesChanged ? <span className="cx-badge cx-badge-modified">规则变更</span> : null}
          {diff.renames.map((r) => (
            <span key={`${r.from}->${r.to}`} className="cx-badge" title={`疑似重命名/拆分（相似度 ${Math.round(r.similarity * 100)}%）`}>
              {r.from} ⇢ {r.to}
            </span>
          ))}
          {removedNodes.map((n) => (
            <span key={n.id} className="cx-badge cx-badge-removed" title={`本帧删除了节点 ${n.name} (${n.id})`}>
              - {n.id}
            </span>
          ))}
          {diff.summary.addedNodes === 0 &&
          diff.summary.modifiedNodes === 0 &&
          diff.summary.removedNodes === 0 &&
          diff.summary.addedEdges === 0 &&
          diff.summary.removedEdges === 0 &&
          diff.summary.modifiedEdges === 0 &&
          !diff.rulesChanged ? (
            <span className="cx-muted">（仅批注/里程碑/元数据变动）</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
