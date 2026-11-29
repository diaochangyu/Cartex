#!/usr/bin/env node
// Cartex Antigravity Hook CLI 入口（esbuild 打包至 dist/plugin/bin/hook.mjs）。
// 使用异步流读取 stdin，避免 >64KB 工具参数负载下同步 readFileSync(0) 触发 EAGAIN。
import { runHookFromStdin } from "./engine.ts";

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const eventArg = process.argv[2];
let stdinText = "";
let readFailed = false;
try {
  stdinText = await readAllStdin();
} catch {
  readFailed = true;
}

if (readFailed && (eventArg ?? "").toLowerCase().replace(/[-_]/g, "") === "pretooluse") {
  process.stdout.write(
    `${JSON.stringify({
      decision: "deny",
      reason: "Cartex Hook 读取 PreToolUse stdin 失败，基于安全默认策略拒绝执行（Fail-Closed）。",
    })}\n`,
  );
  process.exit(0);
}

const out = runHookFromStdin(eventArg, stdinText);
process.stdout.write(`${out}\n`);
