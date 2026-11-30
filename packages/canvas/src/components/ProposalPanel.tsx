import React, { useState } from "react";
import type { Proposal, ProposalOp } from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";

export interface ProposalPanelProps {
  proposals: readonly Proposal[];
  bridge: HostBridge;
  readOnly?: boolean;
  onRefresh: () => Promise<void>;
  onError: (msg: string) => void;
}

function summarizeOp(op: ProposalOp): { title: string; detail?: string; danger?: boolean } {
  switch (op.op) {
    case "create_node":
      return {
        title: `create_node ${op.node.id} (${op.node.kind})`,
        detail: `${op.node.name}${op.node.kind === "module" && op.node.verify_cmd ? ` · verify_cmd: ${op.node.verify_cmd}` : ""}`,
        danger: op.node.kind === "module" && Boolean(op.node.verify_cmd),
      };
    case "update_node": {
      const keys = Object.keys(op.patch);
      const hasCmd = "verify_cmd" in op.patch;
      const cmdPart = hasCmd ? ` · ⚠️ verify_cmd=${String(op.patch.verify_cmd)}` : "";
      return {
        title: `update_node ${op.id}`,
        detail: `字段: ${keys.join(", ")}${cmdPart}`,
        danger: hasCmd || "interfaces" in op.patch,
      };
    }
    case "delete_node":
      return { title: `delete_node ${op.id}`, danger: true };
    case "create_edge":
      return { title: `create_edge ${op.edge.id}`, detail: `${op.edge.from} → ${op.edge.to}` };
    case "update_edge":
      return { title: `update_edge ${op.id}`, detail: `字段: ${Object.keys(op.patch).join(", ")}` };
    case "delete_edge":
      return { title: `delete_edge ${op.id}`, danger: true };
    case "update_system":
      return { title: "update_system", detail: `字段: ${Object.keys(op.patch).join(", ")}`, danger: true };
    case "write_contract":
      return {
        title: `write_contract ${op.path}`,
        detail: op.content.slice(0, 120).replace(/\s+/g, " "),
        danger: true,
      };
  }
}

