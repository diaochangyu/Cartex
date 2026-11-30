import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { IntentGraph } from "@cartex/core";
import {
  createResolveContext,
  discoverWorkspacePackages,
  findNearestTsConfig,
  isSourceFile,
  isTestFile,
  listFiles,
  parseJsonc,
  resolveSpecifier,
  scan,
  stripJsonc,
} from "../src/index.ts";

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
}

describe("stripJsonc & parseJsonc", () => {
  it("strips line comments, block comments, and trailing commas while preserving URLs in strings", () => {
    const raw = `{
      // line comment
      "schema": "https://json.schemastore.org/tsconfig",
      /* block
         comment */
      "compilerOptions": {
        "baseUrl": ".",
        "paths": {
          "@/*": ["./src/*",],
        },
      },
    }`;
    const parsed = parseJsonc<{ schema: string; compilerOptions: { baseUrl: string; paths: Record<string, string[]> } }>(raw);
    expect(parsed?.schema).toBe("https://json.schemastore.org/tsconfig");
    expect(parsed?.compilerOptions.paths["@/*"]).toEqual(["./src/*"]);
    expect(stripJsonc('"http://a//b /* c */"')).toBe('"http://a//b /* c */"');
  });
});

describe("tsconfig resolution (extends[], ${configDir}, references)", () => {
  it("resolves extends array, ${configDir}, solution-style references, and ignores missing external extends", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-tsconfig-"));
    writeFiles(root, {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.app.json" }],
      }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@shared/*": ["${configDir}/src/shared/*"],
          },
        },
      }),
      "tsconfig.app.json": JSON.stringify({
        extends: ["@nonexistent/tsconfig/base.json", "./tsconfig.base.json"],
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@/*": ["./src/*"],
          },
        },
      }),
      "src/index.ts": 'import { a } from "@/util"; import { s } from "@shared/x";\n',
      "src/util.ts": "export const a = 1;\n",
      "src/shared/x.ts": "export const s = 2;\n",
    });

    const ctx = createResolveContext();
    const cfg = findNearestTsConfig(root, "src/index.ts", undefined, ctx.tsconfigCache);
    expect(cfg).not.toBeNull();

    const r1 = resolveSpecifier(root, "src/index.ts", "@/util", new Map(), new Map(), ctx);
    expect(r1).toEqual({ type: "file", file: "src/util.ts" });

    const r2 = resolveSpecifier(root, "src/index.ts", "@shared/x", new Map(), new Map(), ctx);
    expect(r2).toEqual({ type: "file", file: "src/shared/x.ts" });
  });
});

describe("subpath imports (#*) and workspace exports dist->src fallback", () => {
  it("resolves #* imports from nearest package.json and workspace exports with dist->src fallback", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-resolve-"));
    writeFiles(root, {
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - '!packages/ignored'\n",
      "package.json": JSON.stringify({
        name: "root",
        imports: {
          "#utils/*": "./src/utils/*.ts",
        },
      }),
      "src/utils/fmt.ts": "export const fmt = () => '';\n",
      "src/app.ts": 'import "#utils/fmt"; import "@acme/sdk/client"; import "@acme/sdk/types";\n',
      "packages/sdk/package.json": JSON.stringify({
        name: "@acme/sdk",
        exports: {
          ".": { import: "./dist/esm/index.js" },
          "./client": { types: "./dist/types/client/index.d.ts", import: "./dist/esm/client/index.js" },
          "./*": "./dist/esm/*.js",
        },
      }),
      "packages/sdk/src/index.ts": "export const sdk = 1;\n",
      "packages/sdk/src/client/index.ts": "export const client = 1;\n",
      "packages/sdk/src/types.d.ts": "export type T = string;\n",
      "packages/ignored/package.json": JSON.stringify({ name: "@acme/ignored" }),
      "packages/ignored/src/index.ts": "export const x = 1;\n",
    });

    const all = listFiles(root);
    const ws = discoverWorkspacePackages(root, all);
    expect([...ws.keys()]).toEqual(["@acme/sdk"]);
    expect(ws.get("@acme/sdk")?.entry).toBe("packages/sdk/src/index.ts");

    const ctx = createResolveContext();
    expect(resolveSpecifier(root, "src/app.ts", "#utils/fmt", ws, new Map(), ctx)).toEqual({
      type: "file",
      file: "src/utils/fmt.ts",
    });
    expect(resolveSpecifier(root, "src/app.ts", "@acme/sdk/client", ws, new Map(), ctx)).toEqual({
      type: "file",
      file: "packages/sdk/src/client/index.ts",
    });
    expect(resolveSpecifier(root, "src/app.ts", "@acme/sdk/types", ws, new Map(), ctx)).toEqual({
      type: "file",
      file: "packages/sdk/src/types.d.ts",
    });
  });

  it("excludes examples/runtime-tests/templates in fallback workspace discovery when no workspace config exists", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-noworkspace-"));
    writeFiles(root, {
      "package.json": JSON.stringify({ name: "hono-like" }),
      "src/index.ts": "export const app = 1;\n",
      "runtime-tests/bun/package.json": JSON.stringify({ name: "bun-test" }),
      "runtime-tests/bun/index.ts": "export const t = 1;\n",
      "examples/basic/package.json": JSON.stringify({ name: "basic-example" }),
      "examples/basic/index.ts": "export const e = 1;\n",
      "templates/starter/package.json": JSON.stringify({ name: "starter-tpl" }),
    });
    const ws = discoverWorkspacePackages(root, listFiles(root));
    expect(ws.size).toBe(0);
  });

  it("resolves root package self-imports via exports dist->src fallback and classifies missing @/* path aliases as unresolved instead of unmapped", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-root-self-"));
    writeFiles(root, {
      "package.json": JSON.stringify({
        name: "my-framework",
        exports: {
          ".": "./dist/index.js",
          "./types": { types: "./dist/types/types.d.ts", import: "./dist/types.js" },
        },
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@/*": ["./*"] },
        },
      }),
      "src/index.ts": "export const core = 1;\n",
      "src/types.ts": "export type Env = {};\n",
      "adapters/bun/src/index.ts": 'import type { Env } from "my-framework/types"; import "@/styles/generated";\n',
    });

    const ctx = createResolveContext();
    expect(resolveSpecifier(root, "adapters/bun/src/index.ts", "my-framework/types", new Map(), new Map(), ctx)).toEqual({
      type: "file",
      file: "src/types.ts",
    });
    expect(resolveSpecifier(root, "adapters/bun/src/index.ts", "@/styles/generated", new Map(), new Map(), ctx)).toEqual({
      type: "unresolved",
    });
  });
});

describe("files.ts artifact filtering and scan.ts test-file policy", () => {
  it("excludes framework build artifacts and next-env.d.ts while keeping tests and handwritten .d.ts", () => {
    expect(isSourceFile(".next/types/app.ts")).toBe(false);
    expect(isSourceFile("apps/web/out/chunk.js")).toBe(false);
    expect(isSourceFile("apps/web/next-env.d.ts")).toBe(false);
    expect(isSourceFile("src/types.d.ts")).toBe(true);
    expect(isSourceFile("src/a.test.ts")).toBe(true);
    expect(isSourceFile("scripts/build.ts")).toBe(true);
    expect(isTestFile("src/a.test.ts")).toBe(true);
    expect(isTestFile("src/__tests__/a.ts")).toBe(true);
    expect(isTestFile("tests/e2e.ts")).toBe(true);
    expect(isTestFile("src/a.ts")).toBe(false);
  });

  it("claims test files for ownership coverage but skips test-file imports when aggregating dependencies", () => {
    const root = mkdtempSync(join(tmpdir(), "cartex-test-policy-"));
    writeFiles(root, {
      "src/a/index.ts": "export const a = 1;\n",
      "src/a/index.test.ts": 'import { b } from "../b/secret.ts";\nexport const t = b;\n',
      "src/b/index.ts": "export const pub = 1;\n",
      "src/b/secret.ts": "export const b = 2;\n",
    });

    const intent: IntentGraph = {
      system: { schema: "cartex/v0", name: "test", summary: "", axes: {}, rules: [], principles: [], docs: [] },
      nodes: new Map([
        [
          "a",
          {
            id: "a",
            kind: "module",
            name: "A",
            summary: "",
            maturity: "draft",
            origin: "inferred",
            reviewed: false,
            axes: {},
            paths: ["src/a/**"],
            public: ["src/a/index.ts"],
            interfaces: [],
            criteria: [],
            docs: [],
          },
        ],
        [
          "b",
          {
            id: "b",
            kind: "module",
            name: "B",
            summary: "",
            maturity: "draft",
            origin: "inferred",
            reviewed: false,
            axes: {},
            paths: ["src/b/**"],
            public: ["src/b/index.ts"],
            interfaces: [],
            criteria: [],
            docs: [],
          },
        ],
      ]),
      edges: new Map(),
      notes: new Map(),
      milestones: new Map(),
      fingerprints: new Map(),
    };

    const reality = scan(root, intent);
    expect(reality.totalFiles).toBe(4);
    expect(reality.unownedFiles).toEqual([]);
    expect(reality.dependencies).toEqual([]);
    expect(reality.penetrations).toEqual([]);
  });
});
