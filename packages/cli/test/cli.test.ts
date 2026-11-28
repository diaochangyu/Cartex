import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLASS_DEFS, run, type CliIO } from "../src/index.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CARTEX = join(REPO, ".cartex");
const BIN = fileURLToPath(new URL("../bin/cartex.mjs", import.meta.url));

async function cli(args: string[], cwd = REPO) {
  let out = "";
  let err = "";
  const io: CliIO = { out: (t) => (out += `${t}\n`), err: (t) => (err += `${t}\n`), cwd };
  const code = await run(args, io);
  return { code, out, err };
}

/** 复制本仓库的 .cartex 并写入一个额外文件。 */
function mutated(files: Record<string, string | null>): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-cli-"));
  cpSync(CARTEX, dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, f));
    else writeFileSync(join(dir, f), text);
  }
  return dir;
}

const EDGE = "via: call\nuses: []\norigin: human\nreviewed: true\n";

describe("cartex validate", () => {
  it("exits 0 on this repository's .cartex", async () => {
    const r = await cli(["validate", ".cartex"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("错误 0");
  });

  it("finds .cartex by walking up from a subdirectory", async () => {
    const r = await cli(["validate"], join(REPO, "packages/cli"));
    expect(r.code).toBe(0);
  });

  const broken: [string, Record<string, string | null>, string][] = [
    ["dangling edge", { "edges/canvas--depends--ghost.yaml": EDGE }, "ghost"],
    ["unknown interface", { "edges/canvas--depends--core.yaml": "via: call\nuses: [nope]\norigin: human\nreviewed: true\n" }, "nope"],
    ["wrong direction", { "edges/canvas--informs--elk-nested-layout.yaml": "origin: human\nreviewed: true\n" }, "方向写反"],
    ["forbid violation", { "edges/canvas--depends--probes.yaml": "via: call\nuses: [scan]\norigin: human\nreviewed: true\n" }, "canvas-stays-light"],
    ["only violation", { "edges/mcp--depends--llm.yaml": "via: call\nuses: [complete]\norigin: human\nreviewed: true\n" }, "llm-only-in-infer-and-eval"],
    ["data node without owner", { "nodes/reality-snapshot.yaml": "kind: data\nname: x\nsummary: x\norigin: human\n" }, "没有属主"],
    ["milestone reference", { "milestones/m2.yaml": "name: x\ntargets: { ghost: locked }\n" }, "ghost"],
    ["modified id", { "edges/cli--depends--core.yaml": "to: kernel\nvia: call\nuses: [schema]\norigin: ai\nreviewed: false\n" }, "不可修改"],
  ];
  for (const [name, files, mention] of broken) {
    it(`exits non-zero with a readable message on ${name}`, async () => {
      const r = await cli(["validate", mutated(files)]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("❌");
      expect(r.out).toContain(mention);
    });
  }
});

describe("cartex slice", () => {
  it("prints principles, rules, canvas paths, mcp/core interfaces and informs sources for canvas", async () => {
    const r = await cli(["slice", "canvas"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("## 原则（未检测）");
    expect(r.out).toContain("任何\"已验证\"结论都必须能追溯到探针输出");
    expect(r.out).toContain("## 规则");
    expect(r.out).toContain("canvas-stays-light");
    expect(r.out).toContain("packages/canvas/src/**");
    expect(r.out).toMatch(/MCP Server[\s\S]*`app-tools`/);
    expect(r.out).toMatch(/Core（`core`[\s\S]*`schema`/);
    expect(r.out).toContain("elk-nested-layout");
    expect(r.out).toContain("ext-apps-in-agy");
  });

  it("prints structured JSON with --json", async () => {
    const r = await cli(["slice", "canvas", "--json"]);
    const s = JSON.parse(r.out);
    expect(s.node.id).toBe("canvas");
    expect(s.informedBy.map((i: { id: string }) => i.id)).toEqual(["elk-nested-layout", "ext-apps-in-agy"]);
  });

  it("fails on an unknown node", async () => {
    const r = await cli(["slice", "ghost"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("ghost");
  });
});

describe("cartex impact", () => {
  it("lists probes, infer, eval, mcp, canvas and cli as direct users of core", async () => {
    const r = await cli(["impact", "core", "--json"]);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.out);
    expect(result.direct.map((s: { node: string }) => s.node).sort()).toEqual(["canvas", "cli", "eval", "infer", "mcp", "probes"]);
    const text = (await cli(["impact", "core"])).out;
    expect(text).toContain("已锁定者将变为 stale，draft 将被标为未对齐");
    for (const id of ["probes", "infer", "eval", "mcp", "canvas", "cli"]) expect(text).toMatch(new RegExp(`^- ${id}（draft，将被标为未对齐`, "m"));
  });

  it("accepts node#interface", async () => {
    const r = await cli(["impact", "core#reconcile", "--json"]);
    expect(JSON.parse(r.out).direct.map((s: { node: string }) => s.node)).toEqual(["mcp"]);
  });
});

describe("cartex render", () => {
  it("renders mermaid with P0 shapes, legend and dark-theme-readable text colours", async () => {
    const r = await cli(["render"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("```mermaid\nflowchart BT");
    expect(r.out).toContain('subgraph L_foundation["layer: foundation"]');
    expect(r.out).toContain('core["Core · draft"]');
    expect(r.out).toContain('intent_store[("意图图存储")]');
    expect(r.out).toContain('llm{{"LLM"}}');
    expect(r.out).toContain('ext_apps_in_agy(["✔ MCP App 在 agy 中的可行性"])');
    expect(r.out).toContain("core ==>|write| intent_store");
    expect(r.out).toContain("ext_apps_in_agy -.->|informs| canvas");
    expect(r.out).toContain("**图例**");
    expect(r.out).toContain("✅ 未发现问题");
    for (const def of CLASS_DEFS) expect(def).toContain("color:#1f1f1f");
  });

  it("labels data flow when an edge declares it", async () => {
    const edge = readFileSync(join(CARTEX, "edges/cli--depends--core.yaml"), "utf8").replace("via: call\n", "via: call\nflow: to-consumer\n");
    const r = await cli(["render", "--dir", mutated({ "edges/cli--depends--core.yaml": edge })]);
    expect(r.out).toContain("cli -->|数据流向使用方| core");
  });

  it("writes to --out", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "cartex-render-")), "graph.md");
    const r = await cli(["render", "--out", out]);
    expect(r.code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("flowchart BT");
  });
});

describe("cartex align", () => {
  it("builds a baseline with --missing and reports this repository as aligned", async () => {
    const dir = mutated({ "edges/cli--depends--core.yaml": "via: call\nuses: [schema, store, graph]\norigin: ai\nreviewed: false\n" });
    const before = await cli(["validate", dir]);
    expect(before.out).toContain("缺少接口 schema、store、graph 的契约指纹");
    const r = await cli(["align", "--missing", "--dir", dir]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("已建立基线：cli--depends--core");
    expect((await cli(["validate", dir])).out).toContain("警告 0");
  });

  it("re-aligns a draft consumer freely but asks a human to confirm for locked consumers", async () => {
    const coreYaml = readFileSync(join(CARTEX, "nodes/core.yaml"), "utf8").replace("cartex/v0 的全部类型定义与校验", "cartex/v0 的全部类型定义与校验（新增 flow）");
    const probesYaml = readFileSync(join(CARTEX, "nodes/probes.yaml"), "utf8").replace("maturity: draft", "maturity: locked");
    const dir = mutated({ "nodes/core.yaml": coreYaml, "nodes/probes.yaml": probesYaml });

    const slice = await cli(["slice", "canvas", "--dir", dir]);
    expect(slice.out).toContain("## ⚠️ 未对齐的依赖");
    expect((await cli(["validate", dir])).out).toContain("probes 是 locked，传播规则应将其置为 stale");

    expect((await cli(["align", "canvas--depends--core", "--dir", dir])).out).toContain("已重新对齐：canvas--depends--core");
    const refused = await cli(["align", "probes--depends--core", "--dir", dir]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--confirm-no-impact");
    const confirmed = await cli(["align", "probes--depends--core", "--confirm-no-impact", "--dir", dir]);
    expect(confirmed.code).toBe(0);
    // 成熟度不由 align 改变
    expect(readFileSync(join(dir, "nodes/probes.yaml"), "utf8")).toContain("maturity: locked");
  });
});

describe("cartex binary", () => {
  it("runs through bin/cartex.mjs with the right exit codes", () => {
    const ok = spawnSync(process.execPath, [BIN, "validate", CARTEX], { encoding: "utf8" });
    expect(ok.status).toBe(0);
    const bad = spawnSync(process.execPath, [BIN, "validate", mutated({ "edges/canvas--depends--ghost.yaml": EDGE })], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    const unknown = spawnSync(process.execPath, [BIN, "frobnicate"], { encoding: "utf8" });
    expect(unknown.status).toBe(2);
  });
});
