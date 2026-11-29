import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { CanvasBundleContract } from "../../../.cartex/contracts/canvas/bundle.ts";
import * as canvas from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const OUT_HTML = resolve(PKG_ROOT, "dist", "canvas.html");

beforeAll(() => {
  execFileSync("pnpm", ["run", "build"], { cwd: PKG_ROOT, stdio: "pipe" });
});

describe("canvas single-file HTML bundle & L2 contract", () => {
  it("[AC:canvas-5] builds self-contained dist/canvas.html (<10 MiB, zero external assets) and satisfies L2 contract", () => {
    const contract: CanvasBundleContract = canvas;
    expect(contract.CANVAS_BUNDLE_REL_PATH).toBe("packages/canvas/dist/canvas.html");

    expect(existsSync(OUT_HTML)).toBe(true);
    const size = statSync(OUT_HTML).size;
    expect(size).toBeGreaterThan(50_000);
    expect(size).toBeLessThan(10 * 1024 * 1024);

    const html = readFileSync(OUT_HTML, "utf8");
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain("<style>");
    expect(html).toContain('<script type="module">');
    // 零外部 CDN 或相对文件脚本/样式引用
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=/i);
  });
});
