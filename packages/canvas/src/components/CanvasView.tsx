import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useNodesState,
  useReactFlow,
  type Edge,
  type FitViewOptions,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import type { CanvasMode, NodeId } from "@cartex/core";
import type { TransformedView, ViewEdgeModel, ViewNodeModel } from "../graph/transform.ts";
import type { LayoutDirection } from "../layout/elk.ts";
import { CanvasLegend } from "./CanvasLegend.tsx";
import { NodeStatusIcon } from "./NodeStatusIcon.tsx";

export interface NodeWorktreeBadge {
  repoRoot: string;
  name: string;
  branch?: string;
  color: string;
  agentState?: "working" | "blocked" | "waiting" | "done";
  agentName?: string;
  dirtyCount: number;
  aheadCount: number;
}

export interface NodeOverlayMeta {
  worktrees: NodeWorktreeBadge[];
  conflictSeverity?: "error" | "warning";
  conflictCount: number;
  conflictSummary?: string;
  matchesFilter: boolean;
}

interface CartexFlowNodeData extends Record<string, unknown> {
  model: ViewNodeModel;
  direction: LayoutDirection;
  compact: boolean;
  overlayMeta?: NodeOverlayMeta;
  overlayFilterActive: boolean;
  onToggleCollapse: (id: NodeId) => void;
}

type CartexFlowNode = Node<CartexFlowNodeData, "cartex">;

