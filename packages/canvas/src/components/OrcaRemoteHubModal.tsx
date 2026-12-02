import React, { useEffect, useState } from "react";
import type {
  OrcaConfigureRemoteHubInput,
  OrcaConfigureRemoteHubOutput,
  OrcaTestRemoteHubInput,
  OrcaTestRemoteHubOutput,
} from "../bridge/types.ts";

declare const __CARTEX_VERSION__: string | undefined;

export interface OrcaRemoteHubModalProps {
  mode: "remote_hub" | "local_cli_missing";
  hostId?: string | null;
  initialHubUrl?: string;
  errorMessage?: string | null;
  inline?: boolean;
  onTest?: (input: OrcaTestRemoteHubInput) => Promise<OrcaTestRemoteHubOutput>;
  onSave?: (input: OrcaConfigureRemoteHubInput) => Promise<OrcaConfigureRemoteHubOutput>;
  onRetry?: () => void;
  onClose?: () => void;
  onNotice?: (message: string) => void;
}

function validateHubUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "请输入远程 Cartex Hub 地址（如 https://cartex.example.com 或 http://127.0.0.1:4193）";
  if (!/^https?:\/\//i.test(trimmed)) return "Hub 地址必须以 http:// 或 https:// 开头";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Hub 地址格式无效，请检查后重试";
  }
  if (parsed.username || parsed.password) {
    return "Hub 地址禁止包含内嵌用户名或密码";
  }
  if (parsed.search || parsed.hash) {
    return "Hub 地址不得包含查询参数或锚点";
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  if (parsed.protocol === "http:" && !isLoopback) {
    return "远程 Hub 地址必须使用 https://（仅本机回环 127.0.0.1 / localhost / [::1] 允许 http://）";
  }
  return null;
}

const VER = typeof __CARTEX_VERSION__ === "string" && __CARTEX_VERSION__ ? __CARTEX_VERSION__ : "0.1.7";
const LOCAL_INSTALL_CMD = `npm i -g https://github.com/diaochangyu/Cartex/releases/download/v${VER}/cartex-${VER}.tgz`;

