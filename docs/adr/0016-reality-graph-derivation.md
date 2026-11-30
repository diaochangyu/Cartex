# 现实图的推导规则

现实图由 `packages/probes` 确定性推导，规则固定如下。

- **文件清单**：取 `git ls-files --cached --others --exclude-standard`，不在 Git 仓库中时退回到遍历目录；只有源码扩展名（`.ts .tsx .mts .cts .js .jsx .mjs .cjs`）参与认领和覆盖率。自动生成的构建与框架产物目录（`node_modules/`、`dist/`、`build/`、`out/`、`coverage/`、`.next/`、`.turbo/`、`.nuxt/`、`.output/`、`.svelte-kit/`、`.astro/`、`.vercel/`、`storybook-static/`）与自动生成的 `next-env.d.ts` 不纳入源码清单；手写 `.d.ts`、测试文件、脚本与配置文件保留在源码清单内。
- **认领与测试文件口径**：按节点的 `paths` glob 进行认领。模块和探索都可以认领文件，测试文件（`*.test.*`、`*.spec.*`、`__tests__/**`、`test/**`、`tests/**`）同样由所属模块认领并计入认领覆盖率；但探索认领的文件与测试文件发起的 import 均**不汇总为模块级现实依赖或穿透**，以避免同目录单测在反向生成或对账时制造跨模块假依赖。
- **解析**：用 `oxc-parser`，收集静态 import / export from、动态 `import()`、`require()` 与 `typeof import()`，**包括 `import type`**，因为类型依赖同样是对提供方契约的依赖；没有选用 TypeScript 编译器 API，是因为 TypeScript 7 不提供 JS API，而 Node 的类型擦除会丢掉 `import type`。
- **定位**：
  1. 相对路径按 NodeNext 习惯解析（`.js` / `.d.ts` 可指向 `.ts` / `.tsx`）；
  2. `#*` Subpath Imports 向上读取就近 `package.json#imports`（含仓库根目录）；
  3. 支持 JSONC 感知的 `tsconfig.json` / `jsconfig.json`（含 `paths`、`baseUrl`、`extends` 字符串与数组、`${configDir}` 以及 solution-style `references`），优先把 `@/*`、`~/*` 等路径别名解析到仓库内源码文件；
  4. Workspace 包优先按根 `pnpm-workspace.yaml` 或 `package.json#workspaces` 发现（无声明时回退扫描并排除 `examples/`、`templates/`、`fixtures/`、`bench*/`、`e2e/`、`runtime-tests/` 等非核心目录），并按 `exports`（含子路径与 `*` 通配）/`main` 定位入口；在未构建的浅克隆仓库中，`dist/` 等目标缺失时自动回退尝试 `src/` 对应源码文件；
  5. 第三方包按外部节点的 `packages` 映射，`node:` 内置模块忽略，其余第三方包列为未映射的包、不参与对账。
- **穿透**：指非测试源码文件引用了其他模块中不在其 `public` 内的文件，包括 `@scope/pkg/src/x` 这类子路径引用。