export function ProposalPanel({ proposals, bridge, readOnly = false, onRefresh, onError }: ProposalPanelProps) {
  const [selectedOps, setSelectedOps] = useState<Record<string, number[]>>({});
  const [conflictIds, setConflictIds] = useState<Record<string, "approve" | "revert">>({});
  const [autoNotifyAi, setAutoNotifyAi] = useState(() => bridge.mode !== "web");

  const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
  const active = proposals.filter((p) => p.status === "pending" || p.status === "applied");
  const history = proposals.filter((p) => p.status !== "pending" && p.status !== "applied").slice(0, 8);

  const toggleOp = (proposalId: string, idx: number, total: number) => {
    setSelectedOps((prev) => {
      const current = prev[proposalId] ?? Array.from({ length: total }, (_, i) => i);
      const next = current.includes(idx) ? current.filter((x) => x !== idx) : [...current, idx].sort((a, b) => a - b);
      return { ...prev, [proposalId]: next };
    });
  };

  const run = async (
    fn: () => Promise<unknown>,
    proposalId?: string,
    kind?: "approve" | "revert",
    notifyOnSuccess = false,
  ) => {
    try {
      await fn();
      if (proposalId) {
        setConflictIds((prev) => {
          const next = { ...prev };
          delete next[proposalId];
          return next;
        });
      }
      await onRefresh();
      if (notifyOnSuccess && proposalId && caps.message && autoNotifyAi) {
        try {
          await bridge.sendMessage(`我已在 Cartex 画布批准提议 ${proposalId}，请继续后续工作。`, "current");
        } catch (notifyErr) {
          onError(notifyErr instanceof Error ? notifyErr.message : String(notifyErr));
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (proposalId && kind && (msg.includes("冲突") || msg.includes("force"))) {
        setConflictIds((prev) => ({ ...prev, [proposalId]: kind }));
      }
      onError(msg);
    }
  };

  return (
    <div className="cx-proposals">
      <div className="cx-inline-notes-head">
        <h4>待审提议（{active.length}）</h4>
        {!readOnly && caps.message ? (
          <label className="cx-auto-notify-toggle" title="批准提议后自动向当前对话发送消息，通知 AI 继续后续工作">
            <input
              type="checkbox"
              checked={autoNotifyAi}
              onChange={(ev) => setAutoNotifyAi(ev.target.checked)}
            />
            <span>批准后自动通知 AI 继续</span>
          </label>
        ) : null}
      </div>
      {readOnly ? <p className="cx-muted">当前为历史只读快照，无法审阅或修改提议。</p> : null}
      {active.length === 0 ? <p className="cx-muted">当前没有待审或待阅提议。</p> : null}
      {active.map((p) => {
        const picked = selectedOps[p.id] ?? p.ops.map((_, i) => i);
        const conflict = conflictIds[p.id];
        return (
          <div key={p.id} className="cx-card">
            <div className="cx-card-head">
              <strong>{p.id}</strong>
              <span className="cx-badge">{p.zone}</span>
              <span className="cx-badge">{p.status}</span>
            </div>
            <p>{p.reason}</p>
            <ul className="cx-list">
              {p.ops.map((op, i) => {
                const info = summarizeOp(op);
                return (
                  <li key={i} className={info.danger ? "cx-op-danger" : undefined}>
                    {p.status === "pending" && !readOnly ? (
                      <label>
                        <input type="checkbox" checked={picked.includes(i)} onChange={() => toggleOp(p.id, i, p.ops.length)} />
                        <code>{info.title}</code>
                      </label>
                    ) : (
                      <code>{info.title}</code>
                    )}
                    {info.detail ? <div className="cx-muted">{info.detail}</div> : null}
                  </li>
                );
              })}
            </ul>
            {!readOnly ? (
              <div className="cx-actions">
                <button
                  type="button"
                  className="cx-btn cx-btn-primary"
                  title="批准此提议中的全部变更操作"
                  onClick={() => run(() => bridge.reviewProposal({ proposalId: p.id, decision: "approve" }), p.id, "approve", true)}
                >
                  全部批准
                </button>
                {p.status === "pending" && p.ops.length > 1 ? (
                  <button
                    type="button"
                    className="cx-btn"
                    title="仅批准上方已勾选的操作子集"
                    disabled={picked.length === 0}
                    onClick={() =>
                      run(
                        () => bridge.reviewProposal({ proposalId: p.id, decision: "approve_partial", opIndices: picked }),
                        p.id,
                        "approve",
                        true,
                      )
                    }
                  >
                    部分批准({picked.length})
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cx-btn cx-btn-danger"
                  title="驳回此提议，不采纳其变更"
                  onClick={() => run(() => bridge.reviewProposal({ proposalId: p.id, decision: "reject" }))}
                >
                  驳回
                </button>
                {p.status === "applied" ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-danger"
                    title="将 draft 区已先落盘的提议回滚至应用前快照"
                    onClick={() => run(() => bridge.reviewProposal({ proposalId: p.id, decision: "revert" }), p.id, "revert")}
                  >
                    一键撤回
                  </button>
                ) : null}
                {conflict ? (
                  <button
                    type="button"
                    className="cx-btn cx-btn-danger"
                    title="忽略文件哈希冲突强制执行该决策"
                    onClick={() =>
                      run(
                        () => bridge.reviewProposal({ proposalId: p.id, decision: conflict, force: true }),
                        p.id,
                        conflict,
                        conflict === "approve",
                      )
                    }
                  >
                    强制{conflict === "revert" ? "撤回" : "确认"}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}

      {history.length > 0 ? (
        <div className="cx-section">
          <h4>历史记录</h4>
          <ul className="cx-list">
            {history.map((p) => (
              <li key={p.id}>
                <code>{p.id}</code> [{p.status}] {p.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
