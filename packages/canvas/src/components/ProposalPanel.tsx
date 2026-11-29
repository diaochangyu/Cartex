import React, { useState } from "react";
import type { Proposal } from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";

export interface ProposalPanelProps {
  proposals: readonly Proposal[];
  bridge: HostBridge;
  onRefresh: () => Promise<void>;
  onError: (msg: string) => void;
}

export function ProposalPanel({ proposals, bridge, onRefresh, onError }: ProposalPanelProps) {
  const [selectedOps, setSelectedOps] = useState<Record<string, number[]>>({});

  const active = proposals.filter((p) => p.status === "pending" || p.status === "applied");
  const history = proposals.filter((p) => p.status !== "pending" && p.status !== "applied").slice(0, 8);

  const toggleOp = (proposalId: string, idx: number, total: number) => {
    setSelectedOps((prev) => {
      const current = prev[proposalId] ?? Array.from({ length: total }, (_, i) => i);
      const next = current.includes(idx) ? current.filter((x) => x !== idx) : [...current, idx].sort((a, b) => a - b);
      return { ...prev, [proposalId]: next };
    });
  };

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="cx-proposals">
      <h4>待审提议（{active.length}）</h4>
      {active.length === 0 ? <p className="cx-muted">当前没有待审或待阅提议。</p> : null}
      {active.map((p) => {
        const picked = selectedOps[p.id] ?? p.ops.map((_, i) => i);
        return (
          <div key={p.id} className="cx-card">
            <div className="cx-card-head">
              <strong>{p.id}</strong>
              <span className="cx-badge">{p.zone}</span>
              <span className="cx-badge">{p.status}</span>
            </div>
            <p>{p.reason}</p>
            <ul className="cx-list">
              {p.ops.map((op, i) => (
                <li key={i}>
                  {p.status === "pending" ? (
                    <label>
                      <input type="checkbox" checked={picked.includes(i)} onChange={() => toggleOp(p.id, i, p.ops.length)} />
                      <code>{op.op}</code>
                    </label>
                  ) : (
                    <code>{op.op}</code>
                  )}
                </li>
              ))}
            </ul>
            <div className="cx-actions">
              <button
                type="button"
                className="cx-btn cx-btn-primary"
                onClick={() => run(() => bridge.reviewProposal({ proposalId: p.id, decision: "approve" }))}
              >
                全部批准
              </button>
              {p.status === "pending" && p.ops.length > 1 ? (
                <button
                  type="button"
                  className="cx-btn"
                  disabled={picked.length === 0}
                  onClick={() =>
                    run(() => bridge.reviewProposal({ proposalId: p.id, decision: "approve_partial", opIndices: picked }))
                  }
                >
                  部分批准({picked.length})
                </button>
              ) : null}
              <button
                type="button"
                className="cx-btn cx-btn-danger"
                onClick={() => run(() => bridge.reviewProposal({ proposalId: p.id, decision: "reject" }))}
              >
                驳回
              </button>
              {p.status === "applied" ? (
                <button
                  type="button"
                  className="cx-btn cx-btn-danger"
                  onClick={() => run(() => bridge.reviewProposal({ proposalId: p.id, decision: "revert" }))}
                >
                  一键撤回
                </button>
              ) : null}
            </div>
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
