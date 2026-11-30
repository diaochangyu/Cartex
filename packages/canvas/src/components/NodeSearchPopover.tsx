import React, { useEffect, useMemo, useRef, useState } from "react";
import type { CartexNode, NodeId } from "@cartex/core";
import { NodeStatusIcon } from "./NodeStatusIcon.tsx";

export interface NodeSearchPopoverProps {
  nodes: readonly CartexNode[];
  onSelect: (id: NodeId) => void;
  onClose: () => void;
}

const MAX_VISIBLE_MATCHES = 30;

export function NodeSearchPopover({ nodes, onSelect, onClose }: NodeSearchPopoverProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && wrapRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-search-trigger]")) return;
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [onClose]);

  const ancestorMetaById = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const out = new Map<NodeId, { breadcrumb: string; searchHaystack: string }>();
    for (const n of nodes) {
      const chainIds: string[] = [];
      const chainNames: string[] = [];
      let cur: CartexNode | undefined = n;
      const seen = new Set<NodeId>([n.id]);
      while (cur?.kind === "module" && cur.parent && !seen.has(cur.parent)) {
        seen.add(cur.parent);
        const p = byId.get(cur.parent);
        chainIds.unshift(cur.parent);
        if (p) chainNames.unshift(p.name);
        cur = p;
      }
      out.set(n.id, {
        breadcrumb: chainIds.join(" / "),
        searchHaystack: `${chainIds.join(" ")} ${chainNames.join(" ")}`.toLowerCase(),
      });
    }
    return out;
  }, [nodes]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [...nodes];
    return nodes.filter((n) => {
      const anc = ancestorMetaById.get(n.id)?.searchHaystack ?? "";
      const summary = (n.summary ?? "").toLowerCase();
      return (
        n.id.toLowerCase().includes(q) ||
        n.name.toLowerCase().includes(q) ||
        summary.includes(q) ||
        n.kind.toLowerCase().includes(q) ||
        anc.includes(q)
      );
    });
  }, [nodes, query, ancestorMetaById]);

  const visibleMatches = useMemo(() => matches.slice(0, MAX_VISIBLE_MATCHES), [matches]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  const commit = (id: NodeId) => {
    onSelect(id);
    onClose();
  };

  return (
    <div
      ref={wrapRef}
      className="cx-search-popover"
      role="dialog"
      aria-label="快速定位节点"
      data-no-selection-note="true"
    >
      <div className="cx-search-input-row">
        <span className="cx-search-icon" aria-hidden="true">
          🔍
        </span>
        <input
          ref={inputRef}
          type="text"
          className="cx-input cx-search-input"
          aria-label="搜索节点 ID、名称或描述"
          placeholder="搜索节点 ID、名称或描述… (Enter 定位 / Esc 关闭)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(ev) => {
            if (ev.key === "ArrowDown") {
              ev.preventDefault();
              setActiveIndex((prev) => (visibleMatches.length === 0 ? 0 : (prev + 1) % visibleMatches.length));
            } else if (ev.key === "ArrowUp") {
              ev.preventDefault();
              setActiveIndex((prev) =>
                visibleMatches.length === 0 ? 0 : (prev - 1 + visibleMatches.length) % visibleMatches.length,
              );
            } else if (ev.key === "Enter") {
              if (ev.nativeEvent.isComposing) return;
              ev.preventDefault();
              const chosen = visibleMatches[activeIndex] ?? visibleMatches[0];
              if (chosen) commit(chosen.id);
            }
          }}
        />
        <button
          type="button"
          className="cx-btn cx-btn-sm"
          title="关闭节点搜索 (Esc)"
          aria-label="关闭节点搜索"
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <ul className="cx-search-list" role="listbox" aria-label="匹配节点列表">
        {visibleMatches.length === 0 ? (
          <li className="cx-search-empty cx-muted">没有匹配的节点</li>
        ) : (
          visibleMatches.map((n, idx) => {
            const status = n.kind === "module" ? n.maturity : n.kind;
            const parent = ancestorMetaById.get(n.id)?.breadcrumb || undefined;
            const isActive = idx === activeIndex;
            return (
              <li key={n.id} role="option" aria-selected={isActive}>
                <button
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  className={`cx-search-item ${isActive ? "active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => commit(n.id)}
                >
                  <NodeStatusIcon status={status} />
                  <span className="cx-search-item-main">
                    <strong className="cx-search-item-name">{n.name}</strong>
                    <code className="cx-search-item-id">{n.id}</code>
                  </span>
                  {parent ? <span className="cx-badge" title={`所属父模块：${parent}`}>⊂ {parent}</span> : null}
                </button>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}
