import React, { useState } from "react";
import type { UpdateCheckResult } from "@cartex/core";

export interface UpgradePopoverProps {
  currentVersion: string;
  updateInfo: UpdateCheckResult | null;
  checking: boolean;
  upgrading: boolean;
  reconnectingMessage: string | null;
  upgradeError: string | null;
  upgradeNotice: string | null;
  readOnly: boolean;
  canInvokeUpgrade: boolean;
  onCheckNow: () => void;
  onStartUpgrade: () => void;
  onCopyCommand: (cmd: string) => void;
  onClose: () => void;
}

const MODE_LABEL: Record<string, string> = {
  "npm-global": "用户全局安装 (npm-global)",
  "agy-plugin": "Antigravity 插件",
  "claude-plugin": "Claude Code 插件",
  "source-dev": "本地源码开发态",
  unknown: "未知安装形态",
};

export function UpgradePopover({
  currentVersion,
  updateInfo,
  checking,
  upgrading,
  reconnectingMessage,
  upgradeError,
  upgradeNotice,
  readOnly,
  canInvokeUpgrade,
  onCheckNow,
  onStartUpgrade,
  onCopyCommand,
  onClose,
}: UpgradePopoverProps) {
  const [copied, setCopied] = useState(false);
  const env = updateInfo?.environment;
  const latest = updateInfo?.latestVersion ?? null;
  const hasUpdate = Boolean(updateInfo?.updateAvailable && latest);
  const canOneClick = Boolean(
    !readOnly && canInvokeUpgrade && hasUpdate && env?.mode === "npm-global" && env.canAutoUpgrade,
  );

  const handleCopy = (cmd: string) => {
    onCopyCommand(cmd);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="cx-upgrade-popover" role="dialog" aria-label="Cartex 版本与更新" data-no-selection-note="true">
      <div className="cx-upgrade-head">
        <strong>Cartex v{currentVersion}</strong>
        <div className="cx-upgrade-head-actions">
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            disabled={checking || upgrading}
            title="立即向 GitHub Releases 检查最新版本"
            onClick={onCheckNow}
          >
            {checking ? "检查中…" : "↻ 检查更新"}
          </button>
          <button type="button" className="cx-btn cx-btn-sm" aria-label="关闭版本面板" onClick={onClose}>
            ×
          </button>
        </div>
      </div>

      <div className="cx-upgrade-status">
        {updateInfo?.disabled ? (
          <span className="cx-muted">已通过 CARTEX_NO_UPDATE_CHECK 禁用自动更新检测</span>
        ) : updateInfo?.offline ? (
          <span className="cx-muted">当前离线或无法连接 GitHub Releases（可配置代理或离线 tarball 升级）</span>
        ) : hasUpdate && latest ? (
          <span className="cx-upgrade-new-badge">
            发现新版本 <strong>v{latest}</strong>
            {updateInfo?.releaseUrl ? (
              <>
                {" · "}
                <a href={updateInfo.releaseUrl} target="_blank" rel="noreferrer" className="cx-link">
                  查看说明
                </a>
              </>
            ) : null}
          </span>
        ) : updateInfo ? (
          <span className="cx-muted">✅ 当前已是最新版本 v{currentVersion}</span>
        ) : (
          <span className="cx-muted">{checking ? "正在检查更新…" : "点击「检查更新」获取最新版本信息"}</span>
        )}
      </div>

      {env ? (
        <div className="cx-upgrade-env">
          <div className="cx-muted">
            部署体检：{MODE_LABEL[env.mode] ?? env.mode}
            {env.npmPrefix ? ` · ${env.npmPrefix}` : ""}
            {env.systemdUnit ? ` · ${env.systemdUnit}` : ""}
            {env.canAutoRestart ? " · 支持平滑重启" : ""}
          </div>
          {env.reason ? <div className="cx-muted">{env.reason}</div> : null}
        </div>
      ) : null}

      {updateInfo?.releaseNotes ? (
        <pre className="cx-upgrade-notes">{updateInfo.releaseNotes}</pre>
      ) : null}

      {reconnectingMessage ? (
        <div className="cx-upgrade-banner cx-upgrade-banner-info" role="status">
          {reconnectingMessage}
        </div>
      ) : null}

      {upgradeNotice ? (
        <div className="cx-upgrade-banner cx-upgrade-banner-ok" role="status">
          {upgradeNotice}
        </div>
      ) : null}

      {upgradeError ? (
        <div className="cx-upgrade-banner cx-upgrade-banner-err" role="alert">
          {upgradeError}
        </div>
      ) : null}

      <div className="cx-upgrade-actions">
        {canOneClick && latest ? (
          <button
            type="button"
            className="cx-btn cx-btn-primary"
            disabled={upgrading || Boolean(reconnectingMessage)}
            onClick={onStartUpgrade}
          >
            {upgrading ? "正在下载校验并升级…" : `🚀 一键升级到 v${latest}`}
          </button>
        ) : env?.manualCommand ? (
          <div className="cx-upgrade-manual">
            <code className="cx-upgrade-cmd">{env.manualCommand}</code>
            <button
              type="button"
              className="cx-btn cx-btn-sm"
              onClick={() => handleCopy(env.manualCommand!)}
            >
              {copied ? "✓ 已复制" : "📋 复制"}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
