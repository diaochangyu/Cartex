import { describe, expect, it } from "vitest";
import { renderSliceMarkdown, slice } from "../src/index.ts";
import { loadFixture, loadRepo } from "./helpers.ts";

describe("slice", () => {
  const g = loadFixture();

  it("[AC:core-3] puts principles and rules first, then position, territory and neighbours", () => {
    const s = slice(g, "app-a");
    expect(s.principles).toEqual(["错误信息必须面向最终用户可读。"]);
    expect(s.rules.map((r) => r.id)).toEqual(["base-is-bottom", "llm-only-in-app-a"]);
    expect(s.position.axes).toEqual({ layer: "app" });
    expect(s.position.overview.groups.find((gr) => gr.current)?.value).toBe("app");
    expect(s.node).toMatchObject({ id: "app-a", maturity: "draft", paths: ["src/a/**"], public: ["src/a/index.ts"] });

    expect(s.providers.map((p) => [p.node.id, p.interfaces.map((i) => `${i.id}:${i.level}`)])).toEqual([
      ["base-lib", ["api:L0"]],
      ["llm", ["complete:L0"]],
    ]);
    expect(s.providers[0]!.public).toEqual(["src/base/index.ts"]);
    expect(s.consumers.map((c) => [c.node.id, c.detail, c.interfaces.map((i) => i.id)])).toEqual([["app-b", "implements", ["run"]]]);
    expect(s.informedBy.map((i) => [i.id, i.conclusion])).toEqual([["probe-x", "可行。"]]);
    expect(s.milestones).toEqual([{ id: "m1", name: "第一阶段", target: "locked" }]);
  });

  it("[AC:core-3] includes only unclosed notes", () => {
    expect(slice(g, "app-a").notes.map((n) => [n.id, n.on])).toEqual([["n-1", "app-a#run"]]);
  });

  it("includes acceptance criteria and owned data", () => {
    const s = slice(g, "base-lib");
    expect(s.criteria).toEqual([{ id: "base-1", text: "非法输入返回错误而不是抛异常", confirmed: true }]);
    expect(s.ownedData.map((d) => d.id)).toEqual(["store-db"]);
    expect(s.providers.map((p) => [p.node.id, p.kind, p.detail])).toEqual([["store-db", "accesses", "write"]]);
  });

  it("[AC:core-3] renders Markdown for LLMs with principles before rules before everything else", () => {
    const md = renderSliceMarkdown(slice(g, "app-a"));
    const order = ["## 原则（未检测）", "## 规则", "## 全局位置", "## 本节点", "## 提供方", "## 使用方", "## 启发来源", "## 未关闭的批注", "## 验收条款"];
    const positions = order.map((h) => md.indexOf(h));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(md).toContain("run 失败时返回什么？");
    expect(md).not.toContain("已关闭的批注不应出现在切片里");
  });

  it("flags dependencies whose provider contract changed since the last alignment", () => {
    const fingerprints = new Map(g.fingerprints);
    fingerprints.set("base-lib#api", "000000000000");
    const s = slice({ ...g, fingerprints }, "app-a");
    expect(s.misaligned).toEqual([{ edge: "app-a--depends--base-lib", provider: "base-lib", interfaces: ["api"] }]);
    expect(s.providers.find((p) => p.node.id === "base-lib")).toMatchObject({ alignment: "misaligned", misaligned: ["api"] });
    expect(s.node.maturity).toBe("draft"); // draft 只标记未对齐，成熟度不变
    const md = renderSliceMarkdown(s);
    expect(md).toContain("## ⚠️ 未对齐的依赖");
    expect(md).toContain("`base-lib#api`");
    expect(md.indexOf("## ⚠️ 未对齐的依赖")).toBeLessThan(md.indexOf("## 提供方"));
    expect(slice(g, "app-a").misaligned).toEqual([]);
  });

  it("throws for an unknown node", () => {
    expect(() => slice(g, "ghost")).toThrow(/ghost/);
  });

  it("slices canvas in this repository with principles, rules, paths, mcp/core interfaces and informs sources", () => {
    const repo = loadRepo();
    const s = slice(repo, "canvas");
    expect(s.principles.length).toBeGreaterThan(0);
    expect(s.rules.map((r) => r.id)).toContain("canvas-stays-light");
    expect(s.node.paths).toContain("packages/canvas/src/**");
    const ifaces = (id: string) => s.providers.find((p) => p.node.id === id)?.interfaces.map((i) => i.id);
    expect(ifaces("mcp")).toEqual(["app-tools"]);
    expect(ifaces("core")).toEqual(["schema"]);
    expect(s.informedBy.map((i) => i.id)).toEqual(["elk-nested-layout", "ext-apps-in-agy"]);

    const md = renderSliceMarkdown(s);
    for (const text of [...repo.system.principles, "canvas-stays-light", "packages/canvas/src/**", "`app-tools`", "`schema`", "elk-nested-layout", "ext-apps-in-agy"]) {
      expect(md).toContain(text);
    }
  });

  it("[AC:core-3] includes open system-level notes after local notes and labels them [全局]", () => {
    const withSys = {
      ...g,
      notes: new Map([
        ...g.notes,
        [
          "n-sys",
          {
            id: "n-sys",
            target: { system: true as const },
            status: "open" as const,
            author: "human" as const,
            title: "全局约定",
            body: "所有模块保持无副作用导入。\n",
          },
        ],
      ]),
    };
    const s = slice(withSys, "app-a");
    const sysNote = s.notes.find((n) => n.id === "n-sys");
    expect(sysNote).toMatchObject({ on: "[system]", title: "全局约定" });
    // 局部批注排在全局批注之前
    expect(s.notes[s.notes.length - 1]?.id).toBe("n-sys");
    expect(renderSliceMarkdown(s)).toContain("[全局]");

    // 即使存在合法节点 ID "system"，其节点级批注也不会被误标为 [全局]
    const nodesWithSystem = new Map(g.nodes);
    nodesWithSystem.set("system", {
      id: "system",
      kind: "module",
      name: "System Module",
      summary: "系统模块",
      maturity: "draft",
      origin: "human",
      reviewed: true,
      axes: {},
      paths: ["src/system/**"],
      public: ["src/system/index.ts"],
      docs: [],
      interfaces: [],
      criteria: [],
    });
    const notesWithBoth = new Map(withSys.notes);
    notesWithBoth.set("n-node-sys", {
      id: "n-node-sys",
      target: { node: "system" },
      status: "open",
      author: "human",
      body: "system 模块自身批注",
    });
    const sysNodeSlice = slice({ ...g, nodes: nodesWithSystem, notes: notesWithBoth }, "system");
    expect(sysNodeSlice.notes.find((n) => n.id === "n-node-sys")?.on).toBe("system");
    expect(sysNodeSlice.notes.find((n) => n.id === "n-sys")?.on).toBe("[system]");
    const md = renderSliceMarkdown(sysNodeSlice);
    expect(md).toContain("挂在 `system`");
    expect(md).toContain("`n-sys` [open] [全局]");
  });
});