function CartexNodeCard({ data }: NodeProps<CartexFlowNode>) {
  const { model, direction, compact, overlayMeta, overlayFilterActive, onToggleCollapse } = data;
  const n = model.node;
  const maturity = n.kind === "module" ? n.maturity : n.kind;
  const expandedGroup = model.isParent && !model.isCollapsed;
  const targetPos = direction === "DOWN" ? Position.Top : Position.Left;
  const sourcePos = direction === "DOWN" ? Position.Bottom : Position.Right;
  const showId = !compact || n.name.toLowerCase() !== n.id.toLowerCase();
  const overlayFilterClass = overlayFilterActive
    ? overlayMeta?.matchesFilter
      ? "cx-node-wt-match"
      : "cx-node-wt-dimmed"
    : "";
  const wtBadges = overlayMeta?.worktrees ?? [];
  const visibleDots = wtBadges.slice(0, 3);
  const extraDotCount = Math.max(0, wtBadges.length - visibleDots.length);
  const wtTooltip = wtBadges
    .map((w) => {
      const label = w.branch && w.branch !== "HEAD" ? `${w.name} (${w.branch})` : w.name;
      return w.agentState ? `${label} [${w.agentState}]` : label;
    })
    .join(" / ");

  return (
    <div
      className={`cx-node cx-kind-${n.kind} cx-mat-${maturity} cx-hl-${model.highlight} ${compact ? "cx-node-compact" : ""} ${expandedGroup ? "cx-node-group-expanded" : ""} ${overlayFilterClass}`}
      style={{ width: model.width, minHeight: model.height }}
    >
      <Handle type="target" position={targetPos} />
      {wtBadges.length > 0 ? (
        <div
          className={`cx-node-wt-strip ${compact ? "cx-node-wt-strip-compact" : "cx-node-wt-strip-wide"}`}
          title={`并发变更 Worktree：${wtTooltip}`}
          aria-label={`并发变更 Worktree：${wtTooltip}`}
        >
          {visibleDots.map((w) => {
            const isWorking = w.agentState === "working";
            const isWaitingOrBlocked = w.agentState === "blocked" || w.agentState === "waiting";
            return (
              <span
                key={w.repoRoot}
                className={`cx-node-wt-item ${compact ? "cx-node-wt-dot-only" : "cx-node-wt-pill"}`}
              >
                <span
                  className={`cx-node-wt-dot ${isWorking ? "cx-wt-dot-pulse" : isWaitingOrBlocked ? "cx-wt-dot-warn-pulse" : ""}`}
                  style={{ backgroundColor: w.color }}
                />
                {!compact ? (
                  <span className="cx-node-wt-pill-text">
                    {(w.branch && w.branch !== "HEAD" ? w.branch : w.name).slice(0, 12)}
                  </span>
                ) : null}
              </span>
            );
          })}
          {extraDotCount > 0 ? <span className="cx-node-wt-extra">+{extraDotCount}</span> : null}
        </div>
      ) : null}
      {overlayMeta?.conflictSeverity ? (
        <span
          className={`cx-node-wt-conflict cx-node-wt-conflict-${overlayMeta.conflictSeverity}`}
          title={overlayMeta.conflictSummary || "检测到并发 Worktree 冲突或契约波及"}
          aria-label={overlayMeta.conflictSeverity === "error" ? "同模块并发冲突" : "契约波及预警"}
        >
          {overlayMeta.conflictSeverity === "error" ? "⚔" : "⚡"}
        </span>
      ) : null}
      <div className="cx-node-header">
        <span className="cx-node-title" title={n.name}>
          {n.name}
        </span>
        <NodeStatusIcon status={maturity} />
        {model.isGhost ? (
          <span className="cx-badge cx-badge-removed" title="本帧（或对比区间）已移除节点；点击可查看删除前最后快照">
            -已移除
          </span>
        ) : model.historyDiff?.kind === "added" ? (
          <span className="cx-badge cx-badge-added" title="本提交新增节点">
            +新增
          </span>
        ) : model.historyDiff?.kind === "modified" ? (
          <span
            className="cx-badge cx-badge-modified"
            title={`本提交修改字段：${model.historyDiff.changedFields.join("、")}`}
          >
            {model.historyDiff.previousMaturity &&
            model.historyDiff.nextMaturity &&
            model.historyDiff.previousMaturity !== model.historyDiff.nextMaturity
              ? `${model.historyDiff.previousMaturity}→${model.historyDiff.nextMaturity}`
              : "~变更"}
          </span>
        ) : null}
        {model.renamedFrom ? (
          <span className="cx-badge cx-badge-info" title={`疑似自旧模块 ${model.renamedFrom} 迁移/更名而来`}>
            ←{model.renamedFrom}
          </span>
        ) : null}
        {!n.reviewed ? (
          <span className="cx-badge cx-badge-warn" title="待人审阅：由 AI 创建或修改，尚未人工确认">
            {compact ? "审" : "待审"}
          </span>
        ) : null}
        {model.isParent ? (
          <button
            type="button"
            className="cx-collapse-btn"
            title={model.isCollapsed ? "展开子模块" : "折叠子模块"}
            onClick={(ev) => {
              ev.stopPropagation();
              onToggleCollapse(n.id);
            }}
          >
            {model.isCollapsed ? "+" : "−"}
          </button>
        ) : null}
      </div>
      {showId ? <div className="cx-node-id">{n.id}</div> : null}
      {model.misalignedCount > 0 ||
      model.staleCount > 0 ||
      model.subtreeViolationCount > 0 ||
      model.openNoteCount > 0 ||
      model.pendingProposalCount > 0 ||
      (model.collapsedRemovedCount ?? 0) > 0 ? (
        <div className="cx-node-foot">
          {(model.collapsedRemovedCount ?? 0) > 0 ? (
            <span
              className="cx-badge cx-badge-removed"
              title={`该折叠容器内在本帧移除了 ${model.collapsedRemovedCount} 个子节点，展开查看 Ghost 卡片`}
            >
              -{model.collapsedRemovedCount} 移除
            </span>
          ) : null}
          {model.subtreeViolationCount > 0 ? (
            <span
              className="cx-tag cx-tag-violation"
              title={`折叠子树内存在 ${model.subtreeViolationCount} 处对账违规（规则违规/穿透/未声明依赖），展开查看详情`}
            >
              {compact ? `V${model.subtreeViolationCount}` : `违规:${model.subtreeViolationCount}`}
            </span>
          ) : null}
          {model.staleCount > 0 ? (
            <span
              className="cx-tag cx-tag-stale"
              title={`折叠子树内有 ${model.staleCount} 个待重对齐（stale）模块，展开查看详情`}
            >
              {compact ? `S${model.staleCount}` : `待对齐:${model.staleCount}`}
            </span>
          ) : null}
          {model.misalignedCount > 0 ? (
            <span className="cx-tag cx-tag-stale" title={`未对齐依赖 ${model.misalignedCount} 条：上游契约已变更，待确认`}>
              {compact ? `!${model.misalignedCount}` : `未对齐:${model.misalignedCount}`}
            </span>
          ) : null}
          {model.openNoteCount > 0 ? (
            <span className="cx-tag" title={`未关闭批注 ${model.openNoteCount} 条`}>
              {compact ? `N${model.openNoteCount}` : `批注:${model.openNoteCount}`}
            </span>
          ) : null}
          {model.pendingProposalCount > 0 ? (
            <span className="cx-tag cx-tag-prop" title={`待审提议 ${model.pendingProposalCount} 条`}>
              {compact ? `P${model.pendingProposalCount}` : `提议:${model.pendingProposalCount}`}
            </span>
          ) : null}
        </div>
      ) : null}
      <Handle type="source" position={sourcePos} />
    </div>
  );
}

