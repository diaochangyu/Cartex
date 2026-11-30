import React, { useEffect, useMemo, useState } from "react";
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
  type Node,
  type NodeProps,
} from "@xyflow/react";
import type { NodeId } from "@cartex/core";
import type { TransformedView, ViewNodeModel } from "../graph/transform.ts";
import type { LayoutDirection } from "../layout/elk.ts";

interface CartexFlowNodeData extends Record<string, unknown> {
  model: ViewNodeModel;
  direction: LayoutDirection;
  compact: boolean;
  onToggleCollapse: (id: NodeId) => void;
}

type CartexFlowNode = Node<CartexFlowNodeData, "cartex">;

const SHORT_MATURITY: Record<string, string> = {
  draft: "草",
  locked: "锁",
  verified: "验",
  stale: "滞",
  deprecated: "弃",
  data: "数",
  external: "外",
  spike: "探",
};

function CartexNodeCard({ data }: NodeProps<CartexFlowNode>) {
  const { model, direction, compact, onToggleCollapse } = data;
  const n = model.node;
  const maturity = n.kind === "module" ? n.maturity : n.kind;
  const expandedGroup = model.isParent && !model.isCollapsed;
  const targetPos = direction === "DOWN" ? Position.Top : Position.Left;
  const sourcePos = direction === "DOWN" ? Position.Bottom : Position.Right;
  const showId = !compact || n.name.toLowerCase() !== n.id.toLowerCase();

  return (
    <div
      className={`cx-node cx-kind-${n.kind} cx-mat-${maturity} cx-hl-${model.highlight} ${compact ? "cx-node-compact" : ""} ${expandedGroup ? "cx-node-group-expanded" : ""}`}
      style={{ width: model.width, minHeight: model.height }}
    >
      <Handle type="target" position={targetPos} />
      <div className="cx-node-header">
        <span className="cx-node-title" title={n.name}>
          {n.name}
        </span>
        <span className={`cx-badge cx-badge-mat-${maturity}`} title={maturity}>
          {compact ? (SHORT_MATURITY[maturity] ?? maturity) : maturity}
        </span>
        {!n.reviewed ? (
          <span className="cx-badge cx-badge-warn" title="待人审阅">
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
      {model.misalignedCount > 0 || model.openNoteCount > 0 || model.pendingProposalCount > 0 ? (
        <div className="cx-node-foot">
          {model.misalignedCount > 0 ? (
            <span className="cx-tag cx-tag-stale" title={`未对齐依赖 ${model.misalignedCount} 条`}>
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
  direction,
}: {
  focusNodeId: NodeId | null;
  focusSeq: number;
  fitTrigger: number;
  direction: LayoutDirection;
}) {
  const rf = useReactFlow();
  useEffect(() => {
    if (!focusNodeId) return;
    const node = rf.getNode(focusNodeId);
    if (node) {
      rf.fitView({ nodes: [node], duration: 260, padding: 0.4 });
    }
  }, [focusNodeId, focusSeq, rf]);

  useEffect(() => {
    if (fitTrigger === 0) return;
    const timer = setTimeout(() => {
      rf.fitView({ duration: 240, padding: 0.14, minZoom: direction === "DOWN" ? 0.55 : 0.2 });
    }, 30);
    return () => clearTimeout(timer);
  }, [fitTrigger, direction, rf]);

  return null;
}

export interface CanvasViewProps {
  view: TransformedView;
  focusNodeId: NodeId | null;
  focusSeq: number;
  direction?: LayoutDirection;
  compact?: boolean;
  fitTrigger?: number;
  selectedNodeId?: NodeId | null;
  onSelectNode: (id: NodeId | null) => void;
  onNodeDoubleClick?: (id: NodeId) => void;
  onToggleCollapse: (id: NodeId) => void;
  onNodePositionCommit: (id: NodeId, pos: { x: number; y: number }) => void;
}

function buildFlowNodes(
  models: readonly ViewNodeModel[],
  direction: LayoutDirection,
  compact: boolean,
  onToggleCollapse: (id: NodeId) => void,
): CartexFlowNode[] {
  return models.map((m) => ({
    id: m.id,
    type: "cartex",
    position: { x: m.x, y: m.y },
    width: m.width,
    height: m.height,
    ...(m.parentId ? { parentId: m.parentId, extent: "parent" as const } : {}),
    data: { model: m, direction, compact, onToggleCollapse },
  }));
}

function truncateEdgeLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  return label.length > 26 ? `${label.slice(0, 24)}…` : label;
}

export function CanvasView({
  view,
  focusNodeId,
  focusSeq,
  direction = "RIGHT",
  compact = false,
  fitTrigger = 0,
  selectedNodeId = null,
  onSelectNode,
  onNodeDoubleClick,
  onToggleCollapse,
  onNodePositionCommit,
}: CanvasViewProps) {
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<CartexFlowNode>(
    buildFlowNodes(view.nodes, direction, compact, onToggleCollapse),
  );

  useEffect(() => {
    setRfNodes(buildFlowNodes(view.nodes, direction, compact, onToggleCollapse));
  }, [view.nodes, direction, compact, onToggleCollapse, setRfNodes]);

  const rfEdges = useMemo<Edge[]>(
    () =>
      view.edges.map((e) => {
        const isHovered = hoveredEdgeId === e.id;
        const touchesSelected = selectedNodeId !== null && (e.from === selectedNodeId || e.to === selectedNodeId);
        const isDiffEdge = e.kind.startsWith("diff-");
        const showLabel = isHovered || touchesSelected || e.highlighted || isDiffEdge;
        const stroke =
          e.kind === "diff-violation" || e.kind === "diff-penetration"
            ? "#ef4444"
            : e.kind === "diff-undeclared" || e.misaligned
              ? "#f59e0b"
              : e.highlighted || touchesSelected || isHovered
                ? "#3b82f6"
                : "#64748b";
        const displayLabel = showLabel ? truncateEdgeLabel(e.label) : undefined;
        return {
          id: e.id,
          type: "smoothstep",
          source: e.from,
          target: e.to,
          ...(displayLabel ? { label: displayLabel } : {}),
          labelStyle: { fill: "var(--cx-text)", fontSize: 10, fontWeight: 500 },
          labelBgStyle: { fill: "var(--cx-surface)", fillOpacity: 0.92, stroke: "var(--cx-border)", strokeWidth: 0.8 },
          labelBgPadding: [4, 2] as [number, number],
          labelBgBorderRadius: 4,
          animated: e.misaligned || isDiffEdge,
          markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
          style: {
            stroke,
            strokeWidth: e.highlighted || touchesSelected || isHovered ? 2.1 : 1.35,
            ...(e.dashed ? { strokeDasharray: "6 4" } : {}),
            opacity: e.dimmed && !isHovered ? 0.18 : 1,
          },
        };
      }),
    [view.edges, hoveredEdgeId, selectedNodeId],
  );

  return (
    <div className="cx-canvas-wrap">
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        fitView
        fitViewOptions={{ padding: 0.14, minZoom: direction === "DOWN" ? 0.55 : 0.2 }}
        minZoom={0.2}
        maxZoom={2}
        {...(compact ? { proOptions: { hideAttribution: true } } : {})}
        onNodeClick={(_ev, node) => onSelectNode(node.id)}
        onNodeDoubleClick={(_ev, node) => onNodeDoubleClick?.(node.id)}
        onEdgeMouseEnter={(_ev, edge) => setHoveredEdgeId(edge.id)}
        onEdgeMouseLeave={() => setHoveredEdgeId(null)}
        onPaneClick={() => onSelectNode(null)}
        onNodeDragStop={(_ev, node) =>
          onNodePositionCommit(node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) })
        }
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
          direction={direction}
        />
      </ReactFlow>
    </div>
  );
}
