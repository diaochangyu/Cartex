import React, { useEffect, useRef, useState } from "react";
import type { Note, NoteTarget } from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";

export interface NoteDraftSeed {
  seq: number;
  target: NoteTarget;
  quote?: string;
}

export interface NoteTargetOption {
  key: string;
  label: string;
  target: NoteTarget;
}

export interface InlineNotesSectionProps {
  heading?: string;
  notes: Note[];
  defaultTarget: NoteTarget;
  targetOptions?: NoteTargetOption[];
  draftSeed?: NoteDraftSeed | null;
  repoRoot?: string;
  readOnly?: boolean;
  historyShortSha?: string;
  submittedNoteIds?: ReadonlySet<string>;
  onMarkNotesSubmitted?: (ids: readonly string[]) => void;
  bridge: HostBridge;
  onRefresh: () => Promise<void>;
  onError: (msg: string | null) => void;
}

const NOTE_STATUS_ORDER: Record<Note["status"], number> = {
  open: 0,
  addressed: 1,
  closed: 2,
  wontfix: 2,
};

/** 批注稳定展示排序：open → addressed → closed/wontfix，同状态按 created 倒序（缺 created 保持原序）。 */
export function sortNotesForDisplay(notes: readonly Note[]): Note[] {
  return notes
    .map((note, idx) => ({ note, idx }))
    .sort((a, b) => {
      const rankDiff = (NOTE_STATUS_ORDER[a.note.status] ?? 9) - (NOTE_STATUS_ORDER[b.note.status] ?? 9);
      if (rankDiff !== 0) return rankDiff;
      const ca = a.note.created;
      const cb = b.note.created;
      if (ca && cb && ca !== cb) return cb.localeCompare(ca);
      return a.idx - b.idx;
    })
    .map((entry) => entry.note);
}

export function serializeNoteTarget(t: NoteTarget): string {
  return JSON.stringify(t);
}

