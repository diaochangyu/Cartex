import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  CanvasMode,
  CanvasState,
  HistoryAtlasResult,
  HistoryCommit,
  HistoryListResult,
  HistorySnapshotResult,
  LayoutData,
  NodeId,
  NoteTarget,
  ProjectWorktreeOverlayResult,
  UpdateCheckResult,
} from "@cartex/core";
import {
  OrcaBridgeError,
  type HostBridge,
  type OrcaAgentStateEntry,
  type OrcaHostContext,
} from "./bridge/types.ts";
import { CanvasView, type NodeOverlayMeta, type NodeWorktreeBadge } from "./components/CanvasView.tsx";
import { EdgeInspector } from "./components/EdgeInspector.tsx";
import { type NoteDraftSeed } from "./components/InlineNotesSection.tsx";
import { Inspector, resolveRepoFilePath, toFileUri } from "./components/Inspector.tsx";
import { NodeSearchPopover } from "./components/NodeSearchPopover.tsx";
import { NotePanel, parseEdgeEnds } from "./components/NotePanel.tsx";
import { OrcaRemoteHubModal } from "./components/OrcaRemoteHubModal.tsx";
import { ProposalPanel } from "./components/ProposalPanel.tsx";
import { SelectionNotePopover } from "./components/SelectionNotePopover.tsx";
import { TimeMachineHeader } from "./components/TimeMachineHeader.tsx";
import { TimelineBar } from "./components/TimelineBar.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { UpgradePopover } from "./components/UpgradePopover.tsx";
import { WorkspaceListContent, formatWorkspaceCapsuleLabel } from "./components/WorkspacePicker.tsx";
import { WorktreeOverlayBar, buildWorktreeColorMap, getWorktreeColor } from "./components/WorktreeOverlayBar.tsx";
import { isIsolatedDeprecatedNode, transformCanvasView } from "./graph/transform.ts";
import { computeElkLayout, layoutBucketKey, type LayoutDirection, type LayoutResult } from "./layout/elk.ts";
import {
  computeSuperGraphStage,
  formatCanvasChangelogMarkdown,
  projectFrameOntoSuperGraph,
  type SuperGraphStage,
} from "./layout/timemachine.ts";

export interface CartexCanvasAppProps {
  bridge: HostBridge;
  pollIntervalMs?: number;
}

type PanelSnap = "closed" | "peek" | "open" | "full";
type SideTab = "inspector" | "proposals" | "notes";
type CanvasSelection = { kind: "node"; id: NodeId } | { kind: "edge"; id: string } | null;
type ContextMenuState =
  | { kind: "pane"; x: number; y: number }
  | { kind: "node"; nodeId: NodeId; x: number; y: number }
  | { kind: "edge"; edgeId: string; x: number; y: number };

const MAX_LAYOUT_HISTORY = 30;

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

