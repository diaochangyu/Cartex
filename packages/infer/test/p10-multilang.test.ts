import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readIntentGraph, validateDir } from "@cartex/core";
import { scan } from "@cartex/probes";
import { applyInferRefinement, buildHeuristicRefinement, prepareInferTask } from "../src/index.ts";

const tempDirs: string[] = [];
function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-p10-infer-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("P10 multi-language infer skeleton & public boundary derivation", () => {
  it("preserves Go root package (dir:root) and derives positive shallow public globs skipping internal", () => {
    const repo = makeRepo({
      "go.mod": "module github.com/acme/srv\n",
      "server.go": `package srv\nimport "github.com/acme/srv/router"\nfunc Run() { router.Init() }\n`,
      "router/router.go": `package router\nimport "github.com/acme/srv/router/internal/trie"\nfunc Init() { trie.Build() }\n`,
      "router/internal/trie/trie.go": `package trie\nfunc Build() {}\n`,
      "docs_src/example.go": `package main\nfunc main() {}\n`,
    });

    const task = prepareInferTask(repo);
    const unitIds = task.units.map((u) => u.unitId).sort();
    expect(unitIds).toEqual(["dir:root", "dir:router"]);

    const cartexDir = join(repo, ".cartex");
    applyInferRefinement(repo, buildHeuristicRefinement(task), { outDir: cartexDir, mode: "heuristic", task });
    const val = validateDir(cartexDir, { repoRoot: repo });
    expect(val.ok).toBe(true);

    const { graph } = readIntentGraph(cartexDir);
    const rootMod = graph.nodes.get("root");
    const routerMod = graph.nodes.get("router");
    expect(rootMod?.kind === "module" && rootMod.public).toEqual(["*.go"]);
    expect(routerMod?.kind === "module" && routerMod.public).toEqual(["router/*.go"]);
    // 严禁在 public 中出现 "!..." 否定模式
    expect(routerMod?.kind === "module" && routerMod.public.some((p) => p.startsWith("!"))).toBe(false);

    const reality = scan(repo, graph);
    expect(reality.penetrations).toEqual([]);
  });

  it("contracts mixed root Cargo [package]+[workspace] into non-overlapping prefixes with zero claim conflicts", () => {
    const repo = makeRepo({
      "Cargo.toml": [
        `[package]\nname = "ripgrep-mini"`,
        `[[bin]]\nname = "rg"\npath = "crates/core/main.rs"`,
        `[workspace]\nmembers = ["crates/matcher", "crates/searcher"]`,
      ].join("\n"),
      "build.rs": `fn main() {}\n`,
      "crates/core/main.rs": `use grep_searcher::search;\nfn main() { search(); }\n`,
      "crates/matcher/Cargo.toml": `[package]\nname = "grep-matcher"\n`,
      "crates/matcher/src/lib.rs": `pub fn match_line() {}\n`,
      "crates/searcher/Cargo.toml": `[package]\nname = "grep-searcher"\n`,
      "crates/searcher/src/lib.rs": `use grep_matcher::match_line;\npub fn search() { match_line(); }\n`,
      "tests/integration.rs": `#[test]\nfn it_works() {}\n`,
    });

    const task = prepareInferTask(repo);
    const rootUnit = task.units.find((u) => u.suggestedId === "ripgrep-mini");
    expect(rootUnit).toBeDefined();
    expect(rootUnit!.paths).toContain("crates/core/**");
    expect(rootUnit!.paths).toContain("build.rs");
    expect(rootUnit!.paths).not.toContain("crates/**");

    const cartexDir = join(repo, ".cartex");
    const res = applyInferRefinement(repo, buildHeuristicRefinement(task), { outDir: cartexDir, mode: "heuristic", task });
    expect(res.moduleCount).toBe(3);
    expect(res.edgeCount).toBe(2);

    const val = validateDir(cartexDir, { repoRoot: repo });
    expect(val.ok).toBe(true);
    const reality = scan(repo, val.graph);
    expect(reality.claimConflicts).toEqual([]);
    expect(reality.unownedFiles).toEqual([]);
    expect(reality.penetrations).toEqual([]);
  });
});
