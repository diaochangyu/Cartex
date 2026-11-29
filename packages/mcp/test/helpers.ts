// MCP 测试夹具：创建包含真实源码、意图图与可切换成败的 JUnit 验证脚本的临时仓库。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntentStore } from "@cartex/core";

export interface FixtureRepo {
  repoRoot: string;
  cartexDir: string;
  cleanup: () => void;
  setTestOutcome: (moduleId: string, pass: boolean) => void;
}

export function createFixtureRepo(): FixtureRepo {
  const repoRoot = mkdtempSync(join(tmpdir(), "cartex-mcp-test-"));
  const cartexDir = join(repoRoot, ".cartex");
  mkdirSync(join(cartexDir, "nodes"), { recursive: true });
  mkdirSync(join(cartexDir, "edges"), { recursive: true });
  mkdirSync(join(cartexDir, "contracts", "base"), { recursive: true });
  mkdirSync(join(cartexDir, "milestones"), { recursive: true });
  mkdirSync(join(cartexDir, "notes"), { recursive: true });
  mkdirSync(join(repoRoot, "src", "base"), { recursive: true });
  mkdirSync(join(repoRoot, "src", "svc"), { recursive: true });
  mkdirSync(join(repoRoot, "src", "far"), { recursive: true });
  mkdirSync(join(repoRoot, "src", "app"), { recursive: true });
  mkdirSync(join(repoRoot, "scripts"), { recursive: true });

  // 通用 JUnit 输出脚本：读取 scripts/<mod>.pass 文件决定通过或失败
  writeFileSync(
    join(repoRoot, "scripts", "run-test.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
const [mod, ac] = process.argv.slice(2);
const pass = readFileSync("scripts/" + mod + ".pass", "utf8").trim() === "pass";
const junit = process.env.CARTEX_JUNIT;
const tc = pass
  ? '<testcase name="[AC:' + ac + '] ' + mod + ' ok" />'
  : '<testcase name="[AC:' + ac + '] ' + mod + ' fail"><failure message="boom"/></testcase>';
writeFileSync(junit, '<?xml version="1.0"?><testsuite name="' + mod + '">' + tc + '</testsuite>');
process.exit(pass ? 0 : 1);
`,
  );

  const setTestOutcome = (moduleId: string, pass: boolean) => {
    writeFileSync(join(repoRoot, "scripts", `${moduleId}.pass`), pass ? "pass\n" : "fail\n");
  };
  setTestOutcome("base", true);
  setTestOutcome("svc", true);
  setTestOutcome("far", true);
  setTestOutcome("app", true);

  // 真实源码文件，与意图图依赖一致
  writeFileSync(join(repoRoot, "src", "base", "index.ts"), "export const BASE = 1;\n");
  writeFileSync(join(repoRoot, "src", "svc", "index.ts"), 'import { BASE } from "../base/index.ts";\nexport const SVC = BASE + 1;\n');
  writeFileSync(join(repoRoot, "src", "far", "index.ts"), 'import { SVC } from "../svc/index.ts";\nexport const FAR = SVC + 1;\n');
  writeFileSync(join(repoRoot, "src", "app", "index.ts"), 'import { BASE } from "../base/index.ts";\nexport const APP = BASE + 2;\n');

  // 契约文件
  writeFileSync(join(cartexDir, "contracts", "base", "api.ts"), "export interface BaseApi { v: 1 }\n");

  // system.yaml
  writeFileSync(
    join(cartexDir, "system.yaml"),
    `schema: cartex/v0
name: Demo
summary: 测试用示例项目
axes:
  layer:
    values: [foundation, service, app]
rules:
  - id: foundation-no-upward
    forbid: { from: "layer:foundation", to: ["layer:service", "layer:app"] }
principles:
  - 所有变更必须通过探针验真。
`,
  );

  // nodes
  writeFileSync(
    join(cartexDir, "nodes", "base.yaml"),
    `kind: module
name: Base
summary: 基础模块
maturity: locked
origin: human
reviewed: true
axes: { layer: foundation }
paths: ["src/base/**"]
public: ["src/base/index.ts"]
interfaces:
  - { id: api, level: L2, contract: contracts/base/api.ts, summary: "基础接口 v1" }
verify_cmd: node scripts/run-test.mjs base base-1
criteria:
  - { id: base-1, confirmed: true, text: "基础能力正常" }
`,
  );

  writeFileSync(
    join(cartexDir, "nodes", "svc.yaml"),
    `kind: module
name: Service
summary: 服务层模块
maturity: locked
origin: human
reviewed: true
axes: { layer: service }
paths: ["src/svc/**"]
public: ["src/svc/index.ts"]
interfaces:
  - { id: api, level: L0, summary: "服务接口" }
verify_cmd: node scripts/run-test.mjs svc svc-1
criteria:
  - { id: svc-1, confirmed: true, text: "服务能力正常" }
`,
  );

  writeFileSync(
    join(cartexDir, "nodes", "far.yaml"),
    `kind: module
name: Far
summary: 二跳消费者
maturity: locked
origin: human
reviewed: true
axes: { layer: app }
paths: ["src/far/**"]
public: ["src/far/index.ts"]
interfaces: []
verify_cmd: node scripts/run-test.mjs far far-1
criteria:
  - { id: far-1, confirmed: true, text: "二跳正常" }
`,
  );

  writeFileSync(
    join(cartexDir, "nodes", "app.yaml"),
    `kind: module
name: App
summary: 草稿应用模块
maturity: draft
origin: human
reviewed: true
axes: { layer: app }
paths: ["src/app/**"]
public: ["src/app/index.ts"]
interfaces: []
verify_cmd: node scripts/run-test.mjs app app-1
criteria:
  - { id: app-1, confirmed: false, text: "草稿条款" }
`,
  );

  writeFileSync(
    join(cartexDir, "nodes", "store.yaml"),
    `kind: data
name: State Store
summary: 状态存储
owner: base
origin: human
reviewed: true
interfaces:
  - { id: schema, level: L0, summary: "数据结构" }
`,
  );

  // edges
  writeFileSync(join(cartexDir, "edges", "svc--depends--base.yaml"), "via: call\nuses: [api]\norigin: human\nreviewed: true\n");
  writeFileSync(join(cartexDir, "edges", "far--depends--svc.yaml"), "via: call\nuses: [api]\norigin: human\nreviewed: true\n");
  writeFileSync(join(cartexDir, "edges", "app--depends--base.yaml"), "via: call\nuses: [api]\norigin: human\nreviewed: true\n");

  // milestone
  writeFileSync(
    join(cartexDir, "milestones", "m1.yaml"),
    "name: 首个里程碑\ntargets: { base: verified, svc: verified }\n",
  );

  writeFileSync(join(cartexDir, "layout.json"), "{}\n");

  // 建立契约指纹基线
  new IntentStore(cartexDir).align("all-edges", "missing");

  return {
    repoRoot,
    cartexDir,
    setTestOutcome,
    cleanup: () => rmSync(repoRoot, { recursive: true, force: true }),
  };
}