function cloneLayout(layout: LayoutData): LayoutData {
  if (typeof structuredClone === "function") {
    return structuredClone(layout);
  }
  return JSON.parse(JSON.stringify(layout)) as LayoutData;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return target.closest("[contenteditable='true']") !== null;
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

function hasMissingVisibleLayoutCoords(
  state: CanvasState,
  collapsed: ReadonlySet<NodeId>,
  direction: LayoutDirection,
): boolean {
  if (state.nodes.length === 0) return false;
  const bucket = layoutBucketKey(direction);
  const rawBucket = state.layout[bucket];
  if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) return true;
  const placed = rawBucket as Record<string, unknown>;
  const parentOf = new Map<NodeId, NodeId>();
  for (const n of state.nodes) {
    if (n.kind === "module" && n.parent) parentOf.set(n.id, n.parent);
  }
  const isHiddenByCollapsed = (id: NodeId): boolean => {
    let cur = parentOf.get(id);
    const seen = new Set<NodeId>([id]);
    while (cur) {
      if (collapsed.has(cur)) return true;
      if (seen.has(cur)) break;
      seen.add(cur);
      cur = parentOf.get(cur);
    }
    return false;
  };
  for (const n of state.nodes) {
    if (isHiddenByCollapsed(n.id)) continue;
    const pos = placed[n.id] as { x?: unknown; y?: unknown } | undefined;
    if (!pos || typeof pos.x !== "number" || typeof pos.y !== "number") return true;
  }
  return false;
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
  const [recenterSeq, setRecenterSeq] = useState(0);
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
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [showAllEdgeLabels, setShowAllEdgeLabels] = useState(false);
  const [showIsolatedDeprecated, setShowIsolatedDeprecated] = useState(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [refreshingWorkspaces, setRefreshingWorkspaces] = useState(false);
  const [upgradeMenuOpen, setUpgradeMenuOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [reconnectingMessage, setReconnectingMessage] = useState<string | null>(null);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const [upgradeNotice, setUpgradeNotice] = useState<string | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [selectionPopoverOpen, setSelectionPopoverOpen] = useState(false);
  const [selectionDismissSeq, setSelectionDismissSeq] = useState(0);
  const [layoutHistory, setLayoutHistory] = useState<{ past: LayoutData[]; future: LayoutData[] }>({
    past: [],
    future: [],
  });
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [coldStartBannerDismissed, setColdStartBannerDismissed] = useState(false);
  const [refreshingReality, setRefreshingReality] = useState(false);
  const [verifyingTarget, setVerifyingTarget] = useState<string | null>(null);
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);
  const [submittedNoteIds, setSubmittedNoteIds] = useState<Set<string>>(() => new Set());
  const prevSubmittedRepoRef = useRef<string | undefined>(undefined);

  // P13b：多 Worktree 并发全貌叠加层与 Orca 宿主态
  const [rawOverlay, setRawOverlay] = useState<ProjectWorktreeOverlayResult | null>(null);
  const [overlayRefreshing, setOverlayRefreshing] = useState(false);
  const [selectedWorktrees, setSelectedWorktrees] = useState<Set<string>>(() => new Set());
  const [conflictFilterActive, setConflictFilterActive] = useState(false);
  const [orcaContext, setOrcaContext] = useState<OrcaHostContext | null>(null);
  const [orcaAgentStates, setOrcaAgentStates] = useState<Record<string, OrcaAgentStateEntry>>({});
  const [orcaSetupError, setOrcaSetupError] = useState<{
    code: "remote_hub_unconfigured" | "local_cli_missing" | "unauthorized" | "backend_unreachable";
    message: string;
    hostId?: string;
  } | null>(null);
  const [orcaConfigModalOpen, setOrcaConfigModalOpen] = useState(false);
  const overlayInFlightRef = useRef(false);
  const lastOverlayRepoRef = useRef<string | undefined>(undefined);
  const orcaWorkspacePathRef = useRef<string | undefined>(undefined);

  const mergedOverlay = useMemo<ProjectWorktreeOverlayResult | null>(() => {
    if (!rawOverlay) return null;
    const entries = Object.entries(orcaAgentStates);
    if (entries.length === 0) return rawOverlay;
    const normKey = (p: string): string =>
      p.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\/private(?=\/(?:var|tmp|etc)\/)/, "");
    const normalizedStates = new Map<string, OrcaAgentStateEntry>();
    for (const [k, v] of entries) {
      normalizedStates.set(normKey(k), v);
    }
    return {
      ...rawOverlay,
      worktrees: rawOverlay.worktrees.map((wt) => {
        const entry = orcaAgentStates[wt.repoRoot] ?? normalizedStates.get(normKey(wt.repoRoot));
        if (!entry) return wt;
        return {
          ...wt,
          agentState: entry.state,
          ...(entry.agentName !== undefined ? { agentName: entry.agentName } : {}),
        };
      }),
    };
  }, [rawOverlay, orcaAgentStates]);

  const worktreeColorMap = useMemo(
    () => buildWorktreeColorMap(mergedOverlay?.worktrees ?? []),
    [mergedOverlay],
  );

  const markNotesSubmitted = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    setSubmittedNoteIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
  }, []);

  // 仅当批注已存在且状态流转为非 open（addressed/closed/wontfix），或切换 repoRoot 时才清除「AI 处理中」状态
  useEffect(() => {
    if (!state) return;
    if (prevSubmittedRepoRef.current !== undefined && prevSubmittedRepoRef.current !== state.repoRoot) {
      prevSubmittedRepoRef.current = state.repoRoot;
      setSubmittedNoteIds(new Set());
      return;
    }
    prevSubmittedRepoRef.current = state.repoRoot;
    setSubmittedNoteIds((prev) => {
      if (prev.size === 0) return prev;
      const byId = new Map(state.notes.map((n) => [n.id, n]));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        const found = byId.get(id);
        if (found && found.status !== "open") {
          changed = true;
        } else {
          next.add(id);
        }
      }
      return changed ? next : prev;
    });
  }, [state]);

  // 时间轴历史回放双状态（Time Machine v2：支持异步图集、Canonical Super-Graph 统一舞台、A⇄B 与自动播放）
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [historyList, setHistoryList] = useState<HistoryListResult | null>(null);
  const [historyAtlas, setHistoryAtlas] = useState<HistoryAtlasResult | null>(null);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [selectedHistorySha, setSelectedHistorySha] = useState<string | null>(null);
  const [historyCompareMode, setHistoryCompareMode] = useState<"step" | "range">("step");
  const [historyBaselineSha, setHistoryBaselineSha] = useState<string | null>(null);
  const [historyLayoutMode, setHistoryLayoutMode] = useState<"unified" | "native">("unified");
  const [historyKeyFramesOnly, setHistoryKeyFramesOnly] = useState(false);
  const [historyFilterNodeId, setHistoryFilterNodeId] = useState<NodeId | null>(null);
  const [historyPlaying, setHistoryPlaying] = useState(false);
  const [historyPlaybackSpeed, setHistoryPlaybackSpeed] = useState<0.5 | 1 | 2>(1);
  const [superGraphStage, setSuperGraphStage] = useState<SuperGraphStage | null>(null);
  const [timelineSnapshot, setTimelineSnapshot] = useState<HistorySnapshotResult | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [historyCollapsedIds, setHistoryCollapsedIds] = useState<Set<NodeId>>(new Set());
  const [hasNewCommits, setHasNewCommits] = useState(false);
  const superGraphCacheRef = useRef<Map<string, SuperGraphStage>>(new Map());
  const didInitialHistoryFitRef = useRef(false);

  const isHistoryMode = timelineOpen;
  const isBridgeReadOnly = Boolean(bridge.readOnly);
  const isReadOnly = isHistoryMode || isBridgeReadOnly;
  const activeState: CanvasState | null =
    isHistoryMode && timelineSnapshot?.ok ? timelineSnapshot.state : state;
  const activeCollapsedIds = isHistoryMode ? historyCollapsedIds : collapsedIds;
  const activeHistoryDiff = isHistoryMode && timelineSnapshot?.ok ? timelineSnapshot.diff : undefined;
  const activeHistoryShortSha = isHistoryMode && timelineSnapshot ? timelineSnapshot.commit.shortSha : undefined;

  const timelineOpenRef = useRef(timelineOpen);
  timelineOpenRef.current = timelineOpen;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const prevHeadShaRef = useRef<string | undefined>(undefined);
  const snapshotReqSeqRef = useRef(0);
  const historyListRef = useRef(historyList);
  historyListRef.current = historyList;
  const historyAtlasRef = useRef(historyAtlas);
  historyAtlasRef.current = historyAtlas;
  const historyCompareModeRef = useRef(historyCompareMode);
  historyCompareModeRef.current = historyCompareMode;
  const historyBaselineShaRef = useRef(historyBaselineSha);
  historyBaselineShaRef.current = historyBaselineSha;
  const historyPlayingRef = useRef(historyPlaying);
  historyPlayingRef.current = historyPlaying;
  const selectedHistoryShaRef = useRef(selectedHistorySha);
  selectedHistoryShaRef.current = selectedHistorySha;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const upgradeMenuRef = useRef<HTMLDivElement | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const firstMeasuredRef = useRef(false);
  const portraitRef = useRef<boolean | null>(null);
  const pinnedByModeRef = useRef(pinnedByMode);
  pinnedByModeRef.current = pinnedByMode;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const stateRef = useRef(activeState);
  stateRef.current = activeState;
  const layoutResultRef = useRef(layoutResult);
  layoutResultRef.current = layoutResult;
  const collapsedIdsRef = useRef(collapsedIds);
  collapsedIdsRef.current = collapsedIds;
  const latestLayoutRef = useRef<LayoutData>({});
  const layoutHistoryRef = useRef(layoutHistory);
  layoutHistoryRef.current = layoutHistory;
  const draftSeqRef = useRef(0);
  const versionRef = useRef<number | undefined>(undefined);
  const prevRepoRootRef = useRef<string | undefined>(undefined);
  const prevNodeCountRef = useRef(0);
  const lastFocusSeqRef = useRef(0);
  const initializedCollapsedRef = useRef(false);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);

  const selectedNodeId: NodeId | null = selection?.kind === "node" ? selection.id : null;
  const selectedEdgeId: string | null = selection?.kind === "edge" ? selection.id : null;

  const isPinned = isPortrait ? pinnedByMode.portrait : pinnedByMode.landscape;
  const effectiveDirection: LayoutDirection = directionOverride ?? (isPortrait ? "DOWN" : "RIGHT");
  const toolbarCompact = isPortrait || (containerSize.width > 0 && containerSize.width < 760);
  const activeNeedsAutoLayout = useMemo(() => {
    if (!isHistoryMode || !activeState) return false;
    return hasMissingVisibleLayoutCoords(activeState, activeCollapsedIds, effectiveDirection);
  }, [isHistoryMode, activeState, activeCollapsedIds, effectiveDirection]);

  const isolatedDeprecatedIds = useMemo(() => {
    const ids = new Set<NodeId>();
    if (!activeState) return ids;
    for (const n of activeState.nodes) {
      if (isIsolatedDeprecatedNode(n, activeState.edges, activeState.nodes)) {
        ids.add(n.id);
      }
    }
    return ids;
  }, [activeState]);

  const hiddenDeprecatedIds = useMemo(() => {
    if (isHistoryMode || showIsolatedDeprecated || isolatedDeprecatedIds.size === 0) {
      return new Set<NodeId>();
    }
    const ids = new Set(isolatedDeprecatedIds);
    if (selectedNodeId) ids.delete(selectedNodeId);
    if (focusNodeId) ids.delete(focusNodeId);
    return ids;
  }, [isHistoryMode, showIsolatedDeprecated, isolatedDeprecatedIds, selectedNodeId, focusNodeId]);

  const hiddenDeprecatedIdsRef = useRef(hiddenDeprecatedIds);
  hiddenDeprecatedIdsRef.current = hiddenDeprecatedIds;

  // 监听容器尺寸，统一按 width < height * 1.15（带滞回）驱动纵横双态（useLayoutEffect 消除首帧横屏闪烁与测试竞态）
  useLayoutEffect(() => {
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
  }, [activeState !== null && layoutResult !== null]);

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

  // 工作区切换浮层外部点击关闭
  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && workspaceMenuRef.current?.contains(target)) return;
      setWorkspaceMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [workspaceMenuOpen]);

  // 版本升级浮层外部点击关闭
  useEffect(() => {
    if (!upgradeMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && upgradeMenuRef.current?.contains(target)) return;
      setUpgradeMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [upgradeMenuOpen]);

  // 卸载时清理重启重连轮询定时器
  useEffect(() => {
    return () => {
      if (reconnectTimerRef.current) {
        clearInterval(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, []);

  // 挂载后异步静默检测新版本（不阻塞首屏，断网静默忽略）
  useEffect(() => {
    if (!bridge.checkUpdate) return;
    let cancelled = false;
    void bridge
      .checkUpdate(false)
      .then((info) => {
        if (!cancelled) setUpdateInfo(info);
      })
      .catch(() => {
        // 离线或旧版服务端不支持时静默忽略
      });
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  // 右键菜单渲染后按真实宽高动态 clamp 到视口内，防止右下角截断
  useLayoutEffect(() => {
    if (!contextMenu) return;
    const menuEl = contextMenuRef.current;
    const rootEl = rootRef.current;
    if (!menuEl || !rootEl) return;
    const rootRect = rootEl.getBoundingClientRect();
    const menuW = menuEl.offsetWidth;
    const menuH = menuEl.offsetHeight;
    if (rootRect.width <= 0 || rootRect.height <= 0 || menuW <= 0 || menuH <= 0) return;
    const clampedX = Math.max(8, Math.min(Math.max(8, rootRect.width - menuW - 8), contextMenu.x));
    const clampedY = Math.max(8, Math.min(Math.max(8, rootRect.height - menuH - 8), contextMenu.y));
    if (clampedX !== contextMenu.x || clampedY !== contextMenu.y) {
      setContextMenu((prev) => (prev ? { ...prev, x: clampedX, y: clampedY } : prev));
    }
  }, [contextMenu]);

  const applyIncomingState = useCallback((next: CanvasState) => {
    const repoChanged = prevRepoRootRef.current !== undefined && next.repoRoot !== prevRepoRootRef.current;
    const headChanged =
      prevHeadShaRef.current !== undefined && next.headSha !== undefined && next.headSha !== prevHeadShaRef.current;
    const becamePopulated = prevNodeCountRef.current === 0 && next.nodes.length > 0;
    prevRepoRootRef.current = next.repoRoot;
    if (next.headSha !== undefined) prevHeadShaRef.current = next.headSha;
    prevNodeCountRef.current = next.nodes.length;
    versionRef.current = next.version;
    latestLayoutRef.current = cloneLayout(next.layout);
    setState(next);
    if (headChanged && timelineOpenRef.current && bridge.listHistory) {
      // 后台静默刷新提交列表，保持当前 selectedHistorySha 不被打断，仅在返回按钮旁提示有新提交
      setHasNewCommits(true);
      void bridge
        .listHistory(50)
        .then((list) => setHistoryList(list))
        .catch(() => {
          // 忽略后台列表刷新失败
        });
    }
    if (next.nodes.length === 0) {
      // 空态/未初始化时绝不锁死 initializedCollapsedRef，确保 0 → >0 加载初稿时正确应用默认折叠
      initializedCollapsedRef.current = false;
      const empty = new Set<NodeId>();
      collapsedIdsRef.current = empty;
      setCollapsedIds(empty);
    } else if (!initializedCollapsedRef.current || repoChanged || becamePopulated) {
      initializedCollapsedRef.current = true;
      const nextCollapsed = readCollapsedFromLayout(next.layout);
      collapsedIdsRef.current = nextCollapsed;
      setCollapsedIds(nextCollapsed);
      if (becamePopulated) {
        setFitTrigger((t) => t + 1);
      }
    }
    if (repoChanged) {
      setColdStartBannerDismissed(false);
      setTimelineOpen(false);
      setHistoryList(null);
      setHistoryAtlas(null);
      setSuperGraphStage(null);
      superGraphCacheRef.current.clear();
      setHistoryPlaying(false);
      setHistoryFilterNodeId(null);
      setHistoryCompareMode("step");
      setHistoryBaselineSha(null);
      setSelectedHistorySha(null);
      setTimelineSnapshot(null);
      setTimelineError(null);
      setHasNewCommits(false);
      setSelection(null);
      setFocusNodeId(null);
      setDraftSeed(null);
      setAxisFilter("");
      setActionError(null);
      setContextMenu(null);
      setWorkspaceMenuOpen(false);
      setShowIsolatedDeprecated(false);
      setSearchOpen(false);
      setLegendOpen(false);
      setMoreMenuOpen(false);
      setLayoutHistory({ past: [], future: [] });
      if (portraitRef.current) setPanelSnap("closed");
      setFitTrigger((t) => t + 1);
    }
    if (!timelineOpenRef.current && next.focusRequest && next.focusRequest.seq > lastFocusSeqRef.current) {
      lastFocusSeqRef.current = next.focusRequest.seq;
      setMode(next.focusRequest.mode);
      if (next.focusRequest.mode === "proposals" && !next.focusRequest.focus) {
        setSideTab("proposals");
        setPanelSnap("open");
      }
      if (next.focusRequest.focus) {
        const ancestors = collectAncestors(next, next.focusRequest.focus);
        if (ancestors.length) {
          const copy = new Set(collapsedIdsRef.current);
          let changed = false;
          for (const a of ancestors) {
            if (copy.delete(a)) changed = true;
          }
          if (changed) {
            collapsedIdsRef.current = copy;
            latestLayoutRef.current = { ...latestLayoutRef.current, collapsed: [...copy].sort() };
            setCollapsedIds(copy);
          }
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
  }, [bridge]);

  const fetchOverlay = useCallback(
    async (force = false) => {
      if (!bridge.getWorktreeOverlay || overlayInFlightRef.current) return;
      if (!force && timelineOpenRef.current) return;
      overlayInFlightRef.current = true;
      if (force) setOverlayRefreshing(true);
      try {
        const res = await bridge.getWorktreeOverlay(force);
        setRawOverlay(res);
      } catch {
        // 叠加层为只读增强视图，旧版后端或瞬态错误时静默降级，不阻塞主画布
      } finally {
        overlayInFlightRef.current = false;
        if (force) setOverlayRefreshing(false);
      }
    },
    [bridge],
  );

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
      setOrcaSetupError(null);
    } catch (e) {
      if (
        e instanceof OrcaBridgeError &&
        (e.code === "remote_hub_unconfigured" ||
          e.code === "local_cli_missing" ||
          e.code === "unauthorized" ||
          (e.code === "backend_unreachable" && Boolean(e.hostId && e.hostId !== "local")))
      ) {
        setOrcaSetupError({
          code: e.code,
          message:
            e.code === "unauthorized" && !/basic auth|nginx/i.test(e.message)
              ? `访问令牌无效或已过期（${e.message}），请更新 Token 后重新保存。`
              : e.message,
          ...(e.hostId !== undefined ? { hostId: e.hostId } : {}),
        });
      }
      setPollError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlightRef.current = false;
      if (pendingRefreshRef.current) {
        pendingRefreshRef.current = false;
        void refreshNow();
      }
    }
  }, [bridge, applyIncomingState]);

  // 首次拿到状态或切换工作区后，惰性拉取一次 Worktree 并发叠加层（绝不放入 2s 轮询）
  useEffect(() => {
    const repo = state?.repoRoot;
    if (!repo || !bridge.getWorktreeOverlay) return;
    if (lastOverlayRepoRef.current === repo) return;
    lastOverlayRepoRef.current = repo;
    setSelectedWorktrees(new Set());
    setConflictFilterActive(false);
    void fetchOverlay(false);
  }, [state?.repoRoot, bridge, fetchOverlay]);

  // 独立的 25 秒惰性刷新定时器（历史回放或页面隐藏时暂停）
  useEffect(() => {
    if (!bridge.getWorktreeOverlay) return;
    const timer = setInterval(() => {
      if (timelineOpenRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!stateRef.current) return;
      void fetchOverlay(false);
    }, 25_000);
    return () => clearInterval(timer);
  }, [bridge, fetchOverlay]);

  useEffect(() => {
    let active = true;
    const unsubFocus = bridge.onFocus((focus, nextMode) => {
      if (timelineOpenRef.current) return;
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
            const copy = new Set(collapsedIdsRef.current);
            let changed = false;
            for (const a of ancestors) {
              if (copy.delete(a)) changed = true;
            }
            if (changed) {
              collapsedIdsRef.current = copy;
              latestLayoutRef.current = { ...latestLayoutRef.current, collapsed: [...copy].sort() };
              setCollapsedIds(copy);
            }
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
    const unsubNotice = bridge.onNotice?.((msg) => setVerifyNotice(msg));
    const unsubOrcaContext = bridge.onOrcaContextChange?.((ctx) => {
      if (!active) return;
      setOrcaContext(ctx);
      if (ctx.agentStates) {
        setOrcaAgentStates(ctx.agentStates);
      }
      if (ctx.isRemote && ctx.hubConfigured) {
        setOrcaSetupError((prev) => (prev?.code === "remote_hub_unconfigured" ? null : prev));
      } else if (!ctx.isRemote && ctx.localCliFound) {
        setOrcaSetupError((prev) => (prev?.code === "local_cli_missing" ? null : prev));
      }
      const prevWs = orcaWorkspacePathRef.current;
      orcaWorkspacePathRef.current = ctx.workspacePath;
      if (prevWs !== undefined && ctx.workspacePath && ctx.workspacePath !== prevWs) {
        void refreshNow();
        if (!timelineOpenRef.current) void fetchOverlay(true);
      }
    });
    const unsubOrcaAgent = bridge.onOrcaAgentStatus?.((ev) => {
      if (!active) return;
      setOrcaAgentStates(ev.agentStates ?? {});
    });
    const unsubOverlayInvalidated = bridge.onOverlayInvalidated?.(() => {
      if (!active || timelineOpenRef.current) return;
      void fetchOverlay(true);
    });

    void (async () => {
      try {
        await bridge.connect();
        if (active) await refreshNow();
      } catch (e) {
        if (!active) return;
        if (
          e instanceof OrcaBridgeError &&
          (e.code === "remote_hub_unconfigured" ||
            e.code === "local_cli_missing" ||
            e.code === "unauthorized" ||
            (e.code === "backend_unreachable" && Boolean(e.hostId && e.hostId !== "local")))
        ) {
          setOrcaSetupError({
            code: e.code,
            message:
              e.code === "unauthorized" && !/basic auth|nginx/i.test(e.message)
                ? `访问令牌无效或已过期（${e.message}），请更新 Token 后重新保存。`
                : e.message,
            ...(e.hostId !== undefined ? { hostId: e.hostId } : {}),
          });
        }
        setPollError(e instanceof Error ? e.message : String(e));
      }
    })();

    const timer =
      pollIntervalMs > 0
        ? setInterval(() => {
            if (bridge.isPushConnected?.()) return;
            void refreshNow();
          }, pollIntervalMs)
        : null;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshNow();
    };
    const onFocusWindow = () => {
      void refreshNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocusWindow);
    return () => {
      active = false;
      unsubFocus();
      unsubPush();
      if (timer) clearInterval(timer);
      unsubNotice?.();
      unsubOrcaContext?.();
      unsubOrcaAgent?.();
      unsubOverlayInvalidated?.();
      bridge.disconnect?.();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocusWindow);
    };
  }, [bridge, pollIntervalMs, refreshNow, applyIncomingState, fetchOverlay]);

  // Time Machine v2：按 (direction, collapsedKey, unionSig) 一次性计算并缓存 Canonical Super-Graph 统一时空舞台
  useEffect(() => {
    if (!isHistoryMode || historyLayoutMode !== "unified") return;
    const unionNodes = historyAtlas?.unionNodes;
    const unionEdges = historyAtlas?.unionEdges;
    if (!unionNodes || unionNodes.length === 0) {
      setSuperGraphStage(null);
      return;
    }
    const collapsedKey = [...historyCollapsedIds].sort().join(",");
    const unionSig = `${unionNodes.length}:${unionNodes.map((n) => `${n.id}@${n.parent ?? ""}`).join(",")}`;
    const cacheKey = `${effectiveDirection}|${collapsedKey}|${unionSig}`;
    const cached = superGraphCacheRef.current.get(cacheKey);
    if (cached) {
      setSuperGraphStage(cached);
      return;
    }
    let cancelled = false;
    const headOrder = (state?.nodes ?? []).map((n) => n.id);
    void computeSuperGraphStage(unionNodes, unionEdges ?? [], headOrder, historyCollapsedIds, effectiveDirection).then(
      (stage) => {
        if (cancelled) return;
        superGraphCacheRef.current.set(cacheKey, stage);
        setSuperGraphStage(stage);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isHistoryMode, historyLayoutMode, historyAtlas, historyCollapsedIds, effectiveDirection, state]);

  // 历史统一舞台 O(V+E) 纯内存投影（零 ELK、零跳动）
  const projectedHistoryFrame = useMemo(() => {
    if (
      !isHistoryMode ||
      historyLayoutMode !== "unified" ||
      !superGraphStage ||
      !activeState ||
      !timelineSnapshot?.ok
    ) {
      return null;
    }
    return projectFrameOntoSuperGraph(
      superGraphStage,
      activeState.nodes,
      activeState.edges,
      timelineSnapshot.removedNodes ?? [],
      historyCollapsedIds,
    );
  }, [isHistoryMode, historyLayoutMode, superGraphStage, activeState, timelineSnapshot, historyCollapsedIds]);

  // 温和三脚架相机：检测早期小图在统一舞台上的面积占比，过小时提供非侵入「⊙ 聚焦本帧」按钮
  const showRefocusButton = useMemo(() => {
    if (!projectedHistoryFrame || !superGraphStage || !activeState || activeState.nodes.length === 0) return false;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const n of activeState.nodes) {
      const b = superGraphStage.absPositions[n.id];
      if (!b) continue;
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.width);
      maxY = Math.max(maxY, b.y + b.height);
    }
    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return false;
    const frameArea = Math.max(1, (maxX - minX) * (maxY - minY));
    const stageArea = Math.max(1, superGraphStage.bounds.width * superGraphStage.bounds.height);
    return frameArea / stageArea < 0.16;
  }, [projectedHistoryFrame, superGraphStage, activeState]);

  useEffect(() => {
    if (!activeState) return;
    // 统一时空舞台下由 projectedHistoryFrame 同步 O(V+E) 投影，跳过单帧 ELK 重算
    if (isHistoryMode && historyLayoutMode === "unified" && superGraphStage && timelineSnapshot?.ok) return;
    let cancelled = false;
    const layoutNodes =
      hiddenDeprecatedIds.size > 0
        ? activeState.nodes.filter((n) => !hiddenDeprecatedIds.has(n.id))
        : activeState.nodes;
    void computeElkLayout(
      layoutNodes,
      activeState.edges,
      activeState.layout,
      activeCollapsedIds,
      activeNeedsAutoLayout,
      {
        direction: effectiveDirection,
      },
    ).then((res) => {
      if (!cancelled) setLayoutResult(res);
    });
    return () => {
      cancelled = true;
    };
  }, [
    activeState,
    activeCollapsedIds,
    activeNeedsAutoLayout,
    effectiveDirection,
    hiddenDeprecatedIds,
    isHistoryMode,
    historyLayoutMode,
    superGraphStage,
    timelineSnapshot,
  ]);

  const effectiveLayoutResult = projectedHistoryFrame?.layoutResult ?? layoutResult;

  const loadHistorySnapshot = useCallback(
    async (
      sha: string,
      commits: readonly HistoryCommit[],
      oldestPrevSha?: string,
      overridePrevSha?: string | null,
    ) => {
      if (!bridge.getHistorySnapshot) return;
      const reqSeq = ++snapshotReqSeqRef.current;
      setSelectedHistorySha(sha);
      setTimelineLoading(true);
      setTimelineError(null);
      try {
        let prevSha: string | undefined;
        if (overridePrevSha !== undefined) {
          prevSha = overridePrevSha ?? undefined;
        } else if (historyCompareModeRef.current === "range" && historyBaselineShaRef.current) {
          prevSha = historyBaselineShaRef.current;
        } else if (sha === "WORKING") {
          prevSha = commits[0]?.sha;
        } else {
          const idx = commits.findIndex((c) => c.sha === sha);
          prevSha = idx >= 0 && idx < commits.length - 1 ? commits[idx + 1]!.sha : oldestPrevSha;
        }

        const res = await bridge.getHistorySnapshot(sha, prevSha);
        if (reqSeq !== snapshotReqSeqRef.current) return;
        setTimelineSnapshot(res);
        if (res.ok) {
          // 仅首次进入时光机执行 1 次初始 fitView，此后拖放/步进/播放严禁自动缩放（温和三脚架相机）
          if (!didInitialHistoryFitRef.current) {
            didInitialHistoryFitRef.current = true;
            setFitTrigger((t) => t + 1);
          }
          // 若当前选中节点已不在本帧存活节点与 Ghost 节点中，才清除选中，允许边翻帧边盯着同一模块演进
          const curSel = selectionRef.current;
          if (curSel?.kind === "node") {
            const existsInFrame =
              res.state.nodes.some((n) => n.id === curSel.id) ||
              (res.removedNodes ?? []).some((n) => n.id === curSel.id);
            if (!existsInFrame) setSelection(null);
          } else if (curSel?.kind === "edge") {
            setSelection(null);
          }

          // 自动播放时 1 帧前瞻预取（Lookahead Prefetch），消除播放顿挫
          if (historyPlayingRef.current && sha !== "WORKING") {
            const chrono = [...commits].reverse();
            const curPos = chrono.findIndex((c) => c.sha === sha);
            const nextCommit = curPos >= 0 && curPos + 1 < chrono.length ? chrono[curPos + 1] : undefined;
            if (nextCommit) {
              const nextPrev =
                historyCompareModeRef.current === "range" && historyBaselineShaRef.current
                  ? historyBaselineShaRef.current
                  : sha;
              void bridge.getHistorySnapshot(nextCommit.sha, nextPrev).catch(() => {
                // 忽略后台预取失败
              });
            }
          }
        } else {
          setTimelineError(res.error);
        }
      } catch (e) {
        if (reqSeq !== snapshotReqSeqRef.current) return;
        setTimelineError(e instanceof Error ? e.message : String(e));
      } finally {
        if (reqSeq === snapshotReqSeqRef.current) {
          setTimelineLoading(false);
        }
      }
    },
    [bridge],
  );

  const handleEnterTimeline = useCallback(
    async (filterNode?: NodeId) => {
      if (!bridge.listHistory && !bridge.getHistoryAtlas) return;
      didInitialHistoryFitRef.current = false;
      setTimelineOpen(true);
      setHasNewCommits(false);
      setHistoryPlaying(false);
      setHistoryCompareMode("step");
      setHistoryBaselineSha(null);
      setHistoryFilterNodeId(filterNode ?? null);
      setHistoryCollapsedIds(new Set(collapsedIdsRef.current));
      setContextMenu(null);
      setDraftSeed(null);
      setTimelineError(null);
      setMode((prev) => (prev === "diff" || prev === "proposals" ? "overview" : prev));
      setSideTab((prev) => (prev === "proposals" ? "inspector" : prev));
      setTimelineLoading(true);
      try {
        if (bridge.getHistoryAtlas) {
          const atlas = await bridge.getHistoryAtlas(50, 0);
          setHistoryAtlas(atlas);
          const list: HistoryListResult = {
            commits: atlas.commits,
            ...(atlas.oldestPrevSha ? { oldestPrevSha: atlas.oldestPrevSha } : {}),
            ...(atlas.shallowBoundary ? { shallowBoundary: true } : {}),
            ...(atlas.headSha ? { headSha: atlas.headSha } : {}),
            ...(atlas.warning ? { warning: atlas.warning } : {}),
          };
          setHistoryList(list);
          const defaultTarget = filterNode
            ? atlas.commits.find((c) => c.touchedNodeIds.includes(filterNode)) ?? atlas.commits[0]
            : atlas.commits[0];
          const olderBaseline = atlas.commits[Math.min(5, atlas.commits.length - 1)]?.sha ?? null;
          setHistoryBaselineSha(olderBaseline);
          if (defaultTarget) {
            await loadHistorySnapshot(defaultTarget.sha, atlas.commits, atlas.oldestPrevSha);
            if (filterNode) setSelection({ kind: "node", id: filterNode });
          } else {
            setTimelineLoading(false);
          }
        } else if (bridge.listHistory) {
          const list = await bridge.listHistory(50);
          setHistoryAtlas(null);
          setHistoryList(list);
          const first = list.commits[0];
          if (first) {
            await loadHistorySnapshot(first.sha, list.commits, list.oldestPrevSha);
          } else {
            setTimelineLoading(false);
          }
        }
      } catch (e) {
        setTimelineError(e instanceof Error ? e.message : String(e));
        setTimelineLoading(false);
      }
    },
    [bridge, loadHistorySnapshot],
  );

  const handleLoadMoreHistory = useCallback(async () => {
    if (!bridge.getHistoryAtlas || historyLoadingMore) return;
    const curAtlas = historyAtlasRef.current;
    if (!curAtlas || !curAtlas.hasMore) return;
    setHistoryLoadingMore(true);
    try {
      const more = await bridge.getHistoryAtlas(50, curAtlas.commits.length);
      const seen = new Set(curAtlas.commits.map((c) => c.sha));
      const mergedCommits = [...curAtlas.commits, ...more.commits.filter((c) => !seen.has(c.sha))];
      const unionNodeMap = new Map(more.unionNodes.map((n) => [n.id, n]));
      // 最新窗口中的 canonicalParent 优先级更高
      for (const n of curAtlas.unionNodes) unionNodeMap.set(n.id, n);
      const unionEdgeMap = new Map(more.unionEdges.map((e) => [e.id, e]));
      for (const e of curAtlas.unionEdges) unionEdgeMap.set(e.id, e);
      const nextAtlas: HistoryAtlasResult = {
        ...curAtlas,
        commits: mergedCommits,
        unionNodes: [...unionNodeMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
        unionEdges: [...unionEdgeMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
        hasMore: more.hasMore,
        totalScanned: mergedCommits.length,
        ...(more.oldestPrevSha ? { oldestPrevSha: more.oldestPrevSha } : {}),
        ...(more.shallowBoundary ? { shallowBoundary: true } : {}),
      };
      setHistoryAtlas(nextAtlas);
      setHistoryList({
        commits: mergedCommits,
        ...(nextAtlas.oldestPrevSha ? { oldestPrevSha: nextAtlas.oldestPrevSha } : {}),
        ...(nextAtlas.shallowBoundary ? { shallowBoundary: true } : {}),
        ...(nextAtlas.headSha ? { headSha: nextAtlas.headSha } : {}),
      });
    } catch (e) {
      setTimelineError(e instanceof Error ? e.message : String(e));
    } finally {
      setHistoryLoadingMore(false);
    }
  }, [bridge, historyLoadingMore]);

  const handleExitTimeline = useCallback(() => {
    snapshotReqSeqRef.current += 1;
    didInitialHistoryFitRef.current = false;
    setTimelineOpen(false);
    setHistoryPlaying(false);
    setHistoryCompareMode("step");
    setHistoryBaselineSha(null);
    setHistoryFilterNodeId(null);
    setSelectedHistorySha(null);
    setTimelineSnapshot(null);
    setTimelineError(null);
    setHasNewCommits(false);
    setSelection(null);
    setFitTrigger((t) => t + 1);
    void refreshNow();
  }, [refreshNow]);

  const handleSelectHistorySha = useCallback(
    (sha: string) => {
      const list = historyListRef.current;
      if (!list) return;
      void loadHistorySnapshot(sha, list.commits, list.oldestPrevSha);
    },
    [loadHistorySnapshot],
  );

  // 自动播放演进电影定时器（支持 0.5x / 1x / 2x、关键帧与单模块过滤）
  useEffect(() => {
    if (!timelineOpen || !historyPlaying || timelineLoading) return;
    const list = historyListRef.current;
    if (!list || list.commits.length <= 1) {
      setHistoryPlaying(false);
      return;
    }
    const atlasMap = new Map((historyAtlasRef.current?.commits ?? []).map((c) => [c.sha, c]));
    const chrono = [...list.commits].reverse();
    const curIdx = selectedHistorySha ? chrono.findIndex((c) => c.sha === selectedHistorySha) : chrono.length - 1;
    let nextIdx = -1;
    for (let i = curIdx + 1; i < chrono.length; i++) {
      const c = chrono[i]!;
      const a = atlasMap.get(c.sha);
      const matchNode = !historyFilterNodeId || (a ? a.touchedNodeIds.includes(historyFilterNodeId) : true);
      const matchKey = !historyKeyFramesOnly || (a ? a.isMilestoneFrame : true);
      if (matchNode && matchKey) {
        nextIdx = i;
        break;
      }
    }
    if (nextIdx === -1) {
      setHistoryPlaying(false);
      return;
    }
    const delayMs = historyPlaybackSpeed === 2 ? 600 : historyPlaybackSpeed === 0.5 ? 1800 : 1100;
    const timer = setTimeout(() => {
      const target = chrono[nextIdx];
      if (target) void loadHistorySnapshot(target.sha, list.commits, list.oldestPrevSha);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    timelineOpen,
    historyPlaying,
    timelineLoading,
    selectedHistorySha,
    historyPlaybackSpeed,
    historyFilterNodeId,
    historyKeyFramesOnly,
    loadHistorySnapshot,
  ]);

  const handleTogglePlayHistory = useCallback(() => {
    setHistoryPlaying((prev) => {
      if (prev) return false;
      // 若当前停在最后一帧，点击播放自动从最早一帧开始演进回放
      const list = historyListRef.current;
      if (list && list.commits.length > 1) {
        const chrono = [...list.commits].reverse();
        const curIdx = selectedHistoryShaRef.current
          ? chrono.findIndex((c) => c.sha === selectedHistoryShaRef.current)
          : chrono.length - 1;
        if (curIdx >= chrono.length - 1) {
          const atlasMap = new Map((historyAtlasRef.current?.commits ?? []).map((c) => [c.sha, c]));
          const firstMatch =
            chrono.find((c) => {
              const a = atlasMap.get(c.sha);
              const matchNode = !historyFilterNodeId || (a ? a.touchedNodeIds.includes(historyFilterNodeId) : true);
              const matchKey = !historyKeyFramesOnly || (a ? a.isMilestoneFrame : true);
              return matchNode && matchKey;
            }) ?? chrono[0];
          if (firstMatch) void loadHistorySnapshot(firstMatch.sha, list.commits, list.oldestPrevSha);
        }
      }
      return true;
    });
  }, [historyFilterNodeId, historyKeyFramesOnly, loadHistorySnapshot]);

  const handleCompareModeChange = useCallback(
    (nextMode: "step" | "range") => {
      setHistoryCompareMode(nextMode);
      historyCompareModeRef.current = nextMode;
      const list = historyListRef.current;
      if (!list || list.commits.length === 0) return;
      const targetSha = selectedHistoryShaRef.current ?? list.commits[0]!.sha;
      if (nextMode === "range") {
        const base =
          historyBaselineShaRef.current && historyBaselineShaRef.current !== targetSha
            ? historyBaselineShaRef.current
            : list.commits[Math.min(5, list.commits.length - 1)]?.sha ?? list.commits[list.commits.length - 1]!.sha;
        setHistoryBaselineSha(base);
        historyBaselineShaRef.current = base;
        void loadHistorySnapshot(targetSha, list.commits, list.oldestPrevSha, base);
      } else {
        void loadHistorySnapshot(targetSha, list.commits, list.oldestPrevSha);
      }
    },
    [loadHistorySnapshot],
  );

  const handleSelectBaselineSha = useCallback(
    (nextBase: string | null) => {
      setHistoryBaselineSha(nextBase);
      historyBaselineShaRef.current = nextBase;
      if (nextBase && historyCompareModeRef.current !== "range") {
        setHistoryCompareMode("range");
        historyCompareModeRef.current = "range";
      }
      const list = historyListRef.current;
      const targetSha = selectedHistoryShaRef.current;
      if (list && targetSha) {
        void loadHistorySnapshot(targetSha, list.commits, list.oldestPrevSha, nextBase);
      }
    },
    [loadHistorySnapshot],
  );

  const handleCopyChangelog = useCallback(() => {
    const snap = timelineSnapshot;
    if (!snap?.ok || !snap.diff) {
      setVerifyNotice("当前帧暂无可导出的差异数据。");
      return;
    }
    const md = formatCanvasChangelogMarkdown(snap.diff, {
      ...(snap.prevSha ? { fromLabel: snap.prevSha.slice(0, 7) } : {}),
      toLabel: snap.commit.shortSha,
      subject: snap.commit.subject,
      ...(snap.commitBody ? { commitBody: snap.commitBody } : {}),
      ...(snap.touchedAdrs ? { touchedAdrs: snap.touchedAdrs } : {}),
    });
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(md)
        .then(() => setVerifyNotice("已复制架构变更日志（Markdown）到剪贴板。"))
        .catch(() => setVerifyNotice("剪贴板写入受限，请改用 AI 工具 cartex_history(action: 'diff') 导出。"));
    } else {
      setVerifyNotice("当前环境不支持剪贴板写入，可调用 cartex_history(action: 'diff') 获取 Markdown。");
    }
  }, [timelineSnapshot]);

  const handleAskAiAnalyzeHistory = useCallback(() => {
    const snap = timelineSnapshot;
    if (!snap?.ok) return;
    const prompt =
      snap.prevSha && snap.prevSha !== snap.commit.sha
        ? `请调用 cartex_history(action: "diff", fromSha: "${snap.prevSha.slice(0, 12)}", toSha: "${snap.commit.sha === "WORKING" ? "WORKING" : snap.commit.sha.slice(0, 12)}", includeContractDiff: true) 分析这段架构演进的设计动机与潜在风险。`
        : `请调用 cartex_history(action: "snapshot", sha: "${snap.commit.sha === "WORKING" ? "WORKING" : snap.commit.sha.slice(0, 12)}") 分析该历史快照的架构结构。`;
    void bridge.sendMessage(prompt, "current").catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
  }, [bridge, timelineSnapshot]);

  const handleSaveSharedLayout = useCallback(async () => {
    if (isReadOnlyRef.current || !state) return;
    try {
      const res = await bridge.saveLayout(latestLayoutRef.current, "shared");
      versionRef.current = res.version;
      latestLayoutRef.current = cloneLayout(res.layout);
      setState((prev) =>
        prev ? { ...prev, layout: res.layout, hasPersonalLayoutOverride: res.hasPersonalLayoutOverride } : prev,
      );
      setActionError(null);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  }, [bridge, state]);

  const handleResetPersonalLayout = useCallback(async () => {
    if (isReadOnlyRef.current || !state) return;
    try {
      const res = await bridge.saveLayout({}, "shared", true);
      versionRef.current = res.version;
      latestLayoutRef.current = cloneLayout(res.layout);
      const nextCollapsed = readCollapsedFromLayout(res.layout);
      collapsedIdsRef.current = nextCollapsed;
      setCollapsedIds(nextCollapsed);
      setState((prev) =>
        prev ? { ...prev, layout: res.layout, hasPersonalLayoutOverride: res.hasPersonalLayoutOverride } : prev,
      );
      setFitTrigger((t) => t + 1);
      setActionError(null);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  }, [bridge, state]);

  const handleRefreshReality = useCallback(async () => {
    if (!bridge.refreshReality || refreshingReality) return;
    setRefreshingReality(true);
    try {
      await bridge.refreshReality();
      setActionError(null);
      await refreshNow();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshingReality(false);
    }
  }, [bridge, refreshingReality, refreshNow]);

  const handleVerify = useCallback(
    async (nodeId?: NodeId) => {
      if (!bridge.verify || verifyingTarget !== null || isReadOnlyRef.current) return;
      const targetKey = nodeId ?? "__all__";
      setVerifyingTarget(targetKey);
      setVerifyNotice(null);
      try {
        const res = await bridge.verify(nodeId);
        setActionError(null);
        await refreshNow();
        if (nodeId) {
          const outcome = res.outcomes[0];
          if (!outcome) {
            setVerifyNotice(`${nodeId} 未配置 verify_cmd，未运行探针。`);
          } else if (outcome.blockedReasons.length > 0) {
            setVerifyNotice(`${nodeId} 验真未通过（${outcome.nextMaturity}）：${outcome.blockedReasons[0]}`);
          } else {
            setVerifyNotice(`${nodeId} 探针验真通过（${outcome.nextMaturity}）。`);
          }
        } else {
          const verified = res.outcomes.filter((o) => o.nextMaturity === "verified").length;
          const blocked = res.outcomes.filter((o) => o.blockedReasons.length > 0);
          setVerifyNotice(
            blocked.length === 0
              ? `全仓探针验真通过：${verified}/${res.outcomes.length} 个模块 verified（违规 ${res.reconcile.counts.violation}）。`
              : `全仓验真完成：${verified}/${res.outcomes.length} 个 verified，${blocked.length} 个阻断（如 ${blocked[0]!.node}：${blocked[0]!.blockedReasons[0]}）。`,
          );
        }
      } catch (e) {
        setActionError(e instanceof Error ? e.message : String(e));
      } finally {
        setVerifyingTarget(null);
      }
    },
    [bridge, verifyingTarget, refreshNow],
  );

  const persistLayout = useCallback(
    async (nextLayout: LayoutData) => {
      if (isReadOnlyRef.current) return;
      latestLayoutRef.current = cloneLayout(nextLayout);
      setState((prev) => (prev ? { ...prev, layout: nextLayout } : prev));
      try {
        const res = await bridge.saveLayout(nextLayout, "personal");
        versionRef.current = res.version;
        setState((prev) => (prev ? { ...prev, hasPersonalLayoutOverride: res.hasPersonalLayoutOverride } : prev));
        setActionError(null);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : String(e));
      }
    },
    [bridge],
  );

  const pushLayoutUndoSnapshot = useCallback(() => {
    const snap = cloneLayout(latestLayoutRef.current);
    setLayoutHistory((prev) => ({
      past: [...prev.past.slice(-(MAX_LAYOUT_HISTORY - 1)), snap],
      future: [],
    }));
  }, []);

  const handleUndoLayout = useCallback(async () => {
    const hist = layoutHistoryRef.current;
    if (hist.past.length === 0 || !stateRef.current) return;
    const targetLayout = hist.past[hist.past.length - 1]!;
    const currentSnap = cloneLayout(latestLayoutRef.current);
    setLayoutHistory({
      past: hist.past.slice(0, -1),
      future: [currentSnap, ...hist.future].slice(0, MAX_LAYOUT_HISTORY),
    });
    const nextCollapsed = readCollapsedFromLayout(targetLayout);
    collapsedIdsRef.current = nextCollapsed;
    setCollapsedIds(nextCollapsed);
    await persistLayout(cloneLayout(targetLayout));
  }, [persistLayout]);

  const handleRedoLayout = useCallback(async () => {
    const hist = layoutHistoryRef.current;
    if (hist.future.length === 0 || !stateRef.current) return;
    const targetLayout = hist.future[0]!;
    const currentSnap = cloneLayout(latestLayoutRef.current);
    setLayoutHistory({
      past: [...hist.past, currentSnap].slice(-MAX_LAYOUT_HISTORY),
      future: hist.future.slice(1),
    });
    const nextCollapsed = readCollapsedFromLayout(targetLayout);
    collapsedIdsRef.current = nextCollapsed;
    setCollapsedIds(nextCollapsed);
    await persistLayout(cloneLayout(targetLayout));
  }, [persistLayout]);

  // 单一全局键盘协调：Esc（严格优先级，单次只关最顶层一层）、/ 快搜、Cmd/Ctrl+Z 撤销与重做
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        if (orcaConfigModalOpen) {
          ev.preventDefault();
          setOrcaConfigModalOpen(false);
          return;
        }
        if (searchOpen) {
          ev.preventDefault();
          setSearchOpen(false);
          return;
        }
        if (legendOpen) {
          ev.preventDefault();
          setLegendOpen(false);
          return;
        }
        if (contextMenu) {
          ev.preventDefault();
          setContextMenu(null);
          return;
        }
        if (workspaceMenuOpen) {
          ev.preventDefault();
          setWorkspaceMenuOpen(false);
          return;
        }
        if (upgradeMenuOpen) {
          ev.preventDefault();
          setUpgradeMenuOpen(false);
          return;
        }
        if (moreMenuOpen) {
          ev.preventDefault();
          setMoreMenuOpen(false);
          return;
        }
        if (selectionPopoverOpen) {
          ev.preventDefault();
          setSelectionDismissSeq((s) => s + 1);
          return;
        }
        if (!isPinned && panelSnap !== "closed") {
          ev.preventDefault();
          setPanelSnap("closed");
          return;
        }
        if (timelineOpenRef.current) {
          ev.preventDefault();
          handleExitTimeline();
        }
        return;
      }

      if (isEditableTarget(ev.target)) return;

      // 历史回放模式下的 Space 播放/暂停（避开聚焦在按钮/标签等交互控件上的原生 Space 触发）
      if (
        timelineOpenRef.current &&
        (ev.key === " " || ev.code === "Space") &&
        !ev.metaKey &&
        !ev.ctrlKey &&
        !ev.altKey &&
        !(ev.target instanceof Element && ev.target.closest("button, a, select, input, textarea, [role='button'], [role='tab']"))
      ) {
        ev.preventDefault();
        handleTogglePlayHistory();
        return;
      }

      // 历史回放模式下的左右方向键步进（尊重关键帧、单模块过滤与 WORKING 端点）
      if (timelineOpenRef.current && (ev.key === "ArrowLeft" || ev.key === "ArrowRight") && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const list = historyListRef.current;
        if (list && list.commits.length > 0) {
          const atlas = historyAtlasRef.current;
          const atlasMap = new Map((atlas?.commits ?? []).map((c) => [c.sha, c]));
          const includeWorking = Boolean(atlas?.hasWorkingChanges) || historyCompareModeRef.current === "range";
          const frames: { sha: string; matches: boolean }[] = [...list.commits].reverse().map((c) => {
            const a = atlasMap.get(c.sha);
            const matchNode = !historyFilterNodeId || (a ? a.touchedNodeIds.includes(historyFilterNodeId) : true);
            const matchKey = !historyKeyFramesOnly || (a ? a.isMilestoneFrame : true);
            return { sha: c.sha, matches: matchNode && matchKey };
          });
          if (includeWorking) frames.push({ sha: "WORKING", matches: true });
          const curSha = selectedHistoryShaRef.current;
          const idx = curSha ? frames.findIndex((f) => f.sha === curSha) : frames.length - 1;
          const safeIdx = idx >= 0 ? idx : frames.length - 1;
          const step = ev.key === "ArrowLeft" ? -1 : 1;
          let targetIdx = -1;
          for (let i = safeIdx + step; i >= 0 && i < frames.length; i += step) {
            if (frames[i]!.matches) {
              targetIdx = i;
              break;
            }
          }
          const target = targetIdx >= 0 ? frames[targetIdx] : undefined;
          if (target) {
            ev.preventDefault();
            void loadHistorySnapshot(target.sha, list.commits, list.oldestPrevSha);
          }
        }
        return;
      }

      // `/` 打开节点快搜（排除组合键与输入法合成）
      if (ev.key === "/" && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.isComposing) {
        ev.preventDefault();
        setContextMenu(null);
        setSearchOpen(true);
        return;
      }

      // 布局撤销 / 重做（只读态严禁触发，排除 altKey）
      if (!isReadOnlyRef.current && (ev.metaKey || ev.ctrlKey) && !ev.altKey) {
        const lower = ev.key.toLowerCase();
        if (lower === "z" && !ev.shiftKey) {
          if (layoutHistoryRef.current.past.length > 0) {
            ev.preventDefault();
            void handleUndoLayout();
          }
          return;
        }
        if ((lower === "z" && ev.shiftKey) || (ev.ctrlKey && !ev.metaKey && lower === "y")) {
          if (layoutHistoryRef.current.future.length > 0) {
            ev.preventDefault();
            void handleRedoLayout();
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    orcaConfigModalOpen,
    searchOpen,
    legendOpen,
    contextMenu,
    workspaceMenuOpen,
    upgradeMenuOpen,
    moreMenuOpen,
    selectionPopoverOpen,
    isPinned,
    panelSnap,
    handleUndoLayout,
    handleRedoLayout,
    loadHistorySnapshot,
    handleExitTimeline,
    handleTogglePlayHistory,
    historyFilterNodeId,
    historyKeyFramesOnly,
  ]);

  const handleAutoLayout = useCallback(async () => {
    if (isReadOnlyRef.current || !state) return;
    try {
      const hidden = hiddenDeprecatedIdsRef.current;
      const layoutNodes = hidden.size > 0 ? state.nodes.filter((n) => !hidden.has(n.id)) : state.nodes;
      const res = await computeElkLayout(layoutNodes, state.edges, latestLayoutRef.current, collapsedIds, true, {
        direction: effectiveDirection,
      });
      setLayoutResult(res);
      const bucket = layoutBucketKey(effectiveDirection);
      const rawExisting = latestLayoutRef.current[bucket];
      const existingNodes =
        rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
          ? ({ ...(rawExisting as Record<string, unknown>) } as Record<string, unknown>)
          : {};
      for (const [id, box] of Object.entries(res.positions)) {
        existingNodes[id] = { x: box.x, y: box.y };
      }
      const nextLayout = { ...latestLayoutRef.current, [bucket]: existingNodes, collapsed: [...collapsedIds].sort() };
      setFitTrigger((t) => t + 1);
      if (JSON.stringify(nextLayout) !== JSON.stringify(latestLayoutRef.current)) {
        pushLayoutUndoSnapshot();
        await persistLayout(nextLayout);
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  }, [state, collapsedIds, effectiveDirection, pushLayoutUndoSnapshot, persistLayout]);

  const handleToggleCollapse = useCallback(
    (id: NodeId) => {
      if (timelineOpenRef.current) {
        // 历史只读模式：折叠/展开仅在内存中生效，绝不落盘或写 layoutHistory
        setHistoryCollapsedIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
        return;
      }
      const next = new Set(collapsedIdsRef.current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      const curState = stateRef.current;
      if (!curState) {
        collapsedIdsRef.current = next;
        setCollapsedIds(next);
        return;
      }
      const prevSnap = cloneLayout(latestLayoutRef.current);
      const hidden = hiddenDeprecatedIdsRef.current;
      const layoutNodes = hidden.size > 0 ? curState.nodes.filter((n) => !hidden.has(n.id)) : curState.nodes;
      void computeElkLayout(layoutNodes, curState.edges, prevSnap, next, true, {
        direction: effectiveDirection,
      })
        .then((res) => {
          const bucket = layoutBucketKey(effectiveDirection);
          const rawExisting = prevSnap[bucket];
          const existingNodes: Record<string, unknown> =
            rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
              ? { ...(rawExisting as Record<string, unknown>) }
              : {};
          for (const [nid, box] of Object.entries(res.positions)) {
            existingNodes[nid] = { x: box.x, y: box.y };
          }
          const nextLayout = { ...prevSnap, [bucket]: existingNodes, collapsed: [...next].sort() };
          collapsedIdsRef.current = next;
          setCollapsedIds(next);
          setLayoutResult(res);
          if (!isReadOnlyRef.current && JSON.stringify(nextLayout) !== JSON.stringify(prevSnap)) {
            setLayoutHistory((prev) => ({
              past: [...prev.past, prevSnap].slice(-MAX_LAYOUT_HISTORY),
              future: [],
            }));
            void persistLayout(nextLayout);
          }
        })
        .catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
    },
    [effectiveDirection, persistLayout],
  );

  const handleNodePositionCommit = useCallback(
    async (id: NodeId, pos: { x: number; y: number }) => {
      if (isReadOnlyRef.current || !stateRef.current) return;
      const bucket = layoutBucketKey(effectiveDirection);
      const rawExisting = latestLayoutRef.current[bucket];
      const existingNodes =
        rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
          ? (rawExisting as Record<string, unknown>)
          : {};
      const prevEntry = existingNodes[id] as { x?: unknown; y?: unknown } | undefined;
      if (prevEntry && prevEntry.x === pos.x && prevEntry.y === pos.y) {
        return;
      }
      if (!prevEntry) {
        const currentBox = layoutResultRef.current?.positions[id];
        if (currentBox && Math.round(currentBox.x) === pos.x && Math.round(currentBox.y) === pos.y) {
          return;
        }
      }
      pushLayoutUndoSnapshot();
      const nextLayout = {
        ...latestLayoutRef.current,
        [bucket]: { ...existingNodes, [id]: pos },
        collapsed: [...collapsedIds].sort(),
      };
      await persistLayout(nextLayout);
    },
    [collapsedIds, effectiveDirection, pushLayoutUndoSnapshot, persistLayout],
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
      if (!activeState) return;
      const toExpand: NodeId[] = [];
      for (const nid of nodeIds) {
        toExpand.push(...collectAncestors(activeState, nid));
      }
      if (toExpand.length > 0) {
        if (timelineOpenRef.current) {
          setHistoryCollapsedIds((prev) => {
            const next = new Set(prev);
            for (const a of toExpand) next.delete(a);
            return next;
          });
          return;
        }
        const next = new Set(collapsedIdsRef.current);
        let changed = false;
        for (const a of toExpand) {
          if (next.delete(a)) changed = true;
        }
        if (changed) {
          collapsedIdsRef.current = next;
          latestLayoutRef.current = { ...latestLayoutRef.current, collapsed: [...next].sort() };
          setCollapsedIds(next);
        }
      }
    },
    [activeState],
  );

  const view = useMemo(() => {
    if (!activeState || !effectiveLayoutResult) return null;
    return transformCanvasView(activeState, effectiveLayoutResult, {
      mode,
      selectedNodeId,
      selectedEdgeId,
      axisFilter,
      collapsedIds: activeCollapsedIds,
      ...(activeHistoryDiff ? { historyDiff: activeHistoryDiff } : {}),
      ...(projectedHistoryFrame
        ? {
            renderNodes: projectedHistoryFrame.nodes,
            ghostNodeIds: projectedHistoryFrame.ghostNodeIds,
            collapsedRemovedCounts: projectedHistoryFrame.collapsedRemovedCounts,
          }
        : {}),
    });
  }, [
    activeState,
    effectiveLayoutResult,
    mode,
    selectedNodeId,
    selectedEdgeId,
    axisFilter,
    activeCollapsedIds,
    activeHistoryDiff,
    projectedHistoryFrame,
  ]);

  const selectedNode = useMemo(() => {
    if (!activeState || !selectedNodeId) return null;
    const live = activeState.nodes.find((n) => n.id === selectedNodeId);
    if (live) return live;
    if (isHistoryMode && timelineSnapshot?.ok && timelineSnapshot.removedNodes) {
      return timelineSnapshot.removedNodes.find((n) => n.id === selectedNodeId) ?? null;
    }
    return null;
  }, [activeState, selectedNodeId, isHistoryMode, timelineSnapshot]);

  const isSelectedNodeGhost = Boolean(
    selectedNode && projectedHistoryFrame?.ghostNodeIds.has(selectedNode.id),
  );

  const selectedEdge = useMemo(
    () => (view && selectedEdgeId ? view.edges.find((e) => e.id === selectedEdgeId) ?? null : null),
    [view, selectedEdgeId],
  );

  const openNoteFor = useCallback(
    (target: NoteTarget, quote?: string, keepEdgeId?: string) => {
      if (isReadOnlyRef.current) return;
      setContextMenu(null);
      if (keepEdgeId) {
        setSelection({ kind: "edge", id: keepEdgeId });
      } else {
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
        if (!activeState || !activeState.nodes.some((n) => n.id === target.node)) {
          setActionError(`找不到目标节点 ${target.node}，可能已被删除或尚未加载。`);
          return;
        }
        setActionError(null);
        if (isolatedDeprecatedIds.has(target.node)) {
          setShowIsolatedDeprecated(true);
        }
        expandAncestorsFor([target.node]);
        setSelection({ kind: "node", id: target.node });
        setFocusNodeId(target.node);
        setFocusSeq((s) => s + 1);
        setSideTab("inspector");
        setPanelSnap((prev) => (prev === "closed" || prev === "peek" ? "open" : prev));
        return;
      }
      if (target.edge) {
        if (!activeState || !activeState.edges.some((e) => e.id === target.edge)) {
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
    [expandAncestorsFor, activeState, isolatedDeprecatedIds],
  );

  const handleSearchSelectNode = useCallback(
    (id: NodeId) => {
      setContextMenu(null);
      setDraftSeed(null);
      if (isolatedDeprecatedIds.has(id)) {
        setShowIsolatedDeprecated(true);
      }
      expandAncestorsFor([id]);
      setSelection({ kind: "node", id });
      setFocusNodeId(id);
      setFocusSeq((s) => s + 1);
      setSideTab("inspector");
      setPanelSnap((prev) => (prev === "closed" ? (portraitRef.current ? "peek" : "open") : prev));
    },
    [expandAncestorsFor, isolatedDeprecatedIds],
  );

  const fallbackNoteTarget: NoteTarget = useMemo(() => {
    if (selectedNode) return { node: selectedNode.id };
    if (selectedEdge) {
      if (selectedEdge.underlyingEdges.length > 0) return { edge: selectedEdge.underlyingEdges[0]!.id };
      if (selectedEdge.diff?.consumer) return { node: selectedEdge.diff.consumer };
    }
    return { system: true };
  }, [selectedNode, selectedEdge]);

  const overlayFilterActive = !isHistoryMode && (selectedWorktrees.size > 0 || conflictFilterActive);

  const nodeOverlayMap = useMemo(() => {
    const map = new Map<NodeId, NodeOverlayMeta>();
    if (isHistoryMode || !mergedOverlay || mergedOverlay.worktrees.length < 2 || !effectiveLayoutResult) {
      return map;
    }
    const repOf = (id: NodeId): NodeId => effectiveLayoutResult.representativeOf[id] ?? id;
    const ensure = (id: NodeId): NodeOverlayMeta => {
      let existing = map.get(id);
      if (!existing) {
        existing = { worktrees: [], conflictCount: 0, matchesFilter: false };
        map.set(id, existing);
      }
      return existing;
    };

    mergedOverlay.worktrees.forEach((wt, idx) => {
      const color = worktreeColorMap.get(wt.repoRoot) ?? getWorktreeColor(idx);
      const badge: NodeWorktreeBadge = {
        repoRoot: wt.repoRoot,
        name: wt.name,
        ...(wt.branch !== undefined ? { branch: wt.branch } : {}),
        color,
        ...(wt.agentState !== undefined ? { agentState: wt.agentState } : {}),
        ...(wt.agentName !== undefined ? { agentName: wt.agentName } : {}),
        dirtyCount: wt.dirtyCount,
        aheadCount: wt.aheadCount,
      };
      const seenReps = new Set<NodeId>();
      for (const nid of wt.touchedNodes) {
        const rep = repOf(nid);
        if (seenReps.has(rep)) continue;
        seenReps.add(rep);
        ensure(rep).worktrees.push(badge);
      }
    });

    const summaryLines = new Map<NodeId, string[]>();
    for (const c of mergedOverlay.conflicts) {
      const rep = repOf(c.nodeId);
      const meta = ensure(rep);
      meta.conflictCount += 1;
      if (c.severity === "error" || !meta.conflictSeverity) {
        meta.conflictSeverity = c.severity;
      }
      const lines = summaryLines.get(rep) ?? [];
      lines.push(c.message);
      summaryLines.set(rep, lines);
    }
    for (const [rep, lines] of summaryLines.entries()) {
      const meta = map.get(rep);
      if (meta) meta.conflictSummary = lines.join("；");
    }

    for (const meta of map.values()) {
      const hasSelectedWt =
        selectedWorktrees.size === 0 || meta.worktrees.some((w) => selectedWorktrees.has(w.repoRoot));
      const hasConflict = !conflictFilterActive || meta.conflictCount > 0;
      meta.matchesFilter = hasSelectedWt && hasConflict;
    }

    return map;
  }, [isHistoryMode, mergedOverlay, effectiveLayoutResult, worktreeColorMap, selectedWorktrees, conflictFilterActive]);

  const handleSwitchWorkspace = useCallback(
    (repoRoot: string, alsoFocusInOrca = false) => {
      if (!bridge.switchWorkspace) return;
      void bridge
        .switchWorkspace(repoRoot)
        .then((res) => {
          if (res.changed) applyIncomingState(res.state);
          if (alsoFocusInOrca && bridge.focusWorkspace) {
            void bridge.focusWorkspace(repoRoot).catch(() => {
              // 忽略宿主焦点切换失败
            });
          }
          if (bridge.getWorktreeOverlay) {
            void fetchOverlay(false);
          }
        })
        .catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
    },
    [bridge, applyIncomingState, fetchOverlay],
  );

  const displayError = actionError ?? pollError;

  if (!activeState || !view) {
    if (orcaSetupError || orcaConfigModalOpen) {
      const effectiveMode =
        orcaSetupError?.code === "local_cli_missing" && !orcaConfigModalOpen
          ? "local_cli_missing"
          : "remote_hub";
      return (
        <div ref={rootRef} className="cx-loading">
          <OrcaRemoteHubModal
            key={`inline:${effectiveMode}:${orcaSetupError?.hostId ?? orcaContext?.hostId ?? "local"}:${orcaContext?.hubUrl ?? ""}`}
            inline
            mode={effectiveMode}
            hostId={orcaSetupError?.hostId ?? orcaContext?.hostId ?? null}
            initialHubUrl={orcaContext?.hubUrl ?? ""}
            errorMessage={orcaSetupError?.message ?? displayError}
            {...(bridge.testRemoteHub ? { onTest: (input) => bridge.testRemoteHub!(input) } : {})}
            {...(bridge.configureRemoteHub ? { onSave: (input) => bridge.configureRemoteHub!(input) } : {})}
            onRetry={() => {
              setOrcaSetupError(null);
              setOrcaConfigModalOpen(false);
              setPollError(null);
              void refreshNow();
            }}
            onNotice={setVerifyNotice}
          />
        </div>
      );
    }
    return (
      <div ref={rootRef} className="cx-loading">
        <div>正在连接 Cartex Server…</div>
        {displayError ? <div className="cx-error">{displayError}</div> : null}
        {displayError ? (
          <div className="cx-actions" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="cx-btn cx-btn-primary"
              onClick={() => {
                setPollError(null);
                setActionError(null);
                void refreshNow();
              }}
            >
              ↻ 重试连接
            </button>
            {bridge.mode === "orca" && bridge.configureRemoteHub ? (
              <button
                type="button"
                className="cx-btn"
                onClick={() => setOrcaConfigModalOpen(true)}
              >
                ⚙ 修改远程 Hub 配置
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const activeProposals = activeState.proposals.filter((p) => p.status === "pending" || p.status === "applied").length;
  const openNotes = activeState.notes.filter((n) => n.status === "open" || n.status === "addressed").length;
  const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
  const panelOpen = panelSnap === "open" || panelSnap === "full";
  const bottomOverlayOpen = isPortrait && panelOpen && !isPinned;
  const bottomBarVisible = !(isPortrait && panelOpen);
  const availableWorkspaces = activeState.availableWorkspaces ?? [];
  const canSwitchWorkspace = Boolean(
    !isHistoryMode && bridge.switchWorkspace && (availableWorkspaces.length >= 1 || activeState.workspacePinned),
  );
  const currentWorkspaceOption = availableWorkspaces.find((w) => w.repoRoot === activeState.repoRoot);
  const currentWorkspaceName =
    currentWorkspaceOption?.name ??
    (activeState.repoRoot ? activeState.repoRoot.split(/[\\/]/).filter(Boolean).pop() : undefined) ??
    activeState.system.name ??
    "Cartex";
  const currentWorkspaceCapsule = formatWorkspaceCapsuleLabel(currentWorkspaceOption, currentWorkspaceName);
  const cartexVersion = activeState.cartexVersion ?? updateInfo?.currentVersion;

  const handleRefreshWorkspaces = () => {
    if (!bridge.refreshWorkspaces || refreshingWorkspaces) return;
    setRefreshingWorkspaces(true);
    void bridge
      .refreshWorkspaces()
      .then((res) => {
        if (res.changed) applyIncomingState(res.state);
      })
      .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
      .finally(() => setRefreshingWorkspaces(false));
  };

  const handleCheckUpdateNow = () => {
    if (!bridge.checkUpdate || checkingUpdate) return;
    setCheckingUpdate(true);
    setUpgradeError(null);
    void bridge
      .checkUpdate(true)
      .then((info) => {
        setUpdateInfo(info);
      })
      .catch((e) => setUpgradeError(e instanceof Error ? e.message : String(e)))
      .finally(() => setCheckingUpdate(false));
  };

  const handleStartUpgrade = () => {
    if (!bridge.upgrade || upgrading || reconnectingMessage) return;
    const targetVer = updateInfo?.latestVersion ?? undefined;
    setUpgrading(true);
    setUpgradeError(null);
    setUpgradeNotice(null);
    void bridge
      .upgrade(targetVer)
      .then((res) => {
        if (!res.ok) {
          setUpgradeError(res.message || res.error || "升级失败");
          return;
        }
        if (res.willRestart && res.targetVersion) {
          const desired = res.targetVersion;
          setReconnectingMessage(`正在重启切换到 v${desired}…`);
          const startedAt = Date.now();
          let probing = false;
          if (reconnectTimerRef.current) clearInterval(reconnectTimerRef.current);
          reconnectTimerRef.current = setInterval(() => {
            if (Date.now() - startedAt > 30_000) {
              if (reconnectTimerRef.current) {
                clearInterval(reconnectTimerRef.current);
                reconnectTimerRef.current = null;
              }
              setReconnectingMessage(null);
              setUpgradeError("等待服务重启超时（30s），请手动刷新页面或检查服务端状态。");
              return;
            }
            if (probing) return;
            probing = true;
            void bridge
              .getState()
              .then((st) => {
                if (st.changed && st.state.cartexVersion === desired) {
                  if (reconnectTimerRef.current) {
                    clearInterval(reconnectTimerRef.current);
                    reconnectTimerRef.current = null;
                  }
                  if (typeof window !== "undefined") {
                    window.location.reload();
                  }
                }
              })
              .catch((pollErr: unknown) => {
                const status =
                  pollErr && typeof pollErr === "object" && "status" in pollErr
                    ? (pollErr as { status?: number }).status
                    : undefined;
                const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
                if (status === 403 || /\b403\b|Invalid X-Cartex-Token|Forbidden/i.test(msg)) {
                  if (reconnectTimerRef.current) {
                    clearInterval(reconnectTimerRef.current);
                    reconnectTimerRef.current = null;
                  }
                  setReconnectingMessage(null);
                  setUpgradeError("会话令牌已变更，请使用新链接打开。");
                }
              })
              .finally(() => {
                probing = false;
              });
          }, 1500);
        } else {
          setUpgradeNotice(res.message);
        }
      })
      .catch((e) => {
        setUpgradeError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setUpgrading(false));
  };

  const handleCopyUpgradeCommand = (cmd: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(cmd)
        .then(() => setVerifyNotice(`已复制升级命令：${cmd}`))
        .catch(() => setVerifyNotice(`请复制运行：${cmd}`));
    } else {
      setVerifyNotice(`请复制运行：${cmd}`);
    }
  };
  const activeModules = activeState.nodes.filter(
    (n): n is Extract<(typeof activeState.nodes)[number], { kind: "module" }> =>
      n.kind === "module" && n.maturity !== "deprecated",
  );
  const verifiedModuleCount = activeModules.filter((n) => n.maturity === "verified").length;
  const violationCount = activeState.reconcile?.counts.violation ?? 0;
  const showSelectedBottomBar = !panelOpen && (selectedNode !== null || selectedEdge !== null);

  const togglePin = () => {
    const key = isPortrait ? "portrait" : "landscape";
    setPinnedByMode((prev) => {
      const nextVal = !prev[key];
      if (nextVal && (panelSnap === "closed" || panelSnap === "peek")) {
        setPanelSnap("open");
      }
      return { ...prev, [key]: nextVal };
    });
    setRecenterSeq((s) => s + 1);
  };

  const handleModeChange = (nextMode: CanvasMode) => {
    if (isHistoryMode && (nextMode === "diff" || nextMode === "proposals")) return;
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

  const toMenuCoords = (pos: { x: number; y: number }) => {
    const rootRect = rootRef.current?.getBoundingClientRect();
    const relX = pos.x - (rootRect?.left ?? 0);
    const relY = pos.y - (rootRect?.top ?? 0);
    return { x: Math.max(8, relX), y: Math.max(8, relY) };
  };

  const handlePaneContextMenu = (pos: { x: number; y: number }) => {
    const coords = toMenuCoords(pos);
    setContextMenu({ kind: "pane", ...coords });
  };

  const handleNodeContextMenu = (nodeId: NodeId, pos: { x: number; y: number }) => {
    const coords = toMenuCoords(pos);
    setContextMenu({ kind: "node", nodeId, ...coords });
  };

  const handleEdgeContextMenu = (edgeId: string, pos: { x: number; y: number }) => {
    const coords = toMenuCoords(pos);
    setContextMenu({ kind: "edge", edgeId, ...coords });
  };

  const unreviewedInferredCount = activeState.nodes.filter((n) => n.origin === "inferred" && !n.reviewed).length;

  // 三模式顶部语境横幅内容 + overview 冷启动轻量引导条
  const modeBanner = (() => {
    if (mode === "overview") {
      if (!isHistoryMode && !activeState.uninitialized && unreviewedInferredCount > 0 && !coldStartBannerDismissed) {
        return (
          <div className="cx-mode-banner cx-mode-banner-overview" role="status">
            <strong>冷启动草稿</strong>
            <span>
              尚有 {unreviewedInferredCount} 个待审阅节点 · 点击节点核对领地（paths）与依赖，确认后可逐个锁定核心边界。
            </span>
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              aria-label="收起冷启动引导条"
              title="收起引导条"
              onClick={() => setColdStartBannerDismissed(true)}
            >
              ×
            </button>
          </div>
        );
      }
      return null;
    }
    if (mode === "diff") {
      if (!activeState.reconcile) {
        return (
          <div className="cx-mode-banner cx-mode-banner-diff" role="status">
            <strong>对账（意图 ⇄ 现实）</strong>
            <span>
              尚未扫描代码现实图，请运行 <code>cartex scan</code> 或调用 <code>cartex_verify</code> 生成对账结果。
            </span>
            {bridge.refreshReality ? (
              <button
                type="button"
                className="cx-btn cx-btn-sm cx-btn-primary"
                disabled={refreshingReality}
                onClick={() => void handleRefreshReality()}
              >
                {refreshingReality ? "扫描中…" : "🔄 立即扫描"}
              </button>
            ) : null}
          </div>
        );
      }
      const unrealized = activeState.reconcile.diffs.filter((d) => d.kind === "unrealized-dependency").length;
      const { observable, unobservable } = activeState.reconcile.observability;
      const realized = Math.max(0, observable - unrealized);
      const ownedPct = Math.round(activeState.reconcile.coverage.ownedRatio * 100);
      return (
        <div className="cx-mode-banner cx-mode-banner-diff" role="status">
          <strong>对账（意图 ⇄ 现实）</strong>
          <span>
            代码实证 {realized}/{observable}
            {unobservable > 0 ? ` · 无法观测 ${unobservable}` : ""}
            {` · 违规 ${activeState.reconcile.counts.violation}`}
            {` · 认领覆盖 ${ownedPct}%`}
            {activeState.realityUpdatedAt ? ` · 扫描于 ${formatShortTime(activeState.realityUpdatedAt)}` : ""}
          </span>
          {activeState.realityStale && bridge.refreshReality ? (
            <button
              type="button"
              className="cx-btn cx-btn-sm cx-btn-primary"
              disabled={refreshingReality}
              title="检测到工作区源码已变更，点击按需重新扫描代码现实图"
              onClick={() => void handleRefreshReality()}
            >
              {refreshingReality ? "扫描中…" : "代码已变更 · 🔄 重新扫描"}
            </button>
          ) : null}
          <span className="cx-mode-legend">
            <span>━━ 代码已实证</span>
            <span>╌╌ 无法观测/未落地</span>
            <span>🔴 现实多出/违规</span>
          </span>
        </div>
      );
    }
    if (mode === "impact") {
      if (!view.impactSummary) {
        return (
          <div className="cx-mode-banner cx-mode-banner-impact" role="status">
            <strong>影响分析</strong>
            <span>点击画布中的任意节点，高亮其下游直接过期、直接未对齐与间接波及的模块。</span>
          </div>
        );
      }
      return (
        <div className="cx-mode-banner cx-mode-banner-impact" role="status">
          <strong>影响范围 [{view.impactSummary.target}]</strong>
          <span>
            直接过期 {view.impactSummary.directStale.length} · 直接未对齐 {view.impactSummary.directMisaligned.length} · 间接波及{" "}
            {view.impactSummary.mayBeAffected.length}
          </span>
        </div>
      );
    }
    // proposals
    if (activeProposals === 0) {
      return (
        <div className="cx-mode-banner cx-mode-banner-proposals" role="status">
          <strong>提议审阅</strong>
          <span>
            当前无待审提议；AI 可调用 <code>cartex_propose</code> 提交意图图变更。
          </span>
        </div>
      );
    }
    return (
      <div className="cx-mode-banner cx-mode-banner-proposals" role="status">
        <strong>提议审阅</strong>
        <span>当前有 {activeProposals} 条活跃提议（画布已高亮受影响模块与连线）</span>
        <button
          type="button"
          className="cx-btn cx-btn-sm cx-btn-primary"
          title="打开提议审阅面板查看并批准或驳回提议"
          onClick={() => handleOpenSideTab("proposals")}
        >
          打开提议面板
        </button>
      </div>
    );
  })();

  const panelBody =
    sideTab === "inspector" ? (
      selectedEdge ? (
        <EdgeInspector
          key={selectedEdge.id}
          state={activeState}
          edge={selectedEdge}
          bridge={bridge}
          readOnly={isReadOnly}
          {...(activeHistoryShortSha !== undefined ? { historyShortSha: activeHistoryShortSha } : {})}
          draftSeed={isReadOnly ? null : draftSeed}
          submittedNoteIds={submittedNoteIds}
          onMarkNotesSubmitted={markNotesSubmitted}
          {...(!isReadOnly ? { onRequestNote: (t: NoteTarget) => openNoteFor(t) } : {})}
          onRefresh={async () => {
            setActionError(null);
            await refreshNow();
          }}
          onError={setActionError}
        />
      ) : (
        <Inspector
          key={selectedNode?.id ?? "__system__"}
          state={activeState}
          node={selectedNode}
          bridge={bridge}
          readOnly={isReadOnly}
          {...(activeHistoryShortSha !== undefined ? { historyShortSha: activeHistoryShortSha } : {})}
          {...(activeHistoryDiff !== undefined ? { historyDiff: activeHistoryDiff } : {})}
          {...(isHistoryMode && timelineSnapshot?.ok
            ? {
                historyCommitSha: timelineSnapshot.commit.sha,
                historyPrevSha: timelineSnapshot.prevSha,
                ...(timelineSnapshot.commitBody !== undefined ? { historyCommitBody: timelineSnapshot.commitBody } : {}),
                ...(timelineSnapshot.touchedAdrs !== undefined ? { historyTouchedAdrs: timelineSnapshot.touchedAdrs } : {}),
              }
            : {})}
          isGhostNode={isSelectedNodeGhost}
          {...(!isHistoryMode && (bridge.getHistoryAtlas || bridge.listHistory)
            ? { onInspectNodeHistory: (id: string) => void handleEnterTimeline(id) }
            : {})}
          draftSeed={isReadOnly ? null : draftSeed}
          submittedNoteIds={submittedNoteIds}
          onMarkNotesSubmitted={markNotesSubmitted}
          {...(!isReadOnly ? { onRequestNote: (t: NoteTarget) => openNoteFor(t) } : {})}
          onSelectNode={handleSearchSelectNode}
          verifyingTarget={verifyingTarget}
          {...(!isReadOnly && bridge.verify ? { onVerifyNode: (id: string) => void handleVerify(id) } : {})}
          {...(!isHistoryMode && mergedOverlay
            ? {
                worktreeOverlay: mergedOverlay,
                worktreeColorMap,
                ...(bridge.switchWorkspace
                  ? { onSwitchWorkspace: (root: string) => handleSwitchWorkspace(root, bridge.mode === "orca") }
                  : {}),
              }
            : {})}
          onRefresh={async () => {
            setActionError(null);
            await refreshNow();
          }}
          onError={setActionError}
        />
      )
    ) : sideTab === "proposals" ? (
      <ProposalPanel
        proposals={activeState.proposals}
        bridge={bridge}
        readOnly={isReadOnly}
        onRefresh={async () => {
          setActionError(null);
          await refreshNow();
        }}
        onError={setActionError}
      />
    ) : (
      <NotePanel
        notes={activeState.notes}
        selectedNodeId={selectedNodeId}
        {...(activeState.repoRoot !== undefined ? { repoRoot: activeState.repoRoot } : {})}
        readOnly={isReadOnly}
        {...(activeHistoryShortSha !== undefined ? { historyShortSha: activeHistoryShortSha } : {})}
        submittedNoteIds={submittedNoteIds}
        onMarkNotesSubmitted={markNotesSubmitted}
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
  const selectedFileUri = selectedNode ? toFileUri(activeState.repoRoot, `.cartex/nodes/${selectedNode.id}.yaml`) : undefined;

  const panelChrome = (
    <div className="cx-panel-chrome">
      <div className="cx-panel-tabs">
        <button
          type="button"
          className={`cx-tab ${sideTab === "inspector" ? "active" : ""}`}
          title="查看当前选中节点、连线或系统全局详情"
          onClick={() => setSideTab("inspector")}
        >
          {selectedEdge ? "连线详情" : "详情"}
        </button>
        <button
          type="button"
          className={`cx-tab ${sideTab === "proposals" ? "active" : ""}`}
          title="查看并审阅 AI 提交的意图图修改提议"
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
          title="查看并管理所有架构批注"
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
          title={isPinned ? "已固定为分屏（点击取消固定为浮层并重新居中画布）" : "当前为浮层（点击固定为分屏并重新居中画布）"}
          onClick={togglePin}
        >
          📌
        </button>
        {isPortrait ? (
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            title={panelSnap === "full" ? "还原分屏高度并重新居中画布" : "展开至 82% 高度并重新居中画布"}
            onClick={() => {
              setPanelSnap(panelSnap === "full" ? "open" : "full");
              setRecenterSeq((s) => s + 1);
            }}
          >
            {panelSnap === "full" ? "▼" : "▲"}
          </button>
        ) : null}
        <button
          type="button"
          className="cx-btn cx-btn-sm"
          aria-label="收起面板回到全幅画布"
          title="收起面板回到全幅画布并重新居中"
          onClick={() => {
            setPanelSnap("closed");
            setRecenterSeq((s) => s + 1);
          }}
        >
          ×
        </button>
      </div>
    </div>
  );

  // 渲染全对象右键菜单内容
  const renderContextMenu = () => {
    if (!contextMenu) return null;
    if (contextMenu.kind === "pane") {
      return (
        <>
          {!isReadOnly ? (
            <button
              type="button"
              className="cx-context-item"
              title="新建系统级全局批注"
              onClick={() => openNoteFor({ system: true })}
            >
              💬 添加全局批注
            </button>
          ) : null}
          {!isReadOnly ? (
            <button
              type="button"
              className="cx-context-item"
              title="使用 ELK 自动重排节点位置（支持撤销）"
              onClick={() => {
                setContextMenu(null);
                void handleAutoLayout();
              }}
            >
              ⊞ 自动布局
            </button>
          ) : null}
          {!isReadOnly ? (
            <button
              type="button"
              className="cx-context-item"
              title="将当前布局写入团队共享 .cartex/layout.json 并清除个人覆盖"
              onClick={() => {
                setContextMenu(null);
                void handleSaveSharedLayout();
              }}
            >
              💾 保存为共享布局
            </button>
          ) : null}
          {!isReadOnly && activeState.hasPersonalLayoutOverride ? (
            <button
              type="button"
              className="cx-context-item"
              title="清除个人布局覆盖，恢复团队共享 layout.json"
              onClick={() => {
                setContextMenu(null);
                void handleResetPersonalLayout();
              }}
            >
              ↺ 重置为共享布局
            </button>
          ) : null}
          <button
            type="button"
            className="cx-context-item"
            title="缩放并居中显示全部节点"
            onClick={() => {
              setContextMenu(null);
              setFitTrigger((t) => t + 1);
            }}
          >
            ⊙ 居中全图
          </button>
        </>
      );
    }

    if (contextMenu.kind === "node") {
      const targetNode = activeState.nodes.find((n) => n.id === contextMenu.nodeId);
      if (!targetNode) return null;
      const targetMat = targetNode.kind === "module" ? targetNode.maturity : targetNode.kind;
      const targetFileUri = toFileUri(activeState.repoRoot, `.cartex/nodes/${targetNode.id}.yaml`);
      return (
        <>
          {!isReadOnly ? (
            <button
              type="button"
              className="cx-context-item"
              title={`为节点 ${targetNode.id} 添加批注`}
              onClick={() => openNoteFor({ node: targetNode.id })}
            >
              💬 批注此节点
            </button>
          ) : null}
          <button
            type="button"
            className="cx-context-item"
            title="切换到影响模式并高亮下游受影响模块"
            onClick={() => {
              setContextMenu(null);
              setMode("impact");
              setSelection({ kind: "node", id: targetNode.id });
              setSideTab("inspector");
            }}
          >
            🔍 查看影响范围
          </button>
          {caps.updateModelContext ? (
            <button
              type="button"
              className="cx-context-item"
              title="将此节点信息附为 AI 对话上下文胶囊"
              onClick={() => {
                setContextMenu(null);
                void bridge
                  .updateModelContext(
                    `${activeHistoryShortSha ? `[历史快照 @${activeHistoryShortSha}] ` : ""}[Cartex 节点] ${targetNode.id}（${targetNode.name}，${targetMat}）：${targetNode.summary ?? ""}`,
                    isHistoryMode ? undefined : targetFileUri,
                  )
                  .catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
              }}
            >
              📎 附为上下文胶囊
            </button>
          ) : null}
          {!isHistoryMode && (bridge.getHistoryAtlas || bridge.listHistory) ? (
            <button
              type="button"
              className="cx-context-item"
              title="在时光机中仅查看与该模块相关的历史演进帧"
              onClick={() => {
                setContextMenu(null);
                void handleEnterTimeline(targetNode.id);
              }}
            >
              🕒 查看此模块演进史
            </button>
          ) : null}
          {!isHistoryMode ? (
            <button
              type="button"
              className="cx-context-item"
              title={`在编辑器中打开 .cartex/nodes/${targetNode.id}.yaml`}
              onClick={() => {
                setContextMenu(null);
                void bridge
                  .openFile(resolveRepoFilePath(activeState.repoRoot, `.cartex/nodes/${targetNode.id}.yaml`))
                  .catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
              }}
            >
              📄 打开定义文件
            </button>
          ) : null}
        </>
      );
    }

    // contextMenu.kind === "edge"
    const targetEdge = view.edges.find((e) => e.id === contextMenu.edgeId);
    if (!targetEdge) return null;
    const isDiffVirtual = targetEdge.underlyingEdges.length === 0;
    const unreviewedReal = targetEdge.underlyingEdges.filter((e) => !e.reviewed);
    if (isReadOnly) return null;

    return (
      <>
        <button
          type="button"
          className="cx-context-item"
          title={
            isDiffVirtual
              ? "对账虚拟边不存在于 .cartex/edges/，批注将挂载到使用方节点或全局"
              : `为依赖 ${targetEdge.underlyingEdges[0]!.id} 添加批注`
          }
          onClick={() => {
            if (isDiffVirtual) {
              const fallback: NoteTarget = targetEdge.diff?.consumer
                ? { node: targetEdge.diff.consumer }
                : { system: true };
              openNoteFor(fallback, undefined, targetEdge.id);
            } else {
              openNoteFor({ edge: targetEdge.underlyingEdges[0]!.id }, undefined, targetEdge.id);
            }
          }}
        >
          💬 批注此依赖
        </button>
        {!isDiffVirtual && unreviewedReal.length > 0 ? (
          <button
            type="button"
            className="cx-context-item"
            title="将此连线对应的未阅意图依赖标为已阅"
            onClick={() => {
              setContextMenu(null);
              void (async () => {
                try {
                  for (const realEdge of unreviewedReal) {
                    await bridge.markReviewed({ entityKind: "edge", id: realEdge.id, reviewed: true });
                  }
                  setActionError(null);
                  await refreshNow();
                } catch (e) {
                  setActionError(e instanceof Error ? e.message : String(e));
                }
              })();
            }}
          >
            {unreviewedReal.length > 1 ? `✓ 全部标为已阅 (${unreviewedReal.length})` : "✓ 标记已阅"}
          </button>
        ) : null}
      </>
    );
  };

  return (
    <div ref={rootRef} className={`cx-root ${isPortrait ? "cx-vp-portrait" : "cx-vp-landscape"}`}>
      {isHistoryMode ? (
        <header className="cx-tm-studio" data-no-selection-note="true">
          <TimeMachineHeader
            embedded
            compact={toolbarCompact}
            compareMode={historyCompareMode}
            onCompareModeChange={handleCompareModeChange}
            layoutMode={historyLayoutMode}
            onLayoutModeChange={setHistoryLayoutMode}
            direction={effectiveDirection}
            onToggleDirection={() => setDirectionOverride(effectiveDirection === "DOWN" ? "RIGHT" : "DOWN")}
            keyFramesOnly={historyKeyFramesOnly}
            onToggleKeyFramesOnly={() => setHistoryKeyFramesOnly((v) => !v)}
            filterNodeId={historyFilterNodeId}
            onClearFilterNode={() => setHistoryFilterNodeId(null)}
            mode={mode}
            onToggleImpactMode={() => setMode((m) => (m === "impact" ? "overview" : "impact"))}
            hasNewCommits={hasNewCommits}
            canAskAi={Boolean(caps.message)}
            onCopyChangelog={handleCopyChangelog}
            onAskAiAnalyze={handleAskAiAnalyzeHistory}
            onExitHistory={handleExitTimeline}
          />
          <TimelineBar
            placement="top"
            commits={historyList?.commits ?? []}
            {...(historyAtlas ? { atlasCommits: historyAtlas.commits } : {})}
            selectedSha={selectedHistorySha}
            compareMode={historyCompareMode}
            baselineSha={historyBaselineSha}
            onSelectBaselineSha={handleSelectBaselineSha}
            hasWorkingChanges={Boolean(historyAtlas?.hasWorkingChanges)}
            keyFramesOnly={historyKeyFramesOnly}
            filterNodeId={historyFilterNodeId}
            playing={historyPlaying}
            onTogglePlay={handleTogglePlayHistory}
            playbackSpeed={historyPlaybackSpeed}
            onCycleSpeed={() => setHistoryPlaybackSpeed((s) => (s === 1 ? 2 : s === 2 ? 0.5 : 1))}
            hasMore={Boolean(historyAtlas?.hasMore)}
            loadingMore={historyLoadingMore}
            onLoadMore={() => void handleLoadMoreHistory()}
            compact={toolbarCompact}
            showExitButton={false}
            loading={timelineLoading}
            error={timelineError}
            {...(historyList?.warning !== undefined ? { warning: historyList.warning } : {})}
            shallowBoundary={Boolean(historyList?.shallowBoundary)}
            hasNewCommits={hasNewCommits}
            diff={activeHistoryDiff ?? null}
            onSelectSha={handleSelectHistorySha}
            onExitHistory={handleExitTimeline}
          />
        </header>
      ) : (
        <Toolbar
          state={activeState}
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
          onOpenSearch={() => {
            setContextMenu(null);
            setSearchOpen((prev) => !prev);
          }}
          readOnly={isReadOnly}
          timelineOpen={timelineOpen}
          {...(bridge.listHistory || bridge.getHistoryAtlas
            ? {
                onToggleTimeline: () => {
                  if (timelineOpen) handleExitTimeline();
                  else void handleEnterTimeline();
                },
              }
            : {})}
          hasPersonalLayoutOverride={Boolean(activeState.hasPersonalLayoutOverride)}
          onSaveSharedLayout={() => void handleSaveSharedLayout()}
          onResetPersonalLayout={() => void handleResetPersonalLayout()}
          verifying={verifyingTarget !== null}
          {...(!isReadOnly && bridge.verify ? { onVerifyAll: () => void handleVerify() } : {})}
          moreMenuOpen={moreMenuOpen}
          onMoreMenuOpenChange={setMoreMenuOpen}
          {...(cartexVersion ? { cartexVersion } : {})}
          updateAvailableVersion={updateInfo?.updateAvailable ? updateInfo.latestVersion : null}
          {...(bridge.checkUpdate ? { onOpenUpgradeMenu: () => setUpgradeMenuOpen(true) } : {})}
          error={displayError}
        />
      )}

      {isBridgeReadOnly && !isHistoryMode ? (
        <div className="cx-mode-banner cx-mode-banner-overview" role="status">
          <strong>只读预览</strong>
          <span>当前为只读 Web 链接（不可修改意图图）；如需审批提议、锁定模块或写入批注，请在本地终端运行 `cartex serve`。</span>
        </div>
      ) : null}

      {verifyNotice ? (
        <div className="cx-mode-banner cx-mode-banner-overview" role="status">
          <strong>提示</strong>
          <span>{verifyNotice}</span>
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            title="关闭提示"
            onClick={() => setVerifyNotice(null)}
          >
            ✕
          </button>
        </div>
      ) : null}

      {modeBanner}

      {!isHistoryMode ? (
        <WorktreeOverlayBar
          overlay={mergedOverlay}
          isHistoryMode={isHistoryMode}
          selectedWorktrees={selectedWorktrees}
          conflictFilterActive={conflictFilterActive}
          refreshing={overlayRefreshing}
          compact={toolbarCompact}
          onToggleWorktree={(repoRoot) => {
            setSelectedWorktrees((prev) => {
              const next = new Set(prev);
              if (next.has(repoRoot)) next.delete(repoRoot);
              else next.add(repoRoot);
              return next;
            });
          }}
          onClearSelection={() => {
            setSelectedWorktrees(new Set());
            setConflictFilterActive(false);
          }}
          onToggleConflictFilter={() => setConflictFilterActive((v) => !v)}
          {...(bridge.switchWorkspace
            ? {
                onSwitchToBaseline: (repoRoot: string) => handleSwitchWorkspace(repoRoot, false),
                onDrillIntoWorktree: (repoRoot: string) => handleSwitchWorkspace(repoRoot, bridge.mode === "orca"),
              }
            : {})}
          onRefresh={(force) => void fetchOverlay(force)}
        />
      ) : null}

      <main ref={mainRef} className={`cx-main ${isPortrait ? "cx-main-portrait" : "cx-main-landscape"}`}>
        {activeState.uninitialized || activeState.nodes.length === 0 ? (
          (() => {
            const parseErrors = activeState.issues.filter((i) => i.severity === "error");
            if (!activeState.uninitialized && parseErrors.length > 0) {
              return (
                <div className="cx-empty-workspace" role="alert" style={{ padding: 32, maxWidth: 560, margin: "48px auto" }}>
                  <h3>.cartex/ 架构意图图解析异常</h3>
                  <p className="cx-muted">
                    工作区：<code>{activeState.repoRoot ?? "（未知）"}</code>
                  </p>
                  <p>检测到 {parseErrors.length} 处解析错误，请先修复 `.cartex/` 文件后再刷新画布：</p>
                  <ul className="cx-list">
                    {parseErrors.slice(0, 5).map((err, idx) => (
                      <li key={idx}>
                        <code>{err.file ?? err.code}</code>：{err.message}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            }
            const coldStartPrompt = `请对当前工作区执行 Cartex 冷启动：先调用 cartex_infer(action: "prepare"${activeState.repoRoot ? `, repoRoot: ${JSON.stringify(activeState.repoRoot)}` : ""})，完成语义精化后调用 cartex_infer(action: "apply"${activeState.repoRoot ? `, repoRoot: ${JSON.stringify(activeState.repoRoot)}` : ""})，落盘后画布会自动热重载。`;
            const canSwitchToBaseline = Boolean(
              activeState.uninitialized &&
                bridge.switchWorkspace &&
                mergedOverlay?.baselineInitialized &&
                mergedOverlay.baselineRepoRoot !== mergedOverlay.activeRepoRoot,
            );
            const baselineName = canSwitchToBaseline && mergedOverlay
              ? (mergedOverlay.worktrees.find((w) => w.repoRoot === mergedOverlay.baselineRepoRoot)?.name ??
                  mergedOverlay.baselineBranch ??
                  mergedOverlay.baselineRepoRoot.split(/[\\/]/).filter(Boolean).pop() ??
                  "main")
              : "";
            return (
              <div
                className="cx-empty-workspace"
                role="status"
                style={{
                  padding: "20px 16px",
                  maxWidth: 540,
                  width: "100%",
                  boxSizing: "border-box",
                  margin: "20px auto",
                  overflowWrap: "anywhere",
                }}
              >
                <h3>{activeState.uninitialized ? "当前工作区尚未初始化 Cartex 架构地图" : "架构地图暂无节点"}</h3>
                <p className="cx-muted">
                  工作区：<code>{activeState.repoRoot ?? "（未知）"}</code>
                </p>
                {canSwitchToBaseline && mergedOverlay ? (
                  <div className="cx-actions" style={{ marginBottom: 14 }}>
                    <button
                      type="button"
                      className="cx-btn cx-btn-primary"
                      onClick={() => handleSwitchWorkspace(mergedOverlay.baselineRepoRoot, false)}
                    >
                      🌐 切换到项目基线（{baselineName}）查看并发全貌
                    </button>
                  </div>
                ) : null}
                <p>
                  {activeState.uninitialized
                    ? "点击下方按钮即可引导 AI 完成冷启动建图：先提取确定性代码骨架（prepare），再按架构语义分组落盘（apply）。落盘后本画布会自动热重载。"
                    : "当前意图图还没有声明节点，可通过 AI 调用 cartex_infer 或 cartex_propose 创建模块。"}
                </p>
                {activeState.uninitialized ? (
                  <div className="cx-actions" style={{ marginTop: 16 }}>
                    {caps.message ? (
                      <button
                        type="button"
                        className="cx-btn cx-btn-primary"
                        onClick={() =>
                          void bridge
                            .sendMessage(coldStartPrompt, "current")
                            .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                        }
                      >
                        🤖 一键发送冷启动指令到对话
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`cx-btn ${caps.message ? "" : "cx-btn-primary"}`}
                      title="复制冷启动指令并粘贴到 Codex / Claude Code / Orca / Cursor 对话框"
                      onClick={() => {
                        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                          void navigator.clipboard
                            .writeText(coldStartPrompt)
                            .then(() =>
                              setVerifyNotice("已复制 AI 冷启动指令，粘贴到你的 Agent 对话即可自动建图并热重载画布。"),
                            )
                            .catch(() => setVerifyNotice(`请复制发送给 AI：${coldStartPrompt}`));
                        } else {
                          setVerifyNotice(`请复制发送给 AI：${coldStartPrompt}`);
                        }
                      }}
                    >
                      📋 复制 AI 冷启动指令
                    </button>
                  </div>
                ) : null}
                {activeState.uninitialized ? (
                  <p className="cx-muted" style={{ marginTop: 12, fontSize: 12 }}>
                    或者在终端运行 <code>cartex infer .</code>（2 秒确定性启发式建图），落盘后画布同样会自动热重载。
                  </p>
                ) : null}
                {activeState.uninitialized && bridge.switchWorkspace && availableWorkspaces.length > 1 ? (
                  <div className="cx-hub-picker" style={{ marginTop: 18 }}>
                    <div className="cx-muted" style={{ marginBottom: 8, fontSize: 12 }}>
                      Hub 已发现 {availableWorkspaces.length} 个项目（点击切换到任意项目查看或冷启动）：
                    </div>
                    <WorkspaceListContent
                      workspaces={availableWorkspaces}
                      {...(activeState.repoRoot ? { currentRepoRoot: activeState.repoRoot } : {})}
                      variant="hub"
                      {...(bridge.refreshWorkspaces
                        ? { onRefresh: handleRefreshWorkspaces, refreshing: refreshingWorkspaces }
                        : {})}
                      onSelect={(repoRoot) =>
                        void bridge
                          .switchWorkspace!(repoRoot)
                          .then((res) => {
                            if (res.changed) applyIncomingState(res.state);
                          })
                          .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                      }
                    />
                  </div>
                ) : null}
              </div>
            );
          })()
        ) : (
        <CanvasView
          view={view}
          mode={mode}
          readOnly={isReadOnly}
          focusNodeId={focusNodeId}
          focusSeq={focusSeq}
          direction={effectiveDirection}
          compact={isPortrait}
          fitTrigger={fitTrigger}
          recenterSeq={recenterSeq}
          selectedNodeId={selectedNodeId}
          selectedEdgeId={selectedEdgeId}
          isPinned={isPinned}
          panelOpen={panelOpen}
          isPortrait={isPortrait}
          peekOffset={false}
          bottomOverlayOpen={bottomOverlayOpen}
          bottomOverlayRatio={bottomOverlayOpen ? (panelSnap === "full" ? 0.82 : splitPercent / 100) : 0}
          showAllEdgeLabels={showAllEdgeLabels}
          onToggleEdgeLabels={() => setShowAllEdgeLabels((v) => !v)}
          canUndo={layoutHistory.past.length > 0}
          canRedo={layoutHistory.future.length > 0}
          onUndo={() => void handleUndoLayout()}
          onRedo={() => void handleRedoLayout()}
          legendOpen={legendOpen}
          onToggleLegend={() => setLegendOpen((v) => !v)}
          onCloseLegend={() => setLegendOpen(false)}
          isolatedDeprecatedCount={isolatedDeprecatedIds.size}
          showIsolatedDeprecated={showIsolatedDeprecated}
          onToggleShowIsolatedDeprecated={() => setShowIsolatedDeprecated((v) => !v)}
          historyAnimated={isHistoryMode && historyLayoutMode === "unified"}
          showRefocusButton={showRefocusButton}
          onRefocusFrame={() => setFitTrigger((t) => t + 1)}
          {...(!isHistoryMode && nodeOverlayMap.size > 0 ? { nodeOverlayMap } : {})}
          overlayFilterActive={overlayFilterActive}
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
          onNodeContextMenu={handleNodeContextMenu}
          onEdgeContextMenu={handleEdgeContextMenu}
          onPaneContextMenu={handlePaneContextMenu}
          onNodeDragStart={() => setContextMenu(null)}
          onMoveStart={() => setContextMenu(null)}
          onToggleCollapse={handleToggleCollapse}
          onNodePositionCommit={(id, pos) => void handleNodePositionCommit(id, pos)}
        />
        )}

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

      {/* 常驻底部信息栏（实时态与历史态保持一致，竖屏展开底部 Inspector 时自动隐藏） */}
      {bottomBarVisible ? (
        <footer
          className={`cx-bottom-bar ${showSelectedBottomBar ? "cx-bottom-bar-selected" : ""}`}
          aria-label="底部信息栏"
          data-no-selection-note="true"
        >
          {showSelectedBottomBar && selectedNode ? (
            <>
              <div className="cx-bottom-left">
                <span className={`cx-dot cx-dot-${selectedMaturity ?? "draft"}`} />
                <strong className="cx-peek-name" title={selectedNode.name}>
                  {selectedNode.name}
                </strong>
                <span className="cx-badge">{selectedMaturity}</span>
              </div>
              <div className="cx-bottom-actions">
                {!isReadOnly ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="给当前节点写批注"
                    onClick={() => openNoteFor({ node: selectedNode.id })}
                  >
                    💬批注
                  </button>
                ) : null}
                {caps.updateModelContext ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="将当前节点附为上下文胶囊"
                    onClick={() =>
                      void bridge
                        .updateModelContext(
                          `${activeHistoryShortSha ? `[历史快照 @${activeHistoryShortSha}] ` : ""}[Cartex 节点] ${selectedNode.id}（${selectedNode.name}，${selectedMaturity ?? selectedNode.kind}）：${selectedNode.summary ?? ""}`,
                          isHistoryMode ? undefined : selectedFileUri,
                        )
                        .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                    }
                  >
                    📎
                  </button>
                ) : null}
                {!isReadOnly && caps.message ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="发送此节点上下文到当前 AI 会话"
                    onClick={() =>
                      void bridge
                        .sendMessage(`请使用 cartex_slice("${selectedNode.id}") 查看模块 ${selectedNode.id} 的上下文并协助处理。`, "current")
                        .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                    }
                  >
                    ➤
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cx-btn cx-btn-sm cx-btn-primary"
                  title="展开完整详情面板"
                  onClick={() => {
                    setSideTab("inspector");
                    setPanelSnap("open");
                  }}
                >
                  ▲详情
                </button>
                <button
                  type="button"
                  className="cx-btn cx-btn-sm"
                  aria-label="取消选中回到系统摘要"
                  title="取消选中，回到系统摘要"
                  onClick={() => {
                    setPanelSnap("closed");
                    setSelection(null);
                  }}
                >
                  ×
                </button>
              </div>
            </>
          ) : showSelectedBottomBar && selectedEdge ? (
            <>
              <div className="cx-bottom-left">
                <strong className="cx-peek-name" title={`${selectedEdge.from} → ${selectedEdge.to}`}>
                  {selectedEdge.from} → {selectedEdge.to}
                </strong>
                {selectedEdge.openNoteCount > 0 ? <span className="cx-badge">💬{selectedEdge.openNoteCount}</span> : null}
              </div>
              <div className="cx-bottom-actions">
                {!isReadOnly ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="给当前连线写批注"
                    onClick={() => openNoteFor(fallbackNoteTarget)}
                  >
                    💬批注
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cx-btn cx-btn-sm cx-btn-primary"
                  title="展开完整连线详情面板"
                  onClick={() => {
                    setSideTab("inspector");
                    setPanelSnap("open");
                  }}
                >
                  ▲详情
                </button>
                <button
                  type="button"
                  className="cx-btn cx-btn-sm"
                  aria-label="取消选中回到系统摘要"
                  title="取消选中，回到系统摘要"
                  onClick={() => {
                    setPanelSnap("closed");
                    setSelection(null);
                  }}
                >
                  ×
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="cx-bottom-left">
                <div ref={workspaceMenuRef} className="cx-bottom-ws-wrap">
                  {canSwitchWorkspace ? (
                    <>
                      <button
                        type="button"
                        className={`cx-ws-capsule ${workspaceMenuOpen ? "active" : ""} ${activeState.workspacePinned ? "cx-ws-capsule-pinned" : ""}`}
                        aria-label="切换或锁定工作区"
                        aria-haspopup="menu"
                        aria-expanded={workspaceMenuOpen}
                        title={
                          activeState.workspacePinned
                            ? `当前项目：${currentWorkspaceCapsule}（已锁定，点击切换或解锁）`
                            : `当前项目：${currentWorkspaceCapsule}（点击切换或锁定项目）`
                        }
                        onClick={() => setWorkspaceMenuOpen((v) => !v)}
                      >
                        <span>{activeState.workspacePinned ? "📌" : "📁"}</span>
                        <span className="cx-ws-capsule-text">
                          {currentWorkspaceCapsule}
                          {availableWorkspaces.length > 1 ? ` (${availableWorkspaces.length})` : ""}
                        </span>
                        <span>▾</span>
                      </button>
                      {workspaceMenuOpen ? (
                        <div className="cx-ws-popover" role="menu" aria-label="工作区切换菜单">
                          <WorkspaceListContent
                            workspaces={availableWorkspaces}
                            {...(activeState.repoRoot ? { currentRepoRoot: activeState.repoRoot } : {})}
                            variant="popover"
                            {...(bridge.refreshWorkspaces
                              ? { onRefresh: handleRefreshWorkspaces, refreshing: refreshingWorkspaces }
                              : {})}
                            onSelect={(repoRoot) => {
                              setWorkspaceMenuOpen(false);
                              if (repoRoot === activeState.repoRoot || !bridge.switchWorkspace) return;
                              void bridge
                                .switchWorkspace(repoRoot)
                                .then((res) => {
                                  if (res.changed) applyIncomingState(res.state);
                                  if (!timelineOpenRef.current) void fetchOverlay(true);
                                })
                                .catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
                            }}
                          />
                          {bridge.setWorkspacePinned ? (
                            <div className="cx-ws-popover-foot">
                              <div className="cx-ws-popover-divider" />
                              <button
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={Boolean(activeState.workspacePinned)}
                                className="cx-context-item"
                                onClick={() => {
                                  setWorkspaceMenuOpen(false);
                                  if (!bridge.setWorkspacePinned) return;
                                  void bridge
                                    .setWorkspacePinned(!activeState.workspacePinned)
                                    .then((res) => {
                                      if (res.changed) applyIncomingState(res.state);
                                    })
                                    .catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
                                }}
                              >
                                {activeState.workspacePinned ? "✓ 已锁定当前项目（点击解锁）" : "📌 锁定当前项目（防后台抢占）"}
                              </button>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <span className="cx-ws-label" title={activeState.repoRoot ?? currentWorkspaceName}>
                      📁 {currentWorkspaceName}
                    </span>
                  )}
                </div>

                <span className="cx-bottom-summary">
                  {isHistoryMode
                    ? `🕒 快照 @${activeHistoryShortSha ?? "—"} · ${activeState.nodes.length} 节点 · ${activeState.edges.length} 依赖`
                    : activeState.uninitialized
                      ? "未初始化"
                      : `${verifiedModuleCount}/${activeModules.length} verified${activeState.reconcile ? ` · ${violationCount} 违规` : ""}`}
                </span>
                {!isHistoryMode && hiddenDeprecatedIds.size > 0 ? (
                  <button
                    type="button"
                    className="cx-link"
                    title="已默认隐藏无代码且无依赖的孤立废弃节点，点击临时显示"
                    onClick={() => setShowIsolatedDeprecated(true)}
                  >
                    隐{hiddenDeprecatedIds.size}废弃
                  </button>
                ) : null}
              </div>

              <div className="cx-bottom-actions">
                {bridge.mode === "orca" && bridge.configureRemoteHub ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    aria-label="配置 Orca 远程 Hub"
                    title={
                      orcaContext?.isRemote
                        ? `远程主机 ${orcaContext.hostId ?? ""}（点击配置 Cartex Hub）`
                        : "配置 Orca 远程 Cartex Hub 连接"
                    }
                    onClick={() => setOrcaConfigModalOpen(true)}
                  >
                    {orcaContext?.isRemote ? "⚙ Hub" : "⚙"}
                  </button>
                ) : null}
                {cartexVersion && (!toolbarCompact || updateInfo?.updateAvailable) ? (
                  <div ref={upgradeMenuRef} className="cx-upgrade-wrap">
                    <button
                      type="button"
                      className={`cx-version-btn ${updateInfo?.updateAvailable ? "cx-version-btn-update" : ""}`}
                      aria-label={
                        updateInfo?.updateAvailable && updateInfo.latestVersion
                          ? `发现 Cartex 新版本 v${updateInfo.latestVersion}`
                          : `Cartex 版本 v${cartexVersion}`
                      }
                      aria-expanded={upgradeMenuOpen}
                      title={
                        updateInfo?.updateAvailable && updateInfo.latestVersion
                          ? `发现新版本 v${updateInfo.latestVersion}（点击查看升级）`
                          : `Cartex v${cartexVersion}（点击检查更新）`
                      }
                      onClick={() => setUpgradeMenuOpen((v) => !v)}
                    >
                      {toolbarCompact
                        ? "↑"
                        : updateInfo?.updateAvailable && updateInfo.latestVersion
                          ? `↑ v${updateInfo.latestVersion}`
                          : `v${cartexVersion}`}
                    </button>
                    {upgradeMenuOpen ? (
                      <UpgradePopover
                        currentVersion={cartexVersion}
                        updateInfo={updateInfo}
                        checking={checkingUpdate}
                        upgrading={upgrading}
                        reconnectingMessage={reconnectingMessage}
                        upgradeError={upgradeError}
                        upgradeNotice={upgradeNotice}
                        readOnly={isReadOnly}
                        canInvokeUpgrade={Boolean(bridge.upgrade)}
                        onCheckNow={handleCheckUpdateNow}
                        onStartUpgrade={handleStartUpgrade}
                        onCopyCommand={handleCopyUpgradeCommand}
                        onClose={() => setUpgradeMenuOpen(false)}
                      />
                    ) : null}
                  </div>
                ) : upgradeMenuOpen && cartexVersion ? (
                  <div ref={upgradeMenuRef} className="cx-upgrade-wrap">
                    <UpgradePopover
                      currentVersion={cartexVersion}
                      updateInfo={updateInfo}
                      checking={checkingUpdate}
                      upgrading={upgrading}
                      reconnectingMessage={reconnectingMessage}
                      upgradeError={upgradeError}
                      upgradeNotice={upgradeNotice}
                      readOnly={isReadOnly}
                      canInvokeUpgrade={Boolean(bridge.upgrade)}
                      onCheckNow={handleCheckUpdateNow}
                      onStartUpgrade={handleStartUpgrade}
                      onCopyCommand={handleCopyUpgradeCommand}
                      onClose={() => setUpgradeMenuOpen(false)}
                    />
                  </div>
                ) : null}
                {!isHistoryMode && !panelOpen && activeProposals > 0 ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="打开待审提议列表"
                    onClick={() => handleOpenSideTab("proposals")}
                  >
                    提议({activeProposals})
                  </button>
                ) : null}
                {!isHistoryMode && !panelOpen && openNotes > 0 ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="打开架构批注收件箱"
                    onClick={() => handleOpenSideTab("notes")}
                  >
                    批注({openNotes})
                  </button>
                ) : null}
                {!panelOpen ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm cx-btn-primary"
                    title="展开系统概览与详情面板"
                    onClick={() => {
                      setSideTab("inspector");
                      setPanelSnap("open");
                    }}
                  >
                    ▲详情
                  </button>
                ) : null}
              </div>
            </>
          )}
        </footer>
      ) : null}

      {/* 节点快速搜索浮层（🔍 或 / 打开） */}
      {searchOpen ? (
        <NodeSearchPopover
          nodes={activeState.nodes}
          onSelect={handleSearchSelectNode}
          onClose={() => setSearchOpen(false)}
        />
      ) : null}

      {/* 画布全对象右键上下文菜单 */}
      {contextMenu ? (
        <div
          ref={contextMenuRef}
          className="cx-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          data-no-selection-note="true"
        >
          {renderContextMenu()}
        </div>
      ) : null}

      {/* Orca 远程 Hub 配置弹窗 */}
      {orcaConfigModalOpen ? (
        <OrcaRemoteHubModal
          key={`modal:${orcaContext?.hostId ?? orcaSetupError?.hostId ?? "local"}`}
          mode="remote_hub"
          hostId={orcaContext?.hostId ?? orcaSetupError?.hostId ?? null}
          initialHubUrl={orcaContext?.hubUrl ?? ""}
          {...(bridge.testRemoteHub ? { onTest: (input) => bridge.testRemoteHub!(input) } : {})}
          {...(bridge.configureRemoteHub ? { onSave: (input) => bridge.configureRemoteHub!(input) } : {})}
          onRetry={() => {
            setOrcaSetupError(null);
            setPollError(null);
            void refreshNow();
            void fetchOverlay(true);
          }}
          onClose={() => setOrcaConfigModalOpen(false)}
          onNotice={setVerifyNotice}
        />
      ) : null}

      {/* 面板划词即评浮动气泡（只读态卸载，杜绝隐蔽写入口） */}
      {panelOpen && !isReadOnly ? (
        <SelectionNotePopover
          containerRef={panelScrollRef}
          fallbackTarget={fallbackNoteTarget}
          onAnnotateSelection={(target, quote) => openNoteFor(target, quote)}
          onOpenChange={setSelectionPopoverOpen}
          dismissSeq={selectionDismissSeq}
        />
      ) : null}
    </div>
  );
}
