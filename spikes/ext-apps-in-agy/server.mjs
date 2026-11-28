// Spike: ext-apps-in-agy
// 验证 agy 中 MCP App 的关键能力。所有画布端的测试结果都通过 app_log 写入 log.jsonl，便于事后核对。
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const DATA = arg("data") || join(HERE, ".data");
const HTML = process.env.CARTEX_SPIKE_HTML || join(HERE, "dist", "app.html");
mkdirSync(DATA, { recursive: true });
const STATE = join(DATA, "state.json");
const LOG = join(DATA, "log.jsonl");

const APP_URI = "ui://cartex-spike/canvas.html";
const MIME = "text/html;profile=mcp-app";

const initial = () => ({
  version: 1,
  nodes: [
    { id: "core", name: "Core", maturity: "draft", file: join(HERE, "server.mjs") },
    { id: "probes", name: "Probes", maturity: "draft", file: join(HERE, "app", "app.js") },
    { id: "canvas", name: "Canvas", maturity: "draft", file: join(HERE, "CHECKLIST.md") },
  ],
});
let state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : initial();
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2));
const log = (source, event, detail) =>
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), source, event, detail }) + "\n");
const bump = () => {
  state.version += 1;
  save();
};
const summary = () => state.nodes.map((n) => `- ${n.id}: ${n.maturity}`).join("\n");

const server = new McpServer({ name: "cartex-spike", version: "0.0.1" });

server.registerResource(
  "Cartex Spike Canvas",
  APP_URI,
  { mimeType: MIME, _meta: { ui: { prefersBorder: false } } },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: MIME, text: readFileSync(HTML, "utf8"), _meta: { ui: { prefersBorder: false } } }],
  }),
);

// T1/T2：侧边栏入口 + AI 可调用、可驱动视图
server.registerTool(
  "spike_canvas",
  {
    title: "Cartex Spike",
    description: "打开 Cartex 探索画布（侧边栏）。可选参数 focus 为要高亮的节点 ID。",
    inputSchema: { focus: z.string().optional() },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Cartex Spike" },
          { type: "global", title: "Cartex Spike" },
        ],
      },
    },
  },
  async ({ focus } = {}) => {
    log("model", "spike_canvas", { focus });
    return {
      content: [{ type: "text", text: `画布已打开。当前节点：\n${summary()}${focus ? `\n聚焦：${focus}` : ""}` }],
      structuredContent: { state, focus: focus ?? null },
    };
  },
);

// T7：AI 修改状态，画布靠轮询看到变化；AI 不得锁定
server.registerTool(
  "spike_set_maturity",
  {
    title: "设置节点成熟度（探索用）",
    description: "把节点设为 draft 或 stale。锁定只能由人在画布上执行。",
    inputSchema: { id: z.string(), maturity: z.enum(["draft", "stale", "locked"]) },
  },
  async ({ id, maturity }) => {
    const n = state.nodes.find((x) => x.id === id);
    if (!n) return { isError: true, content: [{ type: "text", text: `节点 ${id} 不存在` }] };
    if (maturity === "locked") {
      log("model", "lock_rejected", { id });
      return { isError: true, content: [{ type: "text", text: "拒绝：锁定只能由人在画布上执行。" }] };
    }
    n.maturity = maturity;
    bump();
    log("model", "set_maturity", { id, maturity, version: state.version });
    return { content: [{ type: "text", text: `已设置 ${id} = ${maturity}（version ${state.version}）` }] };
  },
);

const APP_ONLY = { ui: { visibility: ["app"] } };

// T7：增量拉取
server.registerTool(
  "app_get_state",
  { description: "画布增量拉取状态", inputSchema: { sinceVersion: z.number().optional() }, _meta: APP_ONLY },
  async ({ sinceVersion } = {}) => {
    const changed = sinceVersion !== state.version;
    return {
      content: [{ type: "text", text: changed ? "changed" : "unchanged" }],
      structuredContent: changed ? { changed, state } : { changed, version: state.version },
    };
  },
);

// T3：只有人（画布）能锁定
server.registerTool(
  "app_lock",
  { description: "人在画布上锁定节点", inputSchema: { id: z.string() }, _meta: APP_ONLY },
  async ({ id }) => {
    const n = state.nodes.find((x) => x.id === id);
    if (!n) return { isError: true, content: [{ type: "text", text: "not found" }] };
    n.maturity = n.maturity === "locked" ? "draft" : "locked";
    bump();
    log("app", "toggle_lock", { id, maturity: n.maturity });
    return { content: [{ type: "text", text: "ok" }], structuredContent: { state } };
  },
);

// 画布端测试结果落盘
server.registerTool(
  "app_log",
  { description: "画布上报测试结果", inputSchema: { event: z.string(), detail: z.any().optional() }, _meta: APP_ONLY },
  async ({ event, detail }) => {
    log("app", event, detail);
    return { content: [{ type: "text", text: "logged" }] };
  },
);

server.registerTool(
  "app_reset",
  { description: "重置探索状态", inputSchema: {}, _meta: APP_ONLY },
  async () => {
    state = initial();
    save();
    log("app", "reset", {});
    return { content: [{ type: "text", text: "ok" }], structuredContent: { state } };
  },
);

log("server", "start", { pid: process.pid, data: DATA, html: HTML });
await server.connect(new StdioServerTransport());