export function OrcaRemoteHubModal({
  mode,
  hostId,
  initialHubUrl = "",
  errorMessage,
  inline = false,
  onTest,
  onSave,
  onRetry,
  onClose,
  onNotice,
}: OrcaRemoteHubModalProps) {
  const [hubUrl, setHubUrl] = useState(initialHubUrl);
  const [token, setToken] = useState("");
  const [basicAuthUser, setBasicAuthUser] = useState("");
  const [basicAuthPass, setBasicAuthPass] = useState("");
  const [showBasicAuth, setShowBasicAuth] = useState(() => /basic auth|nginx|401/i.test(errorMessage ?? ""));
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const trimmedHostId = hostId?.trim() ?? "";
  const hasRemoteHost = Boolean(trimmedHostId && trimmedHostId !== "local");

  useEffect(() => {
    setHubUrl(initialHubUrl);
    setToken("");
    setBasicAuthUser("");
    setBasicAuthPass("");
    setStatusMsg(null);
  }, [trimmedHostId, initialHubUrl, mode]);

  useEffect(() => {
    if (/basic auth|nginx|401/i.test(errorMessage ?? "")) {
      setShowBasicAuth(true);
    }
  }, [errorMessage]);

  const handleTest = async () => {
    if (!onTest || testing || !hasRemoteHost) return;
    const err = validateHubUrl(hubUrl);
    if (err) {
      setStatusMsg({ kind: "err", text: err });
      return;
    }
    setTesting(true);
    setStatusMsg(null);
    try {
      const trimmedToken = token.trim();
      const trimmedUser = basicAuthUser.trim();
      const res = await onTest({
        hostId: trimmedHostId,
        hubUrl: hubUrl.trim(),
        ...(trimmedToken ? { token: trimmedToken } : {}),
        ...(trimmedUser && basicAuthPass ? { basicAuthUser: trimmedUser, basicAuthPass } : {}),
      });
      if (res.ok) {
        setStatusMsg({
          kind: "ok",
          text: `连接成功${res.version ? `（Cartex v${res.version}）` : ""}`,
        });
      } else {
        const msg = res.error || "连接测试失败，请检查地址与 Token";
        if (/basic auth|nginx|401/i.test(msg)) setShowBasicAuth(true);
        setStatusMsg({ kind: "err", text: msg });
      }
    } catch (e) {
      setStatusMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!onSave || saving || !hasRemoteHost) return;
    const err = validateHubUrl(hubUrl);
    if (err) {
      setStatusMsg({ kind: "err", text: err });
      return;
    }
    setSaving(true);
    setStatusMsg(null);
    try {
      const trimmedToken = token.trim();
      const trimmedUser = basicAuthUser.trim();
      const res = await onSave({
        hostId: trimmedHostId,
        hubUrl: hubUrl.trim(),
        ...(trimmedToken ? { token: trimmedToken } : {}),
        ...(trimmedUser && basicAuthPass ? { basicAuthUser: trimmedUser, basicAuthPass } : {}),
      });
      if (res.ok) {
        setStatusMsg({ kind: "ok", text: "配置已保存，正在重新连接…" });
        onRetry?.();
        onClose?.();
      } else {
        setStatusMsg({ kind: "err", text: res.error || "保存配置失败" });
      }
    } catch (e) {
      setStatusMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    if (!onSave || saving || !hasRemoteHost) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await onSave({
        hostId: trimmedHostId,
        hubUrl: "",
        clear: true,
      });
      if (res.ok) {
        setHubUrl("");
        setToken("");
        setBasicAuthUser("");
        setBasicAuthPass("");
        setStatusMsg({ kind: "ok", text: "已清除此远程主机的 Hub 配置。" });
      } else {
        setStatusMsg({ kind: "err", text: res.error || "清除配置失败" });
      }
    } catch (e) {
      setStatusMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const handleCopyInstallCmd = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(LOCAL_INSTALL_CMD)
        .then(() => onNotice?.(`已复制安装命令：${LOCAL_INSTALL_CMD}`))
        .catch(() => onNotice?.(`请运行：${LOCAL_INSTALL_CMD}`));
    } else {
      onNotice?.(`请运行：${LOCAL_INSTALL_CMD}`);
    }
  };

  const card = (
    <div
      className={`cx-orca-card ${inline ? "cx-orca-card-inline" : "cx-orca-card-modal"}`}
      role="dialog"
      aria-label={mode === "local_cli_missing" ? "未找到本地 Cartex CLI" : "配置远程 Cartex Hub"}
      data-no-selection-note="true"
    >
      <div className="cx-orca-card-head">
        <strong>
          {mode === "local_cli_missing" ? "⚠️ 未检测到本地 Cartex CLI" : "🌐 远程 Cartex Hub 连接配置"}
        </strong>
        {onClose ? (
          <button
            type="button"
            className="cx-btn cx-btn-sm"
            aria-label="关闭配置窗口"
            onClick={onClose}
          >
            ×
          </button>
        ) : null}
      </div>

      {errorMessage ? (
        <div className="cx-upgrade-banner cx-upgrade-banner-err">{errorMessage}</div>
      ) : null}

      {mode === "local_cli_missing" ? (
        <div className="cx-orca-card-body">
          <p className="cx-muted" style={{ margin: 0, lineHeight: 1.5 }}>
            本地工作区需要通过 <code>cartex</code> CLI 启动架构地图服务。请先全局安装，或在 Orca 插件设置中填写{" "}
            <code>cartexBinPath</code>：
          </p>
          <div className="cx-upgrade-manual">
            <code className="cx-upgrade-cmd">{LOCAL_INSTALL_CMD}</code>
            <button type="button" className="cx-btn cx-btn-sm" onClick={handleCopyInstallCmd}>
              复制
            </button>
          </div>
          {onRetry ? (
            <div className="cx-actions">
              <button type="button" className="cx-btn cx-btn-primary" onClick={onRetry}>
                ↻ 重试检测并连接
              </button>
            </div>
          ) : null}
        </div>
      ) : !hasRemoteHost ? (
        <div className="cx-orca-card-body">
          <div className="cx-orca-host-row">
            <span className="cx-muted">当前环境</span>
            <code className="cx-badge cx-badge-info">本地工作区（local）</code>
          </div>
          <p className="cx-muted" style={{ margin: 0, lineHeight: 1.5 }}>
            本地工作区由本机 <code>cartex</code> CLI 自动驱动，无需配置远程 Hub。切换到远程 SSH / 服务器工作区后，可在此为该远程主机绑定专属 Cartex Hub 地址与加密访问令牌。
          </p>
        </div>
      ) : (
        <form className="cx-orca-card-body" onSubmit={(ev) => void handleSave(ev)}>
          <div className="cx-orca-host-row">
            <span className="cx-muted">远程主机</span>
            <code className="cx-badge cx-badge-info">{trimmedHostId}</code>
          </div>

          <label className="cx-orca-field">
            <span className="cx-muted">Hub URL</span>
            <input
              type="url"
              className="cx-input"
              aria-label="Hub URL"
              placeholder="https://cartex.example.com 或 http://127.0.0.1:4193"
              value={hubUrl}
              onChange={(e) => setHubUrl(e.target.value)}
            />
          </label>

          <label className="cx-orca-field">
            <span className="cx-muted">访问令牌（Write / Read Token，可选）</span>
            <input
              type="password"
              className="cx-input"
              aria-label="访问令牌"
              placeholder="填入 cartex serve 输出的 Token（留空保持已存）"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>

          <details
            open={showBasicAuth}
            onToggle={(e) => setShowBasicAuth((e.currentTarget as HTMLDetailsElement).open)}
            style={{ marginTop: 4 }}
          >
            <summary className="cx-muted" style={{ cursor: "pointer", fontSize: 12, userSelect: "none" }}>
              🔐 反向代理 Basic Auth（Nginx 启用密码保护时填写）
            </summary>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
              <label className="cx-orca-field">
                <span className="cx-muted">代理用户名</span>
                <input
                  type="text"
                  className="cx-input"
                  aria-label="代理用户名"
                  placeholder="Nginx Basic Auth 用户名"
                  value={basicAuthUser}
                  onChange={(e) => setBasicAuthUser(e.target.value)}
                />
              </label>
              <label className="cx-orca-field">
                <span className="cx-muted">代理密码</span>
                <input
                  type="password"
                  className="cx-input"
                  aria-label="代理密码"
                  placeholder="Nginx Basic Auth 密码（加密存入钥匙串）"
                  value={basicAuthPass}
                  onChange={(e) => setBasicAuthPass(e.target.value)}
                />
              </label>
            </div>
          </details>

          {statusMsg ? (
            <div
              className={`cx-upgrade-banner ${
                statusMsg.kind === "ok" ? "cx-upgrade-banner-ok" : "cx-upgrade-banner-err"
              }`}
              role="status"
            >
              {statusMsg.text}
            </div>
          ) : null}

          <div className="cx-actions">
            {onTest ? (
              <button
                type="button"
                className="cx-btn"
                disabled={testing || saving}
                onClick={() => void handleTest()}
              >
                {testing ? "测试中…" : "测试连接"}
              </button>
            ) : null}
            {onSave ? (
              <button
                type="submit"
                className="cx-btn cx-btn-primary"
                disabled={saving || testing}
              >
                {saving ? "保存中…" : "保存并连接"}
              </button>
            ) : null}
            {onSave ? (
              <button
                type="button"
                className="cx-btn cx-btn-danger"
                disabled={saving || testing}
                onClick={() => void handleClear()}
              >
                清除配置
              </button>
            ) : null}
          </div>
        </form>
      )}
    </div>
  );

  if (inline) {
    return <div className="cx-orca-inline-wrap">{card}</div>;
  }
  return (
    <div
      className="cx-orca-backdrop"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose?.();
      }}
    >
      {card}
    </div>
  );
}
