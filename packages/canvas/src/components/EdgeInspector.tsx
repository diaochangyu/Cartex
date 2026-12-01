import React, { useMemo, useState } from "react";
import type { CanvasState, NoteTarget } from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";
import type { ViewEdgeModel } from "../graph/transform.ts";
import { resolveRepoFilePath, toFileUri } from "./Inspector.tsx";
import {
  InlineNotesSection,
  serializeNoteTarget,
  type NoteDraftSeed,
  type NoteTargetOption,
} from "./InlineNotesSection.tsx";

export interface EdgeInspectorProps {
  state: CanvasState;
  edge: ViewEdgeModel;
  bridge: HostBridge;
  readOnly?: boolean;
  historyShortSha?: string;
  draftSeed?: NoteDraftSeed | null;
  submittedNoteIds?: ReadonlySet<string>;
  onMarkNotesSubmitted?: (ids: readonly string[]) => void;
  onRequestNote?: (target: NoteTarget) => void;
  onRefresh: () => Promise<void>;
  onError: (msg: string | null) => void;
}

export function EdgeInspector({
  state,
  edge,
  bridge,
  readOnly = false,
  historyShortSha,
  draftSeed,
  submittedNoteIds,
  onMarkNotesSubmitted,
  onRequestNote,
  onRefresh,
  onError,
}: EdgeInspectorProps) {
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    onError(null);
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
  const realEdges = edge.underlyingEdges;
  const isDiffVirtual = edge.diff !== undefined;
  const isHistoryRemoved = edge.kind === "history-removed";
  const historyRemovedEdgeId = isHistoryRemoved
    ? edge.id.replace(/^history-removed-/, "").replace(/-\d+$/, "")
    : null;
  const isAggregated = !isDiffVirtual && !isHistoryRemoved && realEdges.length > 1;
  const singleReal = !isDiffVirtual && !isHistoryRemoved && realEdges.length === 1 ? realEdges[0]! : null;

  // 默认批注目标：单条真实边直接绑定该边 ID；多条汇总边默认首条真实边；虚拟 diff 边安全回退至 consumer 节点或全局 system
  const defaultTarget: NoteTarget = useMemo(() => {
    if (singleReal) return { edge: singleReal.id };
    if (realEdges.length > 0) return { edge: realEdges[0]!.id };
    if (edge.diff?.consumer) return { node: edge.diff.consumer };
    return { system: true };
  }, [singleReal, realEdges, edge.diff]);

  const targetOptions: NoteTargetOption[] | undefined = useMemo(() => {
    if (realEdges.length > 1) {
      return realEdges.map((e) => ({
        key: e.id,
        label: `依赖 ${e.id}`,
        target: { edge: e.id },
      }));
    }
    return undefined;
  }, [realEdges]);

  const realEdgeIds = useMemo(() => new Set(realEdges.map((e) => e.id)), [realEdges]);
  const relatedNotes = useMemo(() => {
    if (isDiffVirtual) {
      if (edge.diff?.consumer) {
        return state.notes.filter((n) => n.target.node === edge.diff?.consumer);
      }
      return state.notes.filter((n) => n.target.system === true);
    }
    return state.notes.filter((n) => n.target.edge !== undefined && realEdgeIds.has(n.target.edge));
  }, [state.notes, isDiffVirtual, edge.diff, realEdgeIds]);

  const misalignedSet = useMemo(() => new Set(state.alignment.misaligned.map((m) => m.edge)), [state.alignment]);

  return (
    <div className="cx-inspector" data-note-target={serializeNoteTarget(defaultTarget)}>
      <div className="cx-section">
        <h3>
          {edge.from} → {edge.to}
        </h3>
        <div className="cx-muted">
          {isHistoryRemoved
            ? `本帧已删除依赖（${historyRemovedEdgeId ?? `${edge.from} → ${edge.to}`}）`
            : isDiffVirtual
              ? `对账差异边（${edge.diff!.kind} · ${edge.diff!.severity}）`
              : isAggregated
                ? `折叠汇总依赖（共 ${realEdges.length} 条真实依赖）`
                : `依赖 ${singleReal?.id ?? edge.id}`}
        </div>
      </div>

      {isHistoryRemoved ? (
        <div className="cx-section">
          <h4>历史变更说明</h4>
          <p className="cx-muted">
            该依赖（<code>{historyRemovedEdgeId ?? edge.id}</code>）存在于上一帧提交中，在本帧提交中被移除（两端节点仍存活）。
          </p>
        </div>
      ) : null}

      {isDiffVirtual && edge.diff ? (
        <div className="cx-section">
          <h4>差异说明</h4>
          <p>{edge.diff.message}</p>
          {edge.diff.evidence && edge.diff.evidence.length > 0 ? (
            <ul className="cx-list">
              {edge.diff.evidence.map((ev, i) => (
                <li key={i}>
                  <button
                    type="button"
                    className="cx-link"
                    disabled={busy || readOnly}
                    title={readOnly ? "历史快照不支持直接打开工作区文件" : `打开 ${ev.file}`}
                    onClick={() => {
                      if (!readOnly) void run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, ev.file)));
                    }}
                  >
                    {ev.file}
                    {ev.line !== undefined ? `:${ev.line}` : ""}
                  </button>
                  {ev.specifier ? <span className="cx-muted"> ({ev.specifier})</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="cx-muted">
            注：对账虚拟边不存在于 `.cartex/edges/`，批注将自动挂载到
            {edge.diff.consumer ? `使用方模块 ${edge.diff.consumer}` : "系统全局"}。
          </p>
        </div>
      ) : null}

      {singleReal ? (
        <div className="cx-section">
          <div className="cx-actions">
            <span className="cx-badge">{singleReal.kind}</span>
            {singleReal.kind === "depends" ? <span className="cx-badge">via: {singleReal.via}</span> : null}
            {singleReal.kind === "depends" && singleReal.flow ? (
              <span className="cx-badge">flow: {singleReal.flow}</span>
            ) : null}
            {singleReal.kind === "accesses" ? <span className="cx-badge">mode: {singleReal.mode}</span> : null}
            {misalignedSet.has(singleReal.id) ? <span className="cx-badge cx-badge-warn">未对齐</span> : null}
            {!readOnly && !singleReal.reviewed ? (
              <button
                type="button"
                className="cx-btn cx-btn-primary cx-btn-sm"
                title="确认已人工审阅此依赖边"
                disabled={busy}
                onClick={() => run(() => bridge.markReviewed({ entityKind: "edge", id: singleReal.id, reviewed: true }))}
              >
                标记已阅
              </button>
            ) : null}
            {caps.updateModelContext ? (
              <button
                type="button"
                className="cx-btn cx-btn-sm"
                title="将此依赖边附为 AI 对话的上下文胶囊"
                disabled={busy}
                onClick={() =>
                  run(() =>
                    bridge.updateModelContext(
                      `${historyShortSha ? `[历史快照 @${historyShortSha}] ` : ""}[Cartex 依赖] ${singleReal.id}（${singleReal.from} → ${singleReal.to}）`,
                      readOnly ? undefined : toFileUri(state.repoRoot, `.cartex/edges/${singleReal.id}.yaml`),
                    ),
                  )
                }
              >
                📎 附为胶囊
              </button>
            ) : null}
          </div>
          {(singleReal.kind === "depends" || singleReal.kind === "accesses") && singleReal.uses.length > 0 ? (
            <div className="cx-muted" style={{ marginTop: 6 }}>
              用到接口：<code>{singleReal.uses.join(", ")}</code>
            </div>
          ) : null}
        </div>
      ) : null}

      {isAggregated ? (
        <div className="cx-section">
          <h4>包含的真实依赖（{realEdges.length}）</h4>
          <ul className="cx-list">
            {realEdges.map((e) => (
              <li
                key={e.id}
                className="cx-hover-note-row"
                data-note-target={serializeNoteTarget({ edge: e.id })}
              >
                <div className="cx-row-main">
                  <code>{e.id}</code>
                  {misalignedSet.has(e.id) ? <span className="cx-badge cx-badge-warn">未对齐</span> : null}
                  {!readOnly && !e.reviewed ? (
                    <button
                      type="button"
                      className="cx-btn cx-btn-sm"
                      title={`确认已人工审阅依赖 ${e.id}`}
                      disabled={busy}
                      onClick={() => run(() => bridge.markReviewed({ entityKind: "edge", id: e.id, reviewed: true }))}
                    >
                      标已阅
                    </button>
                  ) : null}
                </div>
                {!readOnly && onRequestNote ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm cx-inline-note-trigger"
                    title={`批注依赖 ${e.id}`}
                    onClick={() => onRequestNote({ edge: e.id })}
                  >
                    💬
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <InlineNotesSection
        heading={isDiffVirtual ? "关联批注" : "连线批注"}
        notes={relatedNotes}
        defaultTarget={defaultTarget}
        {...(submittedNoteIds !== undefined ? { submittedNoteIds } : {})}
        {...(onMarkNotesSubmitted !== undefined ? { onMarkNotesSubmitted } : {})}
        readOnly={readOnly}
        {...(historyShortSha !== undefined ? { historyShortSha } : {})}
        {...(targetOptions ? { targetOptions } : {})}
        {...(draftSeed !== undefined ? { draftSeed } : {})}
        {...(state.repoRoot !== undefined ? { repoRoot: state.repoRoot } : {})}
        bridge={bridge}
        onRefresh={onRefresh}
        onError={onError}
      />
    </div>
  );
}
