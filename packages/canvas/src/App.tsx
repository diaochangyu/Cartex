import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CanvasMode, CanvasState, NodeId, NoteTarget } from "@cartex/core";
import type { HostBridge } from "./bridge/types.ts";
import { CanvasView } from "./components/CanvasView.tsx";
import { EdgeInspector } from "./components/EdgeInspector.tsx";
import { type NoteDraftSeed } from "./components/InlineNotesSection.tsx";
import { Inspector, toFileUri } from "./components/Inspector.tsx";
import { NotePanel, parseEdgeEnds } from "./components/NotePanel.tsx";
import { ProposalPanel } from "./components/ProposalPanel.tsx";
import { SelectionNotePopover } from "./components/SelectionNotePopover.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { transformCanvasView } from "./graph/transform.ts";
import { computeElkLayout, layoutBucketKey, type LayoutDirection, type LayoutResult } from "./layout/elk.ts";

export interface CartexCanvasAppProps {
  bridge: HostBridge;
  pollIntervalMs?: number;
}

type PanelSnap = "closed" | "peek" | "open" | "full";
type SideTab = "inspector" | "proposals" | "notes";
type CanvasSelection = { kind: "node"; id: NodeId } | { kind: "edge"; id: string } | null;

/**
 * 统一纵横态判定：仅依据 `width < height * 1.15`（带 1.12 / 1.18 小幅滞回防止临界拖拽抖动）。
 * 未测量到有效尺寸（如 jsdom 首帧 0×0）时返回 `false`（横屏默认）。
 */
