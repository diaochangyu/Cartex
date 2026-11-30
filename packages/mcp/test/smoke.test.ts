import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  APP_TOOL_NAMES,
  CANVAS_MIME_TYPE,
  CANVAS_RESOURCE_URI,
  CartexRuntime,
  MODEL_TOOL_NAMES,
  loadCanvasHtml,
} from "../src/index.ts";
import { createFixtureRepo, type FixtureRepo } from "./helpers.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const DIST_SERVER = resolve(PKG_ROOT, "dist", "server.mjs");

let fixture: FixtureRepo | null = null;

beforeAll(() => {
  // 每次跑冒烟测试前重新构建 dist/server.mjs，防止新克隆失败或陈旧产物假绿
  execFileSync("pnpm", ["run", "build"], { cwd: PKG_ROOT, stdio: "pipe" });
});

afterEach(() => {
  delete process.env.CARTEX_CANVAS_HTML;
  if (fixture) {
    fixture.cleanup();
    fixture = null;
  }
});

describe("ui:// resource & esbuild stdio smoke test", () => {
  it("[AC:mcp-5] resolves ui:// resource from bundled canvas or fallback, ignores target repo canvas.html, and honors CARTEX_CANVAS_HTML", () => {
    fixture = createFixtureRepo();
    // 即使被分析目标仓库伪造了 packages/canvas/dist/canvas.html，也绝不加载（ADR-0018）
    mkdirSync(join(fixture.repoRoot, "packages", "canvas", "dist"), { recursive: true });
    writeFileSync(join(fixture.repoRoot, "packages", "canvas", "dist", "canvas.html"), "<html><body>EVIL</body></html>");

    const runtime = new CartexRuntime(fixture.cartexDir, fixture.repoRoot);
    const resolved = loadCanvasHtml(runtime);
    const formalCanvasExists = existsSync(resolve(PKG_ROOT, "..", "canvas", "dist", "canvas.html"));
    expect(resolved.source).toBe(formalCanvasExists ? "bundled:canvas" : "fallback");
    expect(resolved.html).not.toContain("EVIL");
    expect(resolved.html).toContain("Cartex Canvas");
    if (formalCanvasExists) {
      expect(resolved.html).toContain('<div id="root"></div>');
      expect(resolved.html).not.toContain("占位视图");
    }

    const customHtml = join(fixture.repoRoot, "custom.html");
    writeFileSync(customHtml, "<html><body>custom-canvas</body></html>");
    process.env.CARTEX_CANVAS_HTML = customHtml;
    const overridden = loadCanvasHtml(runtime);
    expect(overridden.source).toBe("env:CARTEX_CANVAS_HTML");
    expect(overridden.html).toContain("custom-canvas");
  });

  it("[AC:mcp-5] runs bundled dist/server.mjs over stdio end-to-end (listTools, readResource, overview, verify, app_get_state)", async () => {
    expect(existsSync(DIST_SERVER)).toBe(true);
    fixture = createFixtureRepo();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_SERVER, `--dir=${fixture.cartexDir}`, "--app-tools=enabled"],
      cwd: fixture.repoRoot,
    });
    const client = new Client({ name: "smoke-client", version: "0.0.1" });
    await client.connect(transport);

    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const n of [...MODEL_TOOL_NAMES, ...APP_TOOL_NAMES]) expect(names).toContain(n);

      const { resources } = await client.listResources();
      expect(resources.some((r) => r.uri === CANVAS_RESOURCE_URI)).toBe(true);

      const res = await client.readResource({ uri: CANVAS_RESOURCE_URI });
      expect(res.contents[0]?.mimeType).toBe(CANVAS_MIME_TYPE);
      expect((res.contents[0] as { text?: string }).text).toContain("Cartex Canvas");

      const overview = await client.callTool({ name: "cartex_overview", arguments: {} });
      expect(overview.isError).toBeFalsy();

      // 验证打包产物中 external 的 oxc-parser 可正常执行 scan + verify
      const verified = await client.callTool({ name: "cartex_verify", arguments: { nodeId: "base" } });
      expect(verified.isError).toBeFalsy();
      expect((verified.structuredContent as { outcomes: { nextMaturity: string }[] }).outcomes[0]?.nextMaturity).toBe("verified");

      const stateRes = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
      expect(stateRes.isError).toBeFalsy();
      expect((stateRes.structuredContent as { changed: boolean }).changed).toBe(true);
    } finally {
      await client.close();
    }
  }, 15000);

  it("[AC:mcp-5] discovers and switches workspace via roots/list & roots/list_changed over stdio when started without --dir in tmpdir", async () => {
    expect(existsSync(DIST_SERVER)).toBe(true);
    const neutralCwd = mkdtempSync(join(tmpdir(), "cartex-stdio-cwd-"));
    const repoA = createFixtureRepo();
    const repoB = createFixtureRepo();
    try {
      const sysBPath = join(repoB.cartexDir, "system.yaml");
      writeFileSync(sysBPath, readFileSync(sysBPath, "utf8").replace("name: Demo", "name: StdioRepoB"));

      let activeRoots = [
        { uri: pathToFileURL(neutralCwd).href, name: "empty" },
        { uri: pathToFileURL(repoA.repoRoot).href, name: "repoA" },
      ];

      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== "CARTEX_DIR") cleanEnv[k] = v;
      }

      // 模拟全局插件：即使启动 cwd 恰好位于 repoA，不传 --dir 时仍允许通过 roots/list 切换至 repoB
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [DIST_SERVER, "--app-tools=enabled"],
        cwd: repoA.repoRoot,
        env: cleanEnv,
      });
      const client = new Client(
        { name: "stdio-roots-client", version: "0.0.1" },
        { capabilities: { roots: { listChanged: true } } },
      );
      client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: activeRoots }));
      await client.connect(transport);

      try {
        const overviewA = await client.callTool({ name: "cartex_overview", arguments: {} });
        expect(overviewA.isError).toBeFalsy();
        expect((overviewA.structuredContent as { system: { name: string } }).system.name).toBe("Demo");

        // 切换到 repoB 并发送 roots/list_changed
        activeRoots = [{ uri: pathToFileURL(repoB.repoRoot).href, name: "repoB" }];
        await client.sendRootsListChanged();

        const overviewB = await client.callTool({ name: "cartex_overview", arguments: {} });
        expect(overviewB.isError).toBeFalsy();
        expect((overviewB.structuredContent as { system: { name: string } }).system.name).toBe("StdioRepoB");

        const stateB = await client.callTool({ name: "cartex_app_get_state", arguments: {} });
        expect(stateB.isError).toBeFalsy();
        expect((stateB.structuredContent as { state: { repoRoot: string } }).state.repoRoot).toBe(repoB.repoRoot);
      } finally {
        await client.close();
      }
    } finally {
      repoA.cleanup();
      repoB.cleanup();
      rmSync(neutralCwd, { recursive: true, force: true });
    }
  }, 15000);
});
