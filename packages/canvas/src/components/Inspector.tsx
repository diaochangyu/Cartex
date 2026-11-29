import React from "react";
import type { CanvasState, CartexNode } from "@cartex/core";
import type { HostBridge } from "../bridge/types.ts";

export interface InspectorProps {
  state: CanvasState;
  node: CartexNode | null;
  bridge: HostBridge;
  onRefresh: () => Promise<void>;
  onError: (msg: string) => void;
}

export function resolveRepoFilePath(repoRoot: string | undefined, relOrAbs: string): string {
  if (relOrAbs.startsWith("file://") || relOrAbs.startsWith("/")) return relOrAbs;
  if (!repoRoot) return relOrAbs;
  return `${repoRoot.replace(/\/+$/, "")}/${relOrAbs.replace(/^\/+/, "")}`;
}

export function Inspector({ state, node, bridge, onRefresh, onError }: InspectorProps) {
  if (!node) {
    return (
      <div className="cx-panel-empty">
        <p>点击画布中的节点查看详情与治理操作。</p>
        <p className="cx-muted">原则（未自动检测）：</p>
        <ul>
          {state.system.principles.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      </div>
    );
  }

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const maturity = node.kind === "module" ? node.maturity : null;
  const cov = state.coverage[node.id];
  const nodeFileUri = `file://${resolveRepoFilePath(state.repoRoot, `.cartex/nodes/${node.id}.yaml`)}`;
  const unreviewedEdges = state.edges.filter((e) => !e.reviewed && (e.from === node.id || e.to === node.id));

  return (
    <div className="cx-inspector">
      <div className="cx-section">
        <h3>
          {node.name} <span className="cx-badge">{maturity ?? node.kind}</span>
        </h3>
        <div className="cx-muted">
          ID: <code>{node.id}</code> · origin: {node.origin} · reviewed: {String(node.reviewed)}
        </div>
        {node.summary ? <p>{node.summary}</p> : null}
        {!node.reviewed ? (
          <div className="cx-actions">
            <button
              type="button"
              className="cx-btn"
              onClick={() => run(() => bridge.markReviewed({ entityKind: "node", id: node.id, reviewed: true }))}
            >
              标记已阅
            </button>
          </div>
        ) : null}
      </div>

      {node.kind === "module" ? (
        <div className="cx-section">
          <h4>成熟度治理（人权）</h4>
          <div className="cx-actions">
            {node.maturity === "draft" ? (
              <button type="button" className="cx-btn cx-btn-primary" onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "lock" }))}>
                锁定
              </button>
            ) : null}
            {node.maturity === "locked" || node.maturity === "verified" || node.maturity === "stale" ? (
              <button type="button" className="cx-btn" onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "unlock" }))}>
                解冻
              </button>
            ) : null}
            {node.maturity === "stale" ? (
              <button
                type="button"
                className="cx-btn cx-btn-primary"
                onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "confirm_no_impact" }))}
              >
                确认无影响（恢复锁定）
              </button>
            ) : null}
            {node.maturity !== "deprecated" ? (
              <button type="button" className="cx-btn cx-btn-danger" onClick={() => run(() => bridge.setMaturity({ nodeId: node.id, action: "deprecate" }))}>
                废弃
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {unreviewedEdges.length > 0 ? (
        <div className="cx-section">
          <h4>待阅关联依赖（{unreviewedEdges.length}）</h4>
          <ul className="cx-list">
            {unreviewedEdges.map((e) => (
              <li key={e.id}>
                <code>{e.id}</code>
                <button
                  type="button"
                  className="cx-link"
                  onClick={() => run(() => bridge.markReviewed({ entityKind: "edge", id: e.id, reviewed: true }))}
                >
                  标记已阅
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {(() => {
        const caps = bridge.getCapabilities?.() ?? { message: true, updateModelContext: true };
        if (!caps.updateModelContext && !caps.message) return null;
        return (
          <div className="cx-section">
            <h4>宿主协作</h4>
            <div className="cx-actions">
              {caps.updateModelContext ? (
                <button
                  type="button"
                  className="cx-btn"
                  onClick={() =>
                    run(() =>
                      bridge.updateModelContext(
                        `[Cartex 节点] ${node.id}（${node.name}，${maturity ?? node.kind}）：${node.summary ?? ""}`,
                        nodeFileUri,
                      ),
                    )
                  }
                >
                  附为上下文胶囊
                </button>
              ) : null}
              {caps.message ? (
                <>
                  <button
                    type="button"
                    className="cx-btn"
                    onClick={() =>
                      run(() =>
                        bridge.sendMessage(`请使用 cartex_slice("${node.id}") 查看模块 ${node.id} 的上下文并协助处理。`, "current"),
                      )
                    }
                  >
                    发到本会话
                  </button>
                  <button
                    type="button"
                    className="cx-btn"
                    onClick={() =>
                      run(() => bridge.sendMessage(`[Cartex 派发] 请负责模块 ${node.id}，先调用 cartex_slice("${node.id}")。`, "new"))
                    }
                  >
                    派发新会话
                  </button>
                </>
              ) : null}
            </div>
          </div>
        );
      })()}

      {node.kind === "module" && node.criteria.length > 0 ? (
        <div className="cx-section">
          <h4>验收条款（{node.criteria.length}）</h4>
          <ul className="cx-list">
            {node.criteria.map((c) => {
              const cStatus = cov?.criteria.find((x) => x.criterion === c.id)?.status;
              return (
                <li key={c.id} className="cx-criterion">
                  <label>
                    <input
                      type="checkbox"
                      checked={c.confirmed}
                      onChange={(ev) =>
                        run(() => bridge.confirmCriterion({ nodeId: node.id, criterionId: c.id, confirmed: ev.target.checked }))
                      }
                    />
                    <strong>{c.id}</strong>: {c.text}
                  </label>
                  {cStatus ? <span className="cx-badge">{cStatus}</span> : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {node.kind !== "spike" && node.interfaces.length > 0 ? (
        <div className="cx-section">
          <h4>接口与契约</h4>
          <ul className="cx-list">
            {node.interfaces.map((iface) => (
              <li key={iface.id}>
                <strong>{iface.id}</strong> [{iface.level}]：{iface.summary}
                {iface.contract ? (
                  <button
                    type="button"
                    className="cx-link"
                    onClick={() => run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, `.cartex/${iface.contract}`)))}
                  >
                    打开契约
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {node.kind === "module" && node.public.length > 0 ? (
        <div className="cx-section">
          <h4>公开入口</h4>
          <ul className="cx-list">
            {node.public.map((p) => (
              <li key={p}>
                <button type="button" className="cx-link" onClick={() => run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, p)))}>
                  {p}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {node.kind === "module" && node.docs.length > 0 ? (
        <div className="cx-section">
          <h4>关联文档</h4>
          <ul className="cx-list">
            {node.docs.map((d, i) => (
              <li key={i}>
                <button type="button" className="cx-link" onClick={() => run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, d.path)))}>
                  {d.path}{d.anchor ? `#${d.anchor}` : ""}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {node.kind === "spike" && node.evidence ? (
        <div className="cx-section">
          <h4>探索证据</h4>
          <button
            type="button"
            className="cx-link"
            onClick={() => run(() => bridge.openFile(resolveRepoFilePath(state.repoRoot, node.evidence!)))}
          >
            {node.evidence}
          </button>
        </div>
      ) : null}
    </div>
  );
}
