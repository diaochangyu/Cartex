import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readIntentGraph, reconcile, type RealityGraph } from "@cartex/core";
import { claimFiles, listSourceFiles, parseImports, scan, scanFileGraph } from "../src/index.ts";

const REPO = fileURLToPath(new URL("./fixtures/repo/", import.meta.url));
const CARTEX_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const intent = readIntentGraph(join(REPO, ".cartex")).graph;

describe("parseImports", () => {
  it("[AC:probes-2] finds static, type-only, re-export, dynamic and require imports with correct lines", () => {
    const text = [
      "// 中文注释：多字节字符不影响行号",
      'import type { A } from "./a.ts";',
      'import b, { type C } from "pkg";',
      'export * from "./c.js";',
      'export type { D } from "./d.ts";',
      'const e = await import("./e.ts");',
      'const f = require("f");',
      "const g = import(variable);",
      'type H = typeof import("./h.ts");',
    ].join("\n");
    const r = parseImports("x.ts", text);
    expect(r.errors).toEqual([]);
    expect(r.imports.map((i) => [i.specifier, i.line, i.kind, i.typeOnly])).toEqual([
      ["./a.ts", 2, "import", true],
      ["pkg", 3, "import", false],
      ["./c.js", 4, "export", false],
      ["./d.ts", 5, "export", true],
      ["./e.ts", 6, "dynamic", false],
      ["f", 7, "require", false],
      ["./h.ts", 9, "dynamic", true],
    ]);
  });
});

describe("claimFiles", () => {
  it("[AC:probes-2] assigns each file to at most one node and reports conflicts and unowned files", () => {
    const claims = claimFiles(intent, listSourceFiles(REPO));
    expect(claims.owner.get("src/app/index.ts")).toBe("app");
    expect(claims.owner.get("spikes/sp/try.ts")).toBe("sp"); // 探索也认领文件
    expect(claims.conflicts).toEqual([{ file: "src/shared/both.ts", claimants: ["app", "tool"] }]);
    expect(claims.unowned).toEqual(["scripts/orphan.ts"]);
  });
});

describe("scan on the fixture repository", () => {
  const reality = scan(REPO, intent);
  const deps = reality.dependencies.map((d) => `${d.from}->${d.to}`);

  it("[AC:probes-3] aggregates module-level dependencies with evidence", () => {
    expect(deps).toEqual(["app->base", "app->legacy", "app->llm", "app->ui", "base->app", "tool->base"]);
    const appBase = reality.dependencies.find((d) => d.from === "app" && d.to === "base")!;
    expect(appBase.evidence.map((e) => [e.file, e.line, e.specifier])).toEqual([
      ["src/app/index.ts", 2, "../base/index.ts"], // import type 也算依赖
      ["src/app/index.ts", 3, "../base/internal.ts"],
    ]);
  });

  it("[AC:probes-3] maps third-party packages to external nodes via packages and lists the rest as unmapped", () => {
    expect(reality.dependencies.find((d) => d.to === "llm")?.evidence[0]?.specifier).toBe("openai");
    expect(reality.unmappedPackages).toEqual([{ name: "zod", files: ["src/app/index.ts"] }]);
  });

  it("resolves workspace packages, .js to .ts, dynamic import and require", () => {
    expect(reality.dependencies.find((d) => d.to === "ui")?.evidence.map((e) => e.specifier)).toEqual(["@fx/ui", "@fx/ui/src/secret.ts"]);
    expect(reality.dependencies.find((d) => d.from === "tool")?.evidence[0]?.specifier).toBe("../base/index.js");
    expect(reality.dependencies.find((d) => d.to === "legacy")?.evidence[0]?.line).toBe(10);
  });

  it("[AC:probes-3] records penetrations of public entries, including workspace subpaths", () => {
    expect(reality.penetrations.map((p) => [p.from, p.to, p.target, p.line])).toEqual([
      ["app", "base", "src/base/internal.ts", 3],
      ["app", "ui", "packages/ui/src/secret.ts", 7],
    ]);
  });

  it("does not aggregate spike code or same-module imports", () => {
    expect(deps.some((d) => d.startsWith("sp->"))).toBe(false);
    expect(reality.totalFiles).toBe(10);
  });

  it("triggers every row of the reconciliation table from real code", () => {
    const r = reconcile(intent, reality);
    const rows = new Set(r.diffs.map((d) => `${d.kind}:${d.severity}`));
    expect([...rows].sort()).toEqual([
      "deprecated-provider:violation",
      "penetration:hint",
      "rule-violation:violation",
      "undeclared-dependency:hint",
      "undeclared-dependency:violation",
      "unobservable-dependency:info",
      "unowned-file:info",
      "unrealized-dependency:info",
    ]);
    const legacy = r.diffs.find((d) => d.kind === "undeclared-dependency" && d.provider === "legacy");
    expect(legacy).toMatchObject({ proposable: false });
    expect(legacy?.message).toContain("应移除这处引用");
  });

  it("falls back to walking the directory outside Git", () => {
    const dir = mkdtempSync(join(tmpdir(), "cartex-scan-"));
    cpSync(REPO, dir, { recursive: true });
    writeFileSync(join(dir, "src/app/extra.ts"), 'import "../base/index.ts";\n');
    const r: RealityGraph = scan(dir, readIntentGraph(join(dir, ".cartex")).graph);
    expect(r.totalFiles).toBe(11);
    expect(r.dependencies.find((d) => d.from === "app" && d.to === "base")?.evidence.map((e) => e.file)).toContain("src/app/extra.ts");
  });
});

describe("scanFileGraph", () => {
  it("[AC:probes-1] scans source files, Markdown headings, workspace packages and file/package edges without an intent graph", () => {
    const fg = scanFileGraph(CARTEX_ROOT);
    expect(fg.sourceFiles).toContain("packages/core/src/index.ts");
    expect(fg.sourceFiles.some((f) => f.startsWith(".cartex/"))).toBe(false);
    const glossary = fg.docFiles.find((d) => d.path === "GLOSSARY.md");
    expect(glossary?.headings.map((h) => h.anchor)).toContain("对账");
    expect(fg.workspacePackages.map((w) => w.name)).toEqual(expect.arrayContaining(["@cartex/core", "@cartex/probes", "@cartex/cli"]));
    expect(fg.fileEdges.some((e) => e.from === "packages/probes/src/scan.ts" && e.to === "packages/core/src/index.ts")).toBe(true);
    expect(fg.packageImports.some((p) => p.packageName === "zod")).toBe(true);
  });
});

describe("scan on this repository", () => {
  it("realizes cli -> core, cli -> probes and probes -> core with no violations", () => {
    const g = readIntentGraph(join(CARTEX_ROOT, ".cartex")).graph;
    const reality = scan(CARTEX_ROOT, g);
    const deps = reality.dependencies.map((d) => `${d.from}->${d.to}`);
    expect(deps).toEqual(expect.arrayContaining(["cli->core", "cli->probes", "probes->core"]));
    expect(reality.claimConflicts).toEqual([]);
    const r = reconcile(g, reality);
    expect(r.counts.violation).toBe(0);
    expect(r.diffs.filter((d) => d.kind === "unobservable-dependency").map((d) => d.edge).sort()).toEqual([
      "eval--depends--llm",
      "infer--depends--llm",
      "mcp--depends--canvas",
    ]);
  });
});
