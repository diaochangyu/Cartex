// 使用 esbuild 将 React Flow + ELK + MCP App 画布打成单文件 packages/canvas/dist/canvas.html（零外链，体积 < 10 MiB）。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");
const ROOT_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
const DIST_DIR = join(PKG_ROOT, "dist");
const OUT_HTML = join(DIST_DIR, "canvas.html");

const result = await build({
  entryPoints: [join(PKG_ROOT, "src", "main.tsx")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
  outdir: DIST_DIR,
  define: {
    "process.env.NODE_ENV": '"production"',
    __CARTEX_VERSION__: JSON.stringify(ROOT_VERSION),
  },
});

const jsFile = result.outputFiles.find((f) => f.path.endsWith(".js"));
const cssFile = result.outputFiles.find((f) => f.path.endsWith(".css"));
if (!jsFile) throw new Error("esbuild 未产出 JS 文件");

const jsText = jsFile.text.replace(/<\/script/gi, "<\\/script");
const cssText = (cssFile?.text ?? "").replace(/<\/style/gi, "<\\/style");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Cartex Canvas</title>
  <style>${cssText}</style>
</head>
<body>
  <div id="root"></div>
  <script type="module">${jsText}</script>
</body>
</html>
`;

mkdirSync(DIST_DIR, { recursive: true });
writeFileSync(OUT_HTML, html, "utf8");

// 同步产出抗严格 CSP（script-src 'self'）的外链静态目录 dist/orca-panel/（供 Orca 原生插件侧栏使用）
const ORCA_PANEL_DIR = join(DIST_DIR, "orca-panel");
mkdirSync(ORCA_PANEL_DIR, { recursive: true });
writeFileSync(join(ORCA_PANEL_DIR, "app.js"), jsFile.text, "utf8");
writeFileSync(join(ORCA_PANEL_DIR, "app.css"), cssFile?.text ?? "", "utf8");
const orcaPanelHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Cartex Canvas</title>
  <link rel="stylesheet" href="./app.css" />
</head>
<body>
  <div id="root"></div>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;
writeFileSync(join(ORCA_PANEL_DIR, "index.html"), orcaPanelHtml, "utf8");

const bytes = Buffer.byteLength(html, "utf8");
const mib = bytes / (1024 * 1024);
if (mib >= 10) {
  throw new Error(`canvas.html 体积 ${mib.toFixed(2)} MiB 超过 10 MiB 上限`);
}
console.log(`Built ${OUT_HTML} (${mib.toFixed(2)} MiB) + ${ORCA_PANEL_DIR}`);
