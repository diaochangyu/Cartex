#!/usr/bin/env node
// Cartex Antigravity Hook CLI 入口（esbuild 打包至 dist/plugin/bin/hook.mjs）。
import { readFileSync } from "node:fs";
import { runHookFromStdin } from "./engine.ts";

const eventArg = process.argv[2];
let stdinText = "";
try {
  stdinText = readFileSync(0, "utf8");
} catch {
  stdinText = "";
}

const out = runHookFromStdin(eventArg, stdinText);
process.stdout.write(`${out}\n`);
