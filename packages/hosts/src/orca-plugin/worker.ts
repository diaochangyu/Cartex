// Orca Desktop 原生插件受信任后台 Worker（ADR-0020）：
// - 双模路由：本地工作区 (!hostId || hostId === "local") 托管单实例 `cartex serve --no-open --port 0 --json --exit-on-stdin-eof`；
//   远端工作区 (ssh:... / runtime:...) 按 hostId 路由至持久化在 orca.storage["hubByHost"] + orca.secrets["hubToken:<hostId>"] 的远端 Hub；
// - 安全防线：强制 HTTPS（仅回环允许 HTTP）、禁内嵌凭据、固定 Origin 为 new URL(baseUrl).origin、redirect: "error"、15s/120s 超时；
// - 架构治理 Hook：agent.tool.before 与 editor.save.before 零异步 IPC 热路径，非 Cartex 本地仓 <1ms 放行，Cartex 仓失败关闭，远端仓纯词法+缓存检查绝不触碰本地指针。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import {
  findPendingLockedProposalGate,
  matchesAnyPathPattern,
} from "../core/cartex-state.ts";
import {
  analyzeShellCommand,
  evaluateBeforeTool,
  extractToolCommandLine,
  extractToolTargetPaths,
  isCommandToolName,
  isTargetInsideCartex,
  isWriteToolName,
} from "../core/pre-tool-use.ts";
import type { CartexHookSnapshot, HookNodeSummary, HookProposalSummary } from "../spi.ts";
import type {
  CartexConfigureRemoteHubInput,
  CartexConfigureRemoteHubOutput,
  CartexFocusWorkspaceInput,
  CartexFocusWorkspaceOutput,
  CartexOpenFileInput,
  CartexOpenFileOutput,
  CartexSendToAgentInput,
  CartexSendToAgentOutput,
  CartexSetWorkspacePinnedInput,
  CartexSetWorkspacePinnedOutput,
  CartexTestRemoteHubInput,
  CartexTestRemoteHubOutput,
  CartexToolErrorCode,
  CartexToolInput,
  CartexToolOutput,
  HubByHostMap,
  OrcaAgentListItem,
  OrcaAgentStateEntry,
  OrcaAgentToolBeforeEvent,
  OrcaCartexContext,
  OrcaDisposable,
  OrcaEditorSaveBeforeEvent,
  OrcaJsonValue,
  OrcaWorkerApi,
  WorkspaceIndexEntry,
} from "./types.ts";

declare const __CARTEX_VERSION__: string | undefined;

const PLUGIN_VERSION = typeof __CARTEX_VERSION__ === "string" ? __CARTEX_VERSION__ : "0.0.0";
const HUB_STORAGE_KEY = "hubByHost";
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const LONG_FETCH_TIMEOUT_MS = 120_000;
const LOCAL_SERVER_START_TIMEOUT_MS = 15_000;
const DEFAULT_DEBOUNCE_MS = 250;
const LONG_RUNNING_TOOLS = new Set(["cartex_app_verify", "cartex_app_upgrade"]);
const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_.-]+$/;
const CARTEX_SEGMENT_RE = /(?:^|[/\\])\.cartex(?:$|[/\\])/;
const CARTEX_RUNTIME_SEGMENT_RE = /(?:^|[/\\])\.cartex[/\\]\.runtime(?:$|[/\\])/;
const HAS_CARTEX_RECHECK_TTL_MS = 5_000;

export interface LocalManagedServerInfo {
  port: number;
  host: string;
  baseUrl: string;
  writeToken: string;
  readToken: string;
  child: ChildProcess;
}

export interface OrcaCartexWorkerDeps {
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
  execFileSyncImpl?: typeof execFileSync;
  existsSyncImpl?: typeof existsSync;
  homeDir?: string;
  debounceMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** 允许测试覆盖默认本地超时（毫秒）。 */
  fetchTimeoutMs?: number;
  /** 允许测试注入额外 hooks 失败模拟。 */
  evaluateBeforeToolImpl?: typeof evaluateBeforeTool;
}

export interface OrcaCartexWorkerController {
  start(): Promise<void>;
  dispose(): Promise<void>;
  getWorkspaceIndex(): ReadonlyMap<string, WorkspaceIndexEntry>;
  getLocalServerInfo(): LocalManagedServerInfo | null;
}

/** 判断 Orca hostId 是否为远端宿主机（null / undefined / "local" 为本地，其余如 "ssh:..." / "runtime:..." 为远端）。 */
export function isRemoteHostId(hostId: string | null | undefined): boolean {
  return Boolean(hostId && hostId !== "local");
}

export type HubUrlValidationResult =
  | { ok: true; url: string; origin: string }
  | { ok: false; error: string };

/** 校验并规范化远端 Cartex Hub URL：强制 https://（回环允许 http://），禁止内嵌凭据，去除尾斜杠，保留子路径。 */
export function validateAndNormalizeHubUrl(rawUrl: string): HubUrlValidationResult {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Hub URL is required." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid Hub URL: ${trimmed}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Hub URL must not contain embedded username or password." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "Hub URL must not contain query parameters or hash fragments." };
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  if (parsed.protocol === "https:") {
    // allowed
  } else if (parsed.protocol === "http:" && isLoopback) {
    // loopback http allowed
  } else {
    return {
      ok: false,
      error: "Remote Hub URL must use https:// (http:// is only allowed for loopback 127.0.0.1, localhost, or [::1]).",
    };
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const normalizedUrl = `${parsed.origin}${basePath}`;
  return { ok: true, url: normalizedUrl, origin: parsed.origin };
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function hasCartexPathSegment(p: string): boolean {
  return CARTEX_SEGMENT_RE.test(p.replace(/\\/g, "/"));
}

function hasCartexRuntimePathSegment(p: string): boolean {
  return CARTEX_RUNTIME_SEGMENT_RE.test(p.replace(/\\/g, "/"));
}

function tryCanonicalizePath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    if (parent && parent !== p) {
      try {
        return join(realpathSync(parent), p.slice(parent.length).replace(/^[/\\]+/, ""));
      } catch {
        return p;
      }
    }
    return p;
  }
}

function isTargetInsideCartexRuntime(targetPath: string, repoRoot: string): boolean {
  const rawResolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(repoRoot, targetPath);
  const canonical = tryCanonicalizePath(rawResolved);
  if (hasCartexRuntimePathSegment(rawResolved) || hasCartexRuntimePathSegment(canonical)) {
    return true;
  }
  const runtimeDir = tryCanonicalizePath(join(repoRoot, ".cartex", ".runtime"));
  const rel = relative(runtimeDir, canonical).replace(/\\/g, "/");
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return true;
  }
  return false;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseHubByHostMap(raw: OrcaJsonValue | null | undefined): HubByHostMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: HubByHostMap = {};
  for (const [hostId, val] of Object.entries(raw)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const url = (val as Record<string, unknown>).url;
      if (typeof url === "string" && url.trim().length > 0) {
        out[hostId] = { url: url.trim() };
      }
    }
  }
  return out;
}

function mapWorkspaceStatusState(
  statusState: "working" | "permission" | "done" | "active" | "inactive" | undefined,
): "working" | "blocked" | "waiting" | "done" | null {
  if (!statusState) return null;
  if (statusState === "working") return "working";
  if (statusState === "permission") return "waiting";
  if (statusState === "done") return "done";
  return null;
}

function agentStatePriority(state: "working" | "blocked" | "waiting" | "done"): number {
  switch (state) {
    case "working":
      return 4;
    case "blocked":
      return 3;
    case "waiting":
      return 2;
    case "done":
      return 1;
  }
}