const NODE_TYPES = { cartex: CartexNodeCard };

function FocusController({
  focusNodeId,
  focusSeq,
  fitTrigger,
  recenterSeq,
  direction,
  selectedNodeId,
  selectedEdgeId,
  viewEdges,
  isPinned,
  panelOpen,
  isPortrait,
  bottomOverlayOpen,
  bottomOverlayRatio,
  wrapRef,
  rfNodes,
}: {
  focusNodeId: NodeId | null;
  focusSeq: number;
  fitTrigger: number;
  recenterSeq: number;
  direction: LayoutDirection;
  selectedNodeId: NodeId | null;
  selectedEdgeId: string | null;
  viewEdges: readonly ViewEdgeModel[];
  isPinned: boolean;
  panelOpen: boolean;
  isPortrait: boolean;
  bottomOverlayOpen: boolean;
  bottomOverlayRatio: number;
  wrapRef: React.RefObject<HTMLDivElement | null>;
  rfNodes: readonly CartexFlowNode[];
}) {
  const rf = useReactFlow();
  const lastHandledSeqRef = useRef(0);
  const lastHandledFitTriggerRef = useRef(0);
  const lastHandledRecenterSeqRef = useRef(0);
  const latestRef = useRef({
    direction,
    selectedNodeId,
    selectedEdgeId,
    viewEdges,
    isPinned,
    panelOpen,
    isPortrait,
    bottomOverlayOpen,
    bottomOverlayRatio,
  });
  latestRef.current = {
    direction,
    selectedNodeId,
    selectedEdgeId,
    viewEdges,
    isPinned,
    panelOpen,
    isPortrait,
    bottomOverlayOpen,
    bottomOverlayRatio,
  };

  useEffect(() => {
    if (!focusNodeId || focusSeq === 0 || focusSeq <= lastHandledSeqRef.current) return;
    const node = rf.getNode(focusNodeId);
    // 目标节点尚在异步布局/展开折叠祖先途中，暂不消费 focusSeq，待 rfNodes 更新后重跑
    if (!node) return;
    lastHandledSeqRef.current = focusSeq;
    const { bottomOverlayOpen: open, bottomOverlayRatio: ratio } = latestRef.current;
    if (open && ratio > 0) {
      // 底部浮层覆盖下半屏时，取绝对世界坐标并按容器高度与浮层占比动态补偿上移量
      const internal = rf.getInternalNode?.(focusNodeId);
      const absPos = internal?.internals?.positionAbsolute ?? node.position;
      const w = node.measured?.width ?? node.width ?? 156;
      const h = node.measured?.height ?? node.height ?? 54;
      const zoom = 0.9;
      const containerH = wrapRef.current?.clientHeight || 600;
      const offsetWorldY = (ratio * containerH) / (2 * zoom);
      rf.setCenter(absPos.x + w / 2, absPos.y + h / 2 + offsetWorldY, { zoom, duration: 260 });
    } else {
      rf.fitView({ nodes: [node], duration: 260, padding: 0.4 });
    }
  }, [focusNodeId, focusSeq, rfNodes, rf, wrapRef]);

  useEffect(() => {
    if (fitTrigger === 0 || fitTrigger <= lastHandledFitTriggerRef.current) return;
    lastHandledFitTriggerRef.current = fitTrigger;
    const timer = setTimeout(() => {
      rf.fitView({ duration: 240, padding: 0.14, minZoom: direction === "DOWN" ? 0.55 : 0.2 });
    }, 30);
    return () => clearTimeout(timer);
  }, [fitTrigger, direction, rf]);

  // 仅在显式点击固定/取消固定、关闭面板或竖屏全高切换递增 recenterSeq 时重新居中
  useEffect(() => {
    if (recenterSeq === 0 || recenterSeq <= lastHandledRecenterSeqRef.current) return;
    lastHandledRecenterSeqRef.current = recenterSeq;
    const timer = setTimeout(() => {
      const cur = latestRef.current;
      const hasOverlay = !cur.isPinned && cur.panelOpen;
      const asymPadding: FitViewOptions["padding"] | undefined = hasOverlay
        ? cur.isPortrait
          ? {
              top: "10%",
              right: "10%",
              bottom: `${Math.round(Math.max(0.25, cur.bottomOverlayRatio || 0.45) * 100 + 6)}%` as `${number}%`,
              left: "10%",
            }
          : { top: "10%", right: "38%", bottom: "10%", left: "10%" }
        : undefined;

      if (cur.selectedNodeId) {
        rf.fitView({
          nodes: [{ id: cur.selectedNodeId }],
          duration: 220,
          padding: asymPadding ?? 0.35,
          maxZoom: 1.35,
        });
        return;
      }
      if (cur.selectedEdgeId) {
        const edge = cur.viewEdges.find((e) => e.id === cur.selectedEdgeId);
        if (edge) {
          rf.fitView({
            nodes: [{ id: edge.from }, { id: edge.to }],
            duration: 220,
            padding: asymPadding ?? 0.28,
            maxZoom: 1.35,
          });
          return;
        }
      }
      rf.fitView({
        duration: 220,
        padding: asymPadding ?? 0.14,
        minZoom: cur.direction === "DOWN" ? 0.55 : 0.2,
      });
    }, 32);
    return () => clearTimeout(timer);
  }, [recenterSeq, rf]);

  return null;
}

