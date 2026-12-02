// 零外部依赖的本地 HTTP/SSE Web 画布服务（供非 MCP-App 终端与 `cartex serve` 使用，ADR-0019）。
// 安全设计：
// 1. 严格绑定 127.0.0.1（默认动态空闲端口 0，多 Orca worktree 互不冲突）；
// 2. 读写双 256-bit 随机 Token：readToken 仅允许只读/重扫 4 项工具，writeToken 允许全部 11 项；
// 3. 按端口隔离的 HttpOnly Cookie（cartex_sid_<port>）支撑 F5 刷新与 EventSource；
// 4. POST /api/app/:toolName 读取请求体前强制校验 Host、Origin（必填）、X-Cartex-Token 与 <=2MiB 体积上限。
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { WebCanvasClientConfig } from "@cartex/core";
import { loadCanvasHtml } from "./resource.ts";
import type { CartexRuntime } from "./state.ts";
import { READONLY_APP_TOOL_NAMES, executeAppTool } from "./tools-app.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface WebCanvasServerOptions {
  /** 监听端口，默认 0（由 OS 分配空闲端口）。 */
  port?: number;
  /** 监听地址，默认 "127.0.0.1"。 */
  host?: string;
  /**
   * 可选反向代理公网入口（支持逗号分隔多个入口以兼容校内 443 / 校外 8443 双入口，
   * 如 `https://orca.example.com/cartex,https://orca.example.com:8443/cartex`），
   * 仅显式配置时加入 Host/Origin 严格白名单并支持子路径路由与 Secure Cookie。
   */
  publicOrigin?: string;
  /** 可选固定人权写 Token（>= 16 字符；供常驻 Hub 固定书签使用，省略则每次启动随机生成 256-bit Token）。 */
  token?: string;
}

interface ParsedPublicOrigin {
  origin: string;
  host: string;
  basePath: string;
  baseUrl: string;
  isHttps: boolean;
}