export function computeIsPortrait(width: number, height: number, prev: boolean | null): boolean {
  if (width <= 0 || height <= 0) return false;
  const ratio = width / height;
  if (prev === null) return ratio < 1.15;
  if (prev) return ratio <= 1.18;
  return ratio < 1.12;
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
  const [selection, setSelection] = useState<CanvasSelection>(null);
  const [focusNodeId, setFocusNodeId] = useState<NodeId | null>(null);
  const [focusSeq, setFocusSeq] = useState(0);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [collapsedIds, setCollapsedIds] = useState<Set<NodeId>>(new Set());
  const [sideTab, setSideTab] = useState<SideTab>("inspector");
  const [panelSnap, setPanelSnap] = useState<PanelSnap>("open");
  const [pinnedByMode, setPinnedByMode] = useState<{ portrait: boolean; landscape: boolean }>({
    portrait: false,
    landscape: true,
  });
  const [splitPercent, setSplitPercent] = useState(45);
  const [directionOverride, setDirectionOverride] = useState<LayoutDirection | null>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [isPortrait, setIsPortrait] = useState(false);
  const [draftSeed, setDraftSeed] = useState<NoteDraftSeed | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const firstMeasuredRef = useRef(false);
  const portraitRef = useRef<boolean | null>(null);
  const pinnedByModeRef = useRef(pinnedByMode);
  pinnedByModeRef.current = pinnedByMode;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const stateRef = useRef(state);
  stateRef.current = state;
  const draftSeqRef = useRef(0);
  const versionRef = useRef<number | undefined>(undefined);
  const prevRepoRootRef = useRef<string | undefined>(undefined);
  const lastFocusSeqRef = useRef(0);
  const initializedCollapsedRef = useRef(false);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);

  const selectedNodeId: NodeId | null = selection?.kind === "node" ? selection.id : null;
  const selectedEdgeId: string | null = selection?.kind === "edge" ? selection.id : null;

  const isPinned = isPortrait ? pinnedByMode.portrait : pinnedByMode.landscape;
  const effectiveDirection: LayoutDirection = directionOverride ?? (isPortrait ? "DOWN" : "RIGHT");
  const toolbarCompact = isPortrait || (containerSize.width > 0 && containerSize.width < 760);

  // 监听容器尺寸，统一按 width < height * 1.15（带滞回）驱动纵横双态
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      setContainerSize((prev) =>
        Math.abs(prev.width - w) < 4 && Math.abs(prev.height - h) < 4 ? prev : { width: w, height: h },
      );
      const nextPortrait = computeIsPortrait(w, h, portraitRef.current);
      const prevPortrait = portraitRef.current;
      if (prevPortrait !== nextPortrait) {
        portraitRef.current = nextPortrait;
        setIsPortrait(nextPortrait);
        if (firstMeasuredRef.current) {
          if (!nextPortrait) {
            // 切入横屏：若横屏已固定，或原处于竖屏 peek 态，同步展开为 open
            setPanelSnap((prev) => (pinnedByModeRef.current.landscape || prev === "peek" ? "open" : prev));
          } else if (!pinnedByModeRef.current.portrait && !selectionRef.current) {
            // 切入竖屏：未固定且无选中对象时自动收起，避免浮层遮挡窄画布
            setPanelSnap("closed");
          }
        }
      }
      if (!firstMeasuredRef.current) {
        firstMeasuredRef.current = true;
        if (nextPortrait && lastFocusSeqRef.current === 0 && !selectionRef.current) {
          setPanelSnap("closed");
        }
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state !== null && layoutResult !== null]);

  // 方向切换后平滑适配视口
  const prevDirRef = useRef<LayoutDirection>(effectiveDirection);
  useEffect(() => {
    if (prevDirRef.current !== effectiveDirection) {
      prevDirRef.current = effectiveDirection;
      setFitTrigger((t) => t + 1);
    }
  }, [effectiveDirection]);

  // 右键菜单外部点击关闭
  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && contextMenuRef.current?.contains(target)) return;
      setContextMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [contextMenu]);

  // Esc：优先关闭右键菜单，其次仅在未固定浮层态时收起面板
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (contextMenu) {
        setContextMenu(null);
        return;
      }
      if (!isPinned && panelSnap !== "closed") {
        setPanelSnap("closed");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [contextMenu, isPinned, panelSnap]);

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
      setSelection(null);
      setFocusNodeId(null);
      setDraftSeed(null);
      setAxisFilter("");
      setActionError(null);
      setContextMenu(null);
      if (portraitRef.current) setPanelSnap("closed");
      setFitTrigger((t) => t + 1);
    }
    if (next.focusRequest && next.focusRequest.seq > lastFocusSeqRef.current) {
      lastFocusSeqRef.current = next.focusRequest.seq;
      setMode(next.focusRequest.mode);
      if (next.focusRequest.mode === "proposals" && !next.focusRequest.focus) {
        setSideTab("proposals");
        setPanelSnap("open");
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
        setSelection({ kind: "node", id: next.focusRequest.focus });
        setFocusNodeId(next.focusRequest.focus);
        setFocusSeq((s) => s + 1);
        setPanelSnap((prev) =>
          prev === "closed"
            ? next.focusRequest?.mode === "proposals"
              ? "open"
              : portraitRef.current
                ? "peek"
                : "open"
            : prev,
        );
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
        if (nextMode === "proposals" && !focus) {
          setSideTab("proposals");
          setPanelSnap("open");
        }
      }
      if (focus) {
        if (stateRef.current) {
          const ancestors = collectAncestors(stateRef.current, focus);
          if (ancestors.length) {
            setCollapsedIds((prev) => {
              const copy = new Set(prev);
              for (const a of ancestors) copy.delete(a);
              return copy;
            });
          }
        }
        setSelection({ kind: "node", id: focus });
        setFocusNodeId(focus);
        setFocusSeq((s) => s + 1);
        setPanelSnap((prev) =>
          prev === "closed" ? (nextMode === "proposals" ? "open" : portraitRef.current ? "peek" : "open") : prev,
        );
      }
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

  // 竖屏上下分屏抓手拖拽调高（25%～82%）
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
      setPanelSnap(pct >= 75 ? "full" : "open");
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, []);

  const expandAncestorsFor = useCallback(
    (nodeIds: readonly NodeId[]) => {
      if (!state) return;
      const toExpand: NodeId[] = [];
      for (const nid of nodeIds) {
        toExpand.push(...collectAncestors(state, nid));
      }
      if (toExpand.length > 0) {
        setCollapsedIds((prev) => {
          const copy = new Set(prev);
          for (const a of toExpand) copy.delete(a);
          return copy;
        });
      }
    },
    [state],
  );

  const view = useMemo(() => {
    if (!state || !layoutResult) return null;
    return transformCanvasView(state, layoutResult, {
      mode,
      selectedNodeId,
      selectedEdgeId,
      axisFilter,
      collapsedIds,
    });
  }, [state, layoutResult, mode, selectedNodeId, selectedEdgeId, axisFilter, collapsedIds]);

  const selectedNode = useMemo(
    () => (state && selectedNodeId ? state.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [state, selectedNodeId],
  );

  const selectedEdge = useMemo(
    () => (view && selectedEdgeId ? view.edges.find((e) => e.id === selectedEdgeId) ?? null : null),
    [view, selectedEdgeId],
  );

  const openNoteFor = useCallback(
    (target: NoteTarget, quote?: string) => {
      setContextMenu(null);
      const stayOnSelectedEdge =
        selectedEdge !== null &&
        ((selectedEdge.underlyingEdges.length > 0 &&
          target.edge !== undefined &&
          selectedEdge.underlyingEdges.some((e) => e.id === target.edge)) ||
          (selectedEdge.diff !== undefined &&
            (selectedEdge.diff.consumer
              ? target.node === selectedEdge.diff.consumer && !target.interface && !target.criterion
              : target.system === true)));
      if (!stayOnSelectedEdge) {
        if (target.system === true) {
          setSelection(null);
        } else if (target.node) {
          expandAncestorsFor([target.node]);
          setSelection({ kind: "node", id: target.node });
        } else if (target.edge) {
          const parsed = parseEdgeEnds(target.edge);
          if (parsed) expandAncestorsFor([parsed.from, parsed.to]);
          setSelection({ kind: "edge", id: target.edge });
        }
      }
      setSideTab("inspector");
      setPanelSnap((prev) => (prev === "closed" || prev === "peek" ? "open" : prev));
      draftSeqRef.current += 1;
      setDraftSeed({ seq: draftSeqRef.current, target, ...(quote !== undefined ? { quote } : {}) });
    },
    [expandAncestorsFor, selectedEdge],
  );

  const jumpToNoteTarget = useCallback(
    (target: NoteTarget) => {
      setContextMenu(null);
      setDraftSeed(null);
      if (target.system === true) {
        setActionError(null);
        setSelection(null);
        setSideTab("inspector");
        setPanelSnap((prev) => (prev === "closed" || prev === "peek" ? "open" : prev));
        return;
      }
      if (target.node) {
        if (!state || !state.nodes.some((n) => n.id === target.node)) {
          setActionError(`找不到目标节点 ${target.node}，可能已被删除或尚未加载。`);
          return;
        }
        setActionError(null);
        expandAncestorsFor([target.node]);
        setSelection({ kind: "node", id: target.node });
        setFocusNodeId(target.node);
        setFocusSeq((s) => s + 1);
        setSideTab("inspector");
        setPanelSnap((prev) => (prev === "closed" || prev === "peek" ? "open" : prev));
        return;
      }
      if (target.edge) {
        if (!state || !state.edges.some((e) => e.id === target.edge)) {
          setActionError(`找不到目标依赖 ${target.edge}，可能已被删除或尚未加载。`);
          return;
        }
        setActionError(null);
        const parsed = parseEdgeEnds(target.edge);
        if (parsed) {
          expandAncestorsFor([parsed.from, parsed.to]);
          setFocusNodeId(parsed.from);
          setFocusSeq((s) => s + 1);
        }
        setSelection({ kind: "edge", id: target.edge });
        setSideTab("inspector");
        setPanelSnap((prev) => (prev === "closed" || prev === "peek" ? "open" : prev));
      }
    },
    [expandAncestorsFor, state],
  );

  const fallbackNoteTarget: NoteTarget = useMemo(() => {
    if (selectedNode) return { node: selectedNode.id };
    if (selectedEdge) {
      if (selectedEdge.underlyingEdges.length > 0) return { edge: selectedEdge.underlyingEdges[0]!.id };
      if (selectedEdge.diff?.consumer) return { node: selectedEdge.diff.consumer };
    }
    return { system: true };
  }, [selectedNode, selectedEdge]);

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
  const panelOpen = panelSnap === "open" || panelSnap === "full";
  const bottomOverlayOpen = isPortrait && panelOpen && !isPinned;

  const togglePin = () => {
    const key = isPortrait ? "portrait" : "landscape";
    setPinnedByMode((prev) => {
      const nextVal = !prev[key];
      if (nextVal && (panelSnap === "closed" || panelSnap === "peek")) {
        setPanelSnap("open");
      }
      return { ...prev, [key]: nextVal };
    });
  };

  const handleModeChange = (nextMode: CanvasMode) => {
    setMode(nextMode);
    if (nextMode === "proposals" && activeProposals > 0) {
      setSideTab("proposals");
      setPanelSnap("open");
    }
  };

  const handleOpenSideTab = (tab: SideTab) => {
    if (tab !== "inspector") setDraftSeed(null);
    setSideTab(tab);
    setPanelSnap((prev) => (prev === "closed" || prev === "peek" ? "open" : prev));
  };

  const handlePaneContextMenu = (pos: { x: number; y: number }) => {
    const rootRect = rootRef.current?.getBoundingClientRect();
    const maxX = (rootRect?.width ?? 360) - 150;
    const maxY = (rootRect?.height ?? 600) - 48;
    const relX = pos.x - (rootRect?.left ?? 0);
    const relY = pos.y - (rootRect?.top ?? 0);
    setContextMenu({
      x: Math.max(8, Math.min(maxX, relX)),
      y: Math.max(8, Math.min(maxY, relY)),
    });
  };

  const panelBody =
    sideTab === "inspector" ? (
      selectedEdge ? (
        <EdgeInspector
          key={selectedEdge.id}
          state={state}
          edge={selectedEdge}
          bridge={bridge}
          draftSeed={draftSeed}
          onRequestNote={(t) => openNoteFor(t)}
          onRefresh={async () => {
            setActionError(null);
            await refreshNow();
          }}
          onError={setActionError}
        />
      ) : (
        <Inspector
          key={selectedNode?.id ?? "__system__"}
          state={state}
          node={selectedNode}
          bridge={bridge}
          draftSeed={draftSeed}
          onRequestNote={(t) => openNoteFor(t)}
          onRefresh={async () => {
            setActionError(null);
            await refreshNow();
          }}
          onError={setActionError}
        />
      )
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
        onJumpToTarget={jumpToNoteTarget}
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

  const panelChrome = (
    <div className="cx-panel-chrome">
      <div className="cx-panel-tabs">
        <button type="button" className={`cx-tab ${sideTab === "inspector" ? "active" : ""}`} onClick={() => setSideTab("inspector")}>
          {selectedEdge ? "连线详情" : "详情"}
        </button>
        <button
          type="button"
          className={`cx-tab ${sideTab === "proposals" ? "active" : ""}`}
          onClick={() => {
            setDraftSeed(null);
            setSideTab("proposals");
          }}
        >
          提议({activeProposals})
        </button>
        <button
          type="button"
          className={`cx-tab ${sideTab === "notes" ? "active" : ""}`}
          onClick={() => {
            setDraftSeed(null);
            setSideTab("notes");
          }}
        >
          批注({openNotes})
        </button>
      </div>
      <div className="cx-panel-controls">
        <button
          type="button"
          className={`cx-btn cx-btn-sm ${isPinned ? "active" : ""}`}
          title={isPinned ? "已固定为分屏（点击取消固定为浮层）" : "当前为浮层（点击固定为分屏）"}
          onClick={togglePin}
        >
          📌
        </button>
        {isPortrait ? (
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            title={panelSnap === "full" ? "还原分屏高度" : "展开至 82%"}
            onClick={() => setPanelSnap(panelSnap === "full" ? "open" : "full")}
          >
            {panelSnap === "full" ? "▼" : "▲"}
          </button>
        ) : null}
        <button
          type="button"
          className="cx-btn cx-btn-sm"
          aria-label="收起面板回到全幅画布"
          title="收起面板回到全幅画布"
          onClick={() => setPanelSnap("closed")}
        >
          ×
        </button>
      </div>
    </div>
  );

  return (
    <div ref={rootRef} className={`cx-root ${isPortrait ? "cx-vp-portrait" : "cx-vp-landscape"}`}>
      <Toolbar
        state={state}
        mode={mode}
        onModeChange={handleModeChange}
        axisFilter={axisFilter}
        onAxisFilterChange={setAxisFilter}
        onAutoLayout={() => void handleAutoLayout()}
        onToggleSideTab={handleOpenSideTab}
        sideTab={sideTab}
        compact={toolbarCompact}
        direction={effectiveDirection}
        onToggleDirection={() => setDirectionOverride(effectiveDirection === "DOWN" ? "RIGHT" : "DOWN")}
        onOpenGlobalNote={() => openNoteFor({ system: true })}
        error={displayError}
      />

      <main ref={mainRef} className={`cx-main ${isPortrait ? "cx-main-portrait" : "cx-main-landscape"}`}>
        <CanvasView
          view={view}
          focusNodeId={focusNodeId}
          focusSeq={focusSeq}
          direction={effectiveDirection}
          compact={isPortrait}
          fitTrigger={fitTrigger}
          selectedNodeId={selectedNodeId}
          selectedEdgeId={selectedEdgeId}
          bottomOverlayOpen={bottomOverlayOpen}
          bottomOverlayRatio={bottomOverlayOpen ? (panelSnap === "full" ? 0.82 : splitPercent / 100) : 0}
          onSelectNode={(id) => {
            setContextMenu(null);
            setFocusNodeId(null);
            setDraftSeed(null);
            if (id) {
              setSelection({ kind: "node", id });
              setSideTab("inspector");
              if (isPortrait) {
                setPanelSnap((prev) => (prev === "closed" ? "peek" : prev));
              } else if (panelSnap === "closed" || panelSnap === "peek") {
                setPanelSnap("open");
              }
            } else {
              setSelection(null);
              if (!isPinned && panelSnap !== "closed") {
                setPanelSnap("closed");
              }
            }
          }}
          onSelectEdge={(edgeId) => {
            setContextMenu(null);
            setFocusNodeId(null);
            setDraftSeed(null);
            setSelection({ kind: "edge", id: edgeId });
            setSideTab("inspector");
            if (isPortrait) {
              setPanelSnap((prev) => (prev === "closed" ? "peek" : prev));
            } else if (panelSnap === "closed" || panelSnap === "peek") {
              setPanelSnap("open");
            }
          }}
          onNodeDoubleClick={(id) => {
            setContextMenu(null);
            setFocusNodeId(null);
            setDraftSeed(null);
            setSelection({ kind: "node", id });
            setSideTab("inspector");
            setPanelSnap("open");
          }}
          onPaneContextMenu={handlePaneContextMenu}
          onMoveStart={() => setContextMenu(null)}
          onToggleCollapse={handleToggleCollapse}
          onNodePositionCommit={(id, pos) => void handleNodePositionCommit(id, pos)}
        />

        {/* 竖屏 peek 快捷条（支持节点与连线） */}
        {isPortrait && panelSnap === "peek" && (selectedNode || selectedEdge) ? (
          <div className="cx-peek-bar">
            {selectedNode ? (
              <>
                <div className="cx-peek-info">
                  <span className={`cx-dot cx-dot-${selectedMaturity ?? "draft"}`} />
                  <strong className="cx-peek-name">{selectedNode.name}</strong>
                  <span className="cx-badge">{selectedMaturity}</span>
                </div>
                <div className="cx-peek-actions">
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="给当前节点写批注"
                    onClick={() => openNoteFor({ node: selectedNode.id })}
                  >
                    💬批注
                  </button>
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
                      📎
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
                      ➤
                    </button>
                  ) : null}
                  <button type="button" className="cx-btn cx-btn-sm cx-btn-primary" onClick={() => setPanelSnap("open")}>
                    ▲详情
                  </button>
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    aria-label="收起快捷条"
                    onClick={() => {
                      setPanelSnap("closed");
                      setSelection(null);
                    }}
                  >
                    ×
                  </button>
                </div>
              </>
            ) : selectedEdge ? (
              <>
                <div className="cx-peek-info">
                  <strong className="cx-peek-name">
                    {selectedEdge.from} → {selectedEdge.to}
                  </strong>
                  {selectedEdge.openNoteCount > 0 ? <span className="cx-badge">💬{selectedEdge.openNoteCount}</span> : null}
                </div>
                <div className="cx-peek-actions">
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    onClick={() => openNoteFor(fallbackNoteTarget)}
                  >
                    💬批注
                  </button>
                  <button type="button" className="cx-btn cx-btn-sm cx-btn-primary" onClick={() => setPanelSnap("open")}>
                    ▲详情
                  </button>
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    aria-label="收起快捷条"
                    onClick={() => {
                      setPanelSnap("closed");
                      setSelection(null);
                    }}
                  >
                    ×
                  </button>
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        {/* 竖屏底部面板：未固定 = 底部浮层（圆角+阴影，点空白收起）；已固定 = 上下分屏（可拖抓手调高） */}
        {isPortrait && panelOpen ? (
          <aside
            className={isPinned ? "cx-split-bottom" : "cx-panel-bottom-overlay"}
            style={{ height: panelSnap === "full" ? "82%" : `${splitPercent}%` }}
          >
            <div className="cx-resize-handle" title="上下拖动调节高度" onPointerDown={startSplitResize}>
              <span className="cx-resize-pill" />
            </div>
            {panelChrome}
            <div ref={panelScrollRef} className="cx-panel-scroll">
              {panelBody}
            </div>
          </aside>
        ) : null}

        {/* 横屏右侧面板：已固定 = 经典右侧分屏；未固定 = 右侧浮层抽屉 */}
        {!isPortrait && panelOpen ? (
          <aside className={isPinned ? "cx-sidebar cx-sidebar-flex" : "cx-drawer-right"}>
            {panelChrome}
            <div ref={panelScrollRef} className="cx-panel-scroll">
              {panelBody}
            </div>
          </aside>
        ) : null}
      </main>

      {/* 画布空白处右键菜单 */}
      {contextMenu ? (
        <div
          ref={contextMenuRef}
          className="cx-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          data-no-selection-note="true"
        >
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            onClick={() => openNoteFor({ system: true })}
          >
            💬 添加全局批注
          </button>
        </div>
      ) : null}

      {/* 面板划词即评浮动气泡 */}
      {panelOpen ? (
        <SelectionNotePopover
          containerRef={panelScrollRef}
          fallbackTarget={fallbackNoteTarget}
          onAnnotateSelection={(target, quote) => openNoteFor(target, quote)}
        />
      ) : null}
    </div>
  );
}
