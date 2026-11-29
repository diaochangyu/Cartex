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

function readCollapsedFromLayout(layout: Record<string, unknown>): Set<NodeId> {
  const raw = layout.collapsed;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((x): x is string => typeof x === "string"));
}

function collectAncestors(state: CanvasState, nodeId: NodeId): NodeId[] {
  const byId = new Map(state.nodes.map((n) => [n.id, n]));
  const out: NodeId[] = [];
  let cur = byId.get(nodeId);
  while (cur?.kind === "module" && cur.parent && !out.includes(cur.parent)) {
    out.push(cur.parent);
    cur = byId.get(cur.parent);
  }
  return out;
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
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const versionRef = useRef<number | undefined>(undefined);
  const prevRepoRootRef = useRef<string | undefined>(undefined);
  const lastFocusSeqRef = useRef(0);
  const initializedCollapsedRef = useRef(false);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);

  const applyIncomingState = useCallback((next: CanvasState) => {
    const repoChanged = prevRepoRootRef.current !== undefined && next.repoRoot !== prevRepoRootRef.current;
    prevRepoRootRef.current = next.repoRoot;
    versionRef.current = next.version;
    setState(next);
    if (!initializedCollapsedRef.current || repoChanged) {
      initializedCollapsedRef.current = true;
      setCollapsedIds(readCollapsedFromLayout(next.layout));
    }
    if (repoChanged) {
      setSelectedNodeId(null);
      setFocusNodeId(null);
      setAxisFilter("");
      setActionError(null);
    }
    if (next.focusRequest && next.focusRequest.seq > lastFocusSeqRef.current) {
      lastFocusSeqRef.current = next.focusRequest.seq;
      setMode(next.focusRequest.mode);
      if (next.focusRequest.focus) {
        const ancestors = collectAncestors(next, next.focusRequest.focus);
        if (ancestors.length) {
          setCollapsedIds((prev) => {
            const copy = new Set(prev);
            for (const a of ancestors) copy.delete(a);
            return copy;
          });
        }
        setSelectedNodeId(next.focusRequest.focus);
        setFocusNodeId(next.focusRequest.focus);
        setFocusSeq((s) => s + 1);
      }
    }
  }, []);

  const refreshNow = useCallback(async () => {
    if (inFlightRef.current) {
      // 避免写后刷新被在途轮询吞掉（BUG-5）
      pendingRefreshRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      const res = await bridge.getState(versionRef.current);
      if (res.changed) {
        applyIncomingState(res.state);
      }
      setPollError(null);
    } catch (e) {
      setPollError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlightRef.current = false;
      if (pendingRefreshRef.current) {
        pendingRefreshRef.current = false;
        void refreshNow();
      }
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
      // cartex_canvas 仅返回轻量聚焦元数据，此处触发即时刷新以同步新节点并展开折叠祖先
      if (active) void refreshNow();
    });
    const unsubPush = bridge.onStatePush((pushed) => {
      if (active) applyIncomingState(pushed);
    });

    void (async () => {
      try {
        await bridge.connect();
        if (active) await refreshNow();
      } catch (e) {
        if (active) setPollError(e instanceof Error ? e.message : String(e));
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
      const existingNodes =
        state.layout.nodes && typeof state.layout.nodes === "object" && !Array.isArray(state.layout.nodes)
          ? ({ ...(state.layout.nodes as Record<string, unknown>) } as Record<string, unknown>)
          : {};
      for (const [id, box] of Object.entries(res.positions)) {
        existingNodes[id] = { x: box.x, y: box.y };
      }
      const nextLayout = { ...state.layout, nodes: existingNodes, collapsed: [...collapsedIds].sort() };
      setState((prev) => (prev ? { ...prev, layout: nextLayout } : prev));
      await bridge.saveLayout(nextLayout);
      setActionError(null);
      await refreshNow();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  }, [state, collapsedIds, bridge, refreshNow]);

  const handleToggleCollapse = useCallback(
    (id: NodeId) => {
      setCollapsedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        if (state) {
          const nextLayout = { ...state.layout, collapsed: [...next].sort() };
          void bridge.saveLayout(nextLayout).catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
        }
        return next;
      });
    },
    [state, bridge],
  );

  const handleNodePositionCommit = useCallback(
    async (id: NodeId, pos: { x: number; y: number }) => {
      if (!state) return;
      const existingNodes =
        state.layout.nodes && typeof state.layout.nodes === "object" && !Array.isArray(state.layout.nodes)
          ? (state.layout.nodes as Record<string, unknown>)
          : {};
      const nextLayout = {
        ...state.layout,
        nodes: { ...existingNodes, [id]: pos },
        collapsed: [...collapsedIds].sort(),
      };
      setState((prev) => (prev ? { ...prev, layout: nextLayout } : prev));
      try {
        await bridge.saveLayout(nextLayout);
        setActionError(null);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : String(e));
      }
    },
    [state, collapsedIds, bridge],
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

  const displayError = actionError ?? pollError;

  if (!state || !view) {
    return (
      <div className="cx-loading">
        <div>正在连接 Cartex MCP Server…</div>
        {displayError ? <div className="cx-error">{displayError}</div> : null}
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
        error={displayError}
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
            <Inspector
              state={state}
              node={selectedNode}
              bridge={bridge}
              onRefresh={async () => {
                setActionError(null);
                await refreshNow();
              }}
              onError={setActionError}
            />
          ) : sideTab === "proposals" ? (
            <ProposalPanel
              proposals={state.proposals}
              bridge={bridge}
              onRefresh={async () => {
                setActionError(null);
                await refreshNow();
              }}
              onError={setActionError}
            />
          ) : (
            <NotePanel
              notes={state.notes}
              selectedNodeId={selectedNodeId}
              {...(state.repoRoot !== undefined ? { repoRoot: state.repoRoot } : {})}
              bridge={bridge}
              onRefresh={async () => {
                setActionError(null);
                await refreshNow();
              }}
              onError={setActionError}
            />
          )}
        </aside>
      </main>
    </div>
  );
}
