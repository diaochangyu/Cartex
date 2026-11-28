# 包以 TypeScript 源码直接运行，不设构建步骤

所有 `packages/*` 的入口（`package.json` 的 `main`）直接指向 `src/index.ts`，`cartex` 命令行通过 Node（≥ 22.18）的原生类型擦除直接运行源码，测试用 vitest，类型检查用 `tsc --noEmit`。为此源码只使用可擦除的 TypeScript 语法（`erasableSyntaxOnly`：不用 enum、namespace、参数属性），包内相对引用写完整的 `.ts` 扩展名，包之间只写 `@cartex/<包名>`。这样省掉了 monorepo 中各包之间的构建顺序与产物同步，改完 core 立刻能在 cli 中生效。代价是运行时必须是足够新的 Node，且将来如果要发布到 npm 或打包给 MCP 宿主，需要补一个构建步骤；届时只需新增产物，不需要改源码的引用方式。
