import React, { useState } from "react";
import type { NodeId, Note } from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";

export interface NotePanelProps {
  notes: readonly Note[];
  selectedNodeId: NodeId | null;
  bridge: HostBridge;
  onRefresh: () => Promise<void>;
  onError: (msg: string) => void;
}

export function NotePanel({ notes, selectedNodeId, bridge, onRefresh, onError }: NotePanelProps) {
  const [draftBody, setDraftBody] = useState("");
  const [draftTitle, setDraftTitle] = useState("");

  const filtered = selectedNodeId ? notes.filter((n) => n.target.node === selectedNodeId) : [...notes];

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCreate = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!selectedNodeId || !draftBody.trim()) return;
    await run(async () => {
      await bridge.updateNote({
        action: "create",
        target: { node: selectedNodeId },
        ...(draftTitle.trim() ? { title: draftTitle.trim() } : {}),
        body: draftBody.trim(),
      });
      setDraftBody("");
      setDraftTitle("");
    });
  };

  return (
    <div className="cx-notes">
      <h4>批注{selectedNodeId ? `（${selectedNodeId}）` : "（全部）"}</h4>
      {selectedNodeId ? (
        <form className="cx-note-form" onSubmit={handleCreate}>
          <input
            className="cx-input"
            placeholder="标题（可选）"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
          />
          <textarea
            className="cx-textarea"
            rows={2}
            placeholder={`为 ${selectedNodeId} 写批注…`}
            value={draftBody}
            onChange={(e) => setDraftBody(e.target.value)}
          />
          <button type="submit" className="cx-btn cx-btn-primary" disabled={!draftBody.trim()}>
            添加批注
          </button>
        </form>
      ) : (
        <p className="cx-muted">选中画布节点后可新建批注。</p>
      )}

      {filtered.length === 0 ? <p className="cx-muted">暂无批注。</p> : null}
      {filtered.map((n) => (
        <div key={n.id} className="cx-card">
          <div className="cx-card-head">
            <strong>{n.title ?? n.id}</strong>
            <span className="cx-badge">{n.status}</span>
            <span className="cx-badge">{n.author}</span>
          </div>
          <pre className="cx-note-body">{n.body}</pre>
          <div className="cx-actions">
            <button
              type="button"
              className="cx-btn"
              onClick={() => run(() => bridge.updateModelContext(`[Cartex 批注 ${n.id}] ${n.body.trim()}`))}
            >
              附为胶囊
            </button>
            {n.status === "open" || n.status === "addressed" ? (
              <>
                <button type="button" className="cx-btn" onClick={() => run(() => bridge.updateNote({ action: "close", id: n.id }))}>
                  关闭
                </button>
                <button type="button" className="cx-btn" onClick={() => run(() => bridge.updateNote({ action: "wontfix", id: n.id }))}>
                  Wontfix
                </button>
              </>
            ) : (
              <button type="button" className="cx-btn" onClick={() => run(() => bridge.updateNote({ action: "reopen", id: n.id }))}>
                重开
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
