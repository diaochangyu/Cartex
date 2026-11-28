#!/usr/bin/env node
// 依赖 Node ≥ 22.18 的原生类型擦除直接运行 TypeScript 源码。
import { run } from "../src/index.ts";

process.exitCode = await run(process.argv.slice(2));
