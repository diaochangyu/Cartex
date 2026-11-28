import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";

const $ = (s) => document.querySelector(s);
const app = new App({ name: "Cartex Spike", version: "0.0.1" }, {});
let state = null;
let focus = null;
let polls = 0;
let inFlight = false;

const report = (event, detail) =>
  app.callServerTool({ name: "app_log", arguments: { event, detail } }).catch((e) => console.error(e));

const setStatus = (id, ok, text) => {
  const el = $(`#t-${id}`);
  if (el) el.innerHTML = `${ok === null ? "⏳" : ok ? "✅" : "❌"} ${text}`;
};

function render() {
  if (!state) return;
  $("#version").textContent = `version ${state.version} · polls ${polls}`;
  $("#nodes").innerHTML = state.nodes
    .map(
      (n) => `
    <div class="node ${n.maturity} ${focus === n.id ? "focus" : ""}">
      <div class="title"><b>${n.name}</b> <span class="badge">${n.maturity}</span></div>
      <div class="actions">
        <button data-act="lock" data-id="${n.id}">🔒 锁定/解锁</button>
        <button data-act="pin" data-id="${n.id}">📌 作为上下文附加</button>
        <button data-act="send" data-id="${n.id}">💬 发到本会话</button>
        <button data-act="dispatch" data-id="${n.id}">🚀 派发到新会话</button>
        <button data-act="open" data-id="${n.id}">📄 打开文件</button>
      </div>
    </div>`,
    )
    .join("");
}

const caps = () => app.getHostCapabilities() ?? {};

async function act(kind, id) {
  const n = state.nodes.find((x) => x.id === id);
  try {
    if (kind === "lock") {
      const r = await app.callServerTool({ name: "app_lock", arguments: { id } });
      state = r.structuredContent.state;
      render();
      setStatus("lock", !r.isError, `app-only 工具调用成功：${id} → ${n.maturity === "locked" ? "draft" : "locked"}`);
      report("T3_app_only_call", { ok: !r.isError, id });
    } else if (kind === "pin") {
      const text = `[Cartex 批注] 节点 ${id}（${n.name}，${n.maturity}）：这里改成消息队列解耦。`;
      const r = await app.updateModelContext({ content: [{ type: "text", text }] });
      setStatus("pin", !r?.isError, `updateModelContext 已调用，请检查输入框上方是否出现上下文胶囊`);
      report("T4_update_model_context", { ok: !r?.isError, result: r });
    } else if (kind === "send") {
      const r = await app.sendMessage({ role: "user", content: [{ type: "text", text: `请调用 spike_set_maturity 把 ${id} 设为 stale。` }] });
      setStatus("send", !r?.isError, `sendMessage(本会话) 返回 ${JSON.stringify(r)}`);
      report("T5a_send_message", { ok: !r?.isError, result: r });
    } else if (kind === "dispatch") {
      const r = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: `[Cartex 派发] 你负责模块 ${id}。请只回复"收到 ${id}"。` }],
        _meta: { "com.google.antigravity/message": { target: "new" } },
      });
      setStatus("dispatch", !r?.isError, `新会话：${JSON.stringify(r?._meta ?? r)}`);
      report("T5b_dispatch_new_conversation", { ok: !r?.isError, result: r });
    } else if (kind === "open") {
      const r = await app.request(
        { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri: `file://${n.file}` } },
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      setStatus("open", !r?.isError, `toggle-aux-pane 返回 ${JSON.stringify(r)}`);
      report("T6_toggle_aux_pane", { ok: !r?.isError, result: r });
    }
  } catch (e) {
    const id2 = { lock: "lock", pin: "pin", send: "send", dispatch: "dispatch", open: "open" }[kind];
    setStatus(id2, false, `异常：${e?.message ?? e}`);
    report(`error_${kind}`, { message: String(e?.message ?? e) });
  }
}

async function poll() {
  if (inFlight) return;
  inFlight = true;
  try {
    const r = await app.callServerTool({ name: "app_get_state", arguments: { sinceVersion: state?.version ?? -1 } });
    polls += 1;
    if (r.structuredContent?.changed) {
      const before = state?.version;
      state = r.structuredContent.state;
      if (before !== undefined) {
        setStatus("poll", true, `轮询发现变化：version ${before} → ${state.version}`);
        report("T7_poll_detected_change", { before, after: state.version });
      }
    }
    render();
  } catch (e) {
    setStatus("poll", false, `轮询失败：${e?.message ?? e}`);
  } finally {
    inFlight = false;
  }
}

document.addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-act]");
  if (b) act(b.dataset.act, b.dataset.id);
  if (ev.target.id === "reset")
    app.callServerTool({ name: "app_reset", arguments: {} }).then((r) => {
      state = r.structuredContent.state;
      render();
    });
});

app.ontoolinput = ({ arguments: args }) => {
  focus = args?.focus ?? null;
  render();
};
app.ontoolresult = (result) => {
  const sc = result.structuredContent;
  if (sc?.state) state = sc.state;
  focus = sc?.focus ?? focus;
  setStatus("agent", true, `收到工具结果${focus ? `，聚焦 ${focus}` : ""}（AI 可驱动视图）`);
  report("T2_tool_result_received", { focus });
  render();
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

await app.connect();
const ctx = app.getHostContext();
if (ctx?.theme) applyDocumentTheme(ctx.theme);
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
const c = caps();
$("#caps").textContent = JSON.stringify({ capabilities: c, displayMode: ctx?.displayMode, theme: ctx?.theme }, null, 1);
setStatus("connect", true, "已连接宿主");
report("T1_connected", { capabilities: c, hostContext: { displayMode: ctx?.displayMode, theme: ctx?.theme, platform: ctx?.platform } });
await poll();
setInterval(poll, 2000);
