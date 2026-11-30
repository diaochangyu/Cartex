import React, { useEffect, useState } from "react";
import type { NoteTarget } from "@cartex/core";
import { parseSerializedNoteTarget, serializeNoteTarget } from "./InlineNotesSection.tsx";

export interface SelectionNotePopoverProps {
  containerRef: React.RefObject<HTMLElement | null>;
  fallbackTarget: NoteTarget;
  onAnnotateSelection: (target: NoteTarget, quote: string) => void;
  /** 由外部统一协调 Esc 优先级时传入：同步气泡开关状态并响应外部关闭信号。 */
  onOpenChange?: (open: boolean) => void;
  dismissSeq?: number;
}

interface PopoverState {
  quote: string;
  target: NoteTarget;
  left: number;
  top: number;
  below: boolean;
}

function isEditableOrExcluded(node: Node | null): boolean {
  const el = node instanceof HTMLElement ? node : node?.parentElement ?? null;
  if (!el) return true;
  if (el.closest("input, textarea, select, [contenteditable='true'], [data-no-selection-note]")) {
    return true;
  }
  return false;
}

export function SelectionNotePopover({
  containerRef,
  fallbackTarget,
  onAnnotateSelection,
  onOpenChange,
  dismissSeq = 0,
}: SelectionNotePopoverProps) {
  const [pop, setPop] = useState<PopoverState | null>(null);
  const fallbackKey = serializeNoteTarget(fallbackTarget);
  const externallyCoordinated = onOpenChange !== undefined;

  useEffect(() => {
    onOpenChange?.(pop !== null);
  }, [pop, onOpenChange]);

  useEffect(() => {
    if (dismissSeq > 0) setPop(null);
  }, [dismissSeq]);

  useEffect(() => {
    setPop(null);
  }, [fallbackKey]);

  useEffect(() => {
    let selectionTimer: ReturnType<typeof setTimeout> | null = null;
    const clearSelectionTimer = () => {
      if (selectionTimer !== null) {
        clearTimeout(selectionTimer);
        selectionTimer = null;
      }
    };

    const captureSelection = () => {
      clearSelectionTimer();
      const container = containerRef.current;
      if (!container) {
        setPop(null);
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setPop(null);
        return;
      }
      const quote = sel.toString().trim();
      if (quote.length < 2) {
        setPop(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const ancestor = range.commonAncestorContainer;
      if (!container.contains(ancestor)) {
        setPop(null);
        return;
      }
      if (isEditableOrExcluded(sel.anchorNode) || isEditableOrExcluded(sel.focusNode) || isEditableOrExcluded(ancestor)) {
        setPop(null);
        return;
      }

      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setPop(null);
        return;
      }

      // 统一对 commonAncestorContainer 查找最近 data-note-target：单条款命中 criterion，跨条款自动回退公共父级
      const ancestorEl = ancestor instanceof HTMLElement ? ancestor : ancestor.parentElement;
      const targetAttr = ancestorEl?.closest<HTMLElement>("[data-note-target]")?.dataset.noteTarget;
      const target = (targetAttr ? parseSerializedNoteTarget(targetAttr) : null) ?? fallbackTarget;

      const below = rect.top < 44;
      const vw = window.innerWidth || 400;
      const vh = window.innerHeight || 600;
      const left = Math.max(76, Math.min(vw - 76, rect.left + rect.width / 2));
      const rawTop = below ? rect.bottom + 6 : rect.top - 34;
      const top = Math.max(8, Math.min(vh - 38, rawTop));

      setPop({ quote: quote.slice(0, 300), target, left, top, below });
    };

    const dismiss = () => {
      clearSelectionTimer();
      setPop(null);
    };
    const onSelectionChange = () => {
      clearSelectionTimer();
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setPop(null);
        return;
      }
      // 窄沙箱 iframe 拖选越界松手时 mouseup 落在父窗口，靠防抖后的 selectionchange 兜底捕获与更新
      selectionTimer = setTimeout(() => {
        selectionTimer = null;
        captureSelection();
      }, 120);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") dismiss();
    };

    document.addEventListener("mouseup", captureSelection);
    document.addEventListener("keyup", captureSelection);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("scroll", dismiss, true);
    if (!externallyCoordinated) {
      window.addEventListener("keydown", onKeyDown);
    }

    return () => {
      clearSelectionTimer();
      document.removeEventListener("mouseup", captureSelection);
      document.removeEventListener("keyup", captureSelection);
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("scroll", dismiss, true);
      if (!externallyCoordinated) {
        window.removeEventListener("keydown", onKeyDown);
      }
    };
  }, [containerRef, fallbackTarget, externallyCoordinated]);

  if (!pop) return null;

  return (
    <div
      className={`cx-selection-popover ${pop.below ? "cx-selection-popover-below" : ""}`}
      style={{ left: pop.left, top: pop.top }}
      data-no-selection-note="true"
    >
      <button
        type="button"
        className="cx-btn cx-btn-primary cx-btn-sm"
        // 阻止 mousedown 清空浏览器选区导致气泡提前卸载
        onMouseDown={(ev) => ev.preventDefault()}
        onClick={() => {
          const { target, quote } = pop;
          setPop(null);
          window.getSelection()?.removeAllRanges();
          onAnnotateSelection(target, quote);
        }}
      >
        💬 批注选中内容
      </button>
    </div>
  );
}
