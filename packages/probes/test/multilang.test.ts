import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IntentStore,
  alignmentReport,
  reconcile,
  validateDir,
} from "@cartex/core";
import {
  PYTHON_STDLIB,
  isSourceFile,
  isTestFile,
  parseImports,
  registerLanguageProbe,
  scan,
  scanFileGraph,
  type LanguageProbe,
} from "../src/index.ts";

const tempDirs: string[] = [];
function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-p10-probe-"));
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

describe("P10 multi-language LanguageProbe SPI", () => {
  it("Python probe: triple quotes, f-strings, TYPE_CHECKING, src-layout, submodule-first, no Py3 implicit relative, repo-first STDLIB", () => {
    expect(PYTHON_STDLIB.size).toBeGreaterThanOrEqual(290);
    const repo = makeRepo({
      "pyproject.toml": `[project]\nname = "demo"\n[tool.setuptools.packages.find]\nwhere = ["src"]\n`,
      "src/demo/__init__.py": `__all__ = ["Client", "get"]\nfrom . import _urls\n`,
      "src/demo/_urls.py": `class URL:\n    pass\n`,
      "src/demo/client.py": [
        `"""`,
        `import fake_in_docstring`,
        `"""`,
        `x = f'''from fake_fstring import nope'''`,
        `# import fake_comment`,
        `from __future__ import annotations`,
        `import os`,
        `import httpcore`,
        `from typing import TYPE_CHECKING`,
        `from demo import (`,
        `    _urls,`,
        `)`,
        `import _urls`, // Python 3 严禁隐式相对导入：不应命中 src/demo/_urls.py
        `import test`, // 仓库内有同名 test/__init__.py，仓内优先于 STDLIB
        `if TYPE_CHECKING:`,
        `    from demo._urls import URL`,
        `def send():`,
        `    return 1`,
      ].join("\n"),
      "test/__init__.py": `VAL = 1\n`,
      "tests/test_client.py": `import pytest\nfrom demo import client\n`,
    });

    const fg = scanFileGraph(repo);
    expect(fg.sourceFiles).toContain("src/demo/client.py");
    expect(isTestFile("tests/test_client.py")).toBe(true);
    expect(isTestFile("src/demo/test_helper.py")).toBe(true);
    expect(isTestFile("src/demo/conftest.py")).toBe(true);

    const clientEdges = fg.fileEdges.filter((e) => e.from === "src/demo/client.py");
    // 子模块优先探测 `from demo import _urls` -> src/demo/_urls.py
    expect(clientEdges.some((e) => e.to === "src/demo/_urls.py" && !e.typeOnly)).toBe(true);
    // TYPE_CHECKING 块标记 typeOnly: true
    expect(clientEdges.some((e) => e.to === "src/demo/_urls.py" && e.typeOnly)).toBe(true);
    // 仓内 test/ 优先于 Python STDLIB test
    expect(clientEdges.some((e) => e.to === "test/__init__.py")).toBe(true);

    const clientPkgs = fg.packageImports.filter((p) => p.from === "src/demo/client.py").map((p) => p.packageName);
    expect(clientPkgs).toContain("httpcore");
    // 隐式相对导入 `import _urls` 不会被解析为本地文件（归为外部包）
    expect(clientPkgs).toContain("_urls");
    expect(clientPkgs).not.toContain("os");
    expect(clientPkgs).not.toContain("__future__");
    expect(clientPkgs).not.toContain("fake_in_docstring");
    expect(clientPkgs).not.toContain("fake_fstring");
    expect(clientPkgs).not.toContain("fake_comment");

    expect(parseImports("src/demo/__init__.py", `__all__ = ["Client", "get"]\n`).exportedNames).toEqual(["Client", "get"]);
  });

  it("Go probe: raw backtick strings, go.mod module/replace/require longest-prefix merge, go.work, deterministic rep file", () => {
    const repo = makeRepo({
      "go.mod": [
        `module github.com/acme/webapp/v2`,
        `require (`,
        `  github.com/valyala/fasthttp v1.50.0`,
        `  golang.org/x/sys v0.18.0`,
        `)`,
        `replace github.com/acme/shared => ./shared`,
      ].join("\n"),
      "webapp.go": [
        `package webapp`,
        `import (`,
        `  "fmt"`,
        `  "github.com/acme/webapp/v2/router"`,
        `  "github.com/acme/shared/ids"`,
        `  "github.com/valyala/fasthttp/fasthttpadaptor"`,
        `  "golang.org/x/sys/unix"`,
        `)`,
        `var raw = \`import "fake/in/backtick"\\\``,
        `func StartServer() {}`,
        `func helper() {}`,
      ].join("\n"),
      "router/ignored.go": `//go:build ignore\npackage router\n`,
      "router/router.go": `package router\nfunc NewRouter() {}\n`,
      "router/router_test.go": `package router\nimport "github.com/stretchr/testify/assert"\n`,
      "shared/ids/doc.go": `package ids\n`,
      "shared/ids/zz.go": `package ids\n`,
    });

    const fg = scanFileGraph(repo);
    expect(isTestFile("router/router_test.go")).toBe(true);
    const edges = fg.fileEdges.filter((e) => e.from === "webapp.go");
    expect(edges.map((e) => e.to).sort()).toEqual(["router/router.go", "shared/ids/doc.go"]);

    const pkgs = fg.packageImports.filter((p) => p.from === "webapp.go").map((p) => p.packageName).sort();
    // 最长前缀归并 fasthttp/fasthttpadaptor -> fasthttp，golang.org/x/sys/unix -> golang.org/x/sys
    expect(pkgs).toEqual(["github.com/valyala/fasthttp", "golang.org/x/sys"]);
    expect(parseImports("webapp.go", `package webapp\nfunc StartServer() {}\nfunc helper() {}\n`).exportedNames).toEqual(["StartServer"]);
  });

  it("Rust probe: lifetimes, nested comments, raw strings, #[cfg(test)] block/stmt/external, Rust 2018 non-mod.rs, axum-* members & dep rename", () => {
    const repo = makeRepo({
      "Cargo.toml": [
        `[workspace]`,
        `members = ["axum-*"]`,
        `exclude = ["axum-ignored"]`,
      ].join("\n"),
      "axum-core/Cargo.toml": `[package]\nname = "axum-core"\n`,
      "axum-core/src/lib.rs": `pub struct Body;\n`,
      "axum-web/Cargo.toml": [
        `[package]\nname = "axum-web"`,
        `[dependencies]`,
        `core_alias = { package = "axum-core", path = "../axum-core" }`,
        `memmap = { package = "memmap2", version = "0.9" }`,
      ].join("\n"),
      "axum-web/src/lib.rs": [
        `/* outer /* nested */ comment use fake::Nope; */`,
        `pub const RAW: &str = r#"use fake_raw::Nope;"#;`,
        `pub fn borrow<'a>(s: &'a str) -> &'a str { s }`,
        `mod routing;`,
        `#[cfg(test)]`,
        `#[allow(dead_code)]`,
        `mod test_helper;`,
        `#[cfg(test)]`,
        `use fake_dev_crate::DevOnly;`,
        `#[cfg(test)]`,
        `mod inline_tests {`,
        `    use another_dev_crate::X;`,
        `}`,
        `use core_alias::Body;`,
        `use memmap::Mmap;`,
      ].join("\n"),
      "axum-web/src/routing.rs": `pub mod method_routing;\nuse self::method_routing::{self, get};\n`,
      "axum-web/src/routing/method_routing.rs": `pub fn get() {}\n`,
      "axum-web/src/test_helper.rs": `use should_be_ignored_external::Helper;\n`,
      "axum-ignored/Cargo.toml": `[package]\nname = "axum-ignored"\n`,
      "axum-ignored/src/lib.rs": `pub fn x() {}\n`,
      "examples/demo/Cargo.toml": `[package]\nname = "demo"\n`,
      "examples/demo/src/main.rs": `fn main() {}\n`,
    });

    const fg = scanFileGraph(repo);
    expect(fg.workspacePackages.map((w) => w.name).sort()).toEqual(["axum-core", "axum-web"]);

    const libEdges = fg.fileEdges.filter((e) => e.from === "axum-web/src/lib.rs").map((e) => e.to).sort();
    expect(libEdges).toEqual(["axum-core/src/lib.rs", "axum-web/src/routing.rs"]);

    // Rust 2018 非 mod.rs 寻址：routing.rs -> routing/method_routing.rs
    const routingEdges = fg.fileEdges.filter((e) => e.from === "axum-web/src/routing.rs").map((e) => e.to);
    expect(routingEdges).toContain("axum-web/src/routing/method_routing.rs");

    // 外联 #[cfg(test)] mod test_helper; 屏蔽其全部外部包导入，且 memmap 重命名归并到 memmap2
    const allPkgNames = fg.packageImports.map((p) => p.packageName);
    expect(allPkgNames).toContain("memmap2");
    expect(allPkgNames).not.toContain("fake_dev_crate");
    expect(allPkgNames).not.toContain("another_dev_crate");
    expect(allPkgNames).not.toContain("should_be_ignored_external");
    expect(allPkgNames).not.toContain("fake");
    expect(allPkgNames).not.toContain("fake_raw");
  });

  it("handles malformed Python/Go/Rust sources in O(N) without throwing or hanging", () => {
    expect(() => parseImports("broken.py", `"""unclosed docstring\nfrom a import (`)).not.toThrow();
    expect(() => parseImports("broken.go", `package x\nimport (\n"unclosed\n\`unclosed raw`)).not.toThrow();
    expect(() => parseImports("broken.rs", `/* /* unclosed nested\nr###"unclosed raw\nuse a::{b::{c\n'unclosed`)).not.toThrow();
    // P0 回归：未闭合花括号+分号与异常符号绝不死循环
    expect(() => parseImports("fail1.rs", `use foo::{bar;`)).not.toThrow();
    expect(() => parseImports("fail2.rs", `use foo::{=};`)).not.toThrow();
    expect(() => parseImports("fail3.rs", `use foo::{a, b::{c;`)).not.toThrow();
  });

  it("Rust probe ignores local enum/type glob imports like `use FastMatchResult::*;` and `use Ordering::*;`", () => {
    const repo = makeRepo({
      "Cargo.toml": `[package]\nname = "searcher"\n[dependencies]\nbstr = "1.0"\n`,
      "src/lib.rs": [
        `use std::sync::atomic::Ordering;`,
        `use bstr::ByteSlice;`,
        `enum FastMatchResult { Found, NotFound }`,
        `pub fn run() {`,
        `    use FastMatchResult::*;`,
        `    use Ordering::*;`,
        `    let _ = (Found, SeqCst);`,
        `}`,
      ].join("\n"),
    });
    const fg = scanFileGraph(repo);
    const pkgs = fg.packageImports.map((p) => p.packageName);
    expect(pkgs).toEqual(["bstr"]);
    expect(pkgs).not.toContain("FastMatchResult");
    expect(pkgs).not.toContain("Ordering");
  });

  it("ignores Python/Go/Rust build artifact directories including *.egg-info", () => {
    expect(isSourceFile("pkg/__pycache__/a.py")).toBe(false);
    expect(isSourceFile("my_pkg.egg-info/top.py")).toBe(false);
    expect(isSourceFile("target/debug/build/out.rs")).toBe(false);
    expect(isSourceFile("vendor/github.com/a/b.go")).toBe(false);
    expect(isSourceFile("testdata/fixture.go")).toBe(false);
  });

  it("supports custom LanguageProbe registration via registerLanguageProbe", () => {
    const custom: LanguageProbe = {
      id: "test-custom-lang",
      extensions: [".customlang"],
      parseFile: () => ({ imports: [], exportedNames: ["CustomExport"], errors: [] }),
      parseAndResolve: () => ({ fileEdges: [], packageImports: [] }),
    };
    registerLanguageProbe(custom);
    expect(isSourceFile("src/a.customlang")).toBe(true);
    expect(parseImports("src/a.customlang", "").exportedNames).toEqual(["CustomExport"]);
  });

  it("E2E polyglot TS + Python repo with via: rpc and shared api/openapi.yaml contract", () => {
    const repo = makeRepo({
      "api/openapi.yaml": "openapi: 3.1.0\npaths:\n  /items:\n    get: {}\n",
      "frontend/src/index.ts": `export const fetchItems = () => fetch("/items");\n`,
      "backend/app/__init__.py": `from .routes import list_items\n__all__ = ["list_items"]\n`,
      "backend/app/routes.py": `def list_items():\n    return []\n`,
    });

    const cartexDir = join(repo, ".cartex");
    const store = new IntentStore(cartexDir);
    store.saveSystem({
      schema: "cartex/v0",
      name: "polyglot-app",
      summary: "TS + Python polyglot repo",
      docs: [],
      axes: {},
      rules: [],
      principles: [],
    });
    store.createNode({
      id: "frontend",
      kind: "module",
      name: "Frontend",
      summary: "TS UI",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["frontend/**"],
      public: ["frontend/src/index.ts"],
      docs: [],
      interfaces: [],
      criteria: [],
    });
    store.createNode({
      id: "backend",
      kind: "module",
      name: "Backend",
      summary: "Python API",
      maturity: "locked",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["backend/**"],
      public: ["backend/app/__init__.py"],
      docs: [],
      interfaces: [{ id: "openapi", level: "L2", summary: "HTTP API", contract: "api/openapi.yaml" }],
      criteria: [],
    });
    store.createEdge({
      id: "frontend--depends--backend",
      kind: "depends",
      from: "frontend",
      to: "backend",
      via: "rpc",
      uses: ["openapi"],
      origin: "human",
      reviewed: true,
    });
    store.align("all-edges", "missing");

    const val = validateDir(cartexDir, { repoRoot: repo });
    expect(val.ok).toBe(true);
    const reality = scan(repo, val.graph);
    expect(reality.totalFiles).toBe(3);
    expect(reality.unownedFiles).toEqual([]);
    const rec = reconcile(val.graph, reality);
    expect(rec.counts.violation).toBe(0);
    expect(rec.blockedFromVerified).toEqual([]);
    expect(rec.diffs.some((d) => d.kind === "unobservable-dependency")).toBe(true);

    // 变更共享协议文件触发跨语言 misaligned & shouldBeStale
    writeFileSync(join(repo, "api/openapi.yaml"), "openapi: 3.1.0\npaths:\n  /v2/items:\n    get: {}\n");
    const align = alignmentReport(store.read().graph);
    expect(align.shouldBeStale).toEqual(["frontend"]);
  });
});
