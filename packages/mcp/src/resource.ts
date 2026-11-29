// ui://cartex/canvas.html 资源加载与最小占位画布（ADR-0018：绝不从被分析目标仓库加载画布 HTML）。
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { CartexRuntime } from "./state.ts";

export const CANVAS_RESOURCE_URI = "ui://cartex/canvas.html";
export const CANVAS_MIME_TYPE = RESOURCE_MIME_TYPE;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
// 无论是源码运行（packages/mcp/src/resource.ts）还是打包运行（packages/mcp/dist/server.mjs），
// 相对两级父目录均为 packages/canvas/dist/canvas.html，或同级 ./canvas.html（随插件打包时）。
const BUNDLED_CANVAS_CANDIDATES = [
  resolve(MODULE_DIR, "canvas.html"),
  resolve(MODULE_DIR, "..", "..", "canvas", "dist", "canvas.html"),
];

export const FALLBACK_CANVAS_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Cartex Canvas</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; padding: 16px; line-height: 1.5; }
    h1 { font-size: 16px; margin: 0 0 8px; }
    .meta { font-size: 12px; opacity: .75; margin-bottom: 12px; }
    .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; border: 1px solid currentColor; margin-left: 6px; }
    ul { padding-left: 18px; margin: 6px 0 12px; }
    li { margin: 4px 0; font-size: 13px; }
    .section { margin-top: 14px; }
  </style>
</head>
<body>
  <h1>Cartex Canvas（占位视图）</h1>
  <div class="meta" id="status">等待连接 MCP 宿主…（构建 packages/canvas 后将自动加载完整画布）</div>
  <div class="section">
    <strong>节点</strong>
    <ul id="nodes"></ul>
  </div>
  <div class="section">
    <strong>待审提议</strong>
    <ul id="proposals"></ul>
  </div>
  <script>
    let version = 0;
    let nextId = 1;
    const pending = new Map();
    function rpc(method, params) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
      });
    }
    window.addEventListener("message", (ev) => {
      const msg = ev.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "RPC error"));
        else resolve(msg.result);
      }
    });
    function render(state) {
      document.getElementById("status").textContent =
        (state.system?.name || "Cartex") + " · version " + state.version + " · 节点 " + (state.nodes?.length || 0);
      const nodesEl = document.getElementById("nodes");
      nodesEl.innerHTML = "";
      for (const n of state.nodes || []) {
        const li = document.createElement("li");
        li.textContent = n.id + " — " + n.name;
        const b = document.createElement("span");
        b.className = "badge";
        b.textContent = n.maturity || n.kind;
        li.appendChild(b);
        nodesEl.appendChild(li);
      }
      const propEl = document.getElementById("proposals");
      propEl.innerHTML = "";
      const active = (state.proposals || []).filter((p) => p.status === "pending" || p.status === "applied");
      if (!active.length) {
        const li = document.createElement("li");
        li.textContent = "（无待审提议）";
        propEl.appendChild(li);
      } else {
        for (const p of active) {
          const li = document.createElement("li");
          li.textContent = p.id + " [" + p.zone + "/" + p.status + "] " + p.reason;
          propEl.appendChild(li);
        }
      }
    }
    async function poll() {
      try {
        const res = await rpc("tools/call", { name: "cartex_app_get_state", arguments: { sinceVersion: version } });
        const sc = res && res.structuredContent;
        if (sc && sc.changed && sc.state) {
          version = sc.version;
          render(sc.state);
        }
      } catch {
        // 忽略非宿主预览环境中的轮询错误
      }
    }
    (async () => {
      try {
        await rpc("ui/initialize", {
          protocolVersion: "2026-01-26",
          appInfo: { name: "cartex-canvas-placeholder", version: "0.0.1" },
          appCapabilities: {},
        });
        window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");
        await poll();
        setInterval(poll, 2000);
      } catch {
        document.getElementById("status").textContent = "独立预览模式（未检测到 MCP App 宿主）";
      }
    })();
  </script>
</body>
</html>
`;

/**
 * 解析画布 HTML 内容（ADR-0018：绝不从被分析目标仓库 repoRoot 读取）：
 * 1. `process.env.CARTEX_CANVAS_HTML`；
 * 2. `runtime.canvasHtmlPath`；
 * 3. 基于 `import.meta.url` 定位 Cartex 随包画布产物（`./canvas.html` 或 `packages/canvas/dist/canvas.html`）；
 * 4. 内置最小占位 HTML（`FALLBACK_CANVAS_HTML`）。
 */
export function loadCanvasHtml(runtime: CartexRuntime): { html: string; source: string } {
  const candidates: { path: string; label: string }[] = [];
  if (process.env.CARTEX_CANVAS_HTML) {
    candidates.push({ path: resolve(process.env.CARTEX_CANVAS_HTML), label: "env:CARTEX_CANVAS_HTML" });
  }
  if (runtime.canvasHtmlPath) {
    candidates.push({ path: resolve(runtime.canvasHtmlPath), label: "option:canvasHtmlPath" });
  }
  for (const bundled of BUNDLED_CANVAS_CANDIDATES) {
    candidates.push({ path: bundled, label: "bundled:canvas" });
  }

  for (const c of candidates) {
    if (existsSync(c.path) && statSync(c.path).isFile()) {
      return { html: readFileSync(c.path, "utf8"), source: c.label };
    }
  }
  return { html: FALLBACK_CANVAS_HTML, source: "fallback" };
}
