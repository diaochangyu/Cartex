#!/usr/bin/env node
// Cartex 多宿主治理 Hook CLI 入口（基于 HostAdapter SPI，esbuild 打包至 dist/bin/hook.mjs）。
// 使用异步流读取 stdin，避免 >64KB 工具参数负载下同步 readFileSync(0) 触发 EAGAIN。
import { getHostAdapter } from "../adapters/registry.ts";
import { formatFailClosedDeny, runHookFromStdin } from "./engine.ts";

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCliArgs(argv: readonly string[]): { eventArg?: string; host?: string } {
  let eventArg: string | undefined;
  let host: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--host" && argv[i + 1]) {
      host = argv[++i]!.trim();
      continue;
    }
    if (a.startsWith("--host=")) {
      host = a.slice("--host=".length).trim();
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
  const adapter = host ? getHostAdapter(host) : undefined;
  process.stdout.write(
    `${formatFailClosedDeny(adapter, "Cartex Hook 读取 PreToolUse stdin 失败，基于安全默认策略拒绝执行（Fail-Closed）。")}\n`,
  );
  process.exit(0);
}

const out = runHookFromStdin(eventArg, stdinText, host);
process.stdout.write(`${out}\n`);
