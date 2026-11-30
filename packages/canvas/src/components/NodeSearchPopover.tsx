import React, { useEffect, useMemo, useRef, useState } from "react";
import type { CartexNode, NodeId } from "@cartex/core";
import { NodeStatusIcon } from "./NodeStatusIcon.tsx";

export interface NodeSearchPopoverProps {
  nodes: readonly CartexNode[];
  onSelect: (id: NodeId) => void;
  onClose: () => void;
}

export function NodeSearchPopover({ nodes, onSelect, onClose }: NodeSearchPopoverProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && wrapRef.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [onClose]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [...nodes];
    return nodes.filter((n) => {
      const parent = n.kind === "module" && n.parent ? n.parent.toLowerCase() : "";
      const summary = (n.summary ?? "").toLowerCase();
      return (
        n.id.toLowerCase().includes(q) ||
        n.name.toLowerCase().includes(q) ||
        summary.includes(q) ||
        n.kind.toLowerCase().includes(q) ||
        parent.includes(q)
      );
    });
  }, [nodes, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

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
              setActiveIndex((prev) => (matches.length === 0 ? 0 : (prev + 1) % matches.length));
            } else if (ev.key === "ArrowUp") {
              ev.preventDefault();
              setActiveIndex((prev) => (matches.length === 0 ? 0 : (prev - 1 + matches.length) % matches.length));
            } else if (ev.key === "Enter") {
              if (ev.nativeEvent.isComposing) return;
              ev.preventDefault();
              const chosen = matches[activeIndex] ?? matches[0];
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
        {matches.length === 0 ? (
          <li className="cx-search-empty cx-muted">没有匹配的节点</li>
        ) : (
          matches.slice(0, 30).map((n, idx) => {
            const status = n.kind === "module" ? n.maturity : n.kind;
            const parent = n.kind === "module" ? n.parent : undefined;
            const isActive = idx === activeIndex;
            return (
              <li key={n.id} role="option" aria-selected={isActive}>
                <button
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