function summarizeWorkspaceAgents(agents: readonly OrcaAgentListItem[]): OrcaAgentStateEntry | null {
  let best: OrcaAgentStateEntry | null = null;
  for (const item of agents) {
    if (!best || agentStatePriority(item.state) > agentStatePriority(best.state)) {
      best = {
        state: item.state,
        ...(item.agent ? { agentName: item.agent } : item.title ? { agentName: item.title } : {}),
        ...(item.terminalId ? { terminalId: item.terminalId } : {}),
      };
    }
  }
  return best;
}

/** 从缓存的远端 CanvasState 中构造纯内存 Hook 快照，用于远端 agent.tool.before 门禁检查（零本地文件系统访问）。 */
function buildSnapshotFromCachedRemoteState(repoRoot: string, rawState: unknown): CartexHookSnapshot | null {
  const state = asPlainObject(rawState);
  const rawNodes = Array.isArray(state.nodes) ? state.nodes : [];
  const rawProposals = Array.isArray(state.proposals) ? state.proposals : [];
  if (rawNodes.length === 0 && rawProposals.length === 0) return null;

  const nodes = new Map<string, HookNodeSummary>();
  for (const item of rawNodes) {
    const rec = asPlainObject(item);
    const id = typeof rec.id === "string" ? rec.id : "";
    const kind = rec.kind;
    if (!id || (kind !== "module" && kind !== "data" && kind !== "external" && kind !== "spike")) continue;
    const paths = Array.isArray(rec.paths) ? rec.paths.filter((p): p is string => typeof p === "string") : [];
    const interfaces = Array.isArray(rec.interfaces)
      ? rec.interfaces
          .map((i) => asPlainObject(i))
          .filter((i) => typeof i.id === "string")
          .map((i) => ({
            id: i.id as string,
            level: typeof i.level === "string" ? i.level : "L0",
            ...(typeof i.contract === "string" ? { contract: i.contract } : {}),
            summary: typeof i.summary === "string" ? i.summary : "",
          }))
      : [];
    const maturity = rec.maturity;
    nodes.set(id, {
      id,
      kind,
      name: typeof rec.name === "string" ? rec.name : id,
      ...(maturity === "draft" ||
      maturity === "locked" ||
      maturity === "verified" ||
      maturity === "stale" ||
      maturity === "deprecated"
        ? { maturity }
        : {}),
      paths,
      interfaces,
    });
  }

  const proposals: HookProposalSummary[] = [];
  for (const item of rawProposals) {
    const rec = asPlainObject(item);
    if (typeof rec.id !== "string") continue;
    proposals.push({
      id: rec.id,
      zone: rec.zone === "locked" ? "locked" : "draft",
      status: typeof rec.status === "string" ? rec.status : "pending",
      reason: typeof rec.reason === "string" ? rec.reason : "",
      ops: Array.isArray(rec.ops) ? (rec.ops as HookProposalSummary["ops"]) : [],
    });
  }

  return {
    cartexDir: `${normalizePathKey(repoRoot)}/.cartex`,
    repoRoot: normalizePathKey(repoRoot),
    systemName: typeof asPlainObject(state.system).name === "string" ? (asPlainObject(state.system).name as string) : "Remote",
    systemSummary: "",
    rulesCount: 0,
    principlesCount: 0,
    nodes,
    edges: [],
    proposals,
  };
}