export interface CanvasViewProps {
  view: TransformedView;
  mode: CanvasMode;
  readOnly?: boolean;
  focusNodeId: NodeId | null;
  focusSeq: number;
  direction?: LayoutDirection;
  compact?: boolean;
  fitTrigger?: number;
  recenterSeq?: number;
  selectedNodeId?: NodeId | null;
  selectedEdgeId?: string | null;
  isPinned?: boolean;
  panelOpen?: boolean;
  isPortrait?: boolean;
  peekOffset?: boolean;
  bottomOverlayOpen?: boolean;
  bottomOverlayRatio?: number;
  showAllEdgeLabels?: boolean;
  onToggleEdgeLabels?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  legendOpen?: boolean;
  onToggleLegend?: () => void;
  onCloseLegend?: () => void;
  isolatedDeprecatedCount?: number;
  showIsolatedDeprecated?: boolean;
  onToggleShowIsolatedDeprecated?: () => void;
  /** Time Machine v2：仅历史只读态启用节点平滑位移/显隐过渡（绝不污染实时拖拽）。 */
  historyAnimated?: boolean;
  /** Time Machine v2：温和三脚架相机兜底按钮（当前帧节点过小或出界时出现）。 */
  showRefocusButton?: boolean;
  onRefocusFrame?: () => void;
  /** P13b：多 Worktree 并发叠加层节点元数据与筛选激活态（历史模式须不传入）。 */
  nodeOverlayMap?: ReadonlyMap<NodeId, NodeOverlayMeta>;
  overlayFilterActive?: boolean;
  onSelectNode: (id: NodeId | null) => void;
  onSelectEdge?: (id: string) => void;
  onNodeDoubleClick?: (id: NodeId) => void;
  onNodeContextMenu?: (nodeId: NodeId, pos: { x: number; y: number }) => void;
  onEdgeContextMenu?: (edgeId: string, pos: { x: number; y: number }) => void;
  onPaneContextMenu?: (pos: { x: number; y: number }) => void;
  onNodeDragStart?: () => void;
  onMoveStart?: () => void;
  onToggleCollapse: (id: NodeId) => void;
  onNodePositionCommit: (id: NodeId, pos: { x: number; y: number }) => void;
}

