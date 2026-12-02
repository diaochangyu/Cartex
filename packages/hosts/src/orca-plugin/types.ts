// Orca Desktop (v1.4.285+) trusted-worker 类型定义与 Frozen Panel ↔ Worker RPC 契约（ADR-0020）。
// 零运行时依赖，禁止引入 @cartex/core 或运行时 @cartex/mcp。

export type OrcaJsonValue =
  | string
  | number
  | boolean
  | null
  | OrcaJsonValue[]
  | { [key: string]: OrcaJsonValue };

export interface OrcaDisposable {
  dispose(): void;
}

export interface OrcaWorkspaceListItem {
  id: string;
  kind: "worktree" | "folder";
  name: string;
  project?: string | null;
  projectId?: string | null;
  path: string;
  branch: string | null;
  hostId: string | null;
  status?: {
    state: "working" | "permission" | "done" | "active" | "inactive";
    unread: boolean;
    terminalCount: number;
    lastActivityAt: number | null;
  };
}

export interface OrcaWorkspaceReadContextResult {
  workspaceId?: string;
  branch: string;
  displayName: string;
  terminals: { id: string; title?: string }[];
}

export interface OrcaAgentListItem {
  terminalId: string | null;
  title: string | null;
  agent: string | null;
  state: "working" | "blocked" | "waiting" | "done";
  stateStartedAt: number;
  sessionId?: string | null;
  task?: { title: string } | null;
}

export interface OrcaWorkerHostMethods {
  "workspace.list": {
    params?: { includeStatus?: boolean };
    result: {
      workspaces: OrcaWorkspaceListItem[];
      truncated: boolean;
      statusTruncated?: boolean;
    };
  };
  "workspace.readContext": {
    params?: Record<string, never>;
    result: OrcaWorkspaceReadContextResult | null;
  };
  "project.list": {
    params?: Record<string, never>;
    result: {
      projects: {
        id: string;
        name: string;
        kind: "git" | "folder";
        hostId: string | null;
        path: string;
        hidden?: boolean;
      }[];
      truncated: boolean;
    };
  };
  "agents.list": {
    params?: { workspaceId?: string };
    result: { agents: OrcaAgentListItem[] };
  };
  "editor.open": {
    params: { workspaceId: string; path: string };
    result: { opened: true };
  };
  "workspace.open": {
    params: { workspaceId: string };
    result: { opened: true };
  };
  "terminal.sendText": {
    params: { terminalId: string; text: string; enter?: boolean };
    result: { accepted: boolean };
  };
  "agent.launch": {
    params: { workspaceId: string; agent: string; prompt?: string };
    result: { terminalId: string };
  };
}

export interface OrcaPluginEventPayloads {
  "workspace.changed": { context: OrcaWorkspaceReadContextResult | null };
  "workspace.created": {
    workspaceId: string;
    workspaceListId?: string;
    kind: "worktree" | "folder";
    path: string;
    branch: string;
  };
  "workspace.removed": {
    workspaceId: string;
    workspaceListId?: string;
    kind: "worktree" | "folder";
    path: string;
  };
  "agent.status.changed": {
    workspaceId: string | null;
    workspaceListId?: string;
    paneKey: string;
    terminalId?: string;
    title?: string;
    state: "working" | "blocked" | "waiting" | "done";
    receivedAt: number;
    mainAgent?: {
      state: "working" | "blocked" | "waiting" | "done";
      outcome?: string;
      stateStartedAt: number;
    };
    sessionId?: string;
  };
}

export interface OrcaAgentToolBeforeEvent {
  agent: string;
  workspaceId: string | null;
  terminalId?: string;
  tool: string;
  input: OrcaJsonValue;
  callId?: string;
}

export interface OrcaEditorSaveBeforeEvent {
  workspaceId: string | null;
  path: string;
  languageId?: string;
  text: string;
}

export interface OrcaPluginHookDefs {
  "agent.tool.before": {
    event: OrcaAgentToolBeforeEvent;
    result: { deny: string };
  };
  "editor.save.before": {
    event: OrcaEditorSaveBeforeEvent;
    result: { deny: string };
  };
}

export interface OrcaPanelCaller {
  id: string;
  surface: "panel" | "editor";
  contributionId: string;
}

export interface OrcaPanelRequestContext {
  panel: OrcaPanelCaller;
  signal: AbortSignal;
}