export function parseSerializedNoteTarget(raw: string): NoteTarget | null {
  try {
    const parsed = JSON.parse(raw) as NoteTarget;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.system === true) return { system: true };
    if (typeof parsed.edge === "string" && parsed.edge.length > 0) return { edge: parsed.edge };
    if (typeof parsed.node === "string" && parsed.node.length > 0) {
      return {
        node: parsed.node,
        ...(parsed.interface ? { interface: parsed.interface } : {}),
        ...(parsed.criterion ? { criterion: parsed.criterion } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function formatNoteTargetLabel(target: NoteTarget): string {
  if (target.system === true) return "[全局] 系统";
  if (target.edge) return `依赖 ${target.edge}`;
  if (target.interface) return `${target.node}#${target.interface}`;
  if (target.criterion) return `${target.node} 条款 ${target.criterion}`;
  return `节点 ${target.node ?? ""}`;
}

export function formatNotesForAiPrompt(notes: readonly Note[]): string {
  if (notes.length === 1) {
    const n = notes[0]!;
    return [
      "请处理以下 Cartex 架构批注（处理完成后请调用 `cartex_note(action: \"address\")` 标记待验收）：",
      "",
      `- **${n.id}**（目标：${formatNoteTargetLabel(n.target)}${n.title ? ` · ${n.title}` : ""}）`,
      n.body.trim(),
    ].join("\n");
  }
  const items = notes.map((n, idx) =>
    [
      `${idx + 1}. **${n.id}**（目标：${formatNoteTargetLabel(n.target)}${n.title ? ` · ${n.title}` : ""}）`,
      n.body.trim(),
    ].join("\n"),
  );
  return [
    `请一并处理以下 ${notes.length} 条未处理 Cartex 架构批注（每条处理完成后请调用 \`cartex_note(action: "address")\` 标记待验收）：`,
    "",
    ...items,
  ].join("\n\n");
}

export function InlineNotesSection({
  heading = "关联批注",
  notes,
  defaultTarget,
  targetOptions,
  draftSeed,
  repoRoot,
  readOnly = false,
  historyShortSha,
  submittedNoteIds,
  onMarkNotesSubmitted,
  bridge,
  onRefresh,
  onError,
}: InlineNotesSectionProps) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<NoteTarget>(defaultTarget);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [replyText, setReplyText] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerFormRef = useRef<HTMLFormElement | null>(null);
  const lastSeedSeqRef = useRef(0);

  const focusAndRevealComposer = () => {
    setTimeout(() => {
      composerFormRef.current?.scrollIntoView?.({ block: "end", behavior: "smooth" });
      textareaRef.current?.focus();
    }, 30);
  };

  const defaultKey = serializeNoteTarget(defaultTarget);
  useEffect(() => {
    setSelectedTarget(defaultTarget);
  }, [defaultKey]);

  useEffect(() => {
    if (!draftSeed || draftSeed.seq <= lastSeedSeqRef.current) return;
    lastSeedSeqRef.current = draftSeed.seq;
    setSelectedTarget(draftSeed.target);
    setComposerOpen(true);
    if (draftSeed.quote && draftSeed.quote.trim()) {
      const quoted = draftSeed.quote
        .trim()
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      setBody((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${quoted}\n\n` : `${quoted}\n\n`));
    }
    focusAndRevealComposer();
  }, [draftSeed]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    onError(null);
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const createNote = async (sendToAi: boolean) => {
    if (!body.trim()) return;
    setBusy(true);
    onError(null);
    try {
      const res = await bridge.updateNote({
        action: "create",
        target: selectedTarget,
        ...(title.trim() ? { title: title.trim() } : {}),
        body: body.trim(),
      });
      setTitle("");
      setBody("");
      setComposerOpen(false);
      await onRefresh();
      if (sendToAi) {
        await bridge.sendMessage(formatNotesForAiPrompt([res.note]), "current");
        onMarkNotesSubmitted?.([res.note.id]);
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const submitNotesToAi = async (targets: readonly Note[]) => {
    if (targets.length === 0) return;
    await run(async () => {
      await bridge.sendMessage(formatNotesForAiPrompt(targets), "current");
      onMarkNotesSubmitted?.(targets.map((n) => n.id));
    });
  };

  const handleCreate = async (ev: React.FormEvent) => {
    ev.preventDefault();
    await createNote(false);
  };

  const handleReply = async (id: string) => {
    const text = (replyText[id] ?? "").trim();
    if (!text) return;
    await run(() => bridge.updateNote({ action: "reply", id, body: text }));
    setReplyText((prev) => ({ ...prev, [id]: "" }));
  };

  const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
  const sortedNotes = sortNotesForDisplay(notes);
  const openCount = sortedNotes.filter((n) => n.status === "open" || n.status === "addressed").length;
  const unsubmittedOpenNotes = sortedNotes.filter((n) => n.status === "open" && !submittedNoteIds?.has(n.id));

  return (
    <div className="cx-section cx-inline-notes" data-no-selection-note="true">
      <div className="cx-inline-notes-head">
        <h4>
          {heading}（{openCount}/{sortedNotes.length}）
        </h4>
        <div className="cx-actions" style={{ marginTop: 0 }}>
          {!readOnly && caps.message && unsubmittedOpenNotes.length > 1 ? (
            <button
              type="button"
              className="cx-btn cx-btn-primary cx-btn-sm"
              disabled={busy}
              title={`将当前 ${unsubmittedOpenNotes.length} 条未提交批注一并发送给当前对话中的 AI 处理`}
              onClick={() => void submitNotesToAi(unsubmittedOpenNotes)}
            >
              ▶ 批量交给 AI ({unsubmittedOpenNotes.length})
            </button>
          ) : null}
          {!readOnly ? (
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              title={composerOpen ? "收起批注输入框" : "展开输入框以添加新批注"}
              onClick={() => {
                setComposerOpen((o) => !o);
                if (!composerOpen) {
                  setSelectedTarget(defaultTarget);
                  focusAndRevealComposer();
                }
              }}
            >
              {composerOpen ? "收起输入" : "+ 添加批注"}
            </button>
          ) : null}
        </div>
      </div>

      {!readOnly && composerOpen ? (
        <form ref={composerFormRef} className="cx-note-form cx-inline-composer" onSubmit={(e) => void handleCreate(e)}>
          <div className="cx-composer-target">
            <span className="cx-muted">挂载到：</span>
            {targetOptions && targetOptions.length > 1 ? (
              <select
                className="cx-select cx-select-sm"
                aria-label="选择批注目标"
                value={serializeNoteTarget(selectedTarget)}
                onChange={(e) => {
                  const next = parseSerializedNoteTarget(e.target.value);
                  if (next) setSelectedTarget(next);
                }}
              >
                {targetOptions.map((opt) => (
                  <option key={opt.key} value={serializeNoteTarget(opt.target)}>
                    {opt.label}
                  </option>
                ))}
              </select>
            ) : (
              <span className="cx-badge">{formatNoteTargetLabel(selectedTarget)}</span>
            )}
          </div>
          <input
            className="cx-input"
            placeholder="批注标题（可选）"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={busy}
          />
          <textarea
            ref={textareaRef}
            className="cx-textarea"
            rows={3}
            placeholder="输入批注内容…"
            title="输入批注内容（支持 Cmd/Ctrl + Enter 直接提交）"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!busy && body.trim()) {
                  void handleCreate(e as unknown as React.FormEvent);
                }
              }
            }}
            disabled={busy}
          />
          <div className="cx-actions">
            <button
              type="submit"
              className={`cx-btn cx-btn-sm ${caps.message ? "" : "cx-btn-primary"}`}
              title="仅保存此批注到 .cartex/notes/（可稍后批量交给 AI，支持 Cmd/Ctrl + Enter）"
              disabled={busy || !body.trim()}
            >
              提交批注
            </button>
            {caps.message ? (
              <button
                type="button"
                className="cx-btn cx-btn-primary cx-btn-sm"
                title="保存批注并立即发送到当前对话让 AI 处理"
                disabled={busy || !body.trim()}
                onClick={() => void createNote(true)}
              >
                ▶ 保存并交给 AI
              </button>
            ) : null}
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              title="取消并收起批注输入框"
              onClick={() => {
                setComposerOpen(false);
              }}
            >
              取消
            </button>
          </div>
        </form>
      ) : null}

      {sortedNotes.length === 0 ? (
        <p className="cx-muted">暂无批注（可点击上方「+ 添加批注」或划选详情文字直接批注）。</p>
      ) : (
        sortedNotes.map((n) => {
          const noteUri = repoRoot ? `file://${repoRoot.replace(/\/+$/, "")}/.cartex/notes/${n.id}.md` : undefined;
          const isProcessingByAi = !readOnly && n.status === "open" && Boolean(submittedNoteIds?.has(n.id));
          return (
            <div key={n.id} className="cx-card cx-inline-note-card">
              <div className="cx-card-head">
                <strong>{n.title ?? n.id}</strong>
                <span className="cx-badge">{n.status}</span>
                {isProcessingByAi ? <span className="cx-badge cx-badge-warn">⏳ AI 处理中</span> : null}
                <span className="cx-muted">{formatNoteTargetLabel(n.target)}</span>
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
                      disabled={busy}
                    />
                    <button
                      type="button"
                      className="cx-btn cx-btn-sm"
                      title="向此批注追加一条回复"
                      disabled={busy || !(replyText[n.id] ?? "").trim()}
                      onClick={() => void handleReply(n.id)}
                    >
                      回复
                    </button>
                  </>
                ) : null}
                {!readOnly && caps.message && n.status === "open" ? (
                  <button
                    type="button"
                    className={`cx-btn cx-btn-sm ${isProcessingByAi ? "" : "cx-btn-primary"}`}
                    title={isProcessingByAi ? "重新将此条批注发送给当前对话中的 AI" : "将此条批注直接发送到当前对话让 AI 立即处理"}
                    disabled={busy}
                    onClick={() => void submitNotesToAi([n])}
                  >
                    {isProcessingByAi ? "↻ 重新交给 AI" : "▶ 交给 AI"}
                  </button>
                ) : null}
                {caps.updateModelContext ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-sm"
                    title="将此批注内容附为 AI 对话的上下文胶囊"
                    disabled={busy}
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
                        className="cx-btn cx-btn-sm"
                        title="标记此批注已解决并关闭"
                        disabled={busy}
                        onClick={() => run(() => bridge.updateNote({ action: "close", id: n.id }))}
                      >
                        关闭
                      </button>
                      <button
                        type="button"
                        className="cx-btn cx-btn-sm"
                        title="标记此批注暂不处理 (wontfix)"
                        disabled={busy}
                        onClick={() => run(() => bridge.updateNote({ action: "wontfix", id: n.id }))}
                      >
                        Wontfix
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="cx-btn cx-btn-sm"
                      title="重新打开已关闭的批注"
                      disabled={busy}
                      onClick={() => run(() => bridge.updateNote({ action: "reopen", id: n.id }))}
                    >
                      重开
                    </button>
                  )
                ) : null}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
