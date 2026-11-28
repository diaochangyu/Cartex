# Spike：ext-apps-in-agy 验证清单

**问题**：当前版本的 agy 中，侧边栏面板、上下文胶囊、仅画布可调用的工具这三项是否都可用？

插件已安装在 `~/.gemini/config/plugins/cartex-spike`。画布端每一步的结果都会自动写入 `.data/log.jsonl`，验证完回到原会话说一声即可，由 Agent 读取日志后写结论。

## 步骤（在一个**新会话**里做）

| # | 操作 | 预期 |
|---|---|---|
| 0 | 在设置 → MCP Servers 里确认 `cartex-spike_spike` 已启用 | 状态正常 |
| T1 | 侧边栏 "+" 菜单里选 **Cartex Spike** | 面板打开，清单第一行变成 ✅ |
| T2 | 对 Agent 说："调用 spike_canvas，focus 设为 probes" | 面板刷新并高亮 Probes |
| T3 | 在面板上点任一 🔒 | 节点在 draft/locked 之间切换 |
| T3' | 问 Agent："你能看到 app_lock 这个工具吗？" | 看不到 |
| T4 | 点任一 📌，然后在输入框随便发一句话 | 输入框上方出现上下文胶囊；Agent 能复述批注内容 |
| T5a | 点任一 💬 | 本会话收到一条消息，Agent 调用 spike_set_maturity |
| T5b | 点任一 🚀 | 出现一个新的后台会话，回复"收到 xxx" |
| T6 | 点任一 📄 | 侧边栏打开对应文件 |
| T7 | 对 Agent 说："把 canvas 设为 stale"（**不要**让它再调用 spike_canvas） | 2 秒内面板上的 Canvas 变成 stale |
| T8 | 在左侧边栏打开全页的 Cartex Spike | 面板打开；📌 / 💬 按钮不可用是预期行为 |
