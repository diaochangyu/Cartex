import React, { useEffect, useMemo } from "react";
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

interface CartexFlowNodeData extends Record<string, unknown> {
  model: ViewNodeModel;
  onToggleCollapse: (id: NodeId) => void;
}

type CartexFlowNode = Node<CartexFlowNodeData, "cartex">;

function CartexNodeCard({ data }: NodeProps<CartexFlowNode>) {
  const { model, onToggleCollapse } = data;
  const n = model.node;
  const maturity = n.kind === "module" ? n.maturity : n.kind;
  const expandedGroup = model.isParent && !model.isCollapsed;

  return (
    <div
      className={`cx-node cx-kind-${n.kind} cx-mat-${maturity} cx-hl-${model.highlight} ${expandedGroup ? "cx-node-group-expanded" : ""}`}
      style={{ width: model.width, minHeight: model.height }}
    >
      <Handle type="target" position={Position.Left} />
      <div className="cx-node-header">
        <span className="cx-node-title">{n.name}</span>
        <span className="cx-badge">{maturity}</span>
        {!n.reviewed ? <span className="cx-badge cx-badge-warn">待审</span> : null}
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
      <div className="cx-node-id">{n.id}</div>
      <div className="cx-node-foot">
        {model.misalignedCount > 0 ? <span className="cx-tag cx-tag-stale">未对齐:{model.misalignedCount}</span> : null}
        {model.openNoteCount > 0 ? <span className="cx-tag">批注:{model.openNoteCount}</span> : null}
        {model.pendingProposalCount > 0 ? <span className="cx-tag cx-tag-prop">提议:{model.pendingProposalCount}</span> : null}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const NODE_TYPES = { cartex: CartexNodeCard };

function FocusController({ focusNodeId, focusSeq }: { focusNodeId: NodeId | null; focusSeq: number }) {
  const rf = useReactFlow();
  useEffect(() => {
    if (!focusNodeId) return;
    const node = rf.getNode(focusNodeId);
    if (node) {
      rf.fitView({ nodes: [node], duration: 300, padding: 0.4 });
    }
  }, [focusNodeId, focusSeq, rf]);
  return null;
}

export interface CanvasViewProps {
  view: TransformedView;
  focusNodeId: NodeId | null;
  focusSeq: number;
  onSelectNode: (id: NodeId | null) => void;
  onToggleCollapse: (id: NodeId) => void;
  onNodePositionCommit: (id: NodeId, pos: { x: number; y: number }) => void;
}

function buildFlowNodes(
  models: readonly ViewNodeModel[],
  onToggleCollapse: (id: NodeId) => void,
): CartexFlowNode[] {
  return models.map((m) => ({
    id: m.id,
    type: "cartex",
    position: { x: m.x, y: m.y },
    width: m.width,
    height: m.height,
    ...(m.parentId ? { parentId: m.parentId, extent: "parent" as const } : {}),
    data: { model: m, onToggleCollapse },
  }));
}

export function CanvasView({
  view,
  focusNodeId,
  focusSeq,
  onSelectNode,
  onToggleCollapse,
  onNodePositionCommit,
}: CanvasViewProps) {
  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<CartexFlowNode>(
    buildFlowNodes(view.nodes, onToggleCollapse),
  );

  useEffect(() => {
    setRfNodes(buildFlowNodes(view.nodes, onToggleCollapse));
  }, [view.nodes, onToggleCollapse, setRfNodes]);

  const rfEdges = useMemo<Edge[]>(
    () =>
      view.edges.map((e) => {
        const stroke =
          e.kind === "diff-violation" || e.kind === "diff-penetration"
            ? "#ef4444"
            : e.kind === "diff-undeclared" || e.misaligned
              ? "#f59e0b"
              : e.highlighted
                ? "#3b82f6"
                : "#64748b";
        return {
          id: e.id,
          source: e.from,
          target: e.to,
          label: e.label,
          animated: e.misaligned || e.kind.startsWith("diff-"),
          markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
          style: {
            stroke,
            strokeWidth: e.highlighted ? 2.2 : 1.4,
            ...(e.dashed ? { strokeDasharray: "6 4" } : {}),
            opacity: e.dimmed ? 0.2 : 1,
          },
        };
      }),
    [view.edges],
  );

  return (
    <div className="cx-canvas-wrap">
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        fitView
        onNodeClick={(_ev, node) => onSelectNode(node.id)}
        onPaneClick={() => onSelectNode(null)}
        onNodeDragStop={(_ev, node) =>
          onNodePositionCommit(node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) })
        }
      >
        <Background gap={18} size={1} />
        <Controls />
        <MiniMap
          pannable
          zoomable
          bgColor="var(--cx-surface)"
          maskColor="rgba(15, 23, 42, 0.55)"
          nodeColor="#475569"
        />
        <FocusController focusNodeId={focusNodeId} focusSeq={focusSeq} />
      </ReactFlow>
    </div>
  );
}
