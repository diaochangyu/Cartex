import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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
const DIST_SERVER = resolve(HERE, "..", "dist", "server.mjs");

let fixture: FixtureRepo | null = null;

afterEach(() => {
  delete process.env.CARTEX_CANVAS_HTML;
  if (fixture) {
    fixture.cleanup();
    fixture = null;
  }
});

describe("ui:// resource & esbuild stdio smoke test", () => {
  it("[AC:mcp-5] resolves ui:// resource with fallback and CARTEX_CANVAS_HTML override", () => {
    fixture = createFixtureRepo();
    const runtime = new CartexRuntime(fixture.cartexDir, fixture.repoRoot);

    const fb = loadCanvasHtml(runtime);
    expect(fb.source).toBe("fallback");
    expect(fb.html).toContain("Cartex Canvas");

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
      args: [DIST_SERVER, `--dir=${fixture.cartexDir}`],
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
});