function toRelativeRemotePath(targetPath: string, repoRoot: string): string | null {
  const normTarget = targetPath.replace(/\\/g, "/");
  const normRoot = normalizePathKey(repoRoot);
  if (!isAbsolute(targetPath) && !normTarget.startsWith("/")) {
    const cleaned = normalize(normTarget).replace(/\\/g, "/").replace(/^\.\//, "");
    return cleaned && !cleaned.startsWith("..") ? cleaned : null;
  }
  const rel = relative(normRoot, normTarget).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

function checkRemoteTargetsAgainstCachedState(
  targets: readonly string[],
  repoRoot: string,
  cachedState: unknown,
): { deny: string } | null {
  const snapshot = buildSnapshotFromCachedRemoteState(repoRoot, cachedState);
  if (!snapshot) return null;
  const gate = findPendingLockedProposalGate(snapshot);
  if (gate.targets.length === 0 && gate.systemProposalIds.length === 0) return null;

  for (const target of targets) {
    const relFile = toRelativeRemotePath(target, repoRoot);
    if (!relFile) continue;
    for (const blocked of gate.targets) {
      if (blocked.paths.length > 0 && matchesAnyPathPattern(relFile, blocked.paths)) {
        return {
          deny: `Remote file ${relFile} belongs to module ${blocked.nodeId} (${blocked.maturity}), which has pending locked proposal(s): ${blocked.proposalIds.join(", ")}. Approve or reject in Cartex Canvas before editing.`,
        };
      }
    }
    if (gate.systemProposalIds.length > 0) {
      for (const node of snapshot.nodes.values()) {
        if (node.kind === "module" && node.paths.length > 0 && matchesAnyPathPattern(relFile, node.paths)) {
          return {
            deny: `Remote file ${relFile} belongs to module ${node.id}, blocked by pending system rule proposal(s): ${gate.systemProposalIds.join(", ")}.`,
          };
        }
      }
    }
  }
  return null;
}

export function createOrcaCartexWorker(
  orca: OrcaWorkerApi,
  deps: OrcaCartexWorkerDeps = {},
): OrcaCartexWorkerController {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const execFileSyncImpl = deps.execFileSyncImpl ?? execFileSync;
  const existsSyncImpl = deps.existsSyncImpl ?? existsSync;
  const home = deps.homeDir ?? homedir();
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const evalBeforeTool = deps.evaluateBeforeToolImpl ?? evaluateBeforeTool;

  const disposables: OrcaDisposable[] = [];
  const workspaceIndex = new Map<string, WorkspaceIndexEntry>();
  const workspaceAliasIndex = new Map<string, WorkspaceIndexEntry>();
  const projectHostById = new Map<string, string>();
  const agentStatesByPath = new Map<string, OrcaAgentStateEntry>();
  const remoteCanvasStates = new Map<string, unknown>();
  const cartexCheckTs = new Map<string, number>();
  const lastSyncedRepoByTarget = new Map<string, string>();
  let focusedContextMeta: { displayName?: string; branch?: string } | null = null;
  let syntheticFocusedWorkspace: WorkspaceIndexEntry | null = null;

  function refreshLocalHasCartexSync(ws: WorkspaceIndexEntry): boolean {
    if (ws.isRemote || !ws.path) return ws.hasCartex;
    if (ws.hasCartex) return true;
    const now = Date.now();
    const last = cartexCheckTs.get(ws.id) ?? 0;
    if (now - last < HAS_CARTEX_RECHECK_TTL_MS) return false;
    cartexCheckTs.set(ws.id, now);
    try {
      ws.hasCartex = existsSyncImpl(join(ws.path, ".cartex", "system.yaml"));
    } catch {
      ws.hasCartex = false;
    }
    return ws.hasCartex;
  }

  let disposed = false;
  let focusedWorkspaceId: string | null = null;
  let workspacePinned = false;
  let enableGovernanceHooks = true;
  let configuredBinPath = "";
  let cachedLocalBin: string | null | undefined = undefined;

  let localServer: LocalManagedServerInfo | null = null;
  let localServerStarting: Promise<LocalManagedServerInfo> | null = null;
  let restartInFlight: Promise<void> | null = null;

  let switchTimer: ReturnType<typeof setTimeout> | null = null;
  let switchSeq = 0;

  function log(msg: string): void {
    try {
      orca.log(`[cartex ${PLUGIN_VERSION}] ${msg}`);
    } catch {
      // ignore logging failures
    }
  }

  async function refreshSettings(): Promise<void> {
    try {
      const all = await orca.settings.get();
      if (typeof all.cartexBinPath === "string") {
        const nextBin = all.cartexBinPath.trim();
        if (nextBin !== configuredBinPath) {
          configuredBinPath = nextBin;
          cachedLocalBin = undefined;
        }
      }
      if (typeof all.enableGovernanceHooks === "boolean") {
        enableGovernanceHooks = all.enableGovernanceHooks;
      }
    } catch {
      // fall back to defaults if settings not available yet
    }
  }

  function probeLocalCartexBin(force = false): string | null {
    if (!force && cachedLocalBin !== undefined) return cachedLocalBin;

    const candidates: string[] = [];
    if (configuredBinPath) {
      candidates.push(configuredBinPath);
    }
    const execDir = dirname(process.execPath);
    if (execDir) {
      candidates.push(join(execDir, "cartex"));
    }
    candidates.push(
      "/opt/homebrew/bin/cartex",
      "/usr/local/bin/cartex",
      join(home, ".local", "bin", "cartex"),
      join(home, ".volta", "bin", "cartex"),
      join(home, ".npm-global", "bin", "cartex"),
      join(home, "Library", "pnpm", "cartex"),
      join(home, ".asdf", "shims", "cartex"),
      join(home, ".mise", "shims", "cartex"),
      join(home, ".local", "share", "mise", "shims", "cartex"),
    );

    // 扫描 nvm / fnm 多版本 Node 安装目录（按版本号降序优先新版）
    const versionedRoots: { base: string; suffix: string[] }[] = [
      { base: join(home, ".nvm", "versions", "node"), suffix: ["bin", "cartex"] },
      { base: join(home, ".fnm", "node-versions"), suffix: ["installation", "bin", "cartex"] },
    ];
    for (const root of versionedRoots) {
      try {
        if (existsSyncImpl(root.base)) {
          const entries = readdirSync(root.base).sort((a, b) =>
            b.localeCompare(a, undefined, { numeric: true }),
          );
          for (const ver of entries) {
            candidates.push(join(root.base, ver, ...root.suffix));
          }
        }
      } catch {
        // ignore unreadable nvm/fnm dirs
      }
    }

    for (const candidate of candidates) {
      try {
        if (candidate && existsSyncImpl(candidate)) {
          cachedLocalBin = candidate;
          return candidate;
        }
      } catch {
        // continue
      }
    }

    // PATH lookup via which / where
    try {
      const whichCmd = platform === "win32" ? "where" : "which";
      const out = execFileSyncImpl(whichCmd, ["cartex"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const firstLine = String(out)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (firstLine && existsSyncImpl(firstLine)) {
        cachedLocalBin = firstLine;
        return firstLine;
      }
    } catch {
      // ignore
    }

    // Login shell fallback on POSIX (Orca desktop may not inherit interactive shell PATH)
    if (platform !== "win32") {
      try {
        const shell = env.SHELL && env.SHELL.trim().length > 0 ? env.SHELL.trim() : "/bin/zsh";
        const out = execFileSyncImpl(shell, ["-lc", "command -v cartex"], {
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const resolved = String(out)
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find((line) => line.startsWith("/"));
        if (resolved && existsSyncImpl(resolved)) {
          cachedLocalBin = resolved;
          return resolved;
        }
      } catch {
        // ignore
      }
    }

    cachedLocalBin = null;
    return null;
  }

  async function stopLocalServer(): Promise<void> {
    const current = localServer;
    localServer = null;
    if (!current) return;
    const child = current.child;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            try {
              if (!child.killed && child.exitCode === null) {
                child.kill("SIGKILL");
              }
            } catch {
              // ignore
            }
            resolveWait();
          }, 1500);
          timer.unref?.();
          child.once("exit", () => {
            clearTimeout(timer);
            resolveWait();
          });
        });
      }
    } catch {
      // ignore
    }
  }

  async function ensureLocalServer(initialDir?: string): Promise<LocalManagedServerInfo> {
    if (localServer && !localServer.child.killed && localServer.child.exitCode === null) {
      return localServer;
    }
    if (localServerStarting) {
      return localServerStarting;
    }

    const binPath = probeLocalCartexBin();
    if (!binPath) {
      const err = new Error("Local cartex CLI binary not found.") as Error & { code?: CartexToolErrorCode };
      err.code = "local_cli_missing";
      throw err;
    }

    const args = ["serve", "--no-open", "--port", "0", "--json", "--exit-on-stdin-eof"];
    if (initialDir) {
      args.push("--dir", initialDir);
    }

    localServerStarting = new Promise<LocalManagedServerInfo>((resolveServer, rejectServer) => {
      let settled = false;
      let stdoutBuf = "";
      let stderrSnippet = "";

      const pathExtras = [dirname(binPath), dirname(process.execPath)].filter(Boolean);
      const existingPath = env.PATH ?? env.Path ?? "";
      const mergedPath = [...pathExtras, ...(existingPath ? [existingPath] : [])].join(delimiter);
      const spawnEnv: NodeJS.ProcessEnv = { ...env, PATH: mergedPath };

      const child = spawnImpl(binPath, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: spawnEnv,
      });

      const cleanupListeners = () => {
        clearTimeout(timer);
      };

      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          child.stdin?.end();
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        const err = new Error(message) as Error & { code?: CartexToolErrorCode };
        err.code = "backend_unreachable";
        rejectServer(err);
      };

      const timer = setTimeout(() => {
        fail(`Timed out waiting for local cartex serve ready JSON (${LOCAL_SERVER_START_TIMEOUT_MS}ms).`);
      }, LOCAL_SERVER_START_TIMEOUT_MS);
      timer.unref?.();

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        if (stderrSnippet.length < 1024) {
          stderrSnippet += chunk.slice(0, 1024 - stderrSnippet.length);
        }
      });

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (settled) return;
        stdoutBuf += chunk;
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (
              parsed.ready === true &&
              typeof parsed.port === "number" &&
              typeof parsed.baseUrl === "string" &&
              typeof parsed.writeToken === "string"
            ) {
              settled = true;
              cleanupListeners();
              const info: LocalManagedServerInfo = {
                port: parsed.port,
                host: typeof parsed.host === "string" ? parsed.host : "127.0.0.1",
                baseUrl: parsed.baseUrl.replace(/\/+$/, ""),
                writeToken: parsed.writeToken,
                readToken: typeof parsed.readToken === "string" ? parsed.readToken : "",
                child,
              };
              localServer = info;
              log(`Local cartex serve ready on ${info.baseUrl}`);
              resolveServer(info);
              return;
            }
          } catch {
            // ignore non-JSON log lines before ready line
          }
        }
      });

      child.once("error", (err) => {
        fail(`Failed to spawn cartex serve: ${err.message}`);
      });

      child.once("exit", (code, signal) => {
        if (localServer?.child === child) {
          localServer = null;
        }
        if (!settled) {
          fail(
            `Local cartex serve exited before ready (code=${String(code)}, signal=${String(signal)})${
              stderrSnippet ? `: ${stderrSnippet.trim()}` : ""
            }`,
          );
        }
      });
    }).finally(() => {
      localServerStarting = null;
    });

    return localServerStarting;
  }

  async function restartLocalServer(): Promise<void> {
    if (restartInFlight) return restartInFlight;
    restartInFlight = (async () => {
      log("Restarting local cartex serve after upgrade...");
      await stopLocalServer();
      cachedLocalBin = undefined;
      if (disposed) return;
      const focused = getFocusedWorkspace();
      const dir = focused && !focused.isRemote ? focused.path : undefined;
      try {
        await ensureLocalServer(dir);
        const ctx = await buildContext();
        orca.panels.post("cartex.contextChanged", ctx);
      } catch (err) {
        log(`Respawn after upgrade failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })().finally(() => {
      restartInFlight = null;
    });
    return restartInFlight;
  }

  function indexWorkspaceAliases(entry: WorkspaceIndexEntry): void {
    workspaceAliasIndex.set(entry.id, entry);
    // Orca 的 workspace.list id 可能带前缀（如 worktree:<uuid>::<path> 或 runtime:<env>:<uuid>::<path>），
    // 而 workspace.readContext 返回的 workspaceId 常为 <uuid>::<path>；同时注册尾部与路径别名实现 O(1) 匹配。
    const doubleColonIdx = entry.id.indexOf("::");
    if (doubleColonIdx > 0) {
      const prefixBeforePath = entry.id.slice(0, doubleColonIdx);
      const lastSingleColon = prefixBeforePath.lastIndexOf(":");
      if (lastSingleColon >= 0) {
        const strippedId = entry.id.slice(lastSingleColon + 1);
        if (strippedId) workspaceAliasIndex.set(strippedId, entry);
      }
    }
    if (entry.path) {
      workspaceAliasIndex.set(`path:${normalizePathKey(entry.path)}`, entry);
    }
  }

  function resolveWorkspaceById(
    rawId: string | null | undefined,
    meta?: { displayName?: string; branch?: string } | null,
  ): WorkspaceIndexEntry | null {
    if (rawId) {
      const direct = workspaceIndex.get(rawId) ?? workspaceAliasIndex.get(rawId);
      if (direct) return direct;
      const doubleColonIdx = rawId.indexOf("::");
      if (doubleColonIdx >= 0) {
        const embeddedPath = rawId.slice(doubleColonIdx + 2);
        if (embeddedPath) {
          const byPath = workspaceAliasIndex.get(`path:${normalizePathKey(embeddedPath)}`);
          if (byPath) return byPath;
        }
      }
      for (const ws of workspaceIndex.values()) {
        if (ws.id.endsWith(`:${rawId}`) || rawId.endsWith(`:${ws.id}`)) {
          return ws;
        }
      }
    }
    if (meta?.displayName || meta?.branch) {
      const candidates = [...workspaceIndex.values()];
      const exact = candidates.find(
        (w) =>
          (!meta.displayName || w.name === meta.displayName) &&
          (!meta.branch || (w.branch ?? "") === meta.branch),
      );
      if (exact) return exact;
    }
    return null;
  }

  async function refreshWorkspaceIndex(): Promise<void> {
    try {
      const res = await orca.host.call("workspace.list", { includeStatus: true });
      const nextIds = new Set<string>();
      workspaceAliasIndex.clear();
      for (const ws of res.workspaces ?? []) {
        nextIds.add(ws.id);
        const isRemote = isRemoteHostId(ws.hostId);
        let hasCartex = false;
        if (!isRemote && ws.path) {
          try {
            hasCartex = existsSyncImpl(join(ws.path, ".cartex", "system.yaml"));
          } catch {
            hasCartex = false;
          }
        }
        const entry: WorkspaceIndexEntry = {
          id: ws.id,
          name: ws.name,
          path: ws.path,
          branch: ws.branch ?? null,
          hostId: ws.hostId ?? null,
          isRemote,
          hasCartex,
        };
        workspaceIndex.set(ws.id, entry);
        indexWorkspaceAliases(entry);
        const mappedState = mapWorkspaceStatusState(ws.status?.state);
        if (mappedState && ws.path && !agentStatesByPath.has(ws.path)) {
          agentStatesByPath.set(ws.path, { state: mappedState });
        }
      }
      for (const existingId of [...workspaceIndex.keys()]) {
        if (!nextIds.has(existingId)) {
          workspaceIndex.delete(existingId);
        }
      }
    } catch (err) {
      log(`workspace.list failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const projRes = await orca.host.call("project.list");
      projectHostById.clear();
      for (const p of projRes.projects ?? []) {
        if (p.id && p.hostId) {
          projectHostById.set(p.id, p.hostId);
          const stripped = p.id.includes(":") ? p.id.slice(p.id.lastIndexOf(":") + 1) : p.id;
          if (stripped) projectHostById.set(stripped, p.hostId);
        }
      }
    } catch {
      // project.list may be unavailable on older Orca hosts
    }
  }

  function synthesizeFocusedWorkspace(
    rawId: string | null | undefined,
    meta?: { displayName?: string; branch?: string } | null,
  ): WorkspaceIndexEntry | null {
    if (!rawId) return null;
    const doubleColonIdx = rawId.indexOf("::");
    if (doubleColonIdx <= 0) return null;
    const repoPart = rawId.slice(0, doubleColonIdx);
    const embeddedPath = rawId.slice(doubleColonIdx + 2).trim();
    if (!embeddedPath) return null;

    const repoUuid = repoPart.includes(":") ? repoPart.slice(repoPart.lastIndexOf(":") + 1) : repoPart;
    const matchedProjectHost = projectHostById.get(repoPart) ?? projectHostById.get(repoUuid) ?? null;

    let existsLocally = false;
    try {
      existsLocally = existsSyncImpl(embeddedPath);
    } catch {
      existsLocally = false;
    }

    const hostId = matchedProjectHost ?? (existsLocally ? "local" : "paired-remote");
    const isRemote = isRemoteHostId(hostId);
    let hasCartex = false;
    if (!isRemote) {
      try {
        hasCartex = existsSyncImpl(join(embeddedPath, ".cartex", "system.yaml"));
      } catch {
        hasCartex = false;
      }
    }
    return {
      id: rawId,
      name: meta?.displayName || embeddedPath.split(/[\\/]/).filter(Boolean).pop() || rawId,
      path: embeddedPath,
      branch: meta?.branch ?? null,
      hostId,
      isRemote,
      hasCartex,
    };
  }

  async function syncFocusedWorkspaceFromHost(): Promise<WorkspaceIndexEntry | null> {
    try {
      const ctx = await orca.host.call("workspace.readContext");
      if (ctx) {
        focusedWorkspaceId = ctx.workspaceId ?? null;
        focusedContextMeta = {
          ...(ctx.displayName ? { displayName: ctx.displayName } : {}),
          ...(ctx.branch ? { branch: ctx.branch } : {}),
        };
      } else if (ctx === null) {
        focusedWorkspaceId = null;
        focusedContextMeta = null;
        syntheticFocusedWorkspace = null;
      }
    } catch {
      // ignore
    }
    if (focusedWorkspaceId && !resolveWorkspaceById(focusedWorkspaceId, focusedContextMeta)) {
      await refreshWorkspaceIndex();
    }
    const resolved = resolveWorkspaceById(focusedWorkspaceId, focusedContextMeta);
    if (resolved) {
      syntheticFocusedWorkspace = null;
      return resolved;
    }
    syntheticFocusedWorkspace = synthesizeFocusedWorkspace(focusedWorkspaceId, focusedContextMeta);
    return syntheticFocusedWorkspace;
  }

  function getFocusedWorkspace(): WorkspaceIndexEntry | null {
    const resolved = resolveWorkspaceById(focusedWorkspaceId, focusedContextMeta);
    if (resolved) {
      syntheticFocusedWorkspace = null;
      return resolved;
    }
    if (syntheticFocusedWorkspace && syntheticFocusedWorkspace.id === focusedWorkspaceId) {
      return syntheticFocusedWorkspace;
    }
    syntheticFocusedWorkspace = synthesizeFocusedWorkspace(focusedWorkspaceId, focusedContextMeta);
    return syntheticFocusedWorkspace;
  }

  function findWorkspaceByPath(targetPath: string): WorkspaceIndexEntry | null {
    const norm = normalizePathKey(targetPath);
    for (const ws of workspaceIndex.values()) {
      if (normalizePathKey(ws.path) === norm) return ws;
    }
    return null;
  }

  async function refreshFocusedAgents(ws: WorkspaceIndexEntry | null): Promise<void> {
    if (!ws) return;
    try {
      const res = await orca.host.call("agents.list", { workspaceId: ws.id });
      const summary = summarizeWorkspaceAgents(res.agents ?? []);
      if (summary) {
        agentStatesByPath.set(ws.path, summary);
      } else {
        agentStatesByPath.delete(ws.path);
      }
    } catch {
      // ignore if agents.list fails or unsupported
    }
  }

  async function getHubMap(): Promise<HubByHostMap> {
    try {
      const raw = await orca.storage.get(HUB_STORAGE_KEY);
      return parseHubByHostMap(raw);
    } catch {
      return {};
    }
  }

  function encodeBasicAuthHeader(user: string, pass: string): string {
    return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
  }

  async function getRemoteHubConfig(
    hostId: string,
  ): Promise<{ url: string; token: string | null; basicAuth: string | null } | null> {
    const map = await getHubMap();
    const entry = map[hostId];
    if (!entry?.url) return null;
    const validated = validateAndNormalizeHubUrl(entry.url);
    if (!validated.ok) return null;
    let token: string | null = null;
    let basicAuth: string | null = null;
    try {
      token = await orca.secrets.get(`hubToken:${hostId}`);
    } catch {
      token = null;
    }
    try {
      basicAuth = await orca.secrets.get(`hubBasicAuth:${hostId}`);
    } catch {
      basicAuth = null;
    }
    return { url: validated.url, token, basicAuth };
  }

  async function buildContext(): Promise<OrcaCartexContext> {
    const ws = getFocusedWorkspace();
    const hostId = ws?.hostId ?? null;
    const isRemote = isRemoteHostId(hostId);
    let hubUrl: string | undefined;
    let hubConfigured = false;
    if (isRemote && hostId) {
      const map = await getHubMap();
      const rawUrl = map[hostId]?.url;
      if (rawUrl) {
        const validated = validateAndNormalizeHubUrl(rawUrl);
        if (validated.ok) {
          hubUrl = validated.url;
          hubConfigured = true;
        }
      }
    }
    const localCliFound = probeLocalCartexBin() !== null;
    const agentStates: Record<string, OrcaAgentStateEntry> = {};
    for (const [wsPath, entry] of agentStatesByPath.entries()) {
      agentStates[wsPath] = { ...entry };
    }
    return {
      workspaceId: ws?.id ?? focusedWorkspaceId,
      ...(ws?.name ? { workspaceName: ws.name } : {}),
      ...(ws?.path ? { workspacePath: ws.path } : {}),
      ...(ws?.branch ? { branch: ws.branch } : {}),
      hostId,
      isRemote,
      ...(hubUrl ? { hubUrl } : {}),
      hubConfigured,
      localCliFound,
      ...(localServer ? { localServerUrl: localServer.baseUrl } : {}),
      workspacePinned,
      agentStates,
    };
  }

  async function callBackendHttp(
    baseUrl: string,
    token: string | null | undefined,
    toolName: string,
    args: Record<string, unknown>,
    basicAuth?: string | null,
  ): Promise<
    | { ok: true; data: unknown }
    | { ok: false; error: string; code: CartexToolErrorCode }
  > {
    if (!toolName || !SAFE_TOOL_NAME_RE.test(toolName)) {
      return { ok: false, error: `Invalid Cartex tool name: ${String(toolName)}`, code: "tool_error" };
    }

    const validated = validateAndNormalizeHubUrl(baseUrl);
    if (!validated.ok) {
      return { ok: false, error: validated.error, code: "backend_unreachable" };
    }

    const endpoint = `${validated.url}/api/app/${encodeURIComponent(toolName)}`;
    const timeoutMs =
      deps.fetchTimeoutMs ??
      (LONG_RUNNING_TOOLS.has(toolName) ? LONG_FETCH_TIMEOUT_MS : DEFAULT_FETCH_TIMEOUT_MS);

    const headers: Record<string, string> = {
      Origin: validated.origin,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (token && token.length > 0) {
      headers["X-Cartex-Token"] = token;
    }
    if (basicAuth && basicAuth.length > 0) {
      headers.Authorization = basicAuth;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let res: Response;
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(args ?? {}),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const message =
        err instanceof Error && err.name === "AbortError"
          ? `Request to ${toolName} timed out after ${timeoutMs}ms.`
          : `Failed to reach Cartex backend: ${err instanceof Error ? err.message : String(err)}`;
      return { ok: false, error: message, code: "backend_unreachable" };
    } finally {
      clearTimeout(timer);
    }

    const payload = (await res.json().catch(() => ({}))) as {
      isError?: boolean;
      error?: string;
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
    };

    if (res.status === 401 || res.status === 403) {
      const wwwAuth = res.headers?.get?.("www-authenticate") ?? "";
      if (res.status === 401 && /\bbasic\b/i.test(wwwAuth)) {
        const realmMatch = wwwAuth.match(/realm="([^"]+)"/i);
        const realmHint = realmMatch?.[1] ? `（${realmMatch[1]}）` : "";
        return {
          ok: false,
          error: `反向代理（Nginx）要求 HTTP Basic Auth 认证${realmHint}，请填写下方代理用户名与密码。`,
          code: "unauthorized",
        };
      }
      const msg = payload.error ?? `Unauthorized (${res.status}). Check Cartex token and origin settings.`;
      return { ok: false, error: msg, code: "unauthorized" };
    }

    if (!res.ok || payload.isError) {
      const msg =
        payload.error ??
        payload.content?.find((c) => c.type === "text" && c.text)?.text ??
        `Cartex tool ${toolName} failed (HTTP ${res.status}).`;
      return { ok: false, error: msg, code: "tool_error" };
    }

    const data = payload.structuredContent !== undefined ? payload.structuredContent : payload;
    return { ok: true, data };
  }

  async function callActiveBackendTool(
    toolName: string,
    args: Record<string, unknown>,
    targetWorkspace?: WorkspaceIndexEntry | null,
  ): Promise<CartexToolOutput> {
    const ws = targetWorkspace ?? getFocusedWorkspace() ?? (await syncFocusedWorkspaceFromHost());
    const hostId = ws?.hostId ?? null;
    const isRemote = isRemoteHostId(hostId);

    const targetKey = isRemote && hostId ? hostId : "local";
    let effectiveArgs = args;
    if (
      toolName === "cartex_app_get_state" &&
      !workspacePinned &&
      ws?.path &&
      args.switchRepoRoot === undefined
    ) {
      const normalizedWsPath = normalizePathKey(ws.path);
      if (lastSyncedRepoByTarget.get(targetKey) !== normalizedWsPath) {
        effectiveArgs = { ...args, switchRepoRoot: ws.path };
      }
    }

    if (isRemote && hostId) {
      const hub = await getRemoteHubConfig(hostId);
      if (!hub) {
        return {
          ok: false,
          error: `Remote Cartex Hub is not configured for host "${hostId}".`,
          code: "remote_hub_unconfigured",
          hostId,
          ...(ws?.path ? { workspacePath: ws.path } : {}),
        };
      }
      const res = await callBackendHttp(hub.url, hub.token, toolName, effectiveArgs, hub.basicAuth);
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          code: res.code,
          hostId,
          ...(ws?.path ? { workspacePath: ws.path } : {}),
        };
      }
      if (toolName === "cartex_app_get_state") {
        const syncedPath =
          typeof effectiveArgs.switchRepoRoot === "string"
            ? effectiveArgs.switchRepoRoot
            : ws?.path;
        if (syncedPath) {
          lastSyncedRepoByTarget.set(targetKey, normalizePathKey(syncedPath));
        }
        const obj = asPlainObject(res.data);
        if (ws?.path && obj.state !== undefined) {
          remoteCanvasStates.set(normalizePathKey(ws.path), obj.state);
        }
      }
      return { ok: true, data: res.data };
    }

    // Local mode
    let serverInfo: LocalManagedServerInfo;
    try {
      serverInfo = await ensureLocalServer(ws?.path);
    } catch (err) {
      const code = (err as { code?: CartexToolErrorCode }).code ?? "backend_unreachable";
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code,
        hostId: hostId ?? "local",
        ...(ws?.path ? { workspacePath: ws.path } : {}),
      };
    }

    const res = await callBackendHttp(serverInfo.baseUrl, serverInfo.writeToken, toolName, effectiveArgs);
    if (!res.ok) {
      return {
        ok: false,
        error: res.error,
        code: res.code,
        hostId: hostId ?? "local",
        ...(ws?.path ? { workspacePath: ws.path } : {}),
      };
    }

    if (toolName === "cartex_app_get_state") {
      const syncedPath =
        typeof effectiveArgs.switchRepoRoot === "string"
          ? effectiveArgs.switchRepoRoot
          : ws?.path;
      if (syncedPath) {
        lastSyncedRepoByTarget.set(targetKey, normalizePathKey(syncedPath));
      }
      const obj = asPlainObject(res.data);
      const st = asPlainObject(obj.state);
      if (ws && st.uninitialized === false) {
        ws.hasCartex = true;
      }
    }

    if (toolName === "cartex_app_upgrade") {
      const obj = asPlainObject(res.data);
      if (obj.ok === true) {
        void restartLocalServer();
        return { ok: true, data: { ...obj, willRestart: true } };
      }
    }

    return { ok: true, data: res.data };
  }

  function scheduleWorkspaceSwitch(nextWorkspaceId: string | null): void {
    focusedWorkspaceId = nextWorkspaceId;
    if (workspacePinned) {
      return;
    }
    if (switchTimer) {
      clearTimeout(switchTimer);
      switchTimer = null;
    }
    const seq = ++switchSeq;
    switchTimer = setTimeout(() => {
      switchTimer = null;
      void handleDebouncedWorkspaceSwitch(nextWorkspaceId, seq);
    }, debounceMs);
    switchTimer.unref?.();
  }

  async function handleDebouncedWorkspaceSwitch(workspaceId: string | null, seq: number): Promise<void> {
    if (disposed || workspacePinned || seq !== switchSeq) return;

    if (workspaceId && !resolveWorkspaceById(workspaceId, focusedContextMeta)) {
      await refreshWorkspaceIndex();
      if (disposed || workspacePinned || seq !== switchSeq) return;
    }

    const ws =
      resolveWorkspaceById(workspaceId, focusedContextMeta) ??
      synthesizeFocusedWorkspace(workspaceId, focusedContextMeta);
    if (ws && !resolveWorkspaceById(workspaceId, focusedContextMeta)) {
      syntheticFocusedWorkspace = ws;
    }
    if (ws?.path) {
      const res = await callActiveBackendTool(
        "cartex_app_get_state",
        { switchRepoRoot: ws.path },
        ws,
      );
      if (disposed || seq !== switchSeq) return;
      if (!res.ok && res.code !== "remote_hub_unconfigured" && res.code !== "local_cli_missing") {
        log(`Workspace switch sync notice (${ws.path}): ${res.error}`);
      }
    }

    if (disposed || seq !== switchSeq) return;
    await refreshFocusedAgents(ws);
    if (disposed || seq !== switchSeq) return;

    const ctx = await buildContext();
    if (disposed || seq !== switchSeq) return;
    orca.panels.post("cartex.contextChanged", ctx);
    orca.panels.post("cartex.overlayInvalidated", { reason: "workspace.changed" });
  }

  // ---------- Synchronous Governance Hook Evaluators (0 async IPC on hot path!) ----------

  function evaluateRemoteToolBefore(
    event: OrcaAgentToolBeforeEvent,
    ws: WorkspaceIndexEntry,
  ): { deny: string } | null {
    const normalizedName = (event.tool ?? "").trim().toLowerCase();
    if (normalizedName.includes("cartex_app_")) {
      return {
        deny: `Direct invocation of canvas-only tool (${event.tool}) is forbidden. Use Cartex Canvas for approvals and governance actions.`,
      };
    }

    const toolArgs = asPlainObject(event.input);
    const targetsToCheck: string[] = [];

    if (isCommandToolName(normalizedName)) {
      const cmd = extractToolCommandLine(toolArgs);
      if (cmd) {
        const analysis = analyzeShellCommand(cmd, ws.path);
        if (analysis.mutatesCartex) {
          return {
            deny: "Direct shell mutation of .cartex/ or /api/app/cartex_app_* is forbidden. Use Cartex MCP tools instead.",
          };
        }
        targetsToCheck.push(...analysis.writtenTargets);
      }
    } else if (isWriteToolName(normalizedName)) {
      const isReadOnlyView =
        (normalizedName.endsWith("str_replace_editor") ||
          normalizedName.endsWith("str_replace_based_edit_tool")) &&
        toolArgs.command === "view";
      if (!isReadOnlyView) {
        const isPatch = normalizedName.includes("patch");
        const targets = extractToolTargetPaths(toolArgs, isPatch);
        for (const target of targets) {
          if (hasCartexPathSegment(target)) {
            return {
              deny: `Direct edit of .cartex/ file (${target}) is forbidden. Use Cartex MCP tools instead.`,
            };
          }
        }
        targetsToCheck.push(...targets);
      }
    }

    if (targetsToCheck.length > 0) {
      const cached = remoteCanvasStates.get(normalizePathKey(ws.path));
      if (cached) {
        const pendingDeny = checkRemoteTargetsAgainstCachedState(targetsToCheck, ws.path, cached);
        if (pendingDeny) return pendingDeny;
      }
    }

    return null;
  }

  function registerHandlers(): void {
    // 1. cartex.tool
    disposables.push(
      orca.panels.handle("cartex.tool", async (rawInput): Promise<CartexToolOutput> => {
        const input = asPlainObject(rawInput) as unknown as CartexToolInput;
        const tool = typeof input.tool === "string" ? input.tool.trim() : "";
        const args = asPlainObject(input.args);
        if (!tool) {
          return { ok: false, error: "Missing required `tool` parameter.", code: "tool_error" };
        }
        return callActiveBackendTool(tool, args);
      }),
    );

    // 2. cartex.context
    disposables.push(
      orca.panels.handle("cartex.context", async (): Promise<OrcaCartexContext> => {
        const ws = await syncFocusedWorkspaceFromHost();
        await refreshFocusedAgents(ws);
        return buildContext();
      }),
    );

    // 3. cartex.openFile
    disposables.push(
      orca.panels.handle("cartex.openFile", async (rawInput): Promise<CartexOpenFileOutput> => {
        const input = asPlainObject(rawInput) as unknown as CartexOpenFileInput;
        const filePath = typeof input.filePath === "string" ? input.filePath.trim() : "";
        if (!filePath) {
          return { ok: false, error: "Missing required `filePath`." };
        }
        let ws = input.workspacePath ? findWorkspaceByPath(input.workspacePath) : null;
        if (!ws && input.workspacePath) {
          await refreshWorkspaceIndex();
          ws = findWorkspaceByPath(input.workspacePath);
        }
        if (!ws) {
          ws = getFocusedWorkspace() ?? (await syncFocusedWorkspaceFromHost());
        }
        if (!ws) {
          return { ok: false, error: "No active Orca workspace to open file in." };
        }
        try {
          await orca.host.call("editor.open", { workspaceId: ws.id, path: filePath });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );

    // 4. cartex.sendToAgent
    disposables.push(
      orca.panels.handle("cartex.sendToAgent", async (rawInput): Promise<CartexSendToAgentOutput> => {
        const input = asPlainObject(rawInput) as unknown as CartexSendToAgentInput;
        const prompt = typeof input.prompt === "string" ? input.prompt : "";
        if (!prompt.trim()) {
          return { ok: false, error: "Prompt must not be empty." };
        }
        let ws = input.workspacePath ? findWorkspaceByPath(input.workspacePath) : null;
        if (!ws && input.workspacePath) {
          await refreshWorkspaceIndex();
          ws = findWorkspaceByPath(input.workspacePath);
        }
        if (!ws) {
          ws = getFocusedWorkspace() ?? (await syncFocusedWorkspaceFromHost());
        }
        if (!ws) {
          return { ok: false, method: "clipboard", error: "No active Orca workspace found." };
        }

        const launchAgent = async (): Promise<CartexSendToAgentOutput> => {
          try {
            await orca.host.call("agent.launch", {
              workspaceId: ws.id,
              agent: typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : "claude",
              prompt,
            });
            return { ok: true, method: "launch" };
          } catch (err) {
            return {
              ok: false,
              method: "clipboard",
              error: err instanceof Error ? err.message : String(err),
            };
          }
        };

        // Explicit new session target: launch a fresh agent session directly
        if (input.target === "new") {
          return launchAgent();
        }

        // Default / "current": deliver to an existing agent terminal first
        try {
          const agentList = await orca.host.call("agents.list", { workspaceId: ws.id });
          const withTerm = (agentList.agents ?? []).filter((a) => Boolean(a.terminalId));
          const preferred =
            withTerm.find((a) => a.state === "waiting" || a.state === "blocked" || a.state === "done") ??
            withTerm[0];
          if (preferred?.terminalId) {
            await orca.host.call("terminal.sendText", {
              terminalId: preferred.terminalId,
              text: prompt,
              enter: true,
            });
            return { ok: true, method: "terminal" };
          }
        } catch {
          // fall through
        }

        if (input.launchIfNone === true) {
          return launchAgent();
        }

        return { ok: false, method: "clipboard", error: "No active agent terminal available." };
      }),
    );

    // 5. cartex.focusWorkspace
    disposables.push(
      orca.panels.handle("cartex.focusWorkspace", async (rawInput): Promise<CartexFocusWorkspaceOutput> => {
        const input = asPlainObject(rawInput) as unknown as CartexFocusWorkspaceInput;
        const repoRoot = typeof input.repoRoot === "string" ? input.repoRoot.trim() : "";
        if (!repoRoot) {
          return { ok: false, switched: false, error: "Missing required `repoRoot`." };
        }
        let ws = findWorkspaceByPath(repoRoot);
        if (!ws) {
          await refreshWorkspaceIndex();
          ws = findWorkspaceByPath(repoRoot);
        }
        if (!ws) {
          return { ok: false, switched: false, error: `Workspace not found in Orca: ${repoRoot}` };
        }
        try {
          await orca.host.call("workspace.open", { workspaceId: ws.id });
          return { ok: true, switched: true };
        } catch (err) {
          return {
            ok: false,
            switched: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    // 6. cartex.setWorkspacePinned
    disposables.push(
      orca.panels.handle("cartex.setWorkspacePinned", async (rawInput): Promise<CartexSetWorkspacePinnedOutput> => {
        const input = asPlainObject(rawInput) as unknown as CartexSetWorkspacePinnedInput;
        workspacePinned = Boolean(input.pinned);
        if (workspacePinned && switchTimer) {
          clearTimeout(switchTimer);
          switchTimer = null;
          switchSeq++;
        }
        const ctx = await buildContext();
        orca.panels.post("cartex.contextChanged", ctx);
        return { ok: true, pinned: workspacePinned };
      }),
    );

    // 7. cartex.configureRemoteHub
    disposables.push(
      orca.panels.handle(
        "cartex.configureRemoteHub",
        async (rawInput): Promise<CartexConfigureRemoteHubOutput> => {
          const input = asPlainObject(rawInput) as unknown as CartexConfigureRemoteHubInput;
          const hostId = typeof input.hostId === "string" ? input.hostId.trim() : "";
          if (!hostId || !isRemoteHostId(hostId)) {
            return { ok: false, error: "A remote hostId (e.g. ssh:...) is required." };
          }
          const map = await getHubMap();
          if (input.clear) {
            delete map[hostId];
            await orca.storage.set(HUB_STORAGE_KEY, map as unknown as OrcaJsonValue);
            try {
              await orca.secrets.delete(`hubToken:${hostId}`);
            } catch {
              // ignore if secret was absent
            }
            try {
              await orca.secrets.delete(`hubBasicAuth:${hostId}`);
            } catch {
              // ignore if secret was absent
            }
            const ctx = await buildContext();
            orca.panels.post("cartex.contextChanged", ctx);
            return { ok: true };
          }

          const validated = validateAndNormalizeHubUrl(input.hubUrl);
          if (!validated.ok) {
            return { ok: false, error: validated.error };
          }

          map[hostId] = { url: validated.url };
          await orca.storage.set(HUB_STORAGE_KEY, map as unknown as OrcaJsonValue);
          if (typeof input.token === "string" && input.token.trim().length > 0) {
            await orca.secrets.set(`hubToken:${hostId}`, input.token.trim());
          }
          const basicUser = typeof input.basicAuthUser === "string" ? input.basicAuthUser.trim() : "";
          if (basicUser.length > 0 && typeof input.basicAuthPass === "string" && input.basicAuthPass.length > 0) {
            await orca.secrets.set(`hubBasicAuth:${hostId}`, encodeBasicAuthHeader(basicUser, input.basicAuthPass));
          }
          const ctx = await buildContext();
          orca.panels.post("cartex.contextChanged", ctx);
          return { ok: true, hubUrl: validated.url };
        },
      ),
    );

    // 8. cartex.testRemoteHub
    disposables.push(
      orca.panels.handle("cartex.testRemoteHub", async (rawInput): Promise<CartexTestRemoteHubOutput> => {
        const input = asPlainObject(rawInput) as unknown as CartexTestRemoteHubInput;
        const hostId = typeof input.hostId === "string" ? input.hostId.trim() : "";
        const validated = validateAndNormalizeHubUrl(input.hubUrl);
        if (!validated.ok) {
          return { ok: false, error: validated.error };
        }
        let token = typeof input.token === "string" && input.token.trim().length > 0 ? input.token.trim() : null;
        if (!token && hostId) {
          try {
            token = await orca.secrets.get(`hubToken:${hostId}`);
          } catch {
            token = null;
          }
        }
        const basicUser = typeof input.basicAuthUser === "string" ? input.basicAuthUser.trim() : "";
        let basicAuth =
          basicUser.length > 0 && typeof input.basicAuthPass === "string" && input.basicAuthPass.length > 0
            ? encodeBasicAuthHeader(basicUser, input.basicAuthPass)
            : null;
        if (!basicAuth && hostId) {
          try {
            basicAuth = await orca.secrets.get(`hubBasicAuth:${hostId}`);
          } catch {
            basicAuth = null;
          }
        }
        const res = await callBackendHttp(validated.url, token, "cartex_app_get_state", {}, basicAuth);
        if (!res.ok) {
          return { ok: false, error: res.error };
        }
        const dataObj = asPlainObject(res.data);
        const stateObj = asPlainObject(dataObj.state);
        const version =
          typeof dataObj.cartexVersion === "string"
            ? dataObj.cartexVersion
            : typeof stateObj.cartexVersion === "string"
              ? stateObj.cartexVersion
              : undefined;
        return { ok: true, ...(version ? { version } : {}) };
      }),
    );
  }

  function registerEventsAndHooks(): void {
    disposables.push(
      orca.settings.onDidChange(() => {
        void refreshSettings();
      }),
    );

    disposables.push(
      orca.events.on("workspace.changed", (payload) => {
        const ctx = payload?.context;
        const nextId = ctx?.workspaceId ?? null;
        focusedContextMeta = ctx
          ? {
              ...(ctx.displayName ? { displayName: ctx.displayName } : {}),
              ...(ctx.branch ? { branch: ctx.branch } : {}),
            }
          : null;
        scheduleWorkspaceSwitch(nextId);
      }),
    );

    disposables.push(
      orca.events.on("workspace.created", () => {
        void refreshWorkspaceIndex().then(() => {
          if (!disposed) {
            orca.panels.post("cartex.overlayInvalidated", { reason: "workspace.created" });
          }
        });
      }),
    );

    disposables.push(
      orca.events.on("workspace.removed", (payload) => {
        const listId = payload?.workspaceListId ?? payload?.workspaceId;
        if (listId) {
          const removed = resolveWorkspaceById(listId);
          if (removed) {
            workspaceIndex.delete(removed.id);
          } else {
            workspaceIndex.delete(listId);
          }
          if (removed?.path) {
            agentStatesByPath.delete(removed.path);
            remoteCanvasStates.delete(normalizePathKey(removed.path));
          }
        }
        void refreshWorkspaceIndex().then(() => {
          if (!disposed) {
            orca.panels.post("cartex.overlayInvalidated", { reason: "workspace.removed" });
          }
        });
      }),
    );

    disposables.push(
      orca.events.on("agent.status.changed", (payload) => {
        const wsId = payload.workspaceListId ?? payload.workspaceId ?? focusedWorkspaceId;
        const ws = resolveWorkspaceById(wsId) ?? undefined;
        const key = ws?.path ?? wsId ?? payload.paneKey;
        const entry: OrcaAgentStateEntry = {
          state: payload.state,
          ...(payload.title ? { agentName: payload.title } : {}),
          ...(payload.terminalId ? { terminalId: payload.terminalId } : {}),
        };
        agentStatesByPath.set(key, entry);

        const agentStates: Record<string, OrcaAgentStateEntry> = {};
        for (const [k, v] of agentStatesByPath.entries()) {
          agentStates[k] = { ...v };
        }
        orca.panels.post("cartex.agentStatusChanged", {
          agentStates,
          ...(ws?.path ? { workspacePath: ws.path } : {}),
        });
        if (payload.state === "done") {
          orca.panels.post("cartex.overlayInvalidated", { reason: "agent.done" });
        }
      }),
    );

    // Governance Hook 1: agent.tool.before (0 async IPC on hot path!)
    disposables.push(
      orca.hooks.on("agent.tool.before", (event, next) => {
        if (!enableGovernanceHooks) return next();

        const normalizedTool = (event.tool ?? "").trim().toLowerCase();
        if (normalizedTool.includes("cartex_app_")) {
          return {
            deny: `Direct invocation of canvas-only tool (${event.tool}) is forbidden. Use Cartex Canvas for governance approvals.`,
          };
        }

        const ws =
          resolveWorkspaceById(event.workspaceId) ?? synthesizeFocusedWorkspace(event.workspaceId);
        if (!ws) {
          return next();
        }

        if (ws.isRemote) {
          try {
            const deny = evaluateRemoteToolBefore(event, ws);
            return deny ?? next();
          } catch {
            return { deny: "Cartex remote governance check failed unexpectedly; blocked for safety." };
          }
        }

        // Local workspace: non-Cartex repos pass in <1ms (with 5s sync TTL recheck for cold-start)!
        if (!refreshLocalHasCartexSync(ws)) {
          return next();
        }

        try {
          const decision = evalBeforeTool({
            event: "before_tool",
            hostId: "orca",
            allowWorkspacePointer: false,
            cwd: ws.path,
            toolName: event.tool,
            toolArgs: asPlainObject(event.input),
          });
          if (decision.action === "deny") {
            return { deny: decision.reason ?? "Blocked by Cartex architecture governance policy." };
          }
          return next();
        } catch {
          return { deny: "Cartex governance check failed unexpectedly; blocked for safety." };
        }
      }),
    );

    // Governance Hook 2: editor.save.before (0 async IPC on hot path; only blocks machine-generated .cartex/.runtime/, allowing human edits to .cartex/!)
    disposables.push(
      orca.hooks.on("editor.save.before", (event: OrcaEditorSaveBeforeEvent, next) => {
        if (!enableGovernanceHooks) return next();

        const ws =
          resolveWorkspaceById(event.workspaceId) ?? synthesizeFocusedWorkspace(event.workspaceId);
        if (!ws) {
          return next();
        }

        if (ws.isRemote) {
          if (hasCartexRuntimePathSegment(event.path)) {
            return {
              deny: `Direct manual edit of machine-generated .cartex/.runtime/ file (${event.path}) is blocked by Cartex governance.`,
            };
          }
          return next();
        }

        if (!refreshLocalHasCartexSync(ws)) {
          return next();
        }

        try {
          if (isTargetInsideCartexRuntime(event.path, ws.path)) {
            return {
              deny: `Direct manual edit of machine-generated .cartex/.runtime/ file (${event.path}) is blocked by Cartex governance.`,
            };
          }
          return next();
        } catch {
          return { deny: "Cartex editor save governance check failed unexpectedly; blocked for safety." };
        }
      }),
    );
  }

  return {
    async start(): Promise<void> {
      registerHandlers();
      registerEventsAndHooks();
      await refreshSettings();
      await refreshWorkspaceIndex();
      await syncFocusedWorkspaceFromHost();
      log("Orca Cartex worker activated.");
    },
    async dispose(): Promise<void> {
      disposed = true;
      if (switchTimer) {
        clearTimeout(switchTimer);
        switchTimer = null;
      }
      switchSeq++;
      for (const d of disposables.splice(0)) {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      }
      await stopLocalServer();
    },
    getWorkspaceIndex(): ReadonlyMap<string, WorkspaceIndexEntry> {
      return workspaceIndex;
    },
    getLocalServerInfo(): LocalManagedServerInfo | null {
      return localServer;
    },
  };
}

let activeWorker: OrcaCartexWorkerController | null = null;

/** Orca trusted-worker 默认入口（Orca 只调用 default export `activate`）。 */
export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeWorker) {
    await activeWorker.dispose();
    activeWorker = null;
  }
  const worker = createOrcaCartexWorker(orca);
  activeWorker = worker;
  await worker.start();
}

/** Orca trusted-worker 关闭清理钩子：优雅停止本地托管的 `cartex serve` 子进程并释放监听。 */
export async function deactivate(): Promise<void> {
  if (!activeWorker) return;
  const current = activeWorker;
  activeWorker = null;
  await current.dispose();
}
