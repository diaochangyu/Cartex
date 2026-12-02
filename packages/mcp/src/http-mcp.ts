// Streamable HTTP MCP 服务端（赋能 ChatGPT 桌面版与远程/容器 MCP 客户端，ADR-0019）。
// 安全与稳定性设计：
// 1. 单进程共享唯一 CartexRuntime + Stateful 多会话池（上限 32 会话，LRU 淘汰 + 30min 空闲回收）；
// 2. 强制 appToolsMode: "disabled" + webCanvasFallback: false，绝不向 HTTP/隧道暴露人权写工具或画布写接口；
// 3. 默认自动生成 256-bit 随机 Bearer Token（仅显式 allowUnauthenticated 才免密），sha256 + timingSafeEqual 校验；
// 4. 仅监听 127.0.0.1（不监听 0.0.0.0），/health 不泄露本机路径。
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { CARTEX_VERSION } from "@cartex/core";
import { createCartexMcpServer, type CartexMcpInstance } from "./server.ts";
import { CartexRuntime, resolveCartexDir } from "./state.ts";
import { safeTokenEqual } from "./web-canvas.ts";

const MAX_SESSIONS = 32;
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;

export interface HttpMcpServerOptions {
  /** `.cartex/` 目录或仓库根目录路径。 */
  cartexDir: string;
  /** 仓库根目录；省略时取 `cartexDir` 的父目录。 */
  repoRoot?: string;
  /** 监听端口，默认 3847（传 0 由 OS 分配空闲端口）。 */
  port?: number;
  /** 监听地址，默认 "127.0.0.1"。 */
  host?: string;
  /** 可选自定义 Bearer Token；省略且未开启 allowUnauthenticated 时自动生成 256-bit 随机 Token。 */
  token?: string;
  /** 仅用于本地可信调试：显式允许免鉴权访问 `/mcp`（默认 false）。 */
  allowUnauthenticated?: boolean;
}

export interface HttpMcpServerHandle {
  readonly port: number;
  readonly host: string;
  readonly endpointUrl: string;
  readonly healthUrl: string;
  readonly authToken: string | null;
  readonly runtime: CartexRuntime;
  activeSessionCount(): number;
  close(): Promise<void>;
}

interface SessionEntry {
  sessionId: string;
  instance: CartexMcpInstance;
  transport: StreamableHTTPServerTransport;
  lastSeenAt: number;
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

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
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
        resolve(undefined);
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

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return null;
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() ?? null;
}

export async function startHttpMcpServer(options: HttpMcpServerOptions): Promise<HttpMcpServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 3847;
  const cartexDir = resolveCartexDir(options.cartexDir);
  const runtime = new CartexRuntime(cartexDir, options.repoRoot);
  const authToken = options.allowUnauthenticated
    ? null
    : options.token && options.token.trim().length > 0
      ? options.token.trim()
      : randomBytes(32).toString("hex");

  const sessions = new Map<string, SessionEntry>();

  const removeSession = async (sessionId: string): Promise<void> => {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    sessions.delete(sessionId);
    try {
      await entry.instance.close();
    } catch {
      // ignore close error
    }
  };

  const evictIfFull = async (): Promise<void> => {
    if (sessions.size < MAX_SESSIONS) return;
    let oldest: SessionEntry | null = null;
    for (const entry of sessions.values()) {
      if (!oldest || entry.lastSeenAt < oldest.lastSeenAt) oldest = entry;
    }
    if (oldest) {
      await removeSession(oldest.sessionId);
    }
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}:${requestedPort || 80}`);
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    // 1. 只读健康检查（不暴露本机路径）
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, transport: "streamable-http", version: CARTEX_VERSION });
      return;
    }

    if (pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    // 2. Bearer Token 鉴权（默认强制 Fail-Closed）；显式免密调试模式强制回环 Host/Origin 校验防 DNS Rebinding
    if (authToken !== null) {
      const provided = extractBearerToken(req);
      if (!safeTokenEqual(provided, authToken)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="cartex-mcp"');
        sendJson(res, 401, { error: "Unauthorized: valid Authorization Bearer token required" });
        return;
      }
    } else {
      const hostHeader = req.headers.host;
      const validHost = hostHeader === `127.0.0.1:${actualPort}` || hostHeader === `localhost:${actualPort}`;
      if (!validHost) {
        sendJson(res, 403, { error: "Forbidden host in unauthenticated loopback mode" });
        return;
      }
      const originHeader = req.headers.origin;
      if (originHeader !== undefined) {
        const validOrigin =
          originHeader === `http://127.0.0.1:${actualPort}` || originHeader === `http://localhost:${actualPort}`;
        if (!validOrigin) {
          sendJson(res, 403, { error: "Forbidden origin in unauthenticated loopback mode" });
          return;
        }
      }
    }

    const sessionIdHeader = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;

    // 3. POST /mcp — 新建会话（initialize）或路由至已有会话
    if (method === "POST") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        const code = e instanceof Error ? e.message : "";
        sendJson(res, code === "payload-too-large" ? 413 : 400, { error: code === "payload-too-large" ? "Payload too large" : "Invalid JSON" });
        return;
      }

      if (sessionIdHeader) {
        const entry = sessions.get(sessionIdHeader);
        if (!entry) {
          sendJson(res, 404, {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Session not found" },
            id: null,
          });
          return;
        }
        entry.lastSeenAt = Date.now();
        await entry.transport.handleRequest(req, res, body);
        return;
      }

      if (!isInitializeRequest(body)) {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Bad Request: No valid session ID provided" },
          id: null,
        });
        return;
      }

      await evictIfFull();

      const instance = createCartexMcpServer({
        cartexDir,
        ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
        runtime,
        allowDynamicRoots: false,
        appToolsMode: "disabled",
        webCanvasFallback: false,
      });

      let assignedSessionId: string | undefined;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          assignedSessionId = sid;
          sessions.set(sid, {
            sessionId: sid,
            instance,
            transport,
            lastSeenAt: Date.now(),
          });
        },
      });

      transport.onclose = () => {
        if (assignedSessionId) {
          sessions.delete(assignedSessionId);
        }
      };

      await instance.server.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    // 4. GET /mcp（SSE 下行流）与 DELETE /mcp（主动销毁会话）
    if (method === "GET" || method === "DELETE") {
      if (!sessionIdHeader) {
        sendJson(res, 400, { error: "Missing mcp-session-id header" });
        return;
      }
      const entry = sessions.get(sessionIdHeader);
      if (!entry) {
        sendJson(res, 404, { error: "Session not found" });
        return;
      }
      entry.lastSeenAt = Date.now();
      await entry.transport.handleRequest(req, res);
      if (method === "DELETE") {
        await removeSession(sessionIdHeader);
      }
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  });

  let actualPort = requestedPort;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", rejectListen);
      const addr = server.address() as AddressInfo | null;
      actualPort = addr?.port ?? requestedPort;
      resolveListen();
    });
  });

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of sessions) {
      if (now - entry.lastSeenAt > SESSION_IDLE_MS) {
        void removeSession(sid);
      }
    }
  }, 60_000);
  reaper.unref();

  return {
    port: actualPort,
    host,
    endpointUrl: `http://${host}:${actualPort}/mcp`,
    healthUrl: `http://${host}:${actualPort}/health`,
    authToken,
    runtime,
    activeSessionCount: () => sessions.size,
    async close() {
      clearInterval(reaper);
      const ids = [...sessions.keys()];
      for (const sid of ids) {
        await removeSession(sid);
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
