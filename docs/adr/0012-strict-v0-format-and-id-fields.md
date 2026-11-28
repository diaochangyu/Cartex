# cartex/v0 的文件格式严格校验，文件内容中的 ID 字段视为改 ID 的企图

`.cartex/` 下的每个文件都按 zod 定义的 `cartex/v0` 严格校验：未知字段直接报错，以便拼写错误不会被静默忽略，代价是新增字段必须先改 schema。ID 只来自文件名（ADR-0002），依赖的两端与关系类型只来自 `<from>--<kind>--<to>` 文件名；如果文件内容中出现与文件名不一致的 `id`、`from`、`to` 或 `kind`，`validate` 报 `immutable-id` 错误，把它当作试图修改 ID，而不是悄悄采用其中一个；写入接口（`IntentStore.updateNode` / `updateEdge`）同样拒绝修改 ID 和来源。批注存为 `notes/<id>.md`，frontmatter 用 `target` 指明挂载点（`node`，可再加 `interface` 或 `criterion`；或 `edge`），状态取 `open`、`addressed`、`closed`、`wontfix`，只有前两种出现在切片里。模块可以用 `parent` 声明父模块，有子模块的模块不得认领文件；验收条款 ID 全局唯一，因为测试名中的 `[AC:<条款ID>]` 不带模块前缀。
