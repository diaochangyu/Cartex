import React, { useEffect, useMemo, useState } from "react";
import type {
  CanvasState,
  CartexNode,
  ContractTextDiffResult,
  IntentGraphDiff,
  NoteTarget,
  ProjectWorktreeOverlayResult,
  WorktreeActivityItem,
  WorktreeConflictItem,
} from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";
import {
  InlineNotesSection,
  serializeNoteTarget,
  type NoteDraftSeed,
  type NoteTargetOption,
} from "./InlineNotesSection.tsx";
import { buildWorktreeColorMap, formatWorktreeLabel, getWorktreeColor } from "./WorktreeOverlayBar.tsx";

export interface InspectorProps {
  state: CanvasState;
  node: CartexNode | null;
  bridge: HostBridge;
  readOnly?: boolean;
  historyShortSha?: string;
  historyDiff?: IntentGraphDiff;
  historyCommitSha?: string;
  historyPrevSha?: string | null;
  historyCommitBody?: string;
  historyTouchedAdrs?: readonly string[];
  isGhostNode?: boolean;
  onInspectNodeHistory?: (nodeId: string) => void;
  draftSeed?: NoteDraftSeed | null;
  submittedNoteIds?: ReadonlySet<string>;
  onMarkNotesSubmitted?: (ids: readonly string[]) => void;
  onRequestNote?: (target: NoteTarget) => void;
  onSelectNode?: (id: string) => void;
  verifyingTarget?: string | null;
  onVerifyNode?: (nodeId: string) => void;
  worktreeOverlay?: ProjectWorktreeOverlayResult | null;
  worktreeColorMap?: ReadonlyMap<string, string>;
  onSwitchWorkspace?: (repoRoot: string) => void;
  onRefresh: () => Promise<void>;
  onError: (msg: string | null) => void;
}

export function resolveRepoFilePath(repoRoot: string | undefined, relOrAbs: string): string {
  if (relOrAbs.startsWith("file://") || relOrAbs.startsWith("/")) return relOrAbs;
  if (!repoRoot) return relOrAbs;
  return `${repoRoot.replace(/\/+$/, "")}/${relOrAbs.replace(/^\/+/, "")}`;
}

export function resolveContractOpenPath(repoRoot: string | undefined, contractPath: string): string {
  const norm = contractPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.startsWith("contracts/")) {
    return resolveRepoFilePath(repoRoot, `.cartex/${norm}`);
  }
  return resolveRepoFilePath(repoRoot, norm);
}

export function toFileUri(repoRoot: string | undefined, relPath: string): string | undefined {
  if (relPath.startsWith("file://")) return relPath;
  if (!repoRoot) return undefined;
  return `file://${resolveRepoFilePath(repoRoot, relPath)}`;
}

function formatAgentStateBadge(state: WorktreeActivityItem["agentState"]): string | null {
  if (state === "working") return "Agent 运行中";
  if (state === "blocked") return "Agent 阻塞";
  if (state === "waiting") return "Agent 等待";
  if (state === "done") return "Agent 完成";
  return null;
}

function buildConflictAlertPrompt(
  conflict: WorktreeConflictItem,
  overlay: ProjectWorktreeOverlayResult,
): string {
  const wtLabels = conflict.worktrees.map((root) => {
    const found = overlay.worktrees.find((w) => w.repoRoot === root);
    return found ? `${found.name}${found.branch ? `(${found.branch})` : ""}` : root;
  });
  if (conflict.kind === "same-module") {
    const filesPart =
      conflict.overlappingFiles && conflict.overlappingFiles.length > 0
        ? `重叠加改文件：${conflict.overlappingFiles.join("、")}。`
        : "";
    return `[Cartex 冲突提醒] 检测到多个并发 Worktree（${wtLabels.join(" / ")}）同时修改模块 \`${conflict.nodeId}\`。${filesPart}说明：${conflict.message} 请先调用 cartex_slice("${conflict.nodeId}") 核对模块边界并协调合并方案。`;
  }
  const ifacePart = conflict.interfaceId ? `#${conflict.interfaceId}` : "";
  return `[Cartex 契约波及提醒] 上游模块 \`${conflict.providerNodeId ?? "?"}\`${ifacePart} 在并发 Worktree（${wtLabels.join(" / ")}）中变更，可能波及下游模块 \`${conflict.nodeId}\`。说明：${conflict.message} 请先调用 cartex_impact("${conflict.providerNodeId ?? conflict.nodeId}") 评估契约兼容性。`;
}

