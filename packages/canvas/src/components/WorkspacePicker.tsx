import React, { useMemo, useState } from "react";
import type { WorkspaceOption } from "@cartex/core";

export interface WorkspaceGroupBucket {
  key: string;
  label: string;
  items: WorkspaceOption[];
}

export function formatWorkspaceCapsuleLabel(ws: WorkspaceOption | undefined, fallbackName: string): string {
  if (!ws) return fallbackName;
  if (ws.group && ws.group !== ws.name) {
    return `${ws.group}/${ws.name}`;
  }
  return ws.name;
}

export function groupAndFilterWorkspaces(
  workspaces: readonly WorkspaceOption[],
  query: string,
): WorkspaceGroupBucket[] {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? workspaces.filter((ws) => {
        const hay = `${ws.group ?? ""} ${ws.name} ${ws.branch ?? ""} ${ws.repoRoot}`.toLowerCase();
        return hay.includes(q);
      })
    : [...workspaces];

  const hasAnyGroup = filtered.some((w) => Boolean(w.group));
  if (!hasAnyGroup) {
    return filtered.length > 0 ? [{ key: "__all__", label: "", items: filtered }] : [];
  }

  const buckets = new Map<string, WorkspaceGroupBucket>();
  for (const ws of filtered) {
    const key = ws.group || "__ungrouped__";
    const label = ws.group || "主仓库";
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, label, items: [] };
      buckets.set(key, bucket);
    }
    bucket.items.push(ws);
  }

  return [...buckets.values()].sort((a, b) => {
    const aHasInit = a.items.some((i) => i.initialized);
    const bHasInit = b.items.some((i) => i.initialized);
    if (aHasInit !== bHasInit) return aHasInit ? -1 : 1;
    if (a.key === "__ungrouped__") return 1;
    if (b.key === "__ungrouped__") return -1;
    return a.label.localeCompare(b.label);
  });
}

export interface WorkspaceListContentProps {
  workspaces: readonly WorkspaceOption[];
  currentRepoRoot?: string;
  variant: "popover" | "hub";
  onSelect: (repoRoot: string) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}

export function WorkspaceListContent({
  workspaces,
  currentRepoRoot,
  variant,
  onSelect,
  onRefresh,
  refreshing = false,
}: WorkspaceListContentProps) {
  const [query, setQuery] = useState("");
  const showSearch = workspaces.length > 6;
  const buckets = useMemo(() => groupAndFilterWorkspaces(workspaces, query), [workspaces, query]);

  return (
    <>
      {showSearch || onRefresh ? (
        <div className="cx-ws-search-bar">
          {showSearch ? (
            <input
              type="search"
              className="cx-input cx-ws-search-input"
              aria-label="搜索项目或 worktree"
              placeholder={`搜索 ${workspaces.length} 个项目 / worktree / 分支…`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          ) : (
            <span className="cx-muted" style={{ fontSize: 11 }}>
              共 {workspaces.length} 个项目
            </span>
          )}
          {onRefresh ? (
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              title="立即重新扫描 Hub 目录与 worktree"
              aria-label="刷新工作区列表"
              disabled={refreshing}
              onClick={onRefresh}
            >
              {refreshing ? "…" : "↻"}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={variant === "popover" ? "cx-ws-list" : "cx-hub-groups"}>
        {buckets.length === 0 ? (
          <div className="cx-muted cx-ws-empty">未找到匹配「{query}」的项目或 worktree</div>
        ) : (
          buckets.map((bucket) => (
            <div key={bucket.key} className="cx-ws-group">
              {bucket.label ? (
                <div className="cx-ws-group-head">
                  <span>{bucket.label}</span>
                  <span className="cx-muted">{bucket.items.length}</span>
                </div>
              ) : null}
              <div className={variant === "hub" ? "cx-hub-grid" : "cx-ws-group-items"}>
                {bucket.items.map((ws) => {
                  const isCurrent = ws.repoRoot === currentRepoRoot;
                  const showBranch = Boolean(ws.branch && ws.branch !== ws.name);
                  if (variant === "hub") {
                    return (
                      <button
                        key={ws.repoRoot}
                        type="button"
                        className={`cx-btn cx-btn-sm cx-ws-hub-btn ${isCurrent ? "active" : ""}`}
                        title={`${ws.repoRoot}（${ws.initialized ? "已建图" : "未初始化"}${ws.branch ? ` · 分支 ${ws.branch}` : ""}）`}
                        disabled={isCurrent}
                        onClick={() => onSelect(ws.repoRoot)}
                      >
                        <span className={ws.initialized ? "cx-ws-dot-init" : "cx-ws-dot-uninit"}>
                          {ws.initialized ? "●" : "○"}
                        </span>
                        <span className="cx-ws-item-name">{ws.name}</span>
                        {ws.isMainRepo ? <span className="cx-ws-tag">主仓</span> : null}
                        {showBranch ? <span className="cx-ws-branch">{ws.branch}</span> : null}
                      </button>
                    );
                  }
                  return (
                    <button
                      key={ws.repoRoot}
                      type="button"
                      role="menuitem"
                      className={`cx-context-item cx-ws-item ${isCurrent ? "cx-ws-item-active" : ""}`}
                      title={`${ws.repoRoot}（${ws.initialized ? "已建图" : "未初始化"}${ws.branch ? ` · ${ws.branch}` : ""}）`}
                      onClick={() => onSelect(ws.repoRoot)}
                    >
                      <span className="cx-ws-item-prefix">{isCurrent ? "✓" : ws.initialized ? "●" : "○"}</span>
                      <span className="cx-ws-item-name">{ws.name}</span>
                      {ws.isMainRepo ? <span className="cx-ws-tag">主仓</span> : null}
                      {showBranch ? <span className="cx-ws-branch">{ws.branch}</span> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
}