function parsePublicOrigins(raw: string | undefined): ParsedPublicOrigin[] {
  if (!raw || !raw.trim()) return [];
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const out: ParsedPublicOrigin[] = [];
  for (const part of parts) {
    let parsed: URL;
    try {
      parsed = new URL(part);
    } catch {
      throw new Error(`无效的 --public-origin：${part}（示例：https://cartex.example.com 或 https://example.com/cartex）`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`--public-origin 仅支持 http:// 或 https:// 协议：${part}`);
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    out.push({
      origin: parsed.origin,
      host: parsed.host,
      basePath,
      baseUrl: `${parsed.origin}${basePath}`,
      isHttps: parsed.protocol === "https:",
    });
  }
  return out;
}

export interface WebCanvasServerHandle {
  readonly port: number;
  readonly host: string;
  readonly baseUrl: string;
  readonly readToken: string;
  readonly writeToken: string;
  /** 只读画布链接（可供 cartex_canvas 安全返回给模型或 Orca 嵌入式浏览器）。 */
  readonly readUrl: string;
  /** 完整人权治理链接（仅打印给人或由本机进程直接打开浏览器，绝不返回给 LLM）。 */
  readonly writeUrl: string;
  close(): Promise<void>;
}

function sha256Buf(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function safeTokenEqual(a: string | undefined | null, b: string): boolean {
  if (!a || !b) return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function matchPublicByHost(
  hostHeader: string | undefined,
  publicConfigs: readonly ParsedPublicOrigin[],
): ParsedPublicOrigin | null {
  if (!hostHeader) return null;
  const lower = hostHeader.toLowerCase();
  return publicConfigs.find((c) => c.host.toLowerCase() === lower) ?? null;
}

function isAllowedHost(
  hostHeader: string | undefined,
  port: number,
  publicConfigs: readonly ParsedPublicOrigin[],
): boolean {
  if (!hostHeader) return false;
  if (hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`) return true;
  return matchPublicByHost(hostHeader, publicConfigs) !== null;
}

function isAllowedOrigin(
  originHeader: string | undefined,
  port: number,
  publicConfigs: readonly ParsedPublicOrigin[],
): boolean {
  if (!originHeader) return false;
  if (originHeader === `http://127.0.0.1:${port}` || originHeader === `http://localhost:${port}`) return true;
  const lower = originHeader.toLowerCase();
  return publicConfigs.some((c) => c.origin.toLowerCase() === lower);
}

function injectWebConfig(html: string, config: WebCanvasClientConfig): string {
  const safeJson = JSON.stringify(config).replace(/</g, "\\u003c");
  const script = `<script>window.__CARTEX_WEB_CONFIG__=${safeJson};</script>`;
  const headIdx = html.search(/<head\b[^>]*>/i);
  if (headIdx !== -1) {
    const endOfHeadTag = html.indexOf(">", headIdx);
    if (endOfHeadTag !== -1) {
      return `${html.slice(0, endOfHeadTag + 1)}${script}${html.slice(endOfHeadTag + 1)}`;
    }
  }
  return `${script}${html}`;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.destroy();
        reject(new Error("payload-too-large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("invalid-json"));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** 尝试用系统默认浏览器打开 URL（静默失败，不阻断主流程）。 */
export function openBrowserUrl(url: string): boolean {
  try {
    const platform = process.platform;
    let cmd: string;
    let args: string[];
    if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function startWebCanvasServer(
  runtime: CartexRuntime,
  options: WebCanvasServerOptions = {},
): Promise<WebCanvasServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const publicConfigs = parsePublicOrigins(options.publicOrigin);
  const primaryPublic = publicConfigs[0] ?? null;
  const customToken = options.token?.trim();
  if (customToken !== undefined && customToken.length > 0 && customToken.length < 16) {
    throw new Error("--token 长度至少为 16 个字符，以保证人权治理通道安全");
  }
  const hasFixedToken = Boolean(customToken && customToken.length >= 16);
  const writeToken = hasFixedToken ? customToken! : randomBytes(32).toString("hex");
  const readToken = hasFixedToken
    ? createHash("sha256").update(`cartex-read:${writeToken}`).digest("hex")
    : randomBytes(32).toString("hex");
  runtime.setAutoRestartCapability({ hasFixedPort: requestedPort > 0, hasFixedToken });

  const sseClients = new Set<ServerResponse>();
  let actualPort = requestedPort;
  let lastBroadcastVersion = runtime.getVersion();
  let lastBroadcastFocusSeq = runtime.getFocusRequest()?.seq ?? 0;

  const resolveRole = (token: string | undefined | null): "write" | "read" | null => {
    if (safeTokenEqual(token, writeToken)) return "write";
    if (safeTokenEqual(token, readToken)) return "read";
    return null;
  };

  const broadcastEvent = (event: string, data: Record<string, unknown>) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const server: Server = createServer(async (req, res) => {
    const hostHeader = req.headers.host;
    if (!isAllowedHost(hostHeader, actualPort, publicConfigs)) {
      sendJson(res, 403, { error: "Forbidden host" });
      return;
    }

    const matchedPublic = matchPublicByHost(hostHeader, publicConfigs);
    const forwardedHost = typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"] : undefined;
    const activePublic =
      matchedPublic ??
      matchPublicByHost(forwardedHost, publicConfigs) ??
      (typeof req.headers["x-forwarded-proto"] === "string" ? primaryPublic : null);

    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);
    const rawPathname = reqUrl.pathname;
    const activeBasePath = activePublic?.basePath ?? primaryPublic?.basePath ?? "";
    const pathname =
      activeBasePath && (rawPathname === activeBasePath || rawPathname.startsWith(`${activeBasePath}/`))
        ? rawPathname.slice(activeBasePath.length) || "/"
        : rawPathname;
    const method = (req.method ?? "GET").toUpperCase();
    const cookieName = `cartex_sid_${actualPort}`;
    const isPublicRequest = activePublic !== null;

    // 1. GET / — 返回画布 HTML，写入按端口隔离的 HttpOnly Cookie，并注入 WebCanvasClientConfig
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const queryToken = reqUrl.searchParams.get("token");
      const cookieToken = parseCookies(req.headers.cookie)[cookieName];
      const token = queryToken ?? cookieToken ?? undefined;
      const role = resolveRole(token);
      if (!role || !token) {
        sendJson(res, 403, { error: "Missing or invalid Cartex session token" });
        return;
      }

      const { html } = loadCanvasHtml(runtime);
      const baseUrl = activePublic ? activePublic.baseUrl : `http://${hostHeader}`;
      const injected = injectWebConfig(html, {
        token,
        baseUrl,
        readOnly: role === "read",
        port: actualPort,
      });

      const cookiePath = activePublic?.basePath ? activePublic.basePath : "/";
      const useSecureCookie = Boolean(
        (isPublicRequest && activePublic?.isHttps) || req.headers["x-forwarded-proto"] === "https",
      );
      const cookieHeader = `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=${cookiePath}${useSecureCookie ? "; Secure" : ""}`;

      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": cookieHeader,
        "Content-Security-Policy":
          "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:;",
      });
      res.end(injected);
      return;
    }

    // 2. GET /api/events — SSE 实时推送状态版本与聚焦请求
    if (method === "GET" && pathname === "/api/events") {
      const queryToken = reqUrl.searchParams.get("token");
      const cookieToken = parseCookies(req.headers.cookie)[cookieName];
      const role = resolveRole(queryToken ?? cookieToken);
      if (!role) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ version: runtime.getVersion(), readOnly: role === "read" })}\n\n`);
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    // 3. POST /api/app/:toolName — 严格校验 Origin + X-Cartex-Token + 权限 + 体积上限
    if (method === "POST" && pathname.startsWith("/api/app/")) {
      if (!isAllowedOrigin(req.headers.origin, actualPort, publicConfigs)) {
        sendJson(res, 403, { error: "Forbidden origin" });
        return;
      }
      const headerToken = typeof req.headers["x-cartex-token"] === "string" ? req.headers["x-cartex-token"] : undefined;
      const role = resolveRole(headerToken);
      if (!role) {
        sendJson(res, 403, { error: "Invalid X-Cartex-Token" });
        return;
      }

      const toolName = decodeURIComponent(pathname.slice("/api/app/".length));
      if (role === "read" && !READONLY_APP_TOOL_NAMES.has(toolName)) {
        sendJson(res, 403, {
          error: `只读链接禁止调用写工具 ${toolName}，请使用完整人权治理链接。`,
        });
        return;
      }

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        const code = e instanceof Error ? e.message : "";
        if (code === "payload-too-large") {
          sendJson(res, 413, { error: "Payload too large (limit 2 MiB)" });
          return;
        }
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }

      if (
        role === "read" &&
        toolName === "cartex_app_get_state" &&
        body &&
        typeof body === "object" &&
        ("switchRepoRoot" in body || "pinWorkspace" in body || "refreshWorkspaces" in body)
      ) {
        sendJson(res, 403, { error: "只读链接禁止切换、锁定或强制刷新服务端工作区缓存。" });
        return;
      }

      if (
        role === "read" &&
        toolName === "cartex_app_get_worktree_overlay" &&
        body &&
        typeof body === "object" &&
        "force" in body
      ) {
        body = { ...(body as Record<string, unknown>), force: false };
      }

      const result = await executeAppTool(runtime, toolName, body);
      if (!result.isError && !READONLY_APP_TOOL_NAMES.has(toolName)) {
        lastBroadcastVersion = runtime.getVersion();
        broadcastEvent("version", { version: lastBroadcastVersion });
      }
      sendJson(res, result.isError ? 400 : 200, result);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", rejectListen);
      const addr = server.address() as AddressInfo | null;
      actualPort = addr?.port ?? requestedPort;
      resolveListen();
    });
  });

  // 有活跃 SSE 客户端时每 2 秒巡检版本、聚焦与中小仓自动重扫（unref 防止阻塞退出）
  const pollTimer = setInterval(() => {
    if (sseClients.size === 0) return;
    try {
      runtime.onCanvasPoll();
      const ver = runtime.getVersion();
      const focusReq = runtime.getFocusRequest();
      if (focusReq && focusReq.seq > lastBroadcastFocusSeq) {
        lastBroadcastFocusSeq = focusReq.seq;
        broadcastEvent("focus", { seq: focusReq.seq, focus: focusReq.focus, mode: focusReq.mode });
      }
      if (ver !== lastBroadcastVersion) {
        lastBroadcastVersion = ver;
        broadcastEvent("version", { version: ver });
      }
    } catch {
      // 巡检偶发异常不中断服务
    }
  }, 2000);
  pollTimer.unref();

  const baseUrl = primaryPublic ? primaryPublic.baseUrl : `http://${host}:${actualPort}`;
  const readUrl = `${baseUrl}/?token=${readToken}`;
  const writeUrl = `${baseUrl}/?token=${writeToken}`;

  return {
    port: actualPort,
    host,
    baseUrl,
    readToken,
    writeToken,
    readUrl,
    writeUrl,
    async close() {
      clearInterval(pollTimer);
      for (const client of sseClients) {
        try {
          client.end();
          client.destroy();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
