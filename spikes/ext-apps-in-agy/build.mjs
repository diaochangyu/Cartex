// 把 app/app.js 打包并内联进单文件 HTML（MCP App 默认 CSP 不允许外部脚本）。
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const r = await build({
  entryPoints: ["app/app.js"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  write: false,
});
const js = r.outputFiles[0].text.replaceAll("</script", "<\\/script");
const html = readFileSync("app/index.html", "utf8").replace(
  "<script>/*__APP__*/</script>",
  () => `<script type="module">${js}</script>`,
);
mkdirSync("dist", { recursive: true });
writeFileSync("dist/app.html", html);
console.log(`dist/app.html ${(html.length / 1024).toFixed(1)} KiB`);
