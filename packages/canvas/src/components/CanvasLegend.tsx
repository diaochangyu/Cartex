import React, { useEffect, useRef } from "react";
import { NODE_STATUS_META, NodeStatusIcon, type NodeStatusKey } from "./NodeStatusIcon.tsx";

export interface CanvasLegendProps {
  onClose: () => void;
  isolatedDeprecatedCount?: number;
  showIsolatedDeprecated?: boolean;
  onToggleShowIsolatedDeprecated?: () => void;
}

const MATURITY_KEYS: NodeStatusKey[] = ["verified", "locked", "draft", "stale", "deprecated", "unreviewed"];

export function CanvasLegend({
  onClose,
  isolatedDeprecatedCount = 0,
  showIsolatedDeprecated = false,
  onToggleShowIsolatedDeprecated,
}: CanvasLegendProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && wrapRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-legend-trigger]")) return;
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [onClose]);

  return (
    <div
      ref={wrapRef}
      className="cx-legend-popover"
      role="dialog"
      aria-label="画布图例"
      data-no-selection-note="true"
    >
      <div className="cx-legend-head">
        <strong>画布图例</strong>
        <button
          type="button"
          className="cx-btn cx-btn-sm"
          title="关闭图例 (Esc)"
          aria-label="关闭图例"
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <div className="cx-legend-section">
        <div className="cx-legend-subtitle">成熟度状态（SVG 图标）</div>
        <ul className="cx-legend-list">
          {MATURITY_KEYS.map((key) => {
            const meta = NODE_STATUS_META[key];
            return (
              <li key={key} className="cx-legend-item">
                <NodeStatusIcon status={key} />
                <span className="cx-legend-label">
                  {meta.labelZh} <code>{meta.labelEn}</code>
                </span>
                <span className="cx-muted">{meta.description}</span>
              </li>
            );
          })}
        </ul>
      </div>

      {isolatedDeprecatedCount > 0 && onToggleShowIsolatedDeprecated ? (
        <div className="cx-legend-section">
          <div className="cx-legend-subtitle">显示过滤</div>
          <label className="cx-auto-notify-toggle">
            <input
              type="checkbox"
              checked={showIsolatedDeprecated}
              onChange={onToggleShowIsolatedDeprecated}
            />
            <span>显示孤立废弃节点（{isolatedDeprecatedCount}）</span>
          </label>
        </div>
      ) : null}

      <div className="cx-legend-section">
        <div className="cx-legend-subtitle">节点类型与形状</div>
        <ul className="cx-legend-list">
          <li className="cx-legend-item">
            <span className="cx-legend-swatch cx-legend-swatch-module" aria-hidden="true" />
            <span className="cx-legend-label">模块 <code>module</code></span>
            <span className="cx-muted">实线圆角卡片，左侧色条示成熟度</span>
          </li>
          <li className="cx-legend-item">
            <NodeStatusIcon status="data" />
            <span className="cx-legend-label">数据 <code>data</code></span>
            <span className="cx-muted">大圆角胶囊，持久化存储/资产</span>
          </li>
          <li className="cx-legend-item">
            <NodeStatusIcon status="external" />
            <span className="cx-legend-label">外部 <code>external</code></span>
            <span className="cx-muted">虚线边框，第三方包或外部服务</span>
          </li>
          <li className="cx-legend-item">
            <NodeStatusIcon status="spike" />
            <span className="cx-legend-label">探索 <code>spike</code></span>
            <span className="cx-muted">临时实验节点，正式包禁引用</span>
          </li>
        </ul>
      </div>

      <div className="cx-legend-section">
        <div className="cx-legend-subtitle">连线语义</div>
        <ul className="cx-legend-list">
          <li className="cx-legend-item">
            <span className="cx-legend-line cx-legend-line-solid" aria-hidden="true" />
            <span className="cx-legend-label">实线</span>
            <span className="cx-muted">常规声明依赖 / 代码已实证</span>
          </li>
          <li className="cx-legend-item">
            <span className="cx-legend-line cx-legend-line-dashed" aria-hidden="true" />
            <span className="cx-legend-label">虚线</span>
            <span className="cx-muted">informs 参考 / 对账无法观测或未落地</span>
          </li>
          <li className="cx-legend-item">
            <span className="cx-legend-line cx-legend-line-danger" aria-hidden="true" />
            <span className="cx-legend-label">红 / 琥珀脉冲</span>
            <span className="cx-muted">现实多出、规则违规、穿透或契约未对齐</span>
          </li>
        </ul>
      </div>
    </div>
  );
}
