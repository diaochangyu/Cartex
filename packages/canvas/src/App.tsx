import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CanvasMode, CanvasState, NodeId } from "@cartex/core";
import type { HostBridge } from "./bridge/types.ts";
import { CanvasView } from "./components/CanvasView.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { NotePanel } from "./components/NotePanel.tsx";
import { ProposalPanel } from "./components/ProposalPanel.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { transformCanvasView } from "./graph/transform.ts";
import { computeElkLayout, layoutBucketKey, type LayoutDirection, type LayoutResult } from "./layout/elk.ts";

export interface CartexCanvasAppProps {
  bridge: HostBridge;
  pollIntervalMs?: number;
}

type ViewportTier = "compact" | "medium" | "wide";
type PanelSnap = "closed" | "peek" | "split" | "full";
type SideTab = "inspector" | "proposals" | "notes";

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

function toFileUri(repoRoot: string | undefined, relPath: string): string | undefined {
  if (!repoRoot) return undefined;
  const cleanRoot = repoRoot.replace(/\/+$/, "");
  const cleanRel = relPath.replace(/^\/+/, "");
  return `file://${cleanRoot}/${cleanRel}`;
}

export function CartexCanvasApp({ bridge, pollIntervalMs = 2000 }: CartexCanvasAppProps) {
  const [state, setState] = useState<CanvasState | null>(null);
  const [layoutResult, setLayoutResult] = useState<LayoutResult | null>(null);
  const [mode, setMode] = useState<CanvasMode>("overview");
  const [axisFilter, setAxisFilter] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState<NodeId | null>(null);
  const [focusNodeId, setFocusNodeId] = useState<NodeId | null>(null);
  const [focusSeq, setFocusSeq] = useState(0);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [collapsedIds, setCollapsedIds] = useState<Set<NodeId>>(new Set());
  const [sideTab, setSideTab] = useState<SideTab>("inspector");
  const [panelSnap, setPanelSnap] = useState<PanelSnap>("closed");
  const [splitPercent, setSplitPercent] = useState(45);
  const [directionOverride, setDirectionOverride] = useState<LayoutDirection | null>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const versionRef = useRef<number | undefined>(undefined);
  const prevRepoRootRef = useRef<string | undefined>(undefined);
  const lastFocusSeqRef = useRef(0);
  const initializedCollapsedRef = useRef(false);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);

  const viewport: ViewportTier =
    containerSize.width <= 0
      ? "wide"
      : containerSize.width < 640
        ? "compact"
        : containerSize.width < 960
          ? "medium"
          : "wide";

  const autoDirection: LayoutDirection =
    viewport === "compact" || (containerSize.width > 0 && containerSize.height / containerSize.width > 1.15)
      ? "DOWN"
      : "RIGHT";
  const effectiveDirection: LayoutDirection = directionOverride ?? autoDirection;

  // 监听容器尺寸，驱动三档断点与 ELK 方向自适应
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setContainerSize((prev) =>
          Math.abs(prev.width - rect.width) < 4 && Math.abs(prev.height - rect.height) < 4
            ? prev
            : { width: Math.round(rect.width), height: Math.round(rect.height) },
        );
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state !== null]);

  // 方向切换后平滑适配视口
  const prevDirRef = useRef<LayoutDirection>(effectiveDirection);
  useEffect(() => {
    if (prevDirRef.current !== effectiveDirection) {
      prevDirRef.current = effectiveDirection;
      setFitTrigger((t) => t + 1);
    }
  }, [effectiveDirection]);

  // Esc 收起窄屏/中屏抽屉
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && viewport !== "wide" && panelSnap !== "closed") {
        setPanelSnap("closed");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewport, panelSnap]);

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
      setPanelSnap("closed");
      setFitTrigger((t) => t + 1);
    }
    if (next.focusRequest && next.focusRequest.seq > lastFocusSeqRef.current) {
      lastFocusSeqRef.current = next.focusRequest.seq;
      setMode(next.focusRequest.mode);
      if (next.focusRequest.mode === "proposals" && !next.focusRequest.focus) {
        setSideTab("proposals");
        setPanelSnap("split");
      }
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
        setPanelSnap((prev) => (prev === "closed" ? (next.focusRequest?.mode === "proposals" ? "split" : "peek") : prev));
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
      if (nextMode) {
        setMode(nextMode);
        if (nextMode === "proposals") {
          setSideTab("proposals");
          setPanelSnap("split");
        }
      }
      if (focus) {
        setSelectedNodeId(focus);
        setFocusNodeId(focus);
        setFocusSeq((s) => s + 1);
        if (nextMode !== "proposals") {
          setPanelSnap((prev) => (prev === "closed" ? "peek" : prev));
        }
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
    void computeElkLayout(state.nodes, state.edges, state.layout, collapsedIds, false, {
      direction: effectiveDirection,
    }).then((res) => {
      if (!cancelled) setLayoutResult(res);
    });
    return () => {
      cancelled = true;
    };
  }, [state, collapsedIds, effectiveDirection]);

  const handleAutoLayout = useCallback(async () => {
    if (!state) return;
    try {
      const res = await computeElkLayout(state.nodes, state.edges, state.layout, collapsedIds, true, {
        direction: effectiveDirection,
      });
      setLayoutResult(res);
      const bucket = layoutBucketKey(effectiveDirection);
      const rawExisting = (state.layout as Record<string, unknown>)[bucket];
      const existingNodes =
        rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
          ? ({ ...(rawExisting as Record<string, unknown>) } as Record<string, unknown>)
          : {};
      for (const [id, box] of Object.entries(res.positions)) {
        existingNodes[id] = { x: box.x, y: box.y };
      }
      const nextLayout = { ...state.layout, [bucket]: existingNodes, collapsed: [...collapsedIds].sort() };
      setState((prev) => (prev ? { ...prev, layout: nextLayout } : prev));
      setFitTrigger((t) => t + 1);
      await bridge.saveLayout(nextLayout);
      setActionError(null);
      await refreshNow();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  }, [state, collapsedIds, effectiveDirection, bridge, refreshNow]);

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
      const bucket = layoutBucketKey(effectiveDirection);
      const rawExisting = (state.layout as Record<string, unknown>)[bucket];
      const existingNodes =
        rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
          ? (rawExisting as Record<string, unknown>)
          : {};
      const nextLayout = {
        ...state.layout,
        [bucket]: { ...existingNodes, [id]: pos },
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
    [state, collapsedIds, effectiveDirection, bridge],
  );

  // 窄屏上下分屏抓手拖拽调高（25%～82%）
  const startSplitResize = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const mainEl = mainRef.current;
    if (!mainEl) return;
    const rect = mainEl.getBoundingClientRect();
    if (rect.height <= 0) return;

    const onMove = (moveEv: PointerEvent) => {
      const fromBottom = rect.bottom - moveEv.clientY;
      const pct = Math.round(Math.min(82, Math.max(25, (fromBottom / rect.height) * 100)));
      setSplitPercent(pct);
      setPanelSnap(pct >= 75 ? "full" : "split");
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, []);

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
      <div ref={rootRef} className="cx-loading">
        <div>正在连接 Cartex MCP Server…</div>
        {displayError ? <div className="cx-error">{displayError}</div> : null}
      </div>
    );
  }

  const activeProposals = state.proposals.filter((p) => p.status === "pending" || p.status === "applied").length;
  const openNotes = state.notes.filter((n) => n.status === "open" || n.status === "addressed").length;
  const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
  const isCompact = viewport === "compact";
  const isMedium = viewport === "medium";

  const handleModeChange = (nextMode: CanvasMode) => {
    setMode(nextMode);
    if (nextMode === "proposals" && activeProposals > 0) {
      setSideTab("proposals");
      if (viewport !== "wide") setPanelSnap("split");
    }
  };

  const handleOpenSideTab = (tab: SideTab) => {
    setSideTab(tab);
    if (viewport !== "wide") {
      setPanelSnap((prev) => (prev === "closed" || prev === "peek" ? "split" : prev));
    }
  };

  const panelBody =
    sideTab === "inspector" ? (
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
    );

  const selectedMaturity = selectedNode
    ? selectedNode.kind === "module"
      ? selectedNode.maturity
      : selectedNode.kind
    : null;
  const selectedFileUri = selectedNode ? toFileUri(state.repoRoot, `.cartex/nodes/${selectedNode.id}.yaml`) : undefined;

  return (
    <div ref={rootRef} className={`cx-root cx-vp-${viewport}`}>
      <Toolbar
        state={state}
        mode={mode}
        onModeChange={handleModeChange}
        axisFilter={axisFilter}
        onAxisFilterChange={setAxisFilter}
        onAutoLayout={() => void handleAutoLayout()}
        onToggleSideTab={handleOpenSideTab}
        sideTab={sideTab}
        compact={viewport !== "wide"}
        direction={effectiveDirection}
        onToggleDirection={() => setDirectionOverride(effectiveDirection === "DOWN" ? "RIGHT" : "DOWN")}
        error={displayError}
      />

      <main ref={mainRef} className={`cx-main cx-main-${viewport}`}>
        <CanvasView
          view={view}
          focusNodeId={focusNodeId}
          focusSeq={focusSeq}
          direction={effectiveDirection}
          compact={isCompact}
          fitTrigger={fitTrigger}
          selectedNodeId={selectedNodeId}
          onSelectNode={(id) => {
            setSelectedNodeId(id);
            if (id) {
              setSideTab("inspector");
              if (viewport !== "wide") {
                // A+B 结合：默认从 closed 进 peek（不遮图）；若已展开 split/full，连续点节点保持分屏不收起
                setPanelSnap((prev) => (prev === "closed" ? "peek" : prev));
              }
            } else if (viewport !== "wide" && panelSnap === "peek") {
              setPanelSnap("closed");
            }
          }}
          onNodeDoubleClick={(id) => {
            setSelectedNodeId(id);
            setSideTab("inspector");
            if (viewport !== "wide") setPanelSnap("split");
          }}
          onToggleCollapse={handleToggleCollapse}
          onNodePositionCommit={(id, pos) => void handleNodePositionCommit(id, pos)}
        />

        {/* 宽屏（>=960px）：经典右侧常驻双栏 */}
        {viewport === "wide" ? <aside className="cx-sidebar">{panelBody}</aside> : null}

        {/* 中屏（640-959px）：右侧按需滑出覆盖抽屉，不挤压画布 */}
        {isMedium && panelSnap !== "closed" ? (
          <aside className="cx-drawer-right">
            <div className="cx-panel-chrome">
              <div className="cx-panel-tabs">
                <button type="button" className={`cx-tab ${sideTab === "inspector" ? "active" : ""}`} onClick={() => setSideTab("inspector")}>
                  详情
                </button>
                <button type="button" className={`cx-tab ${sideTab === "proposals" ? "active" : ""}`} onClick={() => setSideTab("proposals")}>
                  提议({activeProposals})
                </button>
                <button type="button" className={`cx-tab ${sideTab === "notes" ? "active" : ""}`} onClick={() => setSideTab("notes")}>
                  批注({openNotes})
                </button>
              </div>
              <button type="button" className="cx-btn cx-btn-icon" aria-label="收起面板" onClick={() => setPanelSnap("closed")}>
                ×
              </button>
            </div>
            <div className="cx-panel-scroll">{panelBody}</div>
          </aside>
        ) : null}

        {/* 窄屏（<640px，aux_pane）：A+B 结合——单击进 48px peek 快捷条，展开即变为可拖拽调高的固定上下分屏 */}
        {isCompact && panelSnap === "peek" && selectedNode ? (
          <div className="cx-peek-bar">
            <div className="cx-peek-info">
              <span className={`cx-dot cx-dot-${selectedMaturity ?? "draft"}`} />
              <strong className="cx-peek-name">{selectedNode.name}</strong>
              <span className="cx-badge">{selectedMaturity}</span>
            </div>
            <div className="cx-peek-actions">
              {caps.updateModelContext ? (
                <button
                  type="button"
                  className="cx-btn cx-btn-sm"
                  title="附为上下文胶囊"
                  onClick={() =>
                    void bridge
                      .updateModelContext(
                        `[Cartex 节点] ${selectedNode.id}（${selectedNode.name}，${selectedMaturity ?? selectedNode.kind}）：${selectedNode.summary ?? ""}`,
                        selectedFileUri,
                      )
                      .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                  }
                >
                  📎胶囊
                </button>
              ) : null}
              {caps.message ? (
                <button
                  type="button"
                  className="cx-btn cx-btn-sm"
                  title="发送到本会话"
                  onClick={() =>
                    void bridge
                      .sendMessage(`请使用 cartex_slice("${selectedNode.id}") 查看模块 ${selectedNode.id} 的上下文并协助处理。`, "current")
                      .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                  }
                >
                  💬会话
                </button>
              ) : null}
              <button type="button" className="cx-btn cx-btn-sm cx-btn-primary" onClick={() => setPanelSnap("split")}>
                ▲详情
              </button>
              <button
                type="button"
                className="cx-btn cx-btn-sm"
                aria-label="收起快捷条"
                onClick={() => {
                  setPanelSnap("closed");
                  setSelectedNodeId(null);
                }}
              >
                ×
              </button>
            </div>
          </div>
        ) : null}

        {isCompact && (panelSnap === "split" || panelSnap === "full") ? (
          <aside
            className="cx-split-bottom"
            style={{ height: panelSnap === "full" ? "82%" : `${splitPercent}%` }}
          >
            <div className="cx-resize-handle" title="上下拖动调节高度" onPointerDown={startSplitResize}>
              <span className="cx-resize-pill" />
            </div>
            <div className="cx-panel-chrome">
              <div className="cx-panel-tabs">
                <button type="button" className={`cx-tab ${sideTab === "inspector" ? "active" : ""}`} onClick={() => setSideTab("inspector")}>
                  详情
                </button>
                <button type="button" className={`cx-tab ${sideTab === "proposals" ? "active" : ""}`} onClick={() => setSideTab("proposals")}>
                  提议({activeProposals})
                </button>
                <button type="button" className={`cx-tab ${sideTab === "notes" ? "active" : ""}`} onClick={() => setSideTab("notes")}>
                  批注({openNotes})
                </button>
              </div>
              <div className="cx-panel-controls">
                <button
                  type="button"
                  className="cx-btn cx-btn-sm"
                  title={panelSnap === "full" ? "还原分屏高度" : "展开至 82%"}
                  onClick={() => setPanelSnap(panelSnap === "full" ? "split" : "full")}
                >
                  {panelSnap === "full" ? "▼" : "▲"}
                </button>
                <button
                  type="button"
                  className="cx-btn cx-btn-sm"
                  aria-label="收起分屏回到全幅画布"
                  title="收起分屏回到全幅画布 (Esc)"
                  onClick={() => setPanelSnap("closed")}
                >
                  ×
                </button>
              </div>
            </div>
            <div className="cx-panel-scroll">{panelBody}</div>
          </aside>
        ) : null}
      </main>
    </div>
  );
}
