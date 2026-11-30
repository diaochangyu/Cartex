import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readIntentGraph, validateDir } from "@cartex/core";
import { applyInferRefinement, prepareInferTask } from "../src/index.ts";

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
}

describe("arbitrary-depth pure-container parent, shallowDirs, axes inheritance, and atomic write", () => {
  it("supports 4-level pure container nesting, shallowDirs, ancestor axes inheritance, default collapsed layout, and preserves .runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-infer-nest-"));
    writeFiles(root, {
      "package.json": JSON.stringify({ name: "deep-app" }),
      "src/jsx/index.ts": 'export * from "./dom/render.ts";\n',
      "src/jsx/dom/render.ts": "export const render = () => {};\n",
      "src/jsx/streaming/stream.ts": 'import { render } from "../dom/render.ts"; export const s = render;\n',
      "src/core/app.ts": 'import { render } from "../jsx/index.ts"; export const app = render;\n',
    });

    const outDir = join(root, ".cartex");
    // 预先放入运行态文件，验证安全替换不删除 .runtime/proposals/
    writeFiles(outDir, {
      ".runtime/proposals/keep.json": JSON.stringify({ id: "keep" }),
    });

    const task = prepareInferTask(root);
    expect(task.units.map((u) => u.unitId)).toEqual(["dir:src/core", "dir:src/jsx"]);

    const res = applyInferRefinement(
      root,
      {
        generatorId: "test-agent:1",
        system: {
          name: "DeepApp",
          summary: "4-level nested test repo",
          axes: {
            layer: { values: ["foundation", "view"] },
          },
        },
        modules: [
          // depth 1 (root pure container)
          { id: "ui", name: "UI", summary: "UI umbrella", axes: { layer: "view" } },
          // depth 2 (nested pure container)
          { id: "jsx", name: "JSX", summary: "JSX engine", parent: "ui" },
          // depth 3 (deeper pure container)
          { id: "jsx-runtimes", name: "JSX Runtimes", summary: "Runtime renderers", parent: "jsx" },
          // depth 4 (leaf modules)
          {
            id: "jsx-dom",
            name: "JSX DOM",
            summary: "DOM renderer",
            parent: "jsx-runtimes",
            unitIds: ["dir:src/jsx"],
            subDirs: ["src/jsx/dom"],
          },
          {
            id: "jsx-streaming",
            name: "JSX Streaming",
            summary: "Streaming renderer",
            parent: "jsx-runtimes",
            unitIds: ["dir:src/jsx"],
            subDirs: ["src/jsx/streaming"],
          },
          // depth 3 leaf using shallowDirs to claim src/jsx/index.ts without recursing into dom/ or streaming/
          {
            id: "jsx-entry",
            name: "JSX Entry",
            summary: "Top-level JSX entry",
            parent: "jsx",
            unitIds: ["dir:src/jsx"],
            shallowDirs: ["src/jsx"],
          },
          // depth 1 leaf
          {
            id: "core",
            name: "Core",
            summary: "Core runtime",
            unitIds: ["dir:src/core"],
            axes: { layer: "foundation" },
          },
        ],
      },
      { outDir, task },
    );

    expect(res.moduleCount).toBe(7);
    expect(validateDir(outDir, { repoRoot: root }).ok).toBe(true);

    // 验证纯容器 paths 为空，叶子继承祖先 axes，shallowDirs 转为 src/jsx/*.*
    const { graph } = readIntentGraph(outDir);
    const uiNode = graph.nodes.get("ui");
    const jsxDom = graph.nodes.get("jsx-dom");
    const jsxEntry = graph.nodes.get("jsx-entry");
    expect(uiNode?.kind === "module" && uiNode.paths).toEqual([]);
    expect(jsxDom?.kind === "module" && jsxDom.axes).toEqual({ layer: "view" });
    expect(jsxEntry?.kind === "module" && jsxEntry.paths).toEqual(["src/jsx/*.*"]);
    // 验证通过 shallowDirs 认领的入口文件正确产生 core -> jsx-entry -> jsx-dom 依赖
    expect(graph.edges.has("core--depends--jsx-entry")).toBe(true);
    expect(graph.edges.has("jsx-entry--depends--jsx-dom")).toBe(true);

    // 验证保留了 .runtime/proposals/keep.json
    expect(existsSync(join(outDir, ".runtime/proposals/keep.json"))).toBe(true);

    // 验证深层嵌套自动写入默认折叠 layout.json（depth >= 2 的容器：jsx、jsx-runtimes）
    const layout = JSON.parse(readFileSync(join(outDir, "layout.json"), "utf8")) as { collapsed?: string[] };
    expect(layout.collapsed).toEqual(["jsx", "jsx-runtimes"]);
  });

  it("rejects non-pure parent containers, orphan empty leaves, parent cycles, and unsafe outDir === repoRoot", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-infer-err-"));
    writeFiles(root, {
      "src/a/index.ts": "export const a = 1;\n",
      "src/b/index.ts": "export const b = 2;\n",
    });
    const task = prepareInferTask(root);

    // outDir === repoRoot
    expect(() =>
      applyInferRefinement(
        root,
        {
          generatorId: "t",
          system: { name: "X", summary: "X" },
          modules: [{ id: "a", name: "A", summary: "A", unitIds: ["dir:src/a"] }],
        },
        { outDir: root, task },
      ),
    ).toThrow(/不能与仓库根目录相同/);

    // parent container with unitIds
    expect(() =>
      applyInferRefinement(
        root,
        {
          generatorId: "t",
          system: { name: "X", summary: "X" },
          modules: [
            { id: "p", name: "P", summary: "P", unitIds: ["dir:src/a"] },
            { id: "c", name: "C", summary: "C", parent: "p", unitIds: ["dir:src/b"] },
          ],
        },
        { task },
      ),
    ).toThrow(/纯容器/);

    // orphan empty leaf
    expect(() =>
      applyInferRefinement(
        root,
        {
          generatorId: "t",
          system: { name: "X", summary: "X" },
          modules: [{ id: "empty", name: "Empty", summary: "Empty", unitIds: [] }],
        },
        { task },
      ),
    ).toThrow(/叶子模块/);

    // parent cycle
    expect(() =>
      applyInferRefinement(
        root,
        {
          generatorId: "t",
          system: { name: "X", summary: "X" },
          modules: [
            { id: "p1", name: "P1", summary: "P1", parent: "p2" },
            { id: "p2", name: "P2", summary: "P2", parent: "p1" },
          ],
        },
        { task },
      ),
    ).toThrow(/循环引用/);
  });

  it("discovers non-standard root app/ and components/ alongside workspace packages and truncates candidateExternals to Top 40", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-infer-nonstd-"));
    const manyImports = Array.from({ length: 50 }, (_, i) => `import "ext-pkg-${i}";`).join("\n");
    writeFiles(root, {
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
      "packages/ui/package.json": JSON.stringify({ name: "@app/ui" }),
      "packages/ui/src/index.ts": "export const Button = 1;\n",
      "packages/utils/package.json": JSON.stringify({ name: "@app/utils" }),
      "packages/utils/src/index.ts": "export const cn = () => '';\n",
      "app/page.tsx": `${manyImports}\nimport { Button } from "@app/ui";\nexport default Button;\n`,
      "components/hero.tsx": 'import { cn } from "@app/utils"; export const Hero = cn;\n',
    });

    const task = prepareInferTask(root);
    expect(task.units.map((u) => u.unitId)).toEqual(["dir:app", "dir:components", "pkg:packages/ui", "pkg:packages/utils"]);
    expect(task.candidateExternals.length).toBe(40);
  });

  it("never picks *.test.* as public entry, preserves valid public globs, and promotes multi-entry directories", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-infer-public-"));
    writeFiles(root, {
      "src/utils/accept.test.ts": "export const t = 1;\n",
      "src/utils/accept.ts": "export const accept = 1;\n",
      "src/utils/a.ts": "export const a = 1;\n",
      "src/utils/b.ts": "export const b = 2;\n",
      "src/utils/c.ts": "export const c = 3;\n",
      "src/utils/d.ts": "export const d = 4;\n",
      "src/utils/e.ts": "export const e = 5;\n",
      "src/utils/f.ts": "export const f = 6;\n",
      "src/app/index.ts": [
        'import { a } from "../utils/a.ts";',
        'import { b } from "../utils/b.ts";',
        'import { c } from "../utils/c.ts";',
        'import { d } from "../utils/d.ts";',
        'import { e } from "../utils/e.ts";',
        'import { f } from "../utils/f.ts";',
        "export const all = [a, b, c, d, e, f];",
      ].join("\n"),
    });

    const outDir = join(root, ".cartex");
    const task = prepareInferTask(root);
    applyInferRefinement(
      root,
      {
        generatorId: "t",
        system: { name: "PubTest", summary: "PubTest" },
        modules: [
          { id: "utils", name: "Utils", summary: "Multi-entry utils", unitIds: ["dir:src/utils"] },
          { id: "app", name: "App", summary: "App", unitIds: ["dir:src/app"], public: ["src/app/**"] },
        ],
      },
      { outDir, task },
    );

    const { graph } = readIntentGraph(outDir);
    const utilsNode = graph.nodes.get("utils");
    const appNode = graph.nodes.get("app");
    // 绝不选 accept.test.ts，且被外部引用 >5 个文件时自动提升为 paths
    expect(utilsNode?.kind === "module" && utilsNode.public).toEqual(["src/utils/**"]);
    // 合法的 m.public glob 被完整保留
    expect(appNode?.kind === "module" && appNode.public).toEqual(["src/app/**"]);
  });
});
