import React, { useState } from "react";
import type { NodeId, Note, NoteTarget } from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";
import { formatNotesForAiPrompt } from "./InlineNotesSection.tsx";
import { toFileUri } from "./Inspector.tsx";

export function parseEdgeEnds(edgeId: string): { from: NodeId; to: NodeId } | null {
  const m = /^([a-z0-9]+(?:-[a-z0-9]+)*)--(?:depends|accesses|informs)--([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(edgeId);
  return m ? { from: m[1]!, to: m[2]! } : null;
}

export interface NotePanelProps {
  notes: readonly Note[];
  selectedNodeId: NodeId | null;
  repoRoot?: string;
  readOnly?: boolean;
  historyShortSha?: string;
  bridge: HostBridge;
  onJumpToTarget?: (target: NoteTarget) => void;
  onRefresh: () => Promise<void>;
  onError: (msg: string) => void;
}

function formatTarget(n: Note): string {
  if (n.target.system === true) return "[全局] 系统";
  if (n.target.edge) return `edge:${n.target.edge}`;
  const base = n.target.node ?? "";
  if (n.target.interface) return `${base}#${n.target.interface}`;
  if (n.target.criterion) return `${base}[AC:${n.target.criterion}]`;
  return base;
}

function edgeTouchesNode(edgeId: string, nodeId: NodeId): boolean {
  const parsed = parseEdgeEnds(edgeId);
  return parsed !== null && (parsed.from === nodeId || parsed.to === nodeId);
}

export function NotePanel({
  notes,
  selectedNodeId,
  repoRoot,
  readOnly = false,
  historyShortSha,
  bridge,
  onJumpToTarget,
  onRefresh,
  onError,
}: NotePanelProps) {
  const [draftBody, setDraftBody] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [scope, setScope] = useState<"all" | "selected">("all");
  const [replyText, setReplyText] = useState<Record<string, string>>({});

  const effectiveScope = selectedNodeId ? scope : "all";
  const filtered =
    effectiveScope === "selected" && selectedNodeId
      ? notes.filter(
          (n) =>
            n.target.node === selectedNodeId ||
            (n.target.edge !== undefined && edgeTouchesNode(n.target.edge, selectedNodeId)),
        )
      : [...notes];

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const createNote = async (sendToAi: boolean) => {
    if (!draftBody.trim()) return;
    const target: NoteTarget = selectedNodeId ? { node: selectedNodeId } : { system: true };
    await run(async () => {
      const res = await bridge.updateNote({
        action: "create",
        target,
        ...(draftTitle.trim() ? { title: draftTitle.trim() } : {}),
        body: draftBody.trim(),
      });
      if (sendToAi) {
        await bridge.sendMessage(formatNotesForAiPrompt([res.note]), "current");
      }
      setDraftBody("");
      setDraftTitle("");
    });
  };

  const handleCreate = async (ev: React.FormEvent) => {
    ev.preventDefault();
    await createNote(false);
  };

  const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
  const openFilteredNotes = filtered.filter((n) => n.status === "open");

  const handleReply = async (noteId: string) => {
    const body = (replyText[noteId] ?? "").trim();
    if (!body) return;
    await run(async () => {
      await bridge.updateNote({ action: "reply", id: noteId, body });
      setReplyText((prev) => ({ ...prev, [noteId]: "" }));
    });
  };

  return (
    <div className="cx-notes" data-no-selection-note="true">
      <div className="cx-inline-notes-head">
        <h4>批注收件箱（{filtered.length}）</h4>
        <div className="cx-actions" style={{ marginTop: 0 }}>
          {!readOnly && caps.message && openFilteredNotes.length > 0 ? (
            <button
              type="button"
              className="cx-btn cx-btn-primary cx-btn-sm"
              title={`将当前 ${openFilteredNotes.length} 条未处理批注一并发送给当前对话中的 AI 处理`}
              onClick={() => void run(() => bridge.sendMessage(formatNotesForAiPrompt(openFilteredNotes), "current"))}
            >
              ▶ 批量提交给 AI ({openFilteredNotes.length})
            </button>
          ) : null}
          {selectedNodeId ? (
          <div className="cx-panel-tabs">
            <button
              type="button"
              className={`cx-tab ${effectiveScope === "all" ? "active" : ""}`}
              onClick={() => setScope("all")}
            >
              全部
            </button>
            <button
              type="button"
              className={`cx-tab ${effectiveScope === "selected" ? "active" : ""}`}
              onClick={() => setScope("selected")}
            >
              {selectedNodeId}
            </button>
          </div>
        ) : null}
        </div>
      </div>

      {!readOnly ? (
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
            placeholder={selectedNodeId ? `为 ${selectedNodeId} 写批注…` : "写一条系统级全局批注…"}
            value={draftBody}
            onChange={(e) => setDraftBody(e.target.value)}
          />
          <div className="cx-actions" style={{ marginTop: 0 }}>
            <button type="submit" className={`cx-btn ${caps.message ? "" : "cx-btn-primary"}`} disabled={!draftBody.trim()}>
              {selectedNodeId ? `添加到 ${selectedNodeId}` : "添加全局批注"}
            </button>
            {caps.message ? (
              <button
                type="button"
                className="cx-btn cx-btn-primary"
                title="保存批注并立即发送到当前对话让 AI 处理"
                disabled={!draftBody.trim()}
                onClick={() => void createNote(true)}
              >
                ▶ 保存并交给 AI
              </button>
            ) : null}
          </div>
        </form>
      ) : (
        <p className="cx-muted">当前为历史只读快照，批注仅供查阅。</p>
      )}

      {filtered.length === 0 ? <p className="cx-muted">暂无批注。</p> : null}
      {filtered.map((n) => {
        const noteUri = toFileUri(repoRoot, `.cartex/notes/${n.id}.md`);
        return (
          <div key={n.id} className="cx-card">
            <div className="cx-card-head">
              <strong>{n.title ?? n.id}</strong>
              <span className="cx-badge">{n.status}</span>
              <span className="cx-badge">{n.author}</span>
            </div>
            <div className="cx-muted">
              目标：
              {onJumpToTarget ? (
                <button type="button" className="cx-link" onClick={() => onJumpToTarget(n.target)}>
                  {formatTarget(n)}
                </button>
              ) : (
                formatTarget(n)
              )}
            </div>
            <pre className="cx-note-body">{n.body}</pre>
            <div className="cx-actions">
              {!readOnly ? (
                <>
                  <input
                    className="cx-input"
                    placeholder="回复内容…"
                    value={replyText[n.id] ?? ""}
                    onChange={(e) => setReplyText((prev) => ({ ...prev, [n.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="cx-btn"
                    title="向此批注追加一条回复"
                    disabled={!(replyText[n.id] ?? "").trim()}
                    onClick={() => void handleReply(n.id)}
                  >
                    回复
                  </button>
                </>
              ) : null}
              {!readOnly && caps.message && n.status === "open" ? (
                <button
                  type="button"
                  className="cx-btn cx-btn-primary"
                  title="将此条批注直接发送到当前对话让 AI 立即处理"
                  onClick={() => void run(() => bridge.sendMessage(formatNotesForAiPrompt([n]), "current"))}
                >
                  ▶ 交给 AI
                </button>
              ) : null}
              {caps.updateModelContext ? (
                <button
                  type="button"
                  className="cx-btn"
                  title="将此批注内容附为 AI 对话的上下文胶囊"
                  onClick={() =>
                    run(() =>
                      bridge.updateModelContext(
                        `${historyShortSha ? `[历史快照 @${historyShortSha}] ` : ""}[Cartex 批注 ${n.id}] ${n.body.trim()}`,
                        readOnly ? undefined : noteUri,
                      ),
                    )
                  }
                >
                  附为胶囊
                </button>
              ) : null}
              {!readOnly ? (
                n.status === "open" || n.status === "addressed" ? (
                  <>
                    <button
                      type="button"
                      className="cx-btn"
                      title="标记此批注已解决并关闭"
                      onClick={() => run(() => bridge.updateNote({ action: "close", id: n.id }))}
                    >
                      关闭
                    </button>
                    <button
                      type="button"
                      className="cx-btn"
                      title="标记此批注暂不处理 (wontfix)"
                      onClick={() => run(() => bridge.updateNote({ action: "wontfix", id: n.id }))}
                    >
                      Wontfix
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="cx-btn"
                    title="重新打开已关闭的批注"
                    onClick={() => run(() => bridge.updateNote({ action: "reopen", id: n.id }))}
                  >
                    重开
                  </button>
                )
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