function WorktreeConflictRadarSection({
  overlay,
  colorMap,
  node,
  repoRoot,
  bridge,
  canSendMessage,
  onSelectNode,
  onSwitchWorkspace,
  onError,
}: {
  overlay: ProjectWorktreeOverlayResult;
  colorMap: ReadonlyMap<string, string>;
  node: CartexNode | null;
  repoRoot?: string;
  bridge: HostBridge;
  canSendMessage: boolean;
  onSelectNode?: (id: string) => void;
  onSwitchWorkspace?: (repoRoot: string) => void;
  onError: (msg: string | null) => void;
}) {
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const touchingWorktrees = node
    ? overlay.worktrees.filter((w) => w.touchedNodes.includes(node.id))
    : overlay.worktrees;
  const relevantConflicts = node
    ? overlay.conflicts.filter((c) => c.nodeId === node.id || c.providerNodeId === node.id)
    : overlay.conflicts;

  if (node) {
    if (touchingWorktrees.length === 0 && relevantConflicts.length === 0) return null;
  } else if (relevantConflicts.length === 0 && overlay.worktrees.length < 2) {
    return null;
  }

  const wtByRoot = new Map(overlay.worktrees.map((w) => [w.repoRoot, w]));

  const safeOpen = (path: string) => {
    void bridge.openFile(path).catch((e) => onError(e instanceof Error ? e.message : String(e)));
  };

  return (
    <details open className="cx-section cx-wt-radar">
      <summary className="cx-wt-radar-summary">
        <strong>并发动态与冲突雷达</strong>
        <span className="cx-muted">
          {touchingWorktrees.length} 分支
          {relevantConflicts.length > 0 ? ` · ${relevantConflicts.length} 冲突` : ""}
        </span>
      </summary>

      <div className="cx-wt-radar-body">
        {relevantConflicts.length > 0 ? (
          <div className="cx-wt-radar-group">
            {relevantConflicts.map((c, idx) => (
              <div
                key={`${c.kind}-${c.nodeId}-${c.providerNodeId ?? ""}-${c.interfaceId ?? ""}-${idx}`}
                className={`cx-card cx-wt-conflict-card cx-wt-conflict-card-${c.severity}`}
              >
                <div className="cx-card-head">
                  <span
                    className={`cx-badge ${
                      c.severity === "error" ? "cx-badge-removed" : "cx-badge-warn"
                    }`}
                  >
                    {c.kind === "same-module" ? "⚔ 同模块冲突" : "⚡ 契约波及"}
                  </span>
                  {c.kind === "contract-impact" ? (
                    <span className="cx-wt-contract-chain">
                      {c.providerNodeId ? (
                        onSelectNode ? (
                          <button
                            type="button"
                            className="cx-link"
                            onClick={() => onSelectNode(c.providerNodeId!)}
                          >
                            {c.providerNodeId}
                          </button>
                        ) : (
                          <code>{c.providerNodeId}</code>
                        )
                      ) : null}
                      <span> → </span>
                      {onSelectNode ? (
                        <button
                          type="button"
                          className="cx-link"
                          onClick={() => onSelectNode(c.nodeId)}
                        >
                          {c.nodeId}
                        </button>
                      ) : (
                        <code>{c.nodeId}</code>
                      )}
                      {c.interfaceId ? <code>#{c.interfaceId}</code> : null}
                    </span>
                  ) : !node && onSelectNode ? (
                    <button type="button" className="cx-link" onClick={() => onSelectNode(c.nodeId)}>
                      {c.nodeId}
                    </button>
                  ) : null}
                </div>

                <div className="cx-wt-conflict-msg">{c.message}</div>

                <div className="cx-wt-conflict-wts">
                  {c.worktrees.map((root, wIdx) => {
                    const wt = wtByRoot.get(root);
                    const color = colorMap.get(root) ?? getWorktreeColor(wIdx);
                    return (
                      <span key={root} className="cx-wt-mini-tag">
                        <span className="cx-wt-dot" style={{ backgroundColor: color }} />
                        <span>{wt ? formatWorktreeLabel(wt) : root}</span>
                      </span>
                    );
                  })}
                </div>

                {c.kind === "same-module" && c.overlappingFiles && c.overlappingFiles.length > 0 ? (
                  <div className="cx-wt-files">
                    <div className="cx-muted">重叠加改文件（{c.overlappingFiles.length}）：</div>
                    <ul className="cx-list">
                      {c.overlappingFiles.slice(0, 6).map((f) => (
                        <li key={f}>
                          <button
                            type="button"
                            className="cx-link"
                            title={`打开 ${f}`}
                            onClick={() => safeOpen(resolveRepoFilePath(repoRoot, f))}
                          >
                            {f}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {canSendMessage ? (
                  <div className="cx-actions">
                    <button
                      type="button"
                      className="cx-btn cx-btn-sm"
                      onClick={() =>
                        void bridge
                          .sendMessage(buildConflictAlertPrompt(c, overlay), "current")
                          .catch((e) => onError(e instanceof Error ? e.message : String(e)))
                      }
                    >
                      📨 发送冲突提醒给 Agent
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        {touchingWorktrees.length > 0 ? (
          <ul className="cx-list cx-wt-radar-list">
            {touchingWorktrees.map((wt, idx) => {
              const color = colorMap.get(wt.repoRoot) ?? getWorktreeColor(idx);
              const isCurrent = wt.repoRoot === overlay.activeRepoRoot;
              const agentBadge = formatAgentStateBadge(wt.agentState);
              const nodeContracts = node
                ? wt.touchedContracts.filter((tc) => tc.nodeId === node.id)
                : wt.touchedContracts;
              const showAll = Boolean(expandedFiles[wt.repoRoot]);
              const visibleFiles = showAll ? wt.changedFiles : wt.changedFiles.slice(0, 5);

              return (
                <li key={wt.repoRoot} className="cx-card cx-wt-radar-item">
                  <div className="cx-card-head">
                    <span className="cx-wt-dot" style={{ backgroundColor: color }} />
                    <strong className="cx-wt-radar-name" title={wt.repoRoot}>
                      {formatWorktreeLabel(wt)}
                    </strong>
                    {isCurrent ? <span className="cx-badge cx-badge-info">当前</span> : null}
                    {agentBadge ? (
                      <span
                        className={`cx-badge ${
                          wt.agentState === "working"
                            ? "cx-badge-mat-verified"
                            : wt.agentState === "blocked"
                              ? "cx-badge-removed"
                              : "cx-badge-warn"
                        }`}
                      >
                        {agentBadge}
                        {wt.agentName ? ` · ${wt.agentName}` : ""}
                      </span>
                    ) : null}
                  </div>

                  <div className="cx-muted">
                    {wt.aheadCount > 0 ? `领先 +${wt.aheadCount} 提交` : "与基线同步"}
                    {wt.dirtyCount > 0 ? ` · 未提交 ${wt.dirtyCount} 项` : ""}
                    {wt.touchedNodes.length > 0 ? ` · 触及 ${wt.touchedNodes.length} 模块` : ""}
                  </div>

                  {nodeContracts.length > 0 ? (
                    <div className="cx-muted" style={{ marginTop: 3 }}>
                      契约触达：
                      {nodeContracts.map((tc, cIdx) => (
                        <span key={`${tc.nodeId}-${cIdx}`} style={{ marginRight: 6 }}>
                          {tc.touchedPublic ? "公开入口" : ""}
                          {tc.interfaceIds.length > 0
                            ? `${tc.touchedPublic ? " + " : ""}${tc.interfaceIds.map((id) => `#${id}`).join(", ")}`
                            : ""}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {visibleFiles.length > 0 ? (
                    <ul className="cx-list cx-wt-file-list">
                      {visibleFiles.map((f) => (
                        <li key={f}>
                          <button
                            type="button"
                            className="cx-link"
                            title={`打开 ${f}`}
                            onClick={() => safeOpen(resolveRepoFilePath(wt.repoRoot, f))}
                          >
                            {f}
                          </button>
                        </li>
                      ))}
                      {wt.changedFiles.length > 5 ? (
                        <li>
                          <button
                            type="button"
                            className="cx-link"
                            onClick={() =>
                              setExpandedFiles((prev) => ({ ...prev, [wt.repoRoot]: !prev[wt.repoRoot] }))
                            }
                          >
                            {showAll ? "收起文件列表" : `展开其余 ${wt.changedFiles.length - 5} 个文件…`}
                          </button>
                        </li>
                      ) : null}
                    </ul>
                  ) : null}

                  {!isCurrent && onSwitchWorkspace ? (
                    <div className="cx-actions">
                      <button
                        type="button"
                        className="cx-btn cx-btn-sm"
                        onClick={() => onSwitchWorkspace(wt.repoRoot)}
                      >
                        切换至此分支
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </details>
  );
}

export function Inspector({
  state,
  node,
  bridge,
  readOnly = false,
  historyShortSha,
  historyDiff,
  historyCommitSha,
  historyPrevSha,
  historyCommitBody,
  historyTouchedAdrs,
  isGhostNode = false,
  onInspectNodeHistory,
  draftSeed,
  submittedNoteIds,
  onMarkNotesSubmitted,
  onRequestNote,
  onSelectNode,
  verifyingTarget = null,
  onVerifyNode,
  worktreeOverlay = null,
  worktreeColorMap,
  onSwitchWorkspace,
  onRefresh,
  onError,
}: InspectorProps) {
  const effectiveColorMap = useMemo(
    () => worktreeColorMap ?? buildWorktreeColorMap(worktreeOverlay?.worktrees ?? []),
    [worktreeColorMap, worktreeOverlay],
  );
  const inspectorCaps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
  const systemNotes = useMemo(
    () => state.notes.filter((n) => n.target.system === true),
    [state.notes],
  );

  const nodeNotes = useMemo(
    () => (node ? state.notes.filter((n) => n.target.node === node.id) : []),
    [state.notes, node],
  );

  // 按需懒加载契约行级 Diff 状态（切换节点或历史帧时自动重置）
  const [contractDiffs, setContractDiffs] = useState<Record<string, ContractTextDiffResult>>({});
  const [loadingContractPath, setLoadingContractPath] = useState<string | null>(null);
  useEffect(() => {
    setContractDiffs({});
    setLoadingContractPath(null);
  }, [node?.id, historyCommitSha, historyPrevSha]);

  const loadContractDiff = async (contractPath: string) => {
    if (!bridge.getContractDiff || !historyCommitSha) return;
    if (contractDiffs[contractPath]) {
      setContractDiffs((prev) => {
        const next = { ...prev };
        delete next[contractPath];
        return next;
      });
      return;
    }
    setLoadingContractPath(contractPath);
    try {
      const res = await bridge.getContractDiff({
        path: contractPath,
        fromSha: historyPrevSha ?? null,
        toSha: historyCommitSha,
        maxLines: 120,
      });
      setContractDiffs((prev) => ({ ...prev, [contractPath]: res }));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingContractPath(null);
    }
  };

  const targetOptions: NoteTargetOption[] = useMemo(() => {
    if (!node) return [];
    const opts: NoteTargetOption[] = [
      { key: `node:${node.id}`, label: `节点 ${node.id}`, target: { node: node.id } },
    ];
    if (node.kind !== "spike") {
      for (const iface of node.interfaces) {
        opts.push({
          key: `iface:${iface.id}`,
          label: `接口 ${node.id}#${iface.id}`,
          target: { node: node.id, interface: iface.id },
        });
      }
    }
    if (node.kind === "module") {
      for (const c of node.criteria) {
        opts.push({
          key: `crit:${c.id}`,
          label: `条款 ${c.id}`,
          target: { node: node.id, criterion: c.id },
        });
      }
    }
    return opts;
  }, [node]);

  if (!node) {
    return (
      <div className="cx-panel-empty" data-note-target={serializeNoteTarget({ system: true })}>
        <div className="cx-section">
          <h3>{state.system.name}</h3>
          {state.system.summary ? <p>{state.system.summary}</p> : null}
          <p className="cx-muted">
            {readOnly
              ? "当前为历史只读快照，点击节点或连线可查看当时架构定义。"
              : "点击画布中的节点或连线查看详情，或右键空白处添加全局批注。"}
          </p>
        </div>

        {historyCommitBody || (historyTouchedAdrs && historyTouchedAdrs.length > 0) ? (
          <div className="cx-section cx-card">
            <h4>变更背景（Why）</h4>
            {historyTouchedAdrs && historyTouchedAdrs.length > 0 ? (
              <div className="cx-actions" style={{ marginBottom: 6 }}>
                <span className="cx-muted">关联 ADR：</span>
                {historyTouchedAdrs.map((adr) => (
                  <code key={adr} className="cx-badge cx-badge-info">
                    {adr}
                  </code>
                ))}
              </div>
            ) : null}
            {historyCommitBody ? <pre className="cx-note-body">{historyCommitBody}</pre> : null}
          </div>
        ) : null}

        {historyDiff ? (
          <div className="cx-section">
            <h4>本帧变更明细</h4>
            {historyDiff.nodes.length === 0 && historyDiff.edges.length === 0 && !historyDiff.rulesChanged ? (
              <p className="cx-muted">无节点/依赖结构变更。</p>
            ) : (
              <ul className="cx-list">
                {historyDiff.nodes.map((nd) => (
                  <li key={`n:${nd.id}`}>
                    <span
                      className={`cx-badge ${
                        nd.kind === "added"
                          ? "cx-badge-added"
                          : nd.kind === "removed"
                            ? "cx-badge-removed"
                            : "cx-badge-modified"
                      }`}
                    >
                      {nd.kind === "added" ? `+ ${nd.id}` : nd.kind === "removed" ? `- ${nd.id}` : `~ ${nd.id}`}
                    </span>{" "}
                    <span>{nd.name}</span>
                    {nd.changedFields.length > 0 ? (
                      <span className="cx-muted"> ({nd.changedFields.join(", ")})</span>
                    ) : null}
                  </li>
                ))}
                {historyDiff.edges.map((ed) => (
                  <li key={`e:${ed.id}`}>
                    <span
                      className={`cx-badge ${
                        ed.kind === "added"
                          ? "cx-badge-added"
                          : ed.kind === "removed"
                            ? "cx-badge-removed"
                            : "cx-badge-modified"
                      }`}
                    >
                      {ed.kind === "added" ? "+" : ed.kind === "removed" ? "-" : "~"} 边
                    </span>{" "}
                    <code>{ed.id}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        <div className="cx-section">
          <h4>原则（未自动检测）</h4>
          <ul className="cx-list">
            {state.system.principles.map((p, i) => (
              <li key={i}>· {p}</li>
            ))}
          </ul>
        </div>

        {!readOnly && worktreeOverlay ? (
          <WorktreeConflictRadarSection
            overlay={worktreeOverlay}
            colorMap={effectiveColorMap}
            node={null}
            {...(state.repoRoot !== undefined ? { repoRoot: state.repoRoot } : {})}
            bridge={bridge}
            canSendMessage={inspectorCaps.message}
            {...(onSelectNode ? { onSelectNode } : {})}
            {...(onSwitchWorkspace ? { onSwitchWorkspace } : {})}
            onError={onError}
          />
        ) : null}

        <InlineNotesSection
          heading="全局批注"
          notes={systemNotes}
          defaultTarget={{ system: true }}
          {...(submittedNoteIds !== undefined ? { submittedNoteIds } : {})}
          {...(onMarkNotesSubmitted !== undefined ? { onMarkNotesSubmitted } : {})}
          readOnly={readOnly}
          {...(historyShortSha !== undefined ? { historyShortSha } : {})}
          {...(draftSeed !== undefined ? { draftSeed } : {})}
          {...(state.repoRoot !== undefined ? { repoRoot: state.repoRoot } : {})}
          bridge={bridge}
          onRefresh={onRefresh}
          onError={onError}
        />
      </div>
    );
  }

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const maturity = node.kind === "module" ? node.maturity : null;
  const cov = state.coverage[node.id];
  const nodeFileUri = toFileUri(state.repoRoot, `.cartex/nodes/${node.id}.yaml`);
  const unreviewedEdges = state.edges.filter((e) => !e.reviewed && (e.from === node.id || e.to === node.id));

  const nodeHistoryDiff = historyDiff?.nodes.find((n) => n.id === node.id);

  return (
    <div className="cx-inspector" data-note-target={serializeNoteTarget({ node: node.id })}>
      {isGhostNode ? (
        <div className="cx-error-banner" style={{ marginBottom: 8 }}>
          <strong>已移除节点（Ghost 快照）</strong>：该节点已在本帧或对比区间中被移除；下方为删除前最后一份完整架构定义。
        </div>
      ) : null}

      <div className="cx-section">
        <h3>
          {node.name} <span className="cx-badge">{isGhostNode ? "已移除" : maturity ?? node.kind}</span>
        </h3>
        <div className="cx-muted">
          ID: <code>{node.id}</code> · origin: {node.origin} · reviewed: {String(node.reviewed)}
        </div>
        {node.summary ? <p>{node.summary}</p> : null}
        <div className="cx-actions">
          {!readOnly && !node.reviewed ? (
            <button
              type="button"
              className="cx-btn"
              title="确认已人工审阅此节点（清除待审徽章）"
              onClick={() => run(() => bridge.markReviewed({ entityKind: "node", id: node.id, reviewed: true }))}
            >
              标记已阅
            </button>
          ) : null}
          {!readOnly && onInspectNodeHistory ? (
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              title="在时光机中仅查看与该模块相关的历史演进帧"
              onClick={() => onInspectNodeHistory(node.id)}
            >
              🕒 演进史
            </button>
          ) : null}
        </div>
      </div>

      {nodeHistoryDiff || historyCommitBody || (historyTouchedAdrs && historyTouchedAdrs.length > 0) ? (
        <div className="cx-section cx-card">
          <h4>🕒 本帧演进摘要</h4>
          {nodeHistoryDiff ? (
            <div className="cx-muted" style={{ marginBottom: 4 }}>
              变更类型：<strong>{nodeHistoryDiff.kind}</strong>
              {nodeHistoryDiff.previousMaturity &&
              nodeHistoryDiff.nextMaturity &&
              nodeHistoryDiff.previousMaturity !== nodeHistoryDiff.nextMaturity
                ? ` · 成熟度 ${nodeHistoryDiff.previousMaturity} → ${nodeHistoryDiff.nextMaturity}`
                : ""}
              {nodeHistoryDiff.changedFields.length > 0 ? ` · 字段：${nodeHistoryDiff.changedFields.join("、")}` : ""}
            </div>
          ) : null}
          {historyTouchedAdrs && historyTouchedAdrs.length > 0 ? (
            <div className="cx-actions" style={{ marginBottom: 4 }}>
              <span className="cx-muted">关联 ADR：</span>
              {historyTouchedAdrs.map((adr) => (
                <code key={adr} className="cx-badge cx-badge-info">
                  {adr}
                </code>
              ))}
            </div>
          ) : null}
          {historyCommitBody ? <pre className="cx-note-body">{historyCommitBody}</pre> : null}
        </div>
      ) : null}

      {!readOnly && worktreeOverlay ? (
        <WorktreeConflictRadarSection
          overlay={worktreeOverlay}
          colorMap={effectiveColorMap}
          node={node}
          {...(state.repoRoot !== undefined ? { repoRoot: state.repoRoot } : {})}
          bridge={bridge}
          canSendMessage={inspectorCaps.message}
          {...(onSelectNode ? { onSelectNode } : {})}
          {...(onSwitchWorkspace ? { onSwitchWorkspace } : {})}
          onError={onError}
        />
      ) : null}

      {node.kind === "module" ? (
        <div className="cx-section">
          <h4>边界与层级</h4>
          {node.parent ? (
            <div className="cx-muted" style={{ marginBottom: 6 }}>
              所属父容器：{" "}
              {onSelectNode ? (
                <button
                  type="button"
                  className="cx-btn cx-btn-sm"
                  title={`跳转并聚焦父容器 ${node.parent}`}
                  onClick={() => onSelectNode(node.parent!)}
                >
                  {node.parent}
                </button>
              ) : (
                <code>{node.parent}</code>
              )}
            </div>
          ) : null}
          {(() => {
            const childModules = state.nodes.filter((n) => n.kind === "module" && n.parent === node.id);
            if (childModules.length > 0) {
              return (
                <div style={{ marginBottom: 6 }}>
                  <div className="cx-muted">子模块（{childModules.length}）：</div>
                  <ul className="cx-list">
                    {childModules.map((child) => (
                      <li key={child.id}>
                        {onSelectNode ? (
                          <button
                            type="button"
                            className="cx-btn cx-btn-sm"
                            title={`跳转并聚焦子模块 ${child.id}`}
                            onClick={() => onSelectNode(child.id)}
                          >
                            {child.name} ({child.id})
                          </button>
                        ) : (
                          <code>{child.id}</code>
                        )}{" "}
                        {child.kind === "module" ? <span className="cx-badge">{child.maturity}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            }
            return null;
          })()}
          <div className="cx-muted">领地（paths）：</div>
          {node.paths.length > 0 ? (
            <ul className="cx-list">
              {node.paths.map((p) => (
                <li key={p}>
                  <code>{p}</code>
                </li>
              ))}
            </ul>
          ) : (
            <div className="cx-muted">纯容器模块（不直接认领文件，由子模块认领）</div>
          )}
        </div>
      ) : null}

      {!readOnly && node.kind === "module" ? (
        <div className="cx-section">
          <h4>成熟度治理（人权）</h4>
          <div className="cx-actions">
            {node.maturity === "draft" ? (
              <button
                type="button"
                className="cx-btn cx-btn-primary"
                title="锁定模块边界：后续 AI 修改需先审后生效，并记录契约对齐基线"
                onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "lock" }))}
              >
                锁定
              </button>
            ) : null}
            {node.maturity === "locked" || node.maturity === "verified" || node.maturity === "stale" ? (
              <button
                type="button"
                className="cx-btn"
                title="解冻回退至 draft 草稿态，允许快速迭代"
                onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "unlock" }))}
              >
                解冻
              </button>
            ) : null}
            {node.maturity === "stale" ? (
              <button
                type="button"
                className="cx-btn cx-btn-primary"
                title="确认上游变更不影响本模块，更新对齐指纹并恢复 locked"
                onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "confirm_no_impact" }))}
              >
                确认无影响（恢复锁定）
              </button>
            ) : null}
            {onVerifyNode && node.verify_cmd && node.maturity !== "deprecated" ? (
              <button
                type="button"
                className="cx-btn cx-btn-primary"
                disabled={verifyingTarget !== null}
                title={`原地运行本模块探针验真（${node.verify_cmd}），通过后自动变绿 verified 并重新对齐`}
                onClick={() => onVerifyNode(node.id)}
              >
                {verifyingTarget === node.id ? "验真中…" : "▶ 运行探针验真"}
              </button>
            ) : null}
            {node.maturity !== "deprecated" ? (
              <button
                type="button"
                className="cx-btn cx-btn-danger"
                title="标记模块为已废弃，阻断其他模块继续依赖"
                onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "deprecate" }))}
              >
                废弃
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {!readOnly && unreviewedEdges.length > 0 ? (
        <div className="cx-section">
          <h4>待阅关联依赖（{unreviewedEdges.length}）</h4>
          <ul className="cx-list">
            {unreviewedEdges.map((e) => (
              <li key={e.id} className="cx-hover-note-row" data-note-target={serializeNoteTarget({ edge: e.id })}>
                <div className="cx-row-main">
                  <code>{e.id}</code>
                  <button
                    type="button"
                    className="cx-link"
                    onClick={() => run(() => bridge.markReviewed({ entityKind: "edge", id: e.id, reviewed: true }))}
                  >
                    标记已阅
                  </button>
                </div>
                {onRequestNote ? (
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

      {(() => {
        const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
        if (!caps.updateModelContext && !caps.message) return null;
        return (
          <div className="cx-section">
            <h4>宿主协作</h4>
            <div className="cx-actions">
              {caps.updateModelContext ? (
                <button
                  type="button"
                  className="cx-btn"
                  title={bridge.mode === "web" ? "复制当前节点上下文到剪贴板" : "将当前节点信息附为 AI 对话的上下文胶囊"}
                  onClick={() =>
                    run(() =>
                      bridge.updateModelContext(
                        `${historyShortSha ? `[历史快照 @${historyShortSha}] ` : ""}[Cartex 节点] ${node.id}（${node.name}，${maturity ?? node.kind}）：${node.summary ?? ""}`,
                        readOnly ? undefined : nodeFileUri,
                      ),
                    )
                  }
                >
                  {bridge.mode === "web" ? "📋 复制上下文" : "附为上下文胶囊"}
                </button>
              ) : null}
              {!readOnly && caps.message ? (
                <>
                  <button
                    type="button"
                    className="cx-btn"
                    title={bridge.mode === "web" ? "复制加载此模块上下文的指令到剪贴板" : "向当前 AI 会话发送指令，请其加载此模块上下文"}
                    onClick={() =>
                      run(() =>
                        bridge.sendMessage(`请使用 cartex_slice("${node.id}") 查看模块 ${node.id} 的上下文并协助处理。`, "current"),
                      )
                    }
                  >
                    {bridge.mode === "web" ? "📋 复制给 AI" : "发到本会话"}
                  </button>
                  {bridge.mode !== "web" ? (
                    <button
                      type="button"
                      className="cx-btn"
                      title="派发一个新的独立 AI 会话专门处理此模块"
                      onClick={() =>
                        run(() => bridge.sendMessage(`[Cartex 派发] 请负责模块 ${node.id}，先调用 cartex_slice("${node.id}")。`, "new"))
                      }
                    >
                      派发新会话
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        );
      })()}

      {node.kind === "module" && node.criteria.length > 0 ? (
        <div className="cx-section">
          <h4>验收条款（{node.criteria.length}）</h4>
          <ul className="cx-list">
            {node.criteria.map((c) => {
              const cStatus = cov?.criteria.find((x) => x.criterion === c.id)?.status;
              const critTarget: NoteTarget = { node: node.id, criterion: c.id };
              return (
                <li
                  key={c.id}
                  className="cx-criterion cx-hover-note-row"
                  data-note-target={serializeNoteTarget(critTarget)}
                >
                  <label className="cx-row-main">
                    <input
                      type="checkbox"
                      checked={c.confirmed}
                      disabled={readOnly}
                      onChange={(ev) => {
                        if (readOnly) return;
                        void run(() => bridge.confirmCriterion({ nodeId: node.id, criterionId: c.id, confirmed: ev.target.checked }));
                      }}
                    />
                    <strong>{c.id}</strong>: {c.text}
                  </label>
                  <div className="cx-row-tail">
                    {cStatus ? <span className="cx-badge">{cStatus}</span> : null}
                    {!readOnly && onRequestNote ? (
                      <button
                        type="button"
                        className="cx-btn cx-btn-sm cx-inline-note-trigger"
                        title={`批注条款 ${c.id}`}
                        onClick={() => onRequestNote(critTarget)}
                      >
                        💬
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {node.kind !== "spike" && node.interfaces.length > 0 ? (
        <div className="cx-section">
          <h4>接口与契约</h4>
          <ul className="cx-list">
            {node.interfaces.map((iface) => {
              const ifaceTarget: NoteTarget = { node: node.id, interface: iface.id };
              return (
                <li
                  key={iface.id}
                  className="cx-hover-note-row"
                  data-note-target={serializeNoteTarget(ifaceTarget)}
                >
                  <div className="cx-row-main">
                    <strong>{iface.id}</strong> [{iface.level}]：{iface.summary}
                    {iface.contract ? (
                      <>
                        {!readOnly ? (
                          <button
                            type="button"
                            className="cx-link"
                            title={`打开 ${iface.contract}`}
                            onClick={() =>
                              void run(() => bridge.openFile(resolveContractOpenPath(state.repoRoot, iface.contract!)))
                            }
                          >
                            打开契约
                          </button>
                        ) : historyCommitSha && bridge.getContractDiff ? (
                          <button
                            type="button"
                            className="cx-link"
                            disabled={loadingContractPath === iface.contract}
                            title={`按需查看 ${iface.contract} 的行级契约 Diff`}
                            onClick={() => void loadContractDiff(iface.contract!)}
                          >
                            {loadingContractPath === iface.contract
                              ? "加载 Diff…"
                              : contractDiffs[iface.contract]
                                ? "收起契约 Diff"
                                : "📄 契约 Diff"}
                          </button>
                        ) : (
                          <button type="button" className="cx-link" disabled title="历史快照不支持直接打开工作区文件">
                            打开契约
                          </button>
                        )}
                        {contractDiffs[iface.contract] ? (
                          <div className="cx-contract-diff">
                            {contractDiffs[iface.contract]!.reason === "too-large" ? (
                              <div className="cx-muted">契约文件超过 256 KiB，已跳过行级 Diff。</div>
                            ) : contractDiffs[iface.contract]!.reason === "binary" ? (
                              <div className="cx-muted">检测到二进制契约文件，已跳过文本 Diff。</div>
                            ) : contractDiffs[iface.contract]!.unifiedDiff ? (
                              <pre className="cx-diff-pre">
                                {contractDiffs[iface.contract]!.unifiedDiff.split("\n").map((line, li) => (
                                  <span
                                    key={li}
                                    className={
                                      line.startsWith("+") && !line.startsWith("+++")
                                        ? "cx-diff-add"
                                        : line.startsWith("-") && !line.startsWith("---")
                                          ? "cx-diff-del"
                                          : line.startsWith("@@")
                                            ? "cx-diff-hunk"
                                            : ""
                                    }
                                  >
                                    {line}
                                    {"\n"}
                                  </span>
                                ))}
                              </pre>
                            ) : (
                              <div className="cx-muted">此区间内该契约文件无文本行变化。</div>
                            )}
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                  {!readOnly && onRequestNote ? (
                    <button
                      type="button"
                      className="cx-btn cx-btn-sm cx-inline-note-trigger"
                      title={`批注接口 ${node.id}#${iface.id}`}
                      onClick={() => onRequestNote(ifaceTarget)}
                    >
                      💬
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {node.kind === "module" && node.public.length > 0 ? (
        <div className="cx-section">
          <h4>公开入口</h4>
          <ul className="cx-list">
            {node.public.map((p) => (
              <li key={p}>
                <button
                  type="button"
                  className="cx-link"
                  disabled={readOnly}
                  title={readOnly ? "历史快照不支持直接打开工作区文件" : `打开 ${p}`}
                  onClick={() => {
                    if (!readOnly) void run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, p)));
                  }}
                >
                  {p}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {node.kind === "module" && node.docs.length > 0 ? (
        <div className="cx-section">
          <h4>关联文档</h4>
          <ul className="cx-list">
            {node.docs.map((d, i) => (
              <li key={i}>
                <button
                  type="button"
                  className="cx-link"
                  disabled={readOnly}
                  title={readOnly ? "历史快照不支持直接打开工作区文件" : `打开 ${d.path}`}
                  onClick={() => {
                    if (!readOnly) void run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, d.path)));
                  }}
                >
                  {d.path}{d.anchor ? `#${d.anchor}` : ""}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {node.kind === "spike" && node.evidence ? (
        <div className="cx-section">
          <h4>探索证据</h4>
          <button
            type="button"
            className="cx-link"
            disabled={readOnly}
            title={readOnly ? "历史快照不支持直接打开工作区文件" : `打开 ${node.evidence}`}
            onClick={() => {
              if (!readOnly) void run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, node.evidence!)));
            }}
          >
            {node.evidence}
          </button>
        </div>
      ) : null}

      <InlineNotesSection
        heading="关联批注"
        notes={nodeNotes}
        defaultTarget={{ node: node.id }}
        {...(submittedNoteIds !== undefined ? { submittedNoteIds } : {})}
        {...(onMarkNotesSubmitted !== undefined ? { onMarkNotesSubmitted } : {})}
        targetOptions={targetOptions}
        readOnly={readOnly}
        {...(historyShortSha !== undefined ? { historyShortSha } : {})}
        {...(draftSeed !== undefined ? { draftSeed } : {})}
        {...(state.repoRoot !== undefined ? { repoRoot: state.repoRoot } : {})}
        bridge={bridge}
        onRefresh={onRefresh}
        onError={onError}
      />
    </div>
  );
}