export interface OrcaStorageApi {
  get(key: string): Promise<OrcaJsonValue | null>;
  set(key: string, value: OrcaJsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  onDidChange(listener: (change: { key: string }) => void): OrcaDisposable;
}

export interface OrcaSettingsApi {
  get(): Promise<Record<string, OrcaJsonValue>>;
  get(key: string): Promise<OrcaJsonValue | undefined>;
  set(key: string, value: OrcaJsonValue): Promise<void>;
  onDidChange(listener: (change: { key: string }) => void): OrcaDisposable;
}

export interface OrcaSecretsApi {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface OrcaWorkerApi {
  readonly api?: { readonly major: number; readonly minor: number };
  readonly host: {
    call<M extends keyof OrcaWorkerHostMethods>(
      method: M,
      params?: OrcaWorkerHostMethods[M]["params"],
    ): Promise<OrcaWorkerHostMethods[M]["result"]>;
    has?(method: string): boolean;
  };
  readonly panels: {
    handle(
      name: string,
      handler: (input: unknown, context: OrcaPanelRequestContext) => unknown | Promise<unknown>,
    ): OrcaDisposable;
    post(event: string, payload?: unknown, options?: { panel?: string }): void;
  };
  readonly events: {
    on<E extends keyof OrcaPluginEventPayloads>(
      event: E,
      handler: (payload: OrcaPluginEventPayloads[E]) => void | Promise<void>,
    ): OrcaDisposable;
  };
  readonly hooks: {
    on<H extends keyof OrcaPluginHookDefs>(
      hook: H,
      handler: (
        event: OrcaPluginHookDefs[H]["event"],
        next: (event?: OrcaPluginHookDefs[H]["event"]) => unknown,
      ) => unknown | Promise<unknown>,
    ): OrcaDisposable;
  };
  readonly storage: OrcaStorageApi;
  readonly settings: OrcaSettingsApi;
  readonly secrets: OrcaSecretsApi;
  readonly grantedCapabilities?: readonly string[];
  log(message: string): void;
}

// ---------- Frozen Panel ↔ Worker RPC Contract ----------

export type CartexToolErrorCode =
  | "remote_hub_unconfigured"
  | "local_cli_missing"
  | "backend_unreachable"
  | "unauthorized"
  | "tool_error";

export interface CartexToolInput {
  tool: string;
  args?: Record<string, unknown>;
}

export type CartexToolOutput =
  | { ok: true; data: unknown }
  | {
      ok: false;
      error: string;
      code?: CartexToolErrorCode;
      hostId?: string;
      workspacePath?: string;
    };

export interface OrcaAgentStateEntry {
  state: "working" | "blocked" | "waiting" | "done";
  agentName?: string;
  terminalId?: string;
}

export interface OrcaCartexContext {
  workspaceId: string | null;
  workspaceName?: string;
  workspacePath?: string;
  branch?: string;
  hostId: string | null;
  isRemote: boolean;
  hubUrl?: string;
  hubConfigured: boolean;
  localCliFound: boolean;
  localServerUrl?: string;
  workspacePinned: boolean;
  agentStates: Record<string, OrcaAgentStateEntry>;
}

export interface CartexOpenFileInput {
  filePath: string;
  workspacePath?: string;
}

export interface CartexOpenFileOutput {
  ok: boolean;
  error?: string;
}

export interface CartexSendToAgentInput {
  prompt: string;
  workspacePath?: string;
  target?: "current" | "new";
  launchIfNone?: boolean;
  agent?: string;
}

export interface CartexSendToAgentOutput {
  ok: boolean;
  method?: "terminal" | "launch" | "clipboard";
  error?: string;
}

export interface CartexFocusWorkspaceInput {
  repoRoot: string;
}

export interface CartexFocusWorkspaceOutput {
  ok: boolean;
  switched: boolean;
  error?: string;
}

export interface CartexSetWorkspacePinnedInput {
  pinned: boolean;
}

export interface CartexSetWorkspacePinnedOutput {
  ok: true;
  pinned: boolean;
}

export interface CartexConfigureRemoteHubInput {
  hostId: string;
  hubUrl: string;
  token?: string;
  basicAuthUser?: string;
  basicAuthPass?: string;
  clear?: boolean;
}

export interface CartexConfigureRemoteHubOutput {
  ok: boolean;
  error?: string;
  hubUrl?: string;
}

export interface CartexTestRemoteHubInput {
  hostId: string;
  hubUrl: string;
  token?: string;
  basicAuthUser?: string;
  basicAuthPass?: string;
}

export interface CartexTestRemoteHubOutput {
  ok: boolean;
  version?: string;
  error?: string;
}

export interface CartexAgentStatusChangedEvent {
  agentStates: Record<string, OrcaAgentStateEntry>;
  workspacePath?: string;
}

export interface CartexOverlayInvalidatedEvent {
  reason: "workspace.created" | "workspace.removed" | "workspace.changed" | "agent.done";
}

export interface WorkspaceIndexEntry {
  id: string;
  name: string;
  path: string;
  branch: string | null;
  hostId: string | null;
  isRemote: boolean;
  hasCartex: boolean;
}

export interface RemoteHubEntry {
  url: string;
}

export type HubByHostMap = Record<string, RemoteHubEntry>;
