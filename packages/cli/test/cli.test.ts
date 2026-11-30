import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
  it("[AC:cli-1] exits 0 on this repository's .cartex", async () => {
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
  it("[AC:cli-1] prints principles, rules, canvas paths, mcp/core interfaces and informs sources for canvas", async () => {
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
  it("[AC:cli-1] lists probes, infer, eval, mcp, canvas and cli as direct users of core", async () => {
    const r = await cli(["impact", "core", "--json"]);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.out);
    expect(result.direct.map((s: { node: string }) => s.node).sort()).toEqual(["canvas", "cli", "eval", "infer", "mcp", "probes"]);
    const draftCli = readFileSync(join(CARTEX, "nodes/cli.yaml"), "utf8").replace(/maturity:\s*\w+/, "maturity: draft");
    const text = (await cli(["impact", "core", "--dir", mutated({ "nodes/cli.yaml": draftCli })])).out;
    expect(text).toContain("已锁定者将变为 stale，draft 将被标为未对齐");
    for (const id of ["probes", "infer", "eval", "mcp", "canvas"]) expect(text).toMatch(new RegExp(`^- ${id}（将变为 stale`, "m"));
    for (const id of ["cli"]) expect(text).toMatch(new RegExp(`^- ${id}（draft，将被标为未对齐`, "m"));
  });

  it("accepts node#interface", async () => {
    const r = await cli(["impact", "core#reconcile", "--json"]);
    expect(JSON.parse(r.out).direct.map((s: { node: string }) => s.node)).toEqual(["cli", "eval", "infer", "mcp"]);
  });
});

describe("cartex render", () => {
  it("[AC:cli-1] renders mermaid with P0 shapes, legend and dark-theme-readable text colours", async () => {
    const alignedDir = mutated({});
    await cli(["align", "--missing", "--dir", alignedDir]);
    const r = await cli(["render", "--dir", alignedDir]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("```mermaid\nflowchart BT");
    expect(r.out).toContain('subgraph L_foundation["layer: foundation"]');
    expect(r.out).toMatch(/core\["Core · (?:locked|verified)"\]/);
    expect(r.out).toContain('intent_store[("意图图存储")]');
    expect(r.out).toContain('llm{{"LLM"}}');
    expect(r.out).toContain('ext_apps_in_agy(["✔ MCP App 在 agy 中的可行性"])');
    expect(r.out).toContain("core ==>|write| intent_store");
    expect(r.out).toContain("ext_apps_in_agy -.->|informs| canvas");
    expect(r.out).toContain("**图例**");
    expect(r.out).not.toContain("❌");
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
    expect((await cli(["validate", dir])).out).not.toContain("缺少接口 schema、store、graph 的契约指纹");
  });

  it("[AC:cli-1] re-aligns a draft consumer freely but asks a human to confirm for locked consumers", async () => {
    const schemaContract = `${readFileSync(join(CARTEX, "contracts/core/schema.ts"), "utf8")}\nexport type AddedInV2 = string;\n`;
    const probesYaml = readFileSync(join(CARTEX, "nodes/probes.yaml"), "utf8").replace(/maturity:\s*\w+/, "maturity: locked");
    const cliYaml = readFileSync(join(CARTEX, "nodes/cli.yaml"), "utf8").replace(/maturity:\s*\w+/, "maturity: draft");
    const dir = mutated({ "contracts/core/schema.ts": schemaContract, "nodes/probes.yaml": probesYaml, "nodes/cli.yaml": cliYaml });

    const slice = await cli(["slice", "canvas", "--dir", dir]);
    expect(slice.out).toContain("## ⚠️ 未对齐的依赖");
    expect((await cli(["validate", dir])).out).toContain("probes 是 locked，传播规则应将其置为 stale");

    expect((await cli(["align", "cli--depends--core", "--dir", dir])).out).toContain("已重新对齐：cli--depends--core");
    const refused = await cli(["align", "probes--depends--core", "--dir", dir]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--confirm-no-impact");
    const confirmed = await cli(["align", "probes--depends--core", "--confirm-no-impact", "--dir", dir]);
    expect(confirmed.code).toBe(0);
    // 成熟度不由 align 改变
    expect(readFileSync(join(dir, "nodes/probes.yaml"), "utf8")).toContain("maturity: locked");
  });
});

/** 在临时目录中写一个小仓库：files 的键是相对路径。 */
function tinyRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-repo-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}

const TINY: Record<string, string> = {
  ".cartex/system.yaml": 'schema: cartex/v0\nname: Tiny\nsummary: 小仓库\naxes:\n  layer:\n    values: [base, app]\nrules:\n  - id: base-is-bottom\n    forbid: { from: "layer:base", to: "layer:app" }\n',
  ".cartex/nodes/base.yaml": 'kind: module\nname: Base\nsummary: 基础\nmaturity: draft\norigin: human\naxes: { layer: base }\npaths: ["src/base/**"]\npublic: ["src/base/index.ts"]\n',
  ".cartex/nodes/app.yaml": 'kind: module\nname: App\nsummary: 应用\nmaturity: draft\norigin: human\naxes: { layer: app }\npaths: ["src/app/**"]\npublic: ["src/app/index.ts"]\n',
  "src/app/index.ts": 'import "../base/index.ts";\nexport const app = 1;\n',
  "src/base/index.ts": "export const base = 1;\n",
};

describe("cartex scan", () => {
  it("[AC:cli-2] reconciles this repository without violations and lists unobservable dependencies", async () => {
    const r = await cli(["scan"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("违规 0");
    expect(r.out).toMatch(/认领覆盖率：\d+%/);
    for (const e of ["eval--depends--llm", "infer--depends--llm", "mcp--depends--canvas"]) expect(r.out).toContain(`无法观测：${e}`);
    const json = JSON.parse((await cli(["scan", "--json"])).out);
    const deps = json.reality.dependencies.map((d: { from: string; to: string }) => `${d.from}->${d.to}`);
    expect(deps).toEqual(expect.arrayContaining(["cli->core", "cli->probes", "probes->core"]));
  });

  it("exits non-zero when code violates a rule", async () => {
    const dir = tinyRepo({ ...TINY, "src/base/index.ts": 'import { app } from "../app/index.ts";\nexport const base = app;\n' });
    const r = await cli(["scan", "--dir", join(dir, ".cartex")]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("违反规则 base-is-bottom");
    expect(r.out).toContain("src/base/index.ts:1");
    expect(readFileSync(join(dir, ".cartex/.runtime/reality.json"), "utf8")).toContain('"from": "base"');
  });
});

describe("cartex verify", () => {
  it("[AC:cli-2] shows every core acceptance criterion covered by a passing [AC:…] test", async () => {
    const r = await cli(["verify", "core"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("core：✅ 全部条款已覆盖");
    for (const id of ["core-1", "core-2", "core-3", "core-4", "core-5"]) expect(r.out).toMatch(new RegExp(`- ${id} .*✅ 已覆盖`));
  }, 60_000);
});

describe("cartex validate --base", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });

  function repoAtBase(): string {
    const dir = tinyRepo(TINY);
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    return dir;
  }

  it("reports a renamed node file as an attempt to change its ID", async () => {
    const dir = repoAtBase();
    renameSync(join(dir, ".cartex/nodes/app.yaml"), join(dir, ".cartex/nodes/application.yaml"));
    const text = readFileSync(join(dir, ".cartex/nodes/application.yaml"), "utf8").replace("name: App", "name: Application");
    writeFileSync(join(dir, ".cartex/nodes/application.yaml"), text);
    const r = await cli(["validate", join(dir, ".cartex"), "--base", "HEAD"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("节点 app 似乎被改名为 application");
  });

  it("accepts unchanged graphs and plain additions", async () => {
    const dir = repoAtBase();
    expect((await cli(["validate", join(dir, ".cartex"), "--base", "HEAD"])).code).toBe(0);
    writeFileSync(join(dir, ".cartex/nodes/extra.yaml"), "kind: external\nname: Extra\nsummary: 新的外部节点\norigin: human\n");
    expect((await cli(["validate", join(dir, ".cartex"), "--base", "HEAD"])).code).toBe(0);
  });

  it("fails clearly outside Git", async () => {
    const r = await cli(["validate", join(tinyRepo(TINY), ".cartex"), "--base", "HEAD"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Git");
  });
});

describe("cartex infer and eval", () => {
  it("[AC:cli-3] runs heuristic infer, task-packet infer (--emit-task / --apply) and three-layer eval (--emit-tasks / --score)", async () => {
    const repo = tinyRepo({
      ...TINY,
      "README.md": "# Tiny\n\nTiny 由 base 与 app 组成。\n\n## 架构\n\napp 调用 base。\n",
    });
    const outHeuristic = join(mkdtempSync(join(tmpdir(), "cartex-cli-inf-")), ".cartex");
    const r1 = await cli(["infer", repo, "--out", outHeuristic]);
    expect(r1.code).toBe(0);
    expect(r1.out).toContain("模式：heuristic");

    const eval1 = await cli(["eval", repo, "--cartex", outHeuristic]);
    expect(eval1.code).toBe(0);
    expect(eval1.out).toContain("## L1 结构正确性：✅ 通过");

    // 两段式任务包流程
    const work = mkdtempSync(join(tmpdir(), "cartex-cli-pkt-"));
    const taskFile = join(work, "infer-task.json");
    const refineFile = join(work, "refinement.json");
    const refinedCartex = join(work, ".cartex");
    expect((await cli(["infer", repo, "--emit-task", taskFile])).code).toBe(0);
    const task = JSON.parse(readFileSync(taskFile, "utf8"));
    writeFileSync(
      refineFile,
      JSON.stringify({
        generatorId: "test-agent:pro",
        system: { name: "Tiny", summary: "小系统", docs: [{ path: "README.md", anchor: "架构" }] },
        modules: task.units.map((u: { unitId: string; suggestedId: string; suggestedName: string }) => ({
          id: u.suggestedId,
          name: u.suggestedName,
          summary: `${u.suggestedName} 模块`,
          unitIds: [u.unitId],
        })),
      }),
    );
    const rApply = await cli(["infer", repo, "--out", refinedCartex, "--apply", refineFile]);
    expect(rApply.code).toBe(0);
    expect(rApply.out).toContain("模式：refined");

    const tasksDir = join(work, "eval-tasks");
    expect((await cli(["eval", repo, "--cartex", refinedCartex, "--emit-tasks", tasksDir])).code).toBe(0);
    writeFileSync(
      join(tasksDir, "l2-judge-answer.json"),
      JSON.stringify({
        judgeId: "test-judge:flash",
        documentedConcepts: [{ name: "base", matchedModuleIds: ["base"], covered: true }],
        moduleAccuracy: [{ moduleId: "base", score: 1, verdict: "ok" }],
        layeringScore: 1,
        summary: "一致",
      }),
    );
    const rScore = await cli(["eval", repo, "--cartex", refinedCartex, "--score", tasksDir]);
    expect(rScore.code).toBe(0);
    expect(rScore.out).toContain("✅ 独立评判");
  });
});

describe("cartex binary", () => {
  it("[AC:cli-3] runs through bin/cartex.mjs with the right exit codes", () => {
    const ok = spawnSync(process.execPath, [BIN, "validate", CARTEX], { encoding: "utf8" });
    expect(ok.status).toBe(0);
    const bad = spawnSync(process.execPath, [BIN, "validate", mutated({ "edges/canvas--depends--ghost.yaml": EDGE })], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    const unknown = spawnSync(process.execPath, [BIN, "frobnicate"], { encoding: "utf8" });
    expect(unknown.status).toBe(2);
  });
});
