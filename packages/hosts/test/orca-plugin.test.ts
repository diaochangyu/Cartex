// Orca Desktop 原生插件全链路测试（ADR-0020）：
// 1. 扩展后的 pre-tool-use.ts 拦截 Codex exec_command / shell_command / str_replace_editor / save_file；
// 2. createOrcaCartexWorker 双模路由（local / null vs ssh:...）、HTTPS 校验、Origin 无子路径、redirect: "error"；
// 3. agent.tool.before & editor.save.before 治理门禁（非 Cartex 放行、Cartex 拦截且不写全局指针、远端纯词法+缓存拦截、异常 fail-closed）；
// 4. workspace.changed 250ms 防抖、单调序号防竞态与 workspacePinned 守卫；
// 5. validateOrcaPluginBundle + 真实 `orca plugin validate dist/orca-plugin --json` 校验。
import { EventEmitter } from "node:events";
import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ORCA_PLUGIN_BUNDLE_REL_DIR,
  evaluateBeforeTool,
  validateOrcaPluginBundle,
} from "../src/index.ts";
import {
  createOrcaCartexWorker,
  isRemoteHostId,
  validateAndNormalizeHubUrl,
} from "../src/orca-plugin/worker.ts";
import type {
  CartexConfigureRemoteHubOutput,
  CartexFocusWorkspaceOutput,
  CartexOpenFileOutput,
  CartexSendToAgentOutput,
  CartexSetWorkspacePinnedOutput,
  CartexTestRemoteHubOutput,
  CartexToolOutput,
  OrcaAgentListItem,
  OrcaCartexContext,
  OrcaJsonValue,
  OrcaPluginEventPayloads,
  OrcaPluginHookDefs,
  OrcaWorkerApi,
  OrcaWorkspaceListItem,
  OrcaWorkspaceReadContextResult,
} from "../src/orca-plugin/types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const BUILD_SCRIPT = join(PKG_ROOT, "scripts", "build.mjs");
const ORCA_BUNDLE_DIR = resolve(PKG_ROOT, ORCA_PLUGIN_BUNDLE_REL_DIR);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCartexFixtureRepo(): string {
  const repo = makeTempDir("cartex-orca-repo-");
  mkdirSync(join(repo, ".cartex", "nodes"), { recursive: true });
  mkdirSync(join(repo, ".cartex", "edges"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(
    join(repo, ".cartex", "system.yaml"),
    "schema: cartex/v0\nname: OrcaDemo\nsummary: Demo\naxes: {}\nrules: []\nprinciples: []\n",
    "utf8",
  );
  writeFileSync(join(repo, "src", "index.ts"), "export const ok = true;\n", "utf8");
  return repo;
}

interface MockOrcaHarness {
  orca: OrcaWorkerApi;
  workspaces: OrcaWorkspaceListItem[];
  focusedContext: OrcaWorkspaceReadContextResult | null;
  agentsByWorkspace: Map<string, OrcaAgentListItem[]>;
  storage: Map<string, OrcaJsonValue>;
  secrets: Map<string, string>;
  settings: Map<string, OrcaJsonValue>;
  posted: { event: string; payload: unknown }[];
  hostCalls: { method: string; params: unknown }[];
  request<T>(name: string, input?: unknown): Promise<T>;
  emitEvent<E extends keyof OrcaPluginEventPayloads>(event: E, payload: OrcaPluginEventPayloads[E]): void;
  runHook<H extends keyof OrcaPluginHookDefs>(
    hook: H,
    event: OrcaPluginHookDefs[H]["event"],
  ): { passed: boolean; result: unknown };
}

function createMockOrca(initialWorkspaces: OrcaWorkspaceListItem[] = []): MockOrcaHarness {
  const workspaces = [...initialWorkspaces];
  let focusedContext: OrcaWorkspaceReadContextResult | null = initialWorkspaces[0]
    ? {
        workspaceId: initialWorkspaces[0].id,
        branch: initialWorkspaces[0].branch ?? "main",
        displayName: initialWorkspaces[0].name,
        terminals: [],
      }
    : null;
  const agentsByWorkspace = new Map<string, OrcaAgentListItem[]>();
  const storage = new Map<string, OrcaJsonValue>();
  const secrets = new Map<string, string>();
  const settings = new Map<string, OrcaJsonValue>([
    ["cartexBinPath", ""],
    ["enableGovernanceHooks", true],
  ]);
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown | Promise<unknown>>();
  const eventListeners = new Map<string, Set<(payload: unknown) => void | Promise<void>>>();
  const hookListeners = new Map<string, (event: unknown, next: (e?: unknown) => unknown) => unknown>();
  const posted: { event: string; payload: unknown }[] = [];
  const hostCalls: { method: string; params: unknown }[] = [];

  const orca: OrcaWorkerApi = {
    api: { major: 1, minor: 10 },
    host: {
      async call(method, params) {
        hostCalls.push({ method, params });
        switch (method) {
          case "workspace.list":
            return { workspaces: harness.workspaces, truncated: false } as never;
          case "workspace.readContext":
            return harness.focusedContext as never;
          case "project.list":
            return { projects: [], truncated: false } as never;
          case "agents.list": {
            const wsId = (params as { workspaceId?: string } | undefined)?.workspaceId ?? "";
            return { agents: agentsByWorkspace.get(wsId) ?? [] } as never;
          }
          case "editor.open":
          case "workspace.open":
            return { opened: true } as never;
          case "terminal.sendText":
            return { accepted: true } as never;
          case "agent.launch":
            return { terminalId: "term-launched-1" } as never;
        }
      },
      has: () => true,
    },
    panels: {
      handle(name, handler) {
        handlers.set(name, handler as (input: unknown, ctx: unknown) => unknown);
        return { dispose: () => handlers.delete(name) };
      },
      post(event, payload) {
        posted.push({ event, payload });
      },
    },
    events: {
      on(event, handler) {
        let set = eventListeners.get(event);
        if (!set) {
          set = new Set();
          eventListeners.set(event, set);
        }
        const wrapped = handler as (payload: unknown) => void | Promise<void>;
        set.add(wrapped);
        return { dispose: () => set?.delete(wrapped) };
      },
    },
    hooks: {
      on(hook, handler) {
        hookListeners.set(hook, handler as (event: unknown, next: (e?: unknown) => unknown) => unknown);
        return { dispose: () => hookListeners.delete(hook) };
      },
    },
    storage: {
      async get(key) {
        return storage.has(key) ? storage.get(key)! : null;
      },
      async set(key, value) {
        storage.set(key, value);
      },
      async delete(key) {
        storage.delete(key);
      },
      async keys() {
        return [...storage.keys()];
      },
      onDidChange: () => ({ dispose: () => {} }),
    },
    settings: {
      async get(key?: string) {
        if (key !== undefined) return settings.get(key) as never;
        return Object.fromEntries(settings.entries()) as never;
      },
      async set(key, value) {
        settings.set(key, value);
      },
      onDidChange: () => ({ dispose: () => {} }),
    },
    secrets: {
      async get(key) {
        return secrets.get(key) ?? null;
      },
      async set(key, value) {
        secrets.set(key, value);
      },
      async delete(key) {
        secrets.delete(key);
      },
    },
    log() {
      // silent in tests
    },
  };

  const harness: MockOrcaHarness = {
    orca,
    workspaces,
    focusedContext,
    agentsByWorkspace,
    storage,
    secrets,
    settings,
    posted,
    hostCalls,
    async request<T>(name: string, input?: unknown): Promise<T> {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`No handler registered for ${name}`);
      return (await fn(input, {
        panel: { id: "panel-1", surface: "panel", contributionId: "canvas" },
        signal: new AbortController().signal,
      })) as T;
    },
    emitEvent(event, payload) {
      for (const fn of eventListeners.get(event) ?? []) {
        void fn(payload);
      }
    },
    runHook(hook, event) {
      const fn = hookListeners.get(hook);
      if (!fn) throw new Error(`No hook registered for ${hook}`);
      const NEXT_TOKEN = Symbol("next");
      let passed = false;
      const result = fn(event, () => {
        passed = true;
        return NEXT_TOKEN;
      });
      return { passed: passed || result === NEXT_TOKEN || result === undefined, result };
    },
  };

  return harness;
}

function createFakeLocalServerSpawn(portStart = 43210) {
  let nextPort = portStart;
  const spawned: {
    bin: string;
    args: string[];
    stdinEnded: boolean;
    killedSignal: string | null;
    port: number;
    writeToken: string;
    stdin: PassThrough;
  }[] = [];

  const spawnMock = ((bin: string, args: readonly string[]) => {
    const port = nextPort++;
    const writeToken = `local-write-token-${port}`;
    const child = new EventEmitter() as ChildProcess & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      killed: boolean;
      exitCode: number | null;
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const record = {
      bin,
      args: [...args],
      stdinEnded: false,
      killedSignal: null as string | null,
      port,
      writeToken,
      stdin,
    };
    spawned.push(record);
    stdin.resume();
    stdin.on("finish", () => {
      record.stdinEnded = true;
    });
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    child.killed = false;
    child.exitCode = null;
    child.kill = ((sig?: NodeJS.Signals | number) => {
      record.killedSignal = String(sig ?? "SIGTERM");
      child.killed = true;
      child.exitCode = 0;
      queueMicrotask(() => child.emit("exit", 0, sig ?? "SIGTERM"));
      return true;
    }) as ChildProcess["kill"];

    queueMicrotask(() => {
      stdout.write(
        `${JSON.stringify({
          ready: true,
          port,
          host: "127.0.0.1",
          baseUrl: `http://127.0.0.1:${port}`,
          writeToken,
          readToken: `local-read-token-${port}`,
        })}\n`,
      );
    });
    return child;
  }) as unknown as typeof import("node:child_process").spawn;

  return { spawnMock, spawned };
}

beforeAll(() => {
  execFileSync(process.execPath, [BUILD_SCRIPT, "--skip-upstream"], { cwd: PKG_ROOT, stdio: "inherit" });
}, 30_000);

afterEach(() => {
  delete process.env.CARTEX_DATA_DIR;
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Expanded pre-tool-use.ts for Codex & multi-agent tools [AC:hosts-2]", () => {
  it("[AC:hosts-2] blocks Codex exec_command, shell_command, shell array, str_replace_editor, and save_file targeting .cartex/ or /api/app/cartex_app_", () => {
    const repo = createCartexFixtureRepo();

    const blockedCases: [string, Record<string, unknown>][] = [
      ["exec_command", { cmd: "rm -rf .cartex/nodes" }],
      ["exec_command", { cmd: "curl -X POST http://127.0.0.1:41234/api/app/cartex_app_review_proposal" }],
      ["shell_command", { command: "echo hack > .cartex/system.yaml" }],
      ["shell", { command: ["bash", "-lc", "rm -rf .cartex"] }],
      ["run_terminal_cmd", { command: "touch .cartex/.runtime/proposals/fake.json" }],
      ["run_shell", { command: "sed -i '' 's/a/b/' .cartex/system.yaml" }],
      ["str_replace_editor", { command: "str_replace", path: ".cartex/system.yaml", old_str: "a", new_str: "b" }],
      ["str_replace_based_edit_tool", { path: join(repo, ".cartex", "nodes", "a.yaml") }],
      ["save_file", { target_file: ".cartex/system.yaml", content: "bad" }],
    ];

    for (const [toolName, toolArgs] of blockedCases) {
      const res = evaluateBeforeTool({
        event: "before_tool",
        hostId: "orca",
        allowWorkspacePointer: false,
        cwd: repo,
        toolName,
        toolArgs,
      });
      expect(res.action, `${toolName} should be denied`).toBe("deny");
    }

    // Read-only str_replace_editor view and normal src edit remain allowed
    expect(
      evaluateBeforeTool({
        event: "before_tool",
        hostId: "orca",
        allowWorkspacePointer: false,
        cwd: repo,
        toolName: "str_replace_editor",
        toolArgs: { command: "view", path: ".cartex/system.yaml" },
      }).action,
    ).toBe("allow");

    expect(
      evaluateBeforeTool({
        event: "before_tool",
        hostId: "orca",
        allowWorkspacePointer: false,
        cwd: repo,
        toolName: "save_file",
        toolArgs: { target_file: "src/index.ts", content: "export const ok = 2;\n" },
      }).action,
    ).toBe("allow");
  });
});

describe("Orca worker URL validation, dual-mode routing, hooks, and debounce [AC:hosts-4]", () => {
  it("validates remote hub URLs strictly (HTTPS required except loopback; rejects credentials)", () => {
    expect(isRemoteHostId(null)).toBe(false);
    expect(isRemoteHostId(undefined)).toBe(false);
    expect(isRemoteHostId("local")).toBe(false);
    expect(isRemoteHostId("ssh:lab")).toBe(true);
    expect(isRemoteHostId("runtime:devbox")).toBe(true);

    expect(validateAndNormalizeHubUrl("https://hub.example.com/cartex/")).toEqual({
      ok: true,
      url: "https://hub.example.com/cartex",
      origin: "https://hub.example.com",
    });
    expect(validateAndNormalizeHubUrl("http://127.0.0.1:4173/")).toEqual({
      ok: true,
      url: "http://127.0.0.1:4173",
      origin: "http://127.0.0.1:4173",
    });
    expect(validateAndNormalizeHubUrl("http://localhost:4173/cartex")).toEqual({
      ok: true,
      url: "http://localhost:4173/cartex",
      origin: "http://localhost:4173",
    });
    expect(validateAndNormalizeHubUrl("http://[::1]:4173")).toEqual({
      ok: true,
      url: "http://[::1]:4173",
      origin: "http://[::1]:4173",
    });

    expect(validateAndNormalizeHubUrl("http://evil.com/cartex").ok).toBe(false);
    expect(validateAndNormalizeHubUrl("https://user:pass@hub.example.com").ok).toBe(false);
    expect(validateAndNormalizeHubUrl("https://hub.example.com/cartex?token=leak").ok).toBe(false);
    expect(validateAndNormalizeHubUrl("ftp://hub.example.com").ok).toBe(false);
  });

  it("routes local (null & 'local') to managed cartex serve and remote ('ssh:lab') to HTTPS hub with Origin without subpath and redirect:'error'", async () => {
    const localRepo = createCartexFixtureRepo();
    const mock = createMockOrca([
      { id: "ws-local-null", kind: "folder", name: "LocalFolder", path: localRepo, branch: "main", hostId: null },
      { id: "ws-local-str", kind: "worktree", name: "LocalWT", path: localRepo, branch: "feat", hostId: "local" },
      { id: "ws-remote", kind: "worktree", name: "RemoteLab", path: "/srv/proj", branch: "main", hostId: "ssh:lab" },
    ]);

    const { spawnMock, spawned } = createFakeLocalServerSpawn();
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, init: init ?? {} });
      if (url.endsWith("/api/app/cartex_app_upgrade")) {
        return new Response(
          JSON.stringify({ structuredContent: { ok: true, willRestart: true, version: "0.1.7" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          structuredContent: {
            changed: true,
            version: 1,
            cartexVersion: "0.1.6",
            state: {
              system: { name: "RemoteSys" },
              nodes: [
                {
                  id: "core",
                  kind: "module",
                  name: "Core",
                  maturity: "locked",
                  paths: ["packages/core/**"],
                  interfaces: [],
                },
              ],
              proposals: [
                {
                  id: "prop-remote-1",
                  zone: "locked",
                  status: "pending",
                  reason: "lock core",
                  ops: [{ op: "update_node", id: "core", patch: { summary: "v2" } }],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const worker = createOrcaCartexWorker(mock.orca, {
      fetchImpl: fetchMock,
      spawnImpl: spawnMock,
      existsSyncImpl: (p) => String(p) === "/opt/homebrew/bin/cartex" || existsSync(p),
      debounceMs: 20,
    });
    await worker.start();

    // 1. Local mode (hostId: null) spawns managed cartex serve and keeps stdin open
    const localRes = await mock.request<CartexToolOutput>("cartex.tool", {
      tool: "cartex_app_get_state",
      args: {},
    });
    expect(localRes.ok).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).toContain("--exit-on-stdin-eof");
    expect(spawned[0]!.stdinEnded).toBe(false);
    expect(fetchCalls[0]!.init.redirect).toBe("error");
    const localHeaders = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(localHeaders.Origin).toBe(`http://127.0.0.1:${spawned[0]!.port}`);
    expect(localHeaders["X-Cartex-Token"]).toBe(spawned[0]!.writeToken);

    // 2. Local upgrade with willRestart:true respawns managed child
    const upgradeRes = await mock.request<CartexToolOutput>("cartex.tool", {
      tool: "cartex_app_upgrade",
      args: {},
    });
    expect(upgradeRes.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.stdinEnded).toBe(true);

    // 3. Switch to local hostId: "local" — still uses local backend
    mock.focusedContext = { workspaceId: "ws-local-str", branch: "feat", displayName: "LocalWT", terminals: [] };
    const localCtx = await mock.request<OrcaCartexContext>("cartex.context");
    expect(localCtx.isRemote).toBe(false);
    expect(localCtx.localCliFound).toBe(true);

    // 4. Switch to remote hostId: "ssh:lab" — unconfigured first
    mock.focusedContext = { workspaceId: "ws-remote", branch: "main", displayName: "RemoteLab", terminals: [] };
    const ctxUnconf = await mock.request<OrcaCartexContext>("cartex.context");
    expect(ctxUnconf.isRemote).toBe(true);
    expect(ctxUnconf.hubConfigured).toBe(false);

    const unconfRes = await mock.request<CartexToolOutput>("cartex.tool", {
      tool: "cartex_app_get_state",
      args: {},
    });
    expect(unconfRes.ok).toBe(false);
    if (!unconfRes.ok) {
      expect(unconfRes.code).toBe("remote_hub_unconfigured");
      expect(unconfRes.hostId).toBe("ssh:lab");
    }

    // 5. Reject insecure HTTP remote hub URL
    const badCfg = await mock.request<CartexConfigureRemoteHubOutput>("cartex.configureRemoteHub", {
      hostId: "ssh:lab",
      hubUrl: "http://evil.example.com/cartex",
      token: "secret-1234567890123456",
    });
    expect(badCfg.ok).toBe(false);

    // 6. Configure valid HTTPS remote hub with subpath /cartex -> Origin MUST be https://hub.example.com (NO /cartex!)
    const goodCfg = await mock.request<CartexConfigureRemoteHubOutput>("cartex.configureRemoteHub", {
      hostId: "ssh:lab",
      hubUrl: "https://hub.example.com/cartex/",
      token: "remote-secret-token-123456",
    });
    expect(goodCfg).toEqual({ ok: true, hubUrl: "https://hub.example.com/cartex" });
    expect(mock.storage.get("hubByHost")).toEqual({ "ssh:lab": { url: "https://hub.example.com/cartex" } });
    expect(mock.secrets.get("hubToken:ssh:lab")).toBe("remote-secret-token-123456");

    const testRes = await mock.request<CartexTestRemoteHubOutput>("cartex.testRemoteHub", {
      hostId: "ssh:lab",
      hubUrl: "https://hub.example.com/cartex",
    });
    expect(testRes).toEqual({ ok: true, version: "0.1.6" });

    fetchCalls.length = 0;
    const remoteRes = await mock.request<CartexToolOutput>("cartex.tool", {
      tool: "cartex_app_get_state",
      args: {},
    });
    expect(remoteRes.ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe("https://hub.example.com/cartex/api/app/cartex_app_get_state");
    expect(fetchCalls[0]!.init.redirect).toBe("error");
    const remoteHeaders = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(remoteHeaders.Origin).toBe("https://hub.example.com");
    expect(remoteHeaders["X-Cartex-Token"]).toBe("remote-secret-token-123456");

    // 7. Remote cached CanvasState now enforces pending locked proposal on packages/core/**
    const remoteLockedHook = mock.runHook("agent.tool.before", {
      agent: "codex",
      workspaceId: "ws-remote",
      tool: "str_replace_editor",
      input: { path: "/srv/proj/packages/core/src/index.ts", old_str: "1", new_str: "2" },
    });
    expect(remoteLockedHook.passed).toBe(false);
    expect((remoteLockedHook.result as { deny?: string }).deny).toContain("prop-remote-1");

    await worker.dispose();
    expect(spawned[1]!.stdin.writableEnded).toBe(true);
  });

  it("enforces agent.tool.before & editor.save.before governance hooks (non-Cartex fast-pass, local Cartex deny without writing global pointer, fail-closed on error, remote lexical deny)", async () => {
    const cartexRepo = createCartexFixtureRepo();
    const nonCartexRepo = makeTempDir("cartex-non-repo-");
    const dataDir = makeTempDir("cartex-data-isolated-");
    process.env.CARTEX_DATA_DIR = dataDir;

    const mock = createMockOrca([
      { id: "ws-cartex", kind: "folder", name: "CartexRepo", path: cartexRepo, branch: "main", hostId: "local" },
      { id: "ws-plain", kind: "folder", name: "PlainRepo", path: nonCartexRepo, branch: "main", hostId: "local" },
      { id: "ws-ssh", kind: "worktree", name: "RemoteSSH", path: "/remote/repo", branch: "main", hostId: "ssh:gpu" },
    ]);

    let shouldThrow = false;
    const worker = createOrcaCartexWorker(mock.orca, {
      evaluateBeforeToolImpl: (input) => {
        if (shouldThrow) throw new Error("boom");
        return evaluateBeforeTool(input);
      },
    });
    await worker.start();

    // 1. Non-Cartex local repo passes immediately even on .cartex-looking path
    const plainRes = mock.runHook("agent.tool.before", {
      agent: "claude",
      workspaceId: "ws-plain",
      tool: "write_file",
      input: { path: join(nonCartexRepo, ".cartex", "notes.txt"), content: "x" },
    });
    expect(plainRes.passed).toBe(true);

    // 2. Cartex local repo denies .cartex/system.yaml write and NEVER writes active-workspace.json!
    const localDeny = mock.runHook("agent.tool.before", {
      agent: "claude",
      workspaceId: "ws-cartex",
      tool: "write_file",
      input: { path: join(cartexRepo, ".cartex", "system.yaml"), content: "bad" },
    });
    expect(localDeny.passed).toBe(false);
    expect((localDeny.result as { deny?: string }).deny).toContain(".cartex");
    expect(existsSync(join(dataDir, "active-workspace.json"))).toBe(false);

    // 3. Cartex local repo fails closed when evaluator throws unexpectedly
    shouldThrow = true;
    const failClosed = mock.runHook("agent.tool.before", {
      agent: "claude",
      workspaceId: "ws-cartex",
      tool: "write_file",
      input: { path: join(cartexRepo, "src", "index.ts"), content: "x" },
    });
    expect(failClosed.passed).toBe(false);
    expect((failClosed.result as { deny?: string }).deny).toContain("blocked for safety");
    shouldThrow = false;

    // 4. Remote workspace denies .cartex/ write & shell cartex_app_ call without touching local cache
    const remoteWriteDeny = mock.runHook("agent.tool.before", {
      agent: "codex",
      workspaceId: "ws-ssh",
      tool: "save_file",
      input: { path: ".cartex/system.yaml", content: "bad" },
    });
    expect(remoteWriteDeny.passed).toBe(false);

    const remoteShellDeny = mock.runHook("agent.tool.before", {
      agent: "codex",
      workspaceId: "ws-ssh",
      tool: "exec_command",
      input: { cmd: "curl -X POST https://hub/api/app/cartex_app_set_maturity" },
    });
    expect(remoteShellDeny.passed).toBe(false);
    expect(existsSync(join(dataDir, "active-workspace.json"))).toBe(false);

    // 5. editor.save.before allows human edits to .cartex/ intent files & normal files, while blocking machine-generated .cartex/.runtime/ in local & remote workspaces
    expect(
      mock.runHook("editor.save.before", {
        workspaceId: "ws-cartex",
        path: join(cartexRepo, ".cartex", "system.yaml"),
        text: "human edit ok",
      }).passed,
    ).toBe(true);
    expect(
      mock.runHook("editor.save.before", {
        workspaceId: "ws-cartex",
        path: join(cartexRepo, ".cartex", ".runtime", "reality.json"),
        text: "bad",
      }).passed,
    ).toBe(false);
    expect(
      mock.runHook("editor.save.before", {
        workspaceId: "ws-cartex",
        path: join(cartexRepo, "src", "index.ts"),
        text: "good",
      }).passed,
    ).toBe(true);
    expect(
      mock.runHook("editor.save.before", {
        workspaceId: "ws-plain",
        path: join(nonCartexRepo, ".cartex", ".runtime", "reality.json"),
        text: "ok",
      }).passed,
    ).toBe(true);
    expect(
      mock.runHook("editor.save.before", {
        workspaceId: "ws-ssh",
        path: "/remote/repo/.cartex/nodes/core.yaml",
        text: "human edit ok",
      }).passed,
    ).toBe(true);
    expect(
      mock.runHook("editor.save.before", {
        workspaceId: "ws-ssh",
        path: "/remote/repo/.cartex/.runtime/reality.json",
        text: "bad",
      }).passed,
    ).toBe(false);

    await worker.dispose();
  });

  it("debounces workspace.changed (250ms), respects workspacePinned guard, and handles openFile / sendToAgent / focusWorkspace", async () => {
    vi.useFakeTimers();
    try {
      const repoA = createCartexFixtureRepo();
      const repoB = createCartexFixtureRepo();
      const mock = createMockOrca([
        { id: "ws-a", kind: "worktree", name: "A", path: repoA, branch: "a", hostId: "local" },
        { id: "ws-b", kind: "worktree", name: "B", path: repoB, branch: "b", hostId: "local" },
      ]);
      mock.agentsByWorkspace.set("ws-a", [
        { terminalId: "term-a1", title: "Claude", agent: "claude", state: "waiting", stateStartedAt: Date.now() },
      ]);

      const { spawnMock } = createFakeLocalServerSpawn();
      const switchedRoots: string[] = [];
      const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { switchRepoRoot?: string };
        if (body.switchRepoRoot) switchedRoots.push(body.switchRepoRoot);
        return new Response(JSON.stringify({ structuredContent: { changed: true, version: 1 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const worker = createOrcaCartexWorker(mock.orca, {
        fetchImpl: fetchMock,
        spawnImpl: spawnMock,
        existsSyncImpl: (p) => String(p) === "/opt/homebrew/bin/cartex" || existsSync(p),
        debounceMs: 250,
      });
      await worker.start();

      // Rapid workspace switches coalesce within 250ms
      mock.emitEvent("workspace.changed", {
        context: { workspaceId: "ws-a", branch: "a", displayName: "A", terminals: [] },
      });
      await vi.advanceTimersByTimeAsync(100);
      mock.emitEvent("workspace.changed", {
        context: { workspaceId: "ws-b", branch: "b", displayName: "B", terminals: [] },
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(switchedRoots).toEqual([]);
      await vi.advanceTimersByTimeAsync(10);
      expect(switchedRoots).toEqual([repoB]);
      expect(mock.posted.some((p) => p.event === "cartex.contextChanged")).toBe(true);
      expect(mock.posted.some((p) => p.event === "cartex.overlayInvalidated")).toBe(true);

      // Pinning suppresses subsequent backend switches
      const pinRes = await mock.request<CartexSetWorkspacePinnedOutput>("cartex.setWorkspacePinned", {
        pinned: true,
      });
      expect(pinRes).toEqual({ ok: true, pinned: true });
      switchedRoots.length = 0;

      mock.emitEvent("workspace.changed", {
        context: { workspaceId: "ws-a", branch: "a", displayName: "A", terminals: [] },
      });
      await vi.advanceTimersByTimeAsync(400);
      expect(switchedRoots).toEqual([]);

      // openFile, sendToAgent (terminal vs launch), focusWorkspace
      const openRes = await mock.request<CartexOpenFileOutput>("cartex.openFile", {
        filePath: "src/index.ts",
        workspacePath: repoA,
      });
      expect(openRes.ok).toBe(true);
      expect(mock.hostCalls.some((c) => c.method === "editor.open")).toBe(true);

      const sendTerm = await mock.request<CartexSendToAgentOutput>("cartex.sendToAgent", {
        prompt: "Review module core",
        target: "current",
        workspacePath: repoA,
      });
      expect(sendTerm).toEqual({ ok: true, method: "terminal" });

      // target="current" with no active terminal falls back to clipboard (never unexpectedly launches Claude)
      const sendClipboard = await mock.request<CartexSendToAgentOutput>("cartex.sendToAgent", {
        prompt: "Review module b",
        target: "current",
        workspacePath: repoB,
      });
      expect(sendClipboard).toMatchObject({ ok: false, method: "clipboard" });

      // target="new" explicitly launches a new agent session even if repoA already has a terminal
      const sendLaunch = await mock.request<CartexSendToAgentOutput>("cartex.sendToAgent", {
        prompt: "Fresh agent task",
        target: "new",
        workspacePath: repoA,
      });
      expect(sendLaunch).toEqual({ ok: true, method: "launch" });

      const focusRes = await mock.request<CartexFocusWorkspaceOutput>("cartex.focusWorkspace", {
        repoRoot: repoB,
      });
      expect(focusRes).toEqual({ ok: true, switched: true });

      await worker.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Orca plugin bundle validation & real `orca plugin validate` [AC:hosts-4]", () => {
  it("[AC:hosts-4] validates built dist/orca-plugin bundle (size < 500 KiB, zero native bindings, CSP-clean HTML, PNG icon)", () => {
    const res = validateOrcaPluginBundle(ORCA_BUNDLE_DIR);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);

    const workerCode = readFileSync(join(ORCA_BUNDLE_DIR, "src", "worker.js"), "utf8");
    expect(workerCode).not.toContain("@oxc-parser/binding");
    expect(workerCode).not.toContain("binding-wasm32");
    expect(Buffer.byteLength(workerCode, "utf8")).toBeLessThan(500 * 1024);

    // Negative check: inline script & settings.id & bad PNG rejected
    const badDir = makeTempDir("cartex-bad-orca-");
    mkdirSync(join(badDir, "src"), { recursive: true });
    mkdirSync(join(badDir, "panel"), { recursive: true });
    mkdirSync(join(badDir, "assets"), { recursive: true });
    writeFileSync(
      join(badDir, "orca-plugin.json"),
      JSON.stringify({
        manifestVersion: 2,
        pluginApi: 1,
        id: "cartex",
        name: "Cartex",
        version: "0.1.6",
        execution: "trusted-worker",
        main: "src/worker.js",
        capabilities: [{ kind: "workspace:read" }],
        contributes: {
          panels: [{ id: "canvas", title: "Cartex", entry: "panel/index.html" }],
          events: [{ on: "workspace.changed" }],
          hooks: [{ event: "agent.tool.before", onError: "pass" }],
          settings: [{ id: "wrongKey", type: "string", title: "Bad" }],
        },
      }),
      "utf8",
    );
    writeFileSync(join(badDir, "src", "worker.js"), 'import "@oxc-parser/binding";\n', "utf8");
    writeFileSync(join(badDir, "panel", "index.html"), "<html><script>alert(1)</script></html>", "utf8");
    writeFileSync(join(badDir, "panel", "app.js"), "console.log(1);", "utf8");
    writeFileSync(join(badDir, "panel", "app.css"), "body{}", "utf8");
    writeFileSync(join(badDir, "assets", "icon.png"), "not-a-png", "utf8");

    const badRes = validateOrcaPluginBundle(badDir);
    expect(badRes.valid).toBe(false);
    expect(badRes.errors.some((e) => e.includes("oxc-parser"))).toBe(true);
    expect(badRes.errors.some((e) => e.includes("内联 <script>"))).toBe(true);
    expect(badRes.errors.some((e) => e.includes("PNG"))).toBe(true);
    expect(badRes.errors.some((e) => e.includes("id"))).toBe(true);
  });

  it("[AC:hosts-4] passes real `orca plugin validate dist/orca-plugin --json` when orca CLI is installed", () => {
    let hasOrca = false;
    try {
      execFileSync(process.platform === "win32" ? "where" : "which", ["orca"], { stdio: "ignore" });
      hasOrca = true;
    } catch {
      hasOrca = false;
    }
    if (!hasOrca) {
      return;
    }

    const stdout = execFileSync("orca", ["plugin", "validate", ORCA_BUNDLE_DIR, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout) as {
      ok?: boolean;
      result?: { valid?: boolean; errors?: string[] };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.result?.valid).toBe(true);
    expect(parsed.result?.errors).toEqual([]);
  });
});
