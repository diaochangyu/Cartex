# 开发时直接运行 TypeScript 源码，在分发边界打包

所有 `packages/*` 的入口（`package.json` 的 `main`）直接指向 `src/index.ts`。开发和测试时，`cartex` 命令行通过 Node（≥ 22.18）的原生类型擦除直接运行源码，测试用 vitest，类型检查用 `tsc --noEmit`。为此源码只使用可擦除的 TypeScript 语法（`erasableSyntaxOnly`：不用 enum、namespace、参数属性），包内相对引用写完整的 `.ts` 扩展名，包之间只写 `@cartex/<包名>`。这样 monorepo 内部不需要构建顺序和产物同步，改完 core 立刻能在 cli 中生效。到了分发边界，也就是 MCP Server、agy 插件以及将来发布到 npm 的包，用 esbuild 打成单文件 JavaScript 产物，spike `ext-apps-in-agy` 已经验证过这种方式。必须在这里打包，是因为 Node 不会对 `node_modules` 下的 `.ts` 文件做类型擦除：包一旦被当作依赖安装，源码就无法直接运行。打包只新增产物，不改变源码的引用方式。代价是开发时依赖较新的 Node，并且在实现 mcp 与 agy-plugin 的阶段要补上打包步骤及其测试。