function buildFlowNodes(
  models: readonly ViewNodeModel[],
  direction: LayoutDirection,
  compact: boolean,
  nodeOverlayMap: ReadonlyMap<NodeId, NodeOverlayMeta> | undefined,
  overlayFilterActive: boolean,
  onToggleCollapse: (id: NodeId) => void,
): CartexFlowNode[] {
  return models.map((m) => {
    const overlayMeta = nodeOverlayMap?.get(m.id);
    return {
      id: m.id,
      type: "cartex",
      position: { x: m.x, y: m.y },
      width: m.width,
      height: m.height,
      ...(m.parentId ? { parentId: m.parentId, extent: "parent" as const } : {}),
      data: {
        model: m,
        direction,
        compact,
        ...(overlayMeta ? { overlayMeta } : {}),
        overlayFilterActive,
        onToggleCollapse,
      },
    };
  });
}

function truncateEdgeLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  return label.length > 26 ? `${label.slice(0, 24)}…` : label;
}

export function CanvasView({
  view,
  mode,
  readOnly = false,
  focusNodeId,
  focusSeq,
  direction = "RIGHT",
  compact = false,
  fitTrigger = 0,
  recenterSeq = 0,
  selectedNodeId = null,
  selectedEdgeId = null,
  isPinned = true,
  panelOpen = false,
  isPortrait = false,
  peekOffset = false,
  bottomOverlayOpen = false,
  bottomOverlayRatio,
  showAllEdgeLabels = false,
  onToggleEdgeLabels,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  legendOpen = false,
  onToggleLegend,
  onCloseLegend,
  isolatedDeprecatedCount = 0,
  showIsolatedDeprecated = false,
  onToggleShowIsolatedDeprecated,
  historyAnimated = false,
  showRefocusButton = false,
  onRefocusFrame,
  nodeOverlayMap,
  overlayFilterActive = false,
  onSelectNode,
  onSelectEdge,
  onNodeDoubleClick,
  onNodeContextMenu,
  onEdgeContextMenu,
  onPaneContextMenu,
  onNodeDragStart,
  onMoveStart,
  onToggleCollapse,
  onNodePositionCommit,
}: CanvasViewProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<CartexFlowNode>(
    buildFlowNodes(view.nodes, direction, compact, nodeOverlayMap, overlayFilterActive, onToggleCollapse),
  );

  useEffect(() => {
    setRfNodes(buildFlowNodes(view.nodes, direction, compact, nodeOverlayMap, overlayFilterActive, onToggleCollapse));
  }, [view.nodes, direction, compact, nodeOverlayMap, overlayFilterActive, onToggleCollapse, setRfNodes]);

  const rfEdges = useMemo<Edge[]>(
    () =>
      view.edges.map((e) => {
        const isHovered = hoveredEdgeId === e.id;
        const isSelectedEdge = selectedEdgeId !== null && selectedEdgeId === e.id;
        const touchesSelected = selectedNodeId !== null && (e.from === selectedNodeId || e.to === selectedNodeId);
        const isDiffEdge = e.kind.startsWith("diff-") || e.kind === "history-removed" || e.historyDiffKind !== undefined;
        const hasOpenNotes = e.openNoteCount > 0;
        const isDiffDashedDepends = mode === "diff" && e.dashed && e.kind === "depends";
        const alwaysVisible = isDiffEdge || e.misaligned || hasOpenNotes || isDiffDashedDepends;
        const showLabel = showAllEdgeLabels || isSelectedEdge || isHovered || alwaysVisible;
        const stroke =
          e.kind === "diff-violation" || e.kind === "diff-penetration" || e.kind === "history-removed" || e.historyDiffKind === "removed"
            ? "#ef4444"
            : e.historyDiffKind === "added"
              ? "#22c55e"
              : e.kind === "diff-undeclared" || e.misaligned || e.historyDiffKind === "modified"
                ? "#f59e0b"
                : isSelectedEdge || e.highlighted || touchesSelected || isHovered
                  ? "#3b82f6"
                  : "#64748b";
        const noteTag = hasOpenNotes ? `💬${e.openNoteCount}` : "";
        let displayLabel: string | undefined;
        if (showLabel) {
          if (isSelectedEdge) {
            displayLabel = [e.label, noteTag].filter(Boolean).join(" ");
          } else if (showAllEdgeLabels || isHovered || isDiffEdge || e.misaligned || isDiffDashedDepends) {
            displayLabel = [truncateEdgeLabel(e.label), noteTag].filter(Boolean).join(" ");
          } else if (hasOpenNotes) {
            displayLabel = noteTag;
          }
        }
        return {
          id: e.id,
          type: "smoothstep",
          source: e.from,
          target: e.to,
          ...(displayLabel ? { label: displayLabel } : {}),
          labelStyle: { fill: "var(--cx-text)", fontSize: 10, fontWeight: isSelectedEdge ? 600 : 500 },
          labelBgStyle: {
            fill: "var(--cx-surface)",
            fillOpacity: 0.94,
            stroke: isSelectedEdge ? "var(--cx-accent)" : "var(--cx-border)",
            strokeWidth: isSelectedEdge ? 1.2 : 0.8,
          },
          labelBgPadding: [4, 2] as [number, number],
          labelBgBorderRadius: 4,
          animated: e.misaligned || isDiffEdge,
          markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
          style: {
            stroke,
            strokeWidth: isSelectedEdge ? 2.6 : e.highlighted || touchesSelected || isHovered ? 2.1 : 1.35,
            ...(e.dashed ? { strokeDasharray: "6 4" } : {}),
            opacity: e.dimmed && !isHovered && !isSelectedEdge ? 0.18 : 1,
          },
        };
      }),
    [view.edges, mode, hoveredEdgeId, selectedNodeId, selectedEdgeId, showAllEdgeLabels],
  );

  return (
    <div
      ref={wrapRef}
      className={`cx-canvas-wrap ${peekOffset ? "cx-canvas-peek-offset" : ""} ${historyAnimated ? "cx-history-stage-animated" : ""}`}
      onContextMenu={(ev) => ev.preventDefault()}
    >
      {showRefocusButton && onRefocusFrame ? (
        <button
          type="button"
          className="cx-btn cx-btn-sm cx-refocus-pill"
          title="当前帧节点在当前视口中占比过小或已偏出，点击一键居中聚焦本帧"
          onClick={onRefocusFrame}
        >
          ⊙ 聚焦本帧
        </button>
      ) : null}
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        nodesDraggable={!readOnly}
        nodeDragThreshold={8}
        fitView
        fitViewOptions={{ padding: 0.14, minZoom: direction === "DOWN" ? 0.55 : 0.2 }}
        minZoom={0.2}
        maxZoom={2}
        {...(compact ? { proOptions: { hideAttribution: true } } : {})}
        onNodeClick={(_ev, node) => onSelectNode(node.id)}
        onNodeDoubleClick={(_ev, node) => onNodeDoubleClick?.(node.id)}
        onNodeContextMenu={(ev, node) => {
          ev.preventDefault();
          ev.stopPropagation();
          onNodeContextMenu?.(node.id, { x: ev.clientX, y: ev.clientY });
        }}
        onEdgeClick={(ev, edge) => {
          ev.stopPropagation();
          onSelectEdge?.(edge.id);
        }}
        onEdgeContextMenu={(ev, edge) => {
          ev.preventDefault();
          ev.stopPropagation();
          onEdgeContextMenu?.(edge.id, { x: ev.clientX, y: ev.clientY });
        }}
        onEdgeMouseEnter={(_ev, edge) => setHoveredEdgeId(edge.id)}
        onEdgeMouseLeave={() => setHoveredEdgeId(null)}
        onPaneClick={() => onSelectNode(null)}
        onPaneContextMenu={(ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onPaneContextMenu?.({ x: ev.clientX, y: ev.clientY });
        }}
        onNodeDragStart={() => onNodeDragStart?.()}
        onMoveStart={() => onMoveStart?.()}
        onNodeDragStop={(_ev, node) => {
          if (readOnly) return;
          onNodePositionCommit(node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) });
        }}
      >
        <Background gap={18} size={1} />
        <Controls showInteractive={!compact} orientation={compact ? "horizontal" : "vertical"} />
        {!compact ? (
          <MiniMap
            pannable
            zoomable
            bgColor="var(--cx-surface)"
            maskColor="rgba(15, 23, 42, 0.55)"
            nodeColor="#475569"
          />
        ) : null}
        <FocusController
          focusNodeId={focusNodeId}
          focusSeq={focusSeq}
          fitTrigger={fitTrigger}
          recenterSeq={recenterSeq}
          direction={direction}
          selectedNodeId={selectedNodeId}
          selectedEdgeId={selectedEdgeId}
          viewEdges={view.edges}
          isPinned={isPinned}
          panelOpen={panelOpen}
          isPortrait={isPortrait}
          bottomOverlayOpen={bottomOverlayOpen}
          bottomOverlayRatio={bottomOverlayRatio ?? (bottomOverlayOpen ? 0.45 : 0)}
          wrapRef={wrapRef}
          rfNodes={rfNodes}
        />
      </ReactFlow>

      {/* 画布左下角工具条：撤销/重做、Aa 连线标签开关、图例 */}
      <div className="cx-canvas-tools" data-no-selection-note="true">
        {!readOnly && onUndo ? (
          <button
            type="button"
            className="cx-btn cx-btn-sm cx-canvas-tool-btn"
            disabled={!canUndo}
            title="撤销上一步布局修改 (Cmd/Ctrl+Z)"
            aria-label="撤销布局"
            onClick={onUndo}
          >
            ↶
          </button>
        ) : null}
        {!readOnly && onRedo ? (
          <button
            type="button"
            className="cx-btn cx-btn-sm cx-canvas-tool-btn"
            disabled={!canRedo}
            title="重做布局修改 (Cmd/Ctrl+Shift+Z)"
            aria-label="重做布局"
            onClick={onRedo}
          >
            ↷
          </button>
        ) : null}
        {onToggleEdgeLabels ? (
          <button
            type="button"
            className={`cx-btn cx-btn-sm cx-canvas-tool-btn ${showAllEdgeLabels ? "active" : ""}`}
            title={
              showAllEdgeLabels
                ? "当前显示全部连线标签，点击切回精简模式（仅悬停/选中或异常边显示）"
                : "当前为精简连线标签，点击显示全部连线标签"
            }
            aria-label="切换连线标签显示"
            aria-pressed={showAllEdgeLabels}
            onClick={onToggleEdgeLabels}
          >
            Aa
          </button>
        ) : null}
        {onToggleLegend ? (
          <button
            type="button"
            className={`cx-btn cx-btn-sm cx-canvas-tool-btn ${legendOpen ? "active" : ""}`}
            data-legend-trigger="true"
            title="显示或隐藏画布图例（成熟度图标、节点形状与连线语义）"
            aria-label="画布图例"
            aria-pressed={legendOpen}
            onClick={onToggleLegend}
          >
            ?
          </button>
        ) : null}
      </div>

      {legendOpen && onCloseLegend ? (
        <CanvasLegend
          onClose={onCloseLegend}
          isolatedDeprecatedCount={isolatedDeprecatedCount}
          showIsolatedDeprecated={showIsolatedDeprecated}
          {...(onToggleShowIsolatedDeprecated ? { onToggleShowIsolatedDeprecated } : {})}
        />
      ) : null}
    </div>
  );
}
