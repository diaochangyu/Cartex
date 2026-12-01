// P11 `cartex setup` 多终端幂等配置生成测试（覆盖 7 大终端、JSON/TOML 合并保护与不写源码文件红线）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run, runSetup } from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cartex-setup-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("P11 cartex setup multi-terminal generator", () => {
  it("[AC:cli-1] generates valid configs for all targets, preserves existing entries, uses VS Code 'servers' schema, and never writes .js/.ts/.mjs files", () => {
    const repo = makeTempRepo();

    // 预置已有配置，验证幂等合并绝不破坏无关条目
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "echo" } } }, null, 2));
    mkdirSync(join(repo, ".codex"), { recursive: true });
    writeFileSync(join(repo, ".codex", "config.toml"), 'model = "o3"\n\n[mcp_servers.other]\ncommand = "echo"\n');
    mkdirSync(join(repo, ".vscode"), { recursive: true });
    writeFileSync(join(repo, ".vscode", "mcp.json"), JSON.stringify({ servers: { existing: { type: "stdio", command: "foo" } } }, null, 2));

    // 1. dry-run 不写入任何新文件
    const dryRes = runSetup(repo, "cursor", { dryRun: true });
    expect(dryRes.dryRun).toBe(true);
    expect(existsSync(join(repo, ".cursor", "mcp.json"))).toBe(false);

    // 2. target=all 幂等生成全部项目级配置
    const res = runSetup(repo, "all");
    expect(res.files.length).toBeGreaterThanOrEqual(5);
    expect(res.files.some((f) => /\.(?:m?js|ts)$/.test(f.relPath))).toBe(false);

    // 校验 .mcp.json 保留 other 且新增 cartex（直连 cartex 命令，避免命中无关 npm 重名包）
    const mcpJson = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
    expect(mcpJson.mcpServers.other).toBeDefined();
    expect(mcpJson.mcpServers.cartex).toEqual({ command: "cartex", args: ["mcp", "--dir", "."] });

    // 校验 .vscode/mcp.json 使用顶层 "servers" + "type": "stdio"
    const vscodeJson = JSON.parse(readFileSync(join(repo, ".vscode", "mcp.json"), "utf8")) as {
      servers: Record<string, { type?: string }>;
    };
    expect(vscodeJson.servers.existing).toBeDefined();
    expect(vscodeJson.servers.cartex?.type).toBe("stdio");

    // 校验 .codex/config.toml 保留 model 与 other 并仅包含唯一一份 [mcp_servers.cartex]
    const codexToml = readFileSync(join(repo, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain('model = "o3"');
    expect(codexToml).toContain("[mcp_servers.other]");
    expect((codexToml.match(/\[mcp_servers\.cartex\]/g) ?? []).length).toBe(1);

    // 校验 .agents/skills/cartex/SKILL.md 包含 Orca 嵌入式浏览器正确命令
    const skill = readFileSync(join(repo, ".agents", "skills", "cartex", "SKILL.md"), "utf8");
    expect(skill).toContain("orca tab create --url");

    // 校验 ChatGPT 桌面版与 Orca 指引均输出
    expect(res.notes.some((n) => n.includes("ChatGPT"))).toBe(true);
    expect(res.notes.some((n) => n.includes("orca tab create"))).toBe(true);

    // 3. 再次运行完全幂等（全部 unchanged 且不重复追加 TOML 表）
    const second = runSetup(repo, "all");
    expect(second.files.every((f) => f.action === "unchanged")).toBe(true);
    expect((readFileSync(join(repo, ".codex", "config.toml"), "utf8").match(/\[mcp_servers\.cartex\]/g) ?? []).length).toBe(1);
  });

  it("[AC:cli-1] cartex setup --global idempotently configures global Codex/Claude/Orca/Cursor MCP & Skill without hardcoding --dir", () => {
    const fakeHome = makeTempRepo();
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(join(fakeHome, ".codex", "config.toml"), 'model = "o3"\n');
    writeFileSync(
      join(fakeHome, ".claude.json"),
      JSON.stringify({ theme: "dark", mcpServers: { other: { command: "echo" } } }, null, 2),
    );

    const res = runSetup(fakeHome, "all", { scope: "global", homeDir: fakeHome });
    expect(res.scope).toBe("global");

    // 1. ~/.codex/config.toml 使用全局 args = ["mcp"]（无 --dir，自动跟随各 worktree）且保留 model
    const codexToml = readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain('model = "o3"');
    expect(codexToml).toContain('command = "cartex"');
    expect(codexToml).toContain('args = ["mcp"]');

    // 2. ~/.claude.json 保留 theme 与 other 并写入全局 cartex MCP
    const claudeJson = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8")) as {
      theme?: string;
      mcpServers: Record<string, unknown>;
    };
    expect(claudeJson.theme).toBe("dark");
    expect(claudeJson.mcpServers.other).toBeDefined();
    expect(claudeJson.mcpServers.cartex).toEqual({ command: "cartex", args: ["mcp"] });

    // 3. ~/.cursor/mcp.json 与全局 Skill 均落盘
    const cursorJson = JSON.parse(readFileSync(join(fakeHome, ".cursor", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(cursorJson.mcpServers.cartex).toEqual({ command: "cartex", args: ["mcp"] });
    expect(existsSync(join(fakeHome, ".agents", "skills", "cartex", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "skills", "cartex", "SKILL.md"))).toBe(true);

    // 4. 二次运行完全幂等
    const res2 = runSetup(fakeHome, "all", { scope: "global", homeDir: fakeHome });
    expect(res2.files.every((f) => f.action === "unchanged")).toBe(true);
  });

  it("[AC:cli-1] updates existing [mcp_servers.cartex] containing uppercase 'Z' cleanly without truncation or duplicate tables", () => {
    const repo = makeTempRepo();
    mkdirSync(join(repo, ".codex"), { recursive: true });
    writeFileSync(
      join(repo, ".codex", "config.toml"),
      'model = "o3"\n\n[mcp_servers.cartex]\ncommand = "/Users/Zoe/bin/old-cartex"\nargs = ["mcp"]\n',
      "utf8",
    );

    const r1 = runSetup(repo, "codex");
    expect(r1.files.find((f) => f.relPath === ".codex/config.toml")?.action).toBe("update");
    const after1 = readFileSync(join(repo, ".codex", "config.toml"), "utf8");
    expect(after1).not.toContain("Zoe");
    expect((after1.match(/\[mcp_servers\.cartex\]/g) ?? []).length).toBe(1);
    expect(after1).toContain('model = "o3"');

    const r2 = runSetup(repo, "codex");
    expect(r2.files.find((f) => f.relPath === ".codex/config.toml")?.action).toBe("unchanged");
    expect((readFileSync(join(repo, ".codex", "config.toml"), "utf8").match(/\[mcp_servers\.cartex\]/g) ?? []).length).toBe(1);
  });

  it("[AC:cli-1] runs cartex setup via CLI run() with --json and rejects unknown --target", async () => {
    const repo = makeTempRepo();
    let out = "";
    let err = "";
    const code = await run(["setup", "--target", "orca", "--dry-run", "--json"], {
      cwd: repo,
      out: (t) => (out += t),
      err: (t) => (err += t),
    });
    expect(code).toBe(0);
    expect(err).toBe("");
    const parsed = JSON.parse(out) as { target: string; dryRun: boolean; files: { relPath: string }[] };
    expect(parsed.target).toBe("orca");
    expect(parsed.dryRun).toBe(true);
    expect(parsed.files.some((f) => f.relPath === ".codex/config.toml")).toBe(true);

    let badErr = "";
    const badCode = await run(["setup", "--target", "unknown-ide"], {
      cwd: repo,
      out: () => {},
      err: (t) => (badErr += t),
    });
    expect(badCode).toBe(2);
    expect(badErr).toContain("不支持的 --target");
  });
});
