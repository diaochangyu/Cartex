import { mkdtempSync, mkdirSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readIntentGraph, type ModuleNode } from "@cartex/core";
import { buildCoverageMatrix, criteriaTags, parseJUnit, verify } from "../src/index.ts";

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="vitest" tests="5" failures="1" errors="0">
  <testsuite name="a.test.ts" tests="3">
    <testcase classname="a.test.ts" name="[AC:x-1] passes" time="0.01"></testcase>
    <testcase classname="a.test.ts" name="[AC:x-2] fails"><failure message="boom">stack</failure></testcase>
    <testcase classname="a.test.ts" name="[AC:x-2] [AC:x-9] skipped"><skipped/></testcase>
  </testsuite>
  <testsuite name="b.test.ts">
    <testsuite name="nested">
      <testcase classname="b.test.ts" name="describe &gt; [AC:x-1] also passes"/>
    </testsuite>
  </testsuite>
  <testsuite name="c.test.ts"><testcase classname="c.test.ts" name="untagged"/></testsuite>
</testsuites>`;

const node = (criteria: string[]): ModuleNode => ({
  id: "x",
  kind: "module",
  name: "X",
  summary: "s",
  maturity: "draft",
  origin: "human",
  reviewed: true,
  axes: {},
  paths: [],
  public: [],
  docs: [],
  interfaces: [],
  criteria: criteria.map((id) => ({ id, text: `${id} 的行为`, confirmed: id !== "x-3" })),
  verify_cmd: "true",
});

describe("JUnit and coverage matrix", () => {
  it("extracts [AC:...] tags", () => {
    expect(criteriaTags("[AC:auth-1] returns 401 [AC:auth-2] [AC:auth-1]")).toEqual(["auth-1", "auth-2"]);
    expect(criteriaTags("no tags [ac:x]")).toEqual([]);
  });

  it("parses testcases from nested suites with pass / fail / skip", () => {
    expect(parseJUnit(XML).map((t) => [t.name, t.status, t.criteria])).toEqual([
      ["[AC:x-1] passes", "passed", ["x-1"]],
      ["[AC:x-2] fails", "failed", ["x-2"]],
      ["[AC:x-2] [AC:x-9] skipped", "skipped", ["x-2", "x-9"]],
      ["describe > [AC:x-1] also passes", "passed", ["x-1"]],
      ["untagged", "passed", []],
    ]);
  });

  it("[AC:probes-4] marks each criterion covered, failing or uncovered and flags unknown tags", () => {
    const m = buildCoverageMatrix(node(["x-1", "x-2", "x-3"]), parseJUnit(XML), "cmd", 1);
    expect(m.criteria.map((c) => [c.criterion, c.status, c.tests.length, c.confirmed])).toEqual([
      ["x-1", "covered", 2, true],
      ["x-2", "failing", 2, true],
      ["x-3", "uncovered", 0, false],
    ]);
    expect(m.unknownTags).toEqual([{ test: "[AC:x-2] [AC:x-9] skipped", criterion: "x-9" }]);
    expect(m.complete).toBe(false);
    expect(buildCoverageMatrix(node(["x-1"]), parseJUnit(XML), "cmd", 0).complete).toBe(true);
    expect(buildCoverageMatrix(node(["x-1"]), parseJUnit(XML), "cmd", 1).complete).toBe(false); // 命令失败
  });
});

describe("verify", () => {
  const REPO = fileURLToPath(new URL("./fixtures/repo/", import.meta.url));

  function repoWith(cmd: string): string {
    const dir = mkdtempSync(join(tmpdir(), "cartex-verify-"));
    cpSync(REPO, dir, { recursive: true });
    mkdirSync(join(dir, "t"), { recursive: true });
    writeFileSync(join(dir, "t/report.xml"), XML);
    const yaml = `kind: module\nname: Base\nsummary: 基础层。\nmaturity: locked\norigin: human\nreviewed: true\naxes: { layer: base }\npaths: ["src/base/**"]\npublic: ["src/base/index.ts"]\ninterfaces:\n  - { id: api, level: L0, summary: "基础 API" }\nverify_cmd: ${JSON.stringify(cmd)}\ncriteria:\n  - { id: x-1, text: "x-1 的行为", confirmed: true }\n`;
    writeFileSync(join(dir, ".cartex/nodes/base.yaml"), yaml);
    return dir;
  }

  it("[AC:probes-4] runs verify_cmd with CARTEX_JUNIT and reads the report", () => {
    const dir = repoWith('cp t/report.xml "$CARTEX_JUNIT"');
    const m = verify(dir, readIntentGraph(join(dir, ".cartex")).graph, "base");
    expect(m).toMatchObject({ node: "base", exitCode: 0, complete: true });
    expect(m.criteria[0]).toMatchObject({ criterion: "x-1", status: "covered" });
  });

  it("fails clearly when the command does not write JUnit XML", () => {
    const dir = repoWith("echo nothing");
    expect(() => verify(dir, readIntentGraph(join(dir, ".cartex")).graph, "base")).toThrow(/CARTEX_JUNIT/);
  });

  it("rejects modules without verify_cmd", () => {
    expect(() => verify(REPO, readIntentGraph(join(REPO, ".cartex")).graph, "app")).toThrow(/verify_cmd/);
  });
});
