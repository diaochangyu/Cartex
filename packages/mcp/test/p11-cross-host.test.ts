// P11 跨宿主安全隔离、读写双 Token Web 画布服务与 Streamable HTTP 多会话 MCP 测试。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  APP_TOOL_NAMES,
  CANVAS_MIME_TYPE,
  CANVAS_RESOURCE_URI,
  MODEL_TOOL_NAMES,
  CartexRuntime,
  createCartexMcpServer,
  scanHubWorkspaces,
  selectInitialWorkspace,
  startHttpMcpServer,
  startWebCanvasServer,
} from "../src/index.ts";
import { createFixtureRepo } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("P11 cross-host appToolsMode gating (ADR-0019)", () => {
  it("[AC:mcp-1] [AC:mcp-2] defaults to Fail-Closed auto mode: hides app tools from non-MCP-App clients and returns read-only webUrl on cartex_canvas", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    const instance = createCartexMcpServer({ cartexDir: fixture.cartexDir, repoRoot: fixture.repoRoot });
    cleanups.push(() => instance.close());

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "plain-llm-client", version: "1.0.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);
    cleanups.push(() => client.close());

    expect(instance.isAppToolsEnabled()).toBe(false);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const m of MODEL_TOOL_NAMES) expect(names).toContain(m);
    for (const a of APP_TOOL_NAMES) expect(names).not.toContain(a);

    // 尝试直接调用 cartex_app_set_maturity 必须被拒绝（不能绕过 tools/list 隐藏）
    const denied = await client.callTool({
      name: "cartex_app_set_maturity",
      arguments: { nodeId: "svc", action: "lock" },
    });
    expect(denied.isError).toBe(true);
    expect((denied.content as { text?: string }[])[0]?.text).toContain("disabled");

    // cartex_canvas 惰性拉起本地 Web 画布，但仅返回只读 readUrl（绝不含 writeToken）
    const canvasRes = await client.callTool({ name: "cartex_canvas", arguments: { focus: "svc", mode: "overview" } });
    expect(canvasRes.isError).toBeFalsy();
    const structured = canvasRes.structuredContent as { webUrl?: string; readOnly?: boolean };
    expect(structured.webUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/);
    expect(structured.readOnly).toBe(true);

    // 验证该 readUrl 中的 token 只能只读，绝不能调用写工具
    const u = new URL(structured.webUrl!);
    const readToken = u.searchParams.get("token")!;
    const origin = u.origin;

    const getRes = await fetch(`${origin}/api/app/cartex_app_get_state`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "X-Cartex-Token": readToken },
      body: JSON.stringify({}),
    });
    expect(getRes.status).toBe(200);

    const writeRes = await fetch(`${origin}/api/app/cartex_app_set_maturity`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "X-Cartex-Token": readToken },
      body: JSON.stringify({ nodeId: "svc", action: "lock" }),
    });
    expect(writeRes.status).toBe(403);
  });

  it("[AC:mcp-2] unlocks app tools automatically in auto mode when client advertises MCP Apps UI capability", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    const instance = createCartexMcpServer({ cartexDir: fixture.cartexDir, repoRoot: fixture.repoRoot });
    cleanups.push(() => instance.close());

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "mcp-apps-host", version: "1.0.0" },
      {
        capabilities: {
          extensions: {
            [EXTENSION_ID]: { mimeTypes: [CANVAS_MIME_TYPE] },
          },
        } as Record<string, unknown>,
      },
    );
    await Promise.all([instance.server.connect(st), client.connect(ct)]);
    cleanups.push(() => client.close());

    expect(instance.isAppToolsEnabled()).toBe(true);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const a of APP_TOOL_NAMES) expect(names).toContain(a);
  });

  it("[AC:mcp-1] omits ui:// resource and _meta.ui when appToolsMode is disabled", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    const instance = createCartexMcpServer({
      cartexDir: fixture.cartexDir,
      repoRoot: fixture.repoRoot,
      appToolsMode: "disabled",
      webCanvasFallback: false,
    });
    cleanups.push(() => instance.close());

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "http-like-client", version: "1.0.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);
    cleanups.push(() => client.close());

    const { tools } = await client.listTools();
    const canvasTool = tools.find((t) => t.name === "cartex_canvas");
    expect(canvasTool).toBeDefined();
    expect(canvasTool?._meta).toBeUndefined();
    expect(tools.some((t) => t.name.startsWith("cartex_app_"))).toBe(false);

    const res = await client.callTool({ name: "cartex_canvas", arguments: {} });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { webUrl?: string }).webUrl).toBeUndefined();
  });
});

