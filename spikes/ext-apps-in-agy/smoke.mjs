// 冒烟测试：以 MCP 客户端身份启动 server，检查工具元数据、资源与 app-only 工具。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "cartex-spike-"));
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["server.mjs", `--data=${data}`] }));
const assert = (c, m) => {
  if (!c) throw new Error("FAIL " + m);
  console.log("ok", m);
};

const { tools } = await client.listTools();
const canvas = tools.find((t) => t.name === "spike_canvas");
assert(canvas?._meta?.ui?.resourceUri === "ui://cartex-spike/canvas.html", "spike_canvas 带 ui.resourceUri");
assert(canvas?._meta?.["com.google.antigravity/ui"]?.entrypoints?.length === 2, "spike_canvas 带 aux_pane/global 入口");
assert(tools.find((t) => t.name === "app_lock")?._meta?.ui?.visibility?.[0] === "app", "app_lock 仅 app 可见");

const res = await client.readResource({ uri: "ui://cartex-spike/canvas.html" });
const c0 = res.contents[0];
assert(c0.mimeType === "text/html;profile=mcp-app" && c0.text.includes("<script type=\"module\">"), "资源为单文件 mcp-app HTML");

const r1 = await client.callTool({ name: "spike_canvas", arguments: { focus: "core" } });
assert(r1.structuredContent?.focus === "core", "spike_canvas 返回 structuredContent");
const r2 = await client.callTool({ name: "spike_set_maturity", arguments: { id: "core", maturity: "locked" } });
assert(r2.isError, "AI 锁定被拒绝");
const r3 = await client.callTool({ name: "spike_set_maturity", arguments: { id: "core", maturity: "stale" } });
assert(!r3.isError, "AI 可设 stale");
const r4 = await client.callTool({ name: "app_get_state", arguments: { sinceVersion: 1 } });
assert(r4.structuredContent?.changed && r4.structuredContent.state.version === 2, "增量拉取看到变化");
await client.close();
console.log("smoke passed; data dir", data);
