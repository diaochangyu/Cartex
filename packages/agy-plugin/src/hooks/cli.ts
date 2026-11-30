#!/usr/bin/env node
// Cartex 多宿主治理 Hook CLI 入口（支持 Antigravity 与 Claude Code，esbuild 打包至 bin/hook.mjs）。
// 使用异步流读取 stdin，避免 >64KB 工具参数负载下同步 readFileSync(0) 触发 EAGAIN。
import type { HookHostKind } from "../types.ts";
import { formatFailClosedDeny, runHookFromStdin } from "./engine.ts";

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCliArgs(argv: readonly string[]): { eventArg?: string; host?: HookHostKind } {
  let eventArg: string | undefined;
  let host: HookHostKind | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--host" && argv[i + 1]) {
      const val = argv[++i]!.toLowerCase();
      if (val === "claude" || val === "agy") host = val;
      continue;
    }
    if (a.startsWith("--host=")) {
      const val = a.slice("--host=".length).toLowerCase();
      if (val === "claude" || val === "agy") host = val;
      continue;
    }
    if (!a.startsWith("-") && eventArg === undefined) {
      eventArg = a;
    }
  }
  return {
    ...(eventArg !== undefined ? { eventArg } : {}),
    ...(host !== undefined ? { host } : {}),
  };
}

const { eventArg, host } = parseCliArgs(process.argv.slice(2));
let stdinText = "";
let readFailed = false;
try {
  stdinText = await readAllStdin();
} catch {
  readFailed = true;
}

if (readFailed && (eventArg ?? "").toLowerCase().replace(/[-_]/g, "") === "pretooluse") {
  process.stdout.write(
    `${formatFailClosedDeny(host ?? "agy", "Cartex Hook 读取 PreToolUse stdin 失败，基于安全默认策略拒绝执行（Fail-Closed）。")}\n`,
  );
  process.exit(0);
}

const out = runHookFromStdin(eventArg, stdinText, host);
process.stdout.write(`${out}\n`);