describe("P11 WebCanvasServer security & F5 cookie isolation", () => {
  it("[AC:mcp-2] enforces Host/Origin/X-Cartex-Token, supports port-scoped cookie F5 refresh, and separates read/write tokens", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    const runtime = new CartexRuntime(fixture.cartexDir, fixture.repoRoot);
    const handle = await startWebCanvasServer(runtime, { port: 0 });
    cleanups.push(() => handle.close());

    // 1. 无 token GET / 返回 403
    const noTokenRes = await fetch(`${handle.baseUrl}/`);
    expect(noTokenRes.status).toBe(403);

    // 2. 带 writeToken GET / 返回 HTML，注入配置并设置端口隔离 HttpOnly Cookie
    const htmlRes = await fetch(handle.writeUrl);
    expect(htmlRes.status).toBe(200);
    const setCookie = htmlRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`cartex_sid_${handle.port}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const html = await htmlRes.text();
    expect(html).toContain("window.__CARTEX_WEB_CONFIG__=");
    expect(html).toContain('"readOnly":false');

    // 3. 模拟 F5 刷新：不带 ?token= 仅携带端口 Cookie 可正常加载 GET /
    const cookiePair = setCookie.split(";")[0]!;
    const refreshRes = await fetch(`${handle.baseUrl}/`, { headers: { Cookie: cookiePair } });
    expect(refreshRes.status).toBe(200);

    // 4. POST 缺少 Origin 或伪造 Origin 必须被 403 拒绝（即使携带合法 writeToken）
    const noOrigin = await fetch(`${handle.baseUrl}/api/app/cartex_app_get_state`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cartex-Token": handle.writeToken },
      body: JSON.stringify({}),
    });
    expect(noOrigin.status).toBe(403);

    const evilOrigin = await fetch(`${handle.baseUrl}/api/app/cartex_app_get_state`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1.evil.com",
        "X-Cartex-Token": handle.writeToken,
      },
      body: JSON.stringify({}),
    });
    expect(evilOrigin.status).toBe(403);

    // 5. 合法 writeToken + 合法 Origin 允许执行写操作（标记已阅）
    const okWrite = await fetch(`${handle.baseUrl}/api/app/cartex_app_mark_reviewed`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: handle.baseUrl,
        "X-Cartex-Token": handle.writeToken,
      },
      body: JSON.stringify({ entityKind: "node", id: "svc", reviewed: true }),
    });
    expect(okWrite.status).toBe(200);
  });

  it("[AC:mcp-5] supports single-port multi-project Hub (--hub) and Nginx 443 reverse-proxy (--public-origin subpath + fixed --token)", async () => {
    const hubRoot = mkdtempSync(join(tmpdir(), "cartex-hub-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "cartex-outside-"));
    cleanups.push(() => {
      rmSync(hubRoot, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    });

    // 构造 Hub 下 2 个仓库：proj-a（已初始化 .cartex/）与 proj-b（仅 .git 未初始化）
    const projA = join(hubRoot, "proj-a");
    const projB = join(hubRoot, "proj-b");
    mkdirSync(join(projA, ".cartex"), { recursive: true });
    writeFileSync(join(projA, ".cartex", "system.yaml"), "schema: cartex/v0\nname: ProjA\nsummary: s\n");
    mkdirSync(join(projB, ".git"), { recursive: true });
    mkdirSync(join(hubRoot, "node_modules", "ignored-pkg", ".git"), { recursive: true });

    const discovered = scanHubWorkspaces([hubRoot]);
    expect(discovered.map((d) => d.repoRoot)).toEqual([projA, projB]);

    const runtime = new CartexRuntime(join(projA, ".cartex"));
    runtime.setHubRoots([hubRoot]);
    expect(runtime.listAvailableWorkspaces().map((w) => w.repoRoot)).toEqual([projA, projB]);

    // Hub 模式下允许切换到 Hub 内其他仓库，但禁止越权切换到 Hub 之外的目录
    expect(runtime.switchWorkspace(projB)).toBe(true);
    expect(runtime.repoRoot).toBe(projB);
    expect(() => runtime.switchWorkspace(outsideDir)).toThrow(/Hub 工作区范围内/);
    expect(runtime.switchWorkspace(projA)).toBe(true);

    // 模拟 Nginx 443 + 校外 8443 双入口子路径反代：https://ops.example.com/cartex 与 https://ops.example.com:8443/cartex
    const fixedToken = "my-super-secret-hub-token-0123456789";
    const handle = await startWebCanvasServer(runtime, {
      port: 0,
      publicOrigin: "https://ops.example.com/cartex,https://ops.example.com:8443/cartex",
      token: fixedToken,
    });
    cleanups.push(() => handle.close());

    expect(handle.baseUrl).toBe("https://ops.example.com/cartex");
    expect(handle.writeUrl).toBe(`https://ops.example.com/cartex/?token=${fixedToken}`);
    expect(handle.readToken).not.toBe(fixedToken);

    const rawHttp = (
      method: string,
      path: string,
      headers: Record<string, string>,
      body?: string,
    ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> =>
      new Promise((resolveReq, rejectReq) => {
        const req = httpRequest(
          { hostname: "127.0.0.1", port: handle.port, method, path, headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolveReq({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        req.on("error", rejectReq);
        if (body !== undefined) req.write(body);
        req.end();
      });

    // 1. 伪造 Host 被 403 拒绝
    const badHost = await rawHttp("GET", `/cartex/?token=${fixedToken}`, { Host: "evil.example.com" });
    expect(badHost.status).toBe(403);

    // 2. 合法反代 Host（443 与 8443 双入口）+ 子路径分别注入各自对应的公网 baseUrl，并下发 Secure + Path=/cartex Cookie
    const okGet = await rawHttp("GET", `/cartex/?token=${fixedToken}`, {
      Host: "ops.example.com",
      "X-Forwarded-Proto": "https",
    });
    expect(okGet.status).toBe(200);
    expect(okGet.body).toContain('"baseUrl":"https://ops.example.com/cartex"');
    const setCookie = String(okGet.headers["set-cookie"] ?? "");
    expect(setCookie).toContain("Path=/cartex");
    expect(setCookie).toContain("Secure");

    const okGet8443 = await rawHttp("GET", `/cartex/?token=${fixedToken}`, {
      Host: "ops.example.com:8443",
      "X-Forwarded-Proto": "https",
    });
    expect(okGet8443.status).toBe(200);
    expect(okGet8443.body).toContain('"baseUrl":"https://ops.example.com:8443/cartex"');

    // 3. 合法 Origin（含 8443）+ writeToken 通过子路径 POST 可切换工作区
    const okSwitch = await rawHttp(
      "POST",
      "/cartex/api/app/cartex_app_get_state",
      {
        Host: "ops.example.com:8443",
        Origin: "https://ops.example.com:8443",
        "Content-Type": "application/json",
        "X-Cartex-Token": fixedToken,
      },
      JSON.stringify({ switchRepoRoot: projB }),
    );
    expect(okSwitch.status).toBe(200);
    expect(runtime.repoRoot).toBe(projB);

    // 4. 只读 Token 严禁切换工作区（403）
    const readSwitch = await rawHttp(
      "POST",
      "/cartex/api/app/cartex_app_get_state",
      {
        Host: "ops.example.com",
        Origin: "https://ops.example.com",
        "Content-Type": "application/json",
        "X-Cartex-Token": handle.readToken,
      },
      JSON.stringify({ switchRepoRoot: projA }),
    );
    expect(readSwitch.status).toBe(403);
  });
});

describe("P11 Streamable HTTP MCP Server (ChatGPT Desktop)", () => {
  it("[AC:mcp-5] requires Bearer token, supports multiple concurrent sessions, disables app-tools & webCanvasFallback, and cleans up on close", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    const handle = await startHttpMcpServer({
      cartexDir: fixture.cartexDir,
      repoRoot: fixture.repoRoot,
      port: 0,
    });
    cleanups.push(() => handle.close());

    expect(handle.authToken).toBeTruthy();

    // 1. /health 可读且不暴露本地路径
    const healthRes = await fetch(handle.healthUrl);
    expect(healthRes.status).toBe(200);
    const healthBody = await healthRes.text();
    expect(healthBody).toContain("streamable-http");
    expect(healthBody).not.toContain(fixture.repoRoot);

    // 2. 无 Bearer Token 请求 /mcp 返回 401
    const unauthRes = await fetch(handle.endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauthRes.status).toBe(401);

    // 3. 两个独立客户端并发连接（验证多会话池与重连不报 Server already initialized）
    const headers = { Authorization: `Bearer ${handle.authToken!}` };
    const c1 = new Client({ name: "chatgpt-session-1", version: "1.0.0" });
    const t1 = new StreamableHTTPClientTransport(new URL(handle.endpointUrl), { requestInit: { headers } });
    await c1.connect(t1);
    cleanups.push(() => c1.close());

    const c2 = new Client({ name: "chatgpt-session-2", version: "1.0.0" });
    const t2 = new StreamableHTTPClientTransport(new URL(handle.endpointUrl), { requestInit: { headers } });
    await c2.connect(t2);
    cleanups.push(() => c2.close());

    expect(handle.activeSessionCount()).toBe(2);

    const { tools } = await c1.listTools();
    const names = tools.map((t) => t.name);
    for (const m of MODEL_TOOL_NAMES) expect(names).toContain(m);
    for (const a of APP_TOOL_NAMES) expect(names).not.toContain(a);

    // cartex_canvas 不返回 webUrl，仅返回文本引导，并同步写入 .cartex/.runtime/focus.json 供独立 cartex serve 聚焦
    const canvasRes = await c1.callTool({ name: "cartex_canvas", arguments: { focus: "svc", mode: "impact" } });
    expect(canvasRes.isError).toBeFalsy();
    expect((canvasRes.structuredContent as { webUrl?: string }).webUrl).toBeUndefined();
    expect(handle.runtime.getFocusRequest()?.focus).toBe("svc");
    expect(handle.runtime.getFocusRequest()?.mode).toBe("impact");
  });

  it("[AC:mcp-5] enforces loopback Origin check in --allow-unauthenticated mode to mitigate DNS Rebinding", async () => {
    const fixture = createFixtureRepo();
    cleanups.push(fixture.cleanup);

    const handle = await startHttpMcpServer({
      cartexDir: fixture.cartexDir,
      repoRoot: fixture.repoRoot,
      port: 0,
      allowUnauthenticated: true,
    });
    cleanups.push(() => handle.close());
    expect(handle.authToken).toBeNull();

    const evilRes = await fetch(handle.endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example.com" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(evilRes.status).toBe(403);
  });
});

describe("P11.1 Workspace initial fallback, switcher & pin lock", () => {
  it("[AC:mcp-2] prefers initialized known workspace over stale uninitialized active-workspace.json on boot, and honors switchRepoRoot + pinWorkspace", async () => {
    const repoCartex = createFixtureRepo();
    const repoOther = createFixtureRepo();
    const uninitDir = mkdtempSync(join(tmpdir(), "cartex-uninit-doc-"));
    const dataDir = mkdtempSync(join(tmpdir(), "cartex-plugin-data-"));
    cleanups.push(repoCartex.cleanup, repoOther.cleanup, () => rmSync(uninitDir, { recursive: true, force: true }), () => rmSync(dataDir, { recursive: true, force: true }));

    const activeFile = join(dataDir, "active-workspace.json");
    const knownFile = join(dataDir, "known-workspaces.json");
    // 复现用户场景：active-workspace.json 残留未初始化的文档项目，而 known-workspaces.json 记录了已初始化的 Cartex 项目
    writeFileSync(activeFile, JSON.stringify({ repoRoot: uninitDir, cartexDir: join(uninitDir, ".cartex") }));
    writeFileSync(
      knownFile,
      JSON.stringify([
        { repoRoot: uninitDir, cartexDir: join(uninitDir, ".cartex"), updatedAt: new Date().toISOString() },
        { repoRoot: repoCartex.repoRoot, cartexDir: repoCartex.cartexDir, updatedAt: new Date().toISOString() },
        { repoRoot: repoOther.repoRoot, cartexDir: repoOther.cartexDir, updatedAt: new Date().toISOString() },
      ]),
    );

    // 1. 启动选择优先命中已初始化的 repoCartex，而非未初始化的 uninitDir
    const initial = selectInitialWorkspace(activeFile);
    expect(initial?.repoRoot).toBe(repoCartex.repoRoot);

    // 2. MCP App 画布可列出全部候选项目、一键切换并锁定免疫外部指针覆写
    const instance = createCartexMcpServer({
      cartexDir: initial!.cartexDir,
      repoRoot: initial!.repoRoot,
      activeWorkspaceFile: activeFile,
      appToolsMode: "enabled",
    });
    cleanups.push(() => instance.close());

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "switcher-test", version: "1.0.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);
    cleanups.push(() => client.close());

    const first = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
    const firstState = (first.structuredContent as { state: { repoRoot: string; availableWorkspaces?: { repoRoot: string }[] } }).state;
    expect(firstState.repoRoot).toBe(repoCartex.repoRoot);
    expect(firstState.availableWorkspaces?.some((w) => w.repoRoot === repoOther.repoRoot)).toBe(true);

    // 切换到 repoOther 并锁定
    const switched = await client.callTool({
      name: "cartex_app_get_state",
      arguments: { switchRepoRoot: repoOther.repoRoot, pinWorkspace: true },
    });
    const switchedState = (switched.structuredContent as { state: { repoRoot: string; workspacePinned?: boolean } }).state;
    expect(switchedState.repoRoot).toBe(repoOther.repoRoot);
    expect(switchedState.workspacePinned).toBe(true);

    // 外部覆写 active-workspace.json 为 repoCartex（即使已初始化），因已锁定仍绝不跳转
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(activeFile, JSON.stringify({ repoRoot: repoCartex.repoRoot, cartexDir: repoCartex.cartexDir }));
    expect(instance.runtime.syncActiveWorkspace()).toBe(false);
    expect(instance.runtime.repoRoot).toBe(repoOther.repoRoot);
  });
});
