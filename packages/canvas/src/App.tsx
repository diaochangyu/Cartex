import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CanvasMode, CanvasState, NodeId } from "@cartex/core";
import type { HostBridge } from "./bridge/types.ts";
import { CanvasView } from "./components/CanvasView.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { NotePanel } from "./components/NotePanel.tsx";
import { ProposalPanel } from "./components/ProposalPanel.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { transformCanvasView } from "./graph/transform.ts";
import { computeElkLayout, type LayoutResult } from "./layout/elk.ts";

export interface CartexCanvasAppProps {
  bridge: HostBridge;
  pollIntervalMs?: number;
}

export function CartexCanvasApp({ bridge, pollIntervalMs = 2000 }: CartexCanvasAppProps) {
  const [state, setState] = useState<CanvasState | null>(null);
  const [layoutResult, setLayoutResult] = useState<LayoutResult | null>(null);
  const [mode, setMode] = useState<CanvasMode>("overview");
  const [axisFilter, setAxisFilter] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState<NodeId | null>(null);
  const [focusNodeId, setFocusNodeId] = useState<NodeId | null>(null);
  const [focusSeq, setFocusSeq] = useState(0);
  const [collapsedIds, setCollapsedIds] = useState<Set<NodeId>>(new Set());
  const [sideTab, setSideTab] = useState<"inspector" | "proposals" | "notes">("inspector");
  const [error, setError] = useState<string | null>(null);

  const versionRef = useRef<number | undefined>(undefined);
  const lastFocusSeqRef = useRef(0);
  const inFlightRef = useRef(false);

  const applyIncomingState = useCallback((next: CanvasState) => {
    versionRef.current = next.version;
    setState(next);
    if (next.focusRequest && next.focusRequest.seq > lastFocusSeqRef.current) {
      lastFocusSeqRef.current = next.focusRequest.seq;
      setMode(next.focusRequest.mode);
      if (next.focusRequest.focus) {
        setSelectedNodeId(next.focusRequest.focus);
        setFocusNodeId(next.focusRequest.focus);
        setFocusSeq((s) => s + 1);
      }
    }
  }, []);

  const refreshNow = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const res = await bridge.getState(versionRef.current);
      if (res.changed) {
        applyIncomingState(res.state);
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlightRef.current = false;
    }
  }, [bridge, applyIncomingState]);

  useEffect(() => {
    let active = true;
    const unsubFocus = bridge.onFocus((focus, nextMode) => {
      if (nextMode) setMode(nextMode);
      if (focus) {
        setSelectedNodeId(focus);
        setFocusNodeId(focus);
        setFocusSeq((s) => s + 1);
      }
    });
    const unsubPush = bridge.onStatePush((pushed) => {
      if (active) applyIncomingState(pushed);
    });

    void (async () => {
      try {
        await bridge.connect();
        if (active) await refreshNow();
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
    })();

    const timer = pollIntervalMs > 0 ? setInterval(() => void refreshNow(), pollIntervalMs) : null;
    return () => {
      active = false;
      unsubFocus();
      unsubPush();
      if (timer) clearInterval(timer);
    };
  }, [bridge, pollIntervalMs, refreshNow, applyIncomingState]);

  useEffect(() => {
    if (!state) return;
    let cancelled = false;
    void computeElkLayout(state.nodes, state.edges, state.layout, collapsedIds, false).then((res) => {
      if (!cancelled) setLayoutResult(res);
    });
    return () => {
      cancelled = true;
    };
  }, [state, collapsedIds]);

  const handleAutoLayout = useCallback(async () => {
    if (!state) return;
    try {
      const res = await computeElkLayout(state.nodes, state.edges, state.layout, collapsedIds, true);
      setLayoutResult(res);
      const nodesPos: Record<string, { x: number; y: number }> = {};
      for (const [id, box] of Object.entries(res.positions)) {
        nodesPos[id] = { x: box.x, y: box.y };
      }
      await bridge.saveLayout({ ...state.layout, nodes: nodesPos });
      await refreshNow();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [state, collapsedIds, bridge, refreshNow]);

  const handleToggleCollapse = useCallback((id: NodeId) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleNodePositionCommit = useCallback(
    async (id: NodeId, pos: { x: number; y: number }) => {
      if (!state) return;
      const existingNodes =
        state.layout.nodes && typeof state.layout.nodes === "object" && !Array.isArray(state.layout.nodes)
          ? (state.layout.nodes as Record<string, unknown>)
          : {};
      try {
        await bridge.saveLayout({
          ...state.layout,
          nodes: { ...existingNodes, [id]: pos },
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [state, bridge],
  );

  const view = useMemo(() => {
    if (!state || !layoutResult) return null;
    return transformCanvasView(state, layoutResult, {
      mode,
      selectedNodeId,
      axisFilter,
      collapsedIds,
    });
  }, [state, layoutResult, mode, selectedNodeId, axisFilter, collapsedIds]);

  const selectedNode = useMemo(
    () => (state && selectedNodeId ? state.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [state, selectedNodeId],
  );

  if (!state || !view) {
    return (
      <div className="cx-loading">
        <div>正在连接 Cartex MCP Server…</div>
        {error ? <div className="cx-error">{error}</div> : null}
      </div>
    );
  }

  return (
    <div className="cx-root">
      <Toolbar
        state={state}
        mode={mode}
        onModeChange={setMode}
        axisFilter={axisFilter}
        onAxisFilterChange={setAxisFilter}
        onAutoLayout={() => void handleAutoLayout()}
        onToggleSideTab={setSideTab}
        sideTab={sideTab}
        error={error}
      />
      <main className="cx-main">
        <CanvasView
          view={view}
          focusNodeId={focusNodeId}
          focusSeq={focusSeq}
          onSelectNode={(id) => {
            setSelectedNodeId(id);
            if (id) setSideTab("inspector");
          }}
          onToggleCollapse={handleToggleCollapse}
          onNodePositionCommit={(id, pos) => void handleNodePositionCommit(id, pos)}
        />
        <aside className="cx-sidebar">
          {sideTab === "inspector" ? (
            <Inspector state={state} node={selectedNode} bridge={bridge} onRefresh={refreshNow} onError={setError} />
          ) : sideTab === "proposals" ? (
            <ProposalPanel proposals={state.proposals} bridge={bridge} onRefresh={refreshNow} onError={setError} />
          ) : (
            <NotePanel
              notes={state.notes}
              selectedNodeId={selectedNodeId}
              bridge={bridge}
              onRefresh={refreshNow}
              onError={setError}
            />
          )}
        </aside>
      </main>
    </div>
  );
}
