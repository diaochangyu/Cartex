// Cartex 版本自检与安全一键升级引擎（免 GitHub API 限流、代理感知、tar 全量防穿越审计、systemd --no-block 平滑重启）。
import { execFile, spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  CARTEX_GITHUB_REPO,
  CARTEX_VERSION,
  type InstallEnvironmentInfo,
  type InstallMode,
  type UpdateCheckResult,
  type UpgradeResult,
} from "@cartex/core";

const execFileAsync = promisify(execFile);

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SYSTEMD_UNIT_RE = /^[A-Za-z0-9@._-]+\.service$/;
const USER_MANAGER_UNIT_RE = /^user@\d+\.service$/;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024; // 50 MiB
const MIN_TARBALL_BYTES = 128;
const UPDATE_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12h

export interface AutoRestartCapability {
  hasFixedPort?: boolean;
  hasFixedToken?: boolean;
}

export interface DetectEnvironmentOptions {
  entryPath?: string;
  env?: NodeJS.ProcessEnv;
  cgroupText?: string | null;
  autoRestart?: AutoRestartCapability;
  checkWritable?: (dir: string) => boolean;
}

export interface CheckUpdateOptions {
  force?: boolean;
  currentVersion?: string;
  env?: NodeJS.ProcessEnv;
  cacheFile?: string;
  environment?: InstallEnvironmentInfo;
  detectOptions?: DetectEnvironmentOptions;
  /** 可注入测试桩：返回 GitHub `releases/latest` 的最新版本号（或 null）。 */
  fetchLatestVersion?: () => Promise<string | null>;
  /** 可注入测试桩：按需拉取最新版本的发布说明。 */
  fetchReleaseNotes?: (version: string) => Promise<string | undefined>;
}

export interface PerformUpgradeOptions {
  targetVersion?: string;
  tarballPath?: string;
  force?: boolean;
  allowRestart?: boolean;
  /** 可选显式 systemd 用户服务单元名（供 CLI `cartex upgrade --systemd-unit <unit>` 使用）。 */
  systemdUnitOverride?: string;
  currentVersion?: string;
  env?: NodeJS.ProcessEnv;
  environment?: InstallEnvironmentInfo;
  detectOptions?: DetectEnvironmentOptions;
  checkOptions?: CheckUpdateOptions;
  /** 可注入测试桩：下载 release tarball 到指定目标路径。 */
  downloadFile?: (url: string, destPath: string) => Promise<void>;
  /** 可注入测试桩：执行 `npm install -g`。 */
  runNpmInstall?: (prefix: string, tarballPath: string) => Promise<void>;
  /** 可注入测试桩：触发 systemd 重启。 */
  scheduleRestart?: (unit: string) => void;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function normalizeSemver(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ""}`;
}

export function isValidSemver(raw: string | undefined | null): boolean {
  return normalizeSemver(raw) !== null;
}

function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

/** 严格 semver 比较：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`无效版本号比较：${a} vs ${b}`);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const sa = pa.prerelease[i];
    const sb = pb.prerelease[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return sa > sb ? 1 : -1;
  }
  return 0;
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  // 剥离 IPv6 方括号与 FQDN 尾随点号（防止 `localhost.` / `metadata.google.internal.` 绕过）
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  // IPv4 检查（含回环、私网、链路本地、CGNAT、组播与保留地址）
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6 本地/私网/链路本地（fe80::/10 即 fe80-febf）/映射地址检查
  if (host.includes(":")) {
    if (
      host === "::1" ||
      host === "::" ||
      /^fe[89ab][0-9a-f]:/.test(host) ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:")
    ) {
      return true;
    }
  }
  return false;
}

/** 校验目标 URL 必须为公网 HTTPS 且不含凭据，防重定向 SSRF 与协议降级。 */
export function assertSafeHttpsUrl(rawUrl: string, label = "下载目标 URL"): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`${label}格式无效：${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label}必须使用 https:// 协议：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label}不允许包含认证凭据`);
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error(`${label}禁止指向本地或内网地址：${parsed.hostname}`);
  }
  return parsed;
}

/** 校验 `CARTEX_GITHUB_MIRROR` 基础 URL：仅允许公网 HTTPS，严防 SSRF 与内网元数据探测。 */
export function validateMirrorBaseUrl(raw: string): string {
  const parsed = assertSafeHttpsUrl(raw, "CARTEX_GITHUB_MIRROR");
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function buildOfficialTarballUrl(version: string, env: NodeJS.ProcessEnv = process.env): string {
  const norm = normalizeSemver(version);
  if (!norm) throw new Error(`非法目标版本号：${version}`);
  const mirrorRaw = env.CARTEX_GITHUB_MIRROR?.trim();
  const base = mirrorRaw ? validateMirrorBaseUrl(mirrorRaw) : "https://github.com";
  return `${base}/${CARTEX_GITHUB_REPO}/releases/download/v${norm}/cartex-${norm}.tgz`;
}

/** 按真实 Release 资产命名规则生成可直接执行的手动升级命令（未获知目标版本时回退 Releases 首页，绝不拼接不存在的 404 资产名）。 */
export function buildManualUpgradeCommand(
  mode: InstallMode,
  opts: { version?: string | null; npmPrefix?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const ver = opts.version ? normalizeSemver(opts.version) : null;
  const env = opts.env ?? process.env;
  const releasesHome = `https://github.com/${CARTEX_GITHUB_REPO}/releases/latest`;
  if (mode === "source-dev") return "git pull && pnpm -r build";
  if (!ver) return releasesHome;
  if (mode === "npm-global" && opts.npmPrefix) {
    return `npm install -g --prefix "${opts.npmPrefix}" ${buildOfficialTarballUrl(ver, env)}`;
  }
  const base = env.CARTEX_GITHUB_MIRROR?.trim() ? validateMirrorBaseUrl(env.CARTEX_GITHUB_MIRROR) : "https://github.com";
  if (mode === "agy-plugin") {
    return `curl -fsSL ${base}/${CARTEX_GITHUB_REPO}/releases/download/v${ver}/cartex-agy-plugin-v${ver}.tar.gz -o /tmp/cartex-agy-plugin-v${ver}.tar.gz`;
  }
  if (mode === "claude-plugin") {
    return `curl -fsSL ${base}/${CARTEX_GITHUB_REPO}/releases/download/v${ver}/cartex-claude-plugin-v${ver}.tar.gz -o /tmp/cartex-claude-plugin-v${ver}.tar.gz`;
  }
  return releasesHome;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function defaultCheckWritable(dir: string): boolean {
  let cur = dir;
  for (let i = 0; i < 4; i++) {
    if (existsSync(cur)) {
      try {
        accessSync(cur, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

/** 通过 `INVOCATION_ID` 与 `/proc/self/cgroup` 自动识别当前进程所属的 systemd `.service` 单元，严禁硬编码单元名。 */
export function detectSystemdUnit(
  env: NodeJS.ProcessEnv = process.env,
  cgroupText?: string | null,
): string | undefined {
  if (!env.INVOCATION_ID?.trim()) return undefined;
  let text = cgroupText;
  if (text === undefined) {
    if (process.platform !== "linux") return undefined;
    try {
      text = readFileSync("/proc/self/cgroup", "utf8");
    } catch {
      return undefined;
    }
  }
  if (!text) return undefined;
  for (const line of text.split(/\r?\n/)) {
    const matches = [...line.matchAll(/\/([A-Za-z0-9@._-]+\.service)(?=\/|$)/g)];
    if (matches.length === 0) continue;
    // 取路径最末端的叶子服务单元，排除外层 user@1000.service
    for (let i = matches.length - 1; i >= 0; i--) {
      const candidate = matches[i]?.[1];
      if (candidate && SYSTEMD_UNIT_RE.test(candidate) && !USER_MANAGER_UNIT_RE.test(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/** 自动体检本机 Cartex 部署形态与升级/重启能力。 */
export function detectInstallEnvironment(options: DetectEnvironmentOptions = {}): InstallEnvironmentInfo {
  const env = options.env ?? process.env;
  const entryPath = options.entryPath ?? process.argv[1] ?? "";
  const realEntryPath = entryPath ? safeRealpath(entryPath) : "";
  const normPath = realEntryPath.replace(/\\/g, "/");
  const isWritable = options.checkWritable ?? defaultCheckWritable;
  const systemdUnit = detectSystemdUnit(env, options.cgroupText);
  const canAutoRestartBase = Boolean(
    systemdUnit && options.autoRestart?.hasFixedPort && options.autoRestart?.hasFixedToken,
  );

  // 1. Antigravity 插件态
  if (/\/\.gemini\/config\/plugins\/cartex(?:\/|$)/i.test(normPath) || /\/antigravity-plugin(?:\/|$)/i.test(normPath)) {
    return {
      mode: "agy-plugin",
      entryPath,
      realEntryPath,
      writable: false,
      ...(systemdUnit ? { systemdUnit } : {}),
      canAutoUpgrade: false,
      canAutoRestart: false,
      reason: "当前以 Antigravity 插件形态运行；为避免丢失原生解析依赖，请下载最新插件包覆盖安装后刷新 MCP。",
      manualCommand: buildManualUpgradeCommand("agy-plugin", { env }),
    };
  }

  // 2. Claude Code 插件态
  if (/\/\.claude\/plugins\/.*cartex(?:\/|$)/i.test(normPath) || /\/claude-plugin(?:\/|$)/i.test(normPath)) {
    return {
      mode: "claude-plugin",
      entryPath,
      realEntryPath,
      writable: false,
      ...(systemdUnit ? { systemdUnit } : {}),
      canAutoUpgrade: false,
      canAutoRestart: false,
      reason: "当前以 Claude Code 插件形态运行，请更新插件包后重启 Claude Code。",
      manualCommand: buildManualUpgradeCommand("claude-plugin", { env }),
    };
  }

  // 3. Monorepo 本地源码开发态
  if (
    /\/packages\/(?:cli|mcp|hosts)\/(?:bin|dist|src)\//i.test(normPath) &&
    !/\/node_modules\/cartex\//i.test(normPath)
  ) {
    return {
      mode: "source-dev",
      entryPath,
      realEntryPath,
      writable: false,
      ...(systemdUnit ? { systemdUnit } : {}),
      canAutoUpgrade: false,
      canAutoRestart: false,
      reason: "当前处于本地源码开发态，禁止自覆盖开发目录；请通过 Git 拉取并重新构建。",
      manualCommand: buildManualUpgradeCommand("source-dev", { env }),
    };
  }

  // 4. npm-global 安装态（POSIX `<prefix>/lib/node_modules/cartex/...` 或 Windows `<prefix>/node_modules/cartex/...`）
  const posixMatch = /^(.*)\/lib\/node_modules\/cartex(?:\/|$)/i.exec(normPath);
  const winMatch = !posixMatch ? /^(.*)\/node_modules\/cartex(?:\/|$)/i.exec(normPath) : null;
  const prefixMatch = posixMatch ?? winMatch;
  if (prefixMatch?.[1]) {
    const npmPrefix = prefixMatch[1];
    const pkgDir = posixMatch ? join(npmPrefix, "lib", "node_modules", "cartex") : join(npmPrefix, "node_modules", "cartex");
    const writable = isWritable(pkgDir);
    const manualCommand = buildManualUpgradeCommand("npm-global", { npmPrefix, env });
    const canAutoRestart = writable && canAutoRestartBase;
    const reason = !writable
      ? `当前全局安装目录（${npmPrefix}）无写权限，请在终端使用具备权限的账号升级。`
      : systemdUnit && !canAutoRestartBase
        ? `检测到 systemd 单元 ${systemdUnit}，但未同时固定端口与 --token，升级完成后需手动重启服务。`
        : undefined;
    return {
      mode: "npm-global",
      entryPath,
      realEntryPath,
      npmPrefix,
      writable,
      ...(systemdUnit ? { systemdUnit } : {}),
      canAutoUpgrade: writable,
      canAutoRestart,
      ...(reason ? { reason } : {}),
      manualCommand,
    };
  }

  // 5. 未知安装路径
  const mode: InstallMode = "unknown";
  return {
    mode,
    entryPath,
    realEntryPath,
    writable: false,
    ...(systemdUnit ? { systemdUnit } : {}),
    canAutoUpgrade: false,
    canAutoRestart: false,
    reason: "无法识别当前 Cartex 安装形态，请从 GitHub Releases 下载最新安装包手动更新。",
    manualCommand: `https://github.com/${CARTEX_GITHUB_REPO}/releases/latest`,
  };
}

function hasProxyEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.HTTPS_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.HTTP_PROXY?.trim() ||
      env.http_proxy?.trim() ||
      env.ALL_PROXY?.trim() ||
      env.all_proxy?.trim(),
  );
}

function shouldPreferCurl(env: NodeJS.ProcessEnv): boolean {
  return hasProxyEnv(env) && env.NODE_USE_ENV_PROXY !== "1";
}

function extractTagVersionFromLocation(location: string | null | undefined): string | null {
  if (!location) return null;
  const m = /\/releases\/tag\/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[/?#]|$)/.exec(location.trim());
  return m?.[1] ? normalizeSemver(m[1]) : null;
}

/** 零 GitHub API 配额消耗：对 `releases/latest` 发送 HEAD 请求读取 302 Location 提取最新版本号（兼容 `CARTEX_GITHUB_MIRROR`）。 */
async function fetchLatestVersionViaRedirect(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  let base = "https://github.com";
  if (env.CARTEX_GITHUB_MIRROR?.trim()) {
    try {
      base = validateMirrorBaseUrl(env.CARTEX_GITHUB_MIRROR);
    } catch {
      return null;
    }
  }
  const latestUrl = `${base}/${CARTEX_GITHUB_REPO}/releases/latest`;

  if (shouldPreferCurl(env)) {
    try {
      const { stdout } = await execFileAsync(
        "curl",
        ["-sSI", "--proto", "=https", "--max-redirs", "0", "--max-time", "5", latestUrl],
        { env, timeout: 6000, maxBuffer: 64 * 1024 },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const m = /^location:\s*(.+)$/i.exec(line.trim());
        if (m?.[1]) {
          const ver = extractTagVersionFromLocation(m[1]);
          if (ver) return ver;
        }
      }
      return null;
    } catch (err) {
      // 仅当本机未安装 curl（ENOENT）时回退 fetch，避免代理网络超时后再次无代理阻塞 5s
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return null;
      }
    }
  }

  try {
    const res = await fetch(latestUrl, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { "User-Agent": `cartex/${CARTEX_VERSION}` },
    });
    const loc = res.headers.get("location");
    return extractTagVersionFromLocation(loc);
  } catch {
    return null;
  }
}

/** 仅在确认有新版时按需拉取简短 Release Notes（3s 超时，失败静默降级）。 */
async function fetchReleaseNotesOptional(
  version: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const norm = normalizeSemver(version);
  if (!norm) return undefined;
  const apiUrl = `https://api.github.com/repos/${CARTEX_GITHUB_REPO}/releases/tags/v${norm}`;
  try {
    let rawJson = "";
    if (shouldPreferCurl(env)) {
      const { stdout } = await execFileAsync(
        "curl",
        ["-fsSL", "--proto", "=https", "--max-time", "3", "-H", "Accept: application/vnd.github+json", apiUrl],
        { env, timeout: 4000, maxBuffer: 256 * 1024 },
      );
      rawJson = stdout;
    } else {
      const res = await fetch(apiUrl, {
        signal: AbortSignal.timeout(3000),
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `cartex/${CARTEX_VERSION}`,
        },
      });
      if (!res.ok) return undefined;
      rawJson = await res.text();
    }
    const parsed = JSON.parse(rawJson) as { body?: unknown };
    if (typeof parsed.body === "string" && parsed.body.trim()) {
      const trimmed = parsed.body.trim();
      return trimmed.length > 1200 ? `${trimmed.slice(0, 1200)}…` : trimmed;
    }
  } catch {
    // 忽略限流或网络异常
  }
  return undefined;
}

interface UpdateCacheRecord {
  latestVersion: string;
  releaseNotes?: string;
  checkedAt: string;
}

function defaultCacheFilePath(): string {
  return join(homedir(), ".cache", "cartex", "update-check.json");
}

function readUpdateCache(cacheFile: string): UpdateCacheRecord | null {
  if (!existsSync(cacheFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as Partial<UpdateCacheRecord>;
    if (typeof parsed.latestVersion !== "string" || typeof parsed.checkedAt !== "string") return null;
    const norm = normalizeSemver(parsed.latestVersion);
    if (!norm) return null;
    const checkedMs = Date.parse(parsed.checkedAt);
    if (Number.isNaN(checkedMs) || Date.now() - checkedMs > UPDATE_CACHE_TTL_MS) return null;
    return {
      latestVersion: norm,
      ...(typeof parsed.releaseNotes === "string" ? { releaseNotes: parsed.releaseNotes } : {}),
      checkedAt: parsed.checkedAt,
    };
  } catch {
    return null;
  }
}

function writeUpdateCache(cacheFile: string, record: UpdateCacheRecord): void {
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  } catch {
    // 缓存写入失败不影响主流程
  }
}

const inFlightChecks = new Map<string, Promise<UpdateCheckResult>>();

function enrichEnvironmentManualCommand(
  envInfo: InstallEnvironmentInfo,
  version: string | null | undefined,
  procEnv: NodeJS.ProcessEnv,
): InstallEnvironmentInfo {
  if (!version) return envInfo;
  try {
    const manualCommand = buildManualUpgradeCommand(envInfo.mode, {
      version,
      ...(envInfo.npmPrefix ? { npmPrefix: envInfo.npmPrefix } : {}),
      env: procEnv,
    });
    return { ...envInfo, manualCommand };
  } catch {
    return envInfo;
  }
}

/** 检查 Cartex 新版本（零 REST API 配额、12h 磁盘缓存、进程内单飞去重、离线静默降级）。 */
export async function checkForUpdates(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const env = options.env ?? process.env;
  const currentVersion = normalizeSemver(options.currentVersion ?? CARTEX_VERSION) ?? CARTEX_VERSION;
  const environment = options.environment ?? detectInstallEnvironment({ ...options.detectOptions, env });
  const nowIso = new Date().toISOString();

  if (env.CARTEX_NO_UPDATE_CHECK === "1" || env.CARTEX_NO_UPDATE_CHECK === "true") {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      checkedAt: nowIso,
      disabled: true,
      environment,
    };
  }

  const cacheFile = options.cacheFile ?? defaultCacheFilePath();

  if (!options.force) {
    const cached = readUpdateCache(cacheFile);
    if (cached) {
      const updateAvailable = compareSemver(cached.latestVersion, currentVersion) > 0;
      const enrichedEnv = enrichEnvironmentManualCommand(environment, cached.latestVersion, env);
      return {
        currentVersion,
        latestVersion: cached.latestVersion,
        updateAvailable,
        releaseUrl: `https://github.com/${CARTEX_GITHUB_REPO}/releases/tag/v${cached.latestVersion}`,
        ...(cached.releaseNotes ? { releaseNotes: cached.releaseNotes } : {}),
        checkedAt: cached.checkedAt,
        cached: true,
        environment: enrichedEnv,
      };
    }
  }

  const singleflightKey = `${cacheFile}:${options.force ? "force" : "normal"}`;
  const existing = inFlightChecks.get(singleflightKey);
  if (existing && !options.fetchLatestVersion) {
    return existing;
  }

  const run = (async (): Promise<UpdateCheckResult> => {
    const fetchLatest = options.fetchLatestVersion ?? (() => fetchLatestVersionViaRedirect(env));
    const latestVersion = await fetchLatest();
    if (!latestVersion) {
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        checkedAt: new Date().toISOString(),
        offline: true,
        environment,
      };
    }
    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
    let releaseNotes: string | undefined;
    if (updateAvailable) {
      const notesFetcher = options.fetchReleaseNotes ?? ((v: string) => fetchReleaseNotesOptional(v, env));
      releaseNotes = await notesFetcher(latestVersion);
    }
    const checkedAt = new Date().toISOString();
    writeUpdateCache(cacheFile, {
      latestVersion,
      ...(releaseNotes ? { releaseNotes } : {}),
      checkedAt,
    });
    const enrichedEnv = enrichEnvironmentManualCommand(environment, latestVersion, env);
    return {
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseUrl: `https://github.com/${CARTEX_GITHUB_REPO}/releases/tag/v${latestVersion}`,
      ...(releaseNotes ? { releaseNotes } : {}),
      checkedAt,
      environment: enrichedEnv,
    };
  })();

  if (!options.fetchLatestVersion) {
    inFlightChecks.set(singleflightKey, run);
    run.finally(() => {
      if (inFlightChecks.get(singleflightKey) === run) {
        inFlightChecks.delete(singleflightKey);
      }
    });
  }

  return run;
}

/** 代理感知安全下载：每跳重定向均强制公网 HTTPS + 防 SSRF 校验（上限 5 跳），杜绝协议降级与私网跳转。 */
async function downloadTarballSecure(
  url: string,
  destPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const MAX_REDIRECTS = 5;
  assertSafeHttpsUrl(url, "安装包下载地址");

  if (shouldPreferCurl(env)) {
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      assertSafeHttpsUrl(currentUrl, "重定向目标 URL");
      const { stdout: headers } = await execFileAsync(
        "curl",
        ["-sSI", "--proto", "=https", "--max-redirs", "0", "--max-time", "10", currentUrl],
        { env, timeout: 12_000, maxBuffer: 64 * 1024 },
      );
      const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})/im.exec(headers);
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      if (status >= 300 && status < 400) {
        const locMatch = /^location:\s*(.+)$/im.exec(headers);
        if (!locMatch?.[1]) throw new Error(`重定向响应缺少 Location（HTTP ${status}）`);
        if (hop === MAX_REDIRECTS) throw new Error("下载重定向次数超过上限（5 跳）");
        currentUrl = assertSafeHttpsUrl(new URL(locMatch[1].trim(), currentUrl).href, "重定向目标 URL").href;
        continue;
      }
      if (status < 200 || status >= 300) {
        throw new Error(`经代理下载安装包失败（HTTP ${status || "unknown"}）`);
      }
      break;
    }

    try {
      await execFileAsync(
        "curl",
        [
          "-fsS",
          "--proto",
          "=https",
          "--proto-redir",
          "=https",
          "--max-redirs",
          "0",
          "--max-time",
          "60",
          "--max-filesize",
          String(MAX_TARBALL_BYTES),
          "-o",
          destPath,
          currentUrl,
        ],
        { env, timeout: 65_000, maxBuffer: 1024 * 1024 },
      );
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`经代理下载安装包失败：${msg}`);
    }
  }

  let currentUrl = url;
  let finalRes: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertSafeHttpsUrl(currentUrl, "重定向目标 URL");
    const res = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
      headers: { "User-Agent": `cartex/${CARTEX_VERSION}` },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`重定向响应缺少 Location（HTTP ${res.status}）`);
      if (hop === MAX_REDIRECTS) throw new Error("下载重定向次数超过上限（5 跳）");
      currentUrl = assertSafeHttpsUrl(new URL(loc, currentUrl).href, "重定向目标 URL").href;
      continue;
    }
    if (!res.ok) {
      throw new Error(`下载安装包失败（HTTP ${res.status}）`);
    }
    finalRes = res;
    break;
  }

  if (!finalRes?.body) {
    throw new Error("下载响应体为空");
  }
  const reader = finalRes.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_TARBALL_BYTES) {
      await reader.cancel();
      throw new Error("安装包体积超过上限（50 MiB）");
    }
    chunks.push(value);
  }
  writeFileSync(destPath, Buffer.concat(chunks));
}

function verifyGzipHeader(filePath: string): void {
  const st = statSync(filePath);
  if (!st.isFile()) throw new Error("安装包不是普通文件");
  if (st.size < MIN_TARBALL_BYTES) throw new Error(`安装包体积异常过小（${st.size} B）`);
  if (st.size > MAX_TARBALL_BYTES) throw new Error(`安装包体积超过 50 MiB 上限`);

  const header = Buffer.alloc(2);
  const fd = openSync(filePath, "r");
  try {
    const bytesRead = readSync(fd, header, 0, 2, 0);
    if (bytesRead < 2 || header[0] !== 0x1f || header[1] !== 0x8b) {
      throw new Error("安装包不是有效的 gzip 归档文件（magic bytes 校验失败）");
    }
  } finally {
    closeSync(fd);
  }
}

export interface AuditedTarballInfo {
  packageName: string;
  version: string;
  entryCount: number;
}

/**
 * 深度审计 npm `.tgz` 安装包：
 * 1. 校验体积与 gzip magic bytes；
 * 2. `tar -tvzf` 校验每条记录首字符仅允许普通文件 `-` 或目录 `d`（拒绝软链/硬链/设备/FIFO）；
 * 3. `tar -tzf` 获取完整原始路径（保留空格），核验行数与 `-tvzf` 严格一致防 `\n` 注入，拒绝前导 `/`、`..` 段、`\` 与 `\0`；
 * 4. 安全解包 `package/package.json`（`--no-same-owner --no-same-permissions`）核验包名为 `cartex` 且版本号匹配。
 */
export async function auditCartexTarball(tgzPath: string, expectedVersion?: string): Promise<AuditedTarballInfo> {
  verifyGzipHeader(tgzPath);

  const [{ stdout: verboseList }, { stdout: pathList }] = await Promise.all([
    execFileAsync("tar", ["-tvzf", tgzPath], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }),
    execFileAsync("tar", ["-tzf", tgzPath], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }),
  ]);

  const tvLines = verboseList.split(/\r?\n/).filter((l) => l.length > 0);
  const tzLines = pathList.split(/\r?\n/).filter((l) => l.length > 0);
  if (tvLines.length === 0 || tzLines.length === 0) {
    throw new Error("归档包为空，拒绝安装");
  }
  if (tvLines.length !== tzLines.length) {
    throw new Error(`归档条目数不一致（疑似包含换行符注入：${tvLines.length} vs ${tzLines.length}），拒绝安装`);
  }

  for (const line of tvLines) {
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d") {
      throw new Error(`归档包含非普通文件/目录条目（类型 ${JSON.stringify(typeChar)}），拒绝安装：${line.slice(0, 120)}`);
    }
  }

  let pkgJsonEntry: string | null = null;
  for (const entryPath of tzLines) {
    if (
      entryPath.startsWith("/") ||
      entryPath.includes("\0") ||
      entryPath.includes("\\") ||
      entryPath.split("/").some((seg) => seg === "..")
    ) {
      throw new Error(`归档包含危险路径（Zip-Slip 拦截）：${entryPath}`);
    }
    const clean = entryPath.replace(/^\.\//, "");
    if (clean === "package/package.json") {
      pkgJsonEntry = entryPath;
    }
  }

  if (!pkgJsonEntry) {
    throw new Error("归档缺少 package/package.json，不是合法的 Cartex npm 安装包");
  }

  const extractDir = mkdtempSync(join(tmpdir(), "cartex-tar-audit-"));
  try {
    await execFileAsync(
      "tar",
      ["-xzf", tgzPath, "--no-same-owner", "--no-same-permissions", "-C", extractDir, pkgJsonEntry],
      { timeout: 15_000 },
    );
    const extractedPkgPath = join(extractDir, pkgJsonEntry.replace(/^\.\//, ""));
    const parsed = JSON.parse(readFileSync(extractedPkgPath, "utf8")) as { name?: unknown; version?: unknown };
    if (parsed.name !== "cartex") {
      throw new Error(`归档包名不匹配：期望 "cartex"，实际 ${JSON.stringify(parsed.name)}`);
    }
    const pkgVer = typeof parsed.version === "string" ? normalizeSemver(parsed.version) : null;
    if (!pkgVer) {
      throw new Error(`归档 package.json 版本号无效：${JSON.stringify(parsed.version)}`);
    }
    if (expectedVersion) {
      const expectedNorm = normalizeSemver(expectedVersion);
      if (expectedNorm && pkgVer !== expectedNorm) {
        throw new Error(`归档版本号（${pkgVer}）与目标版本（${expectedNorm}）不一致`);
      }
    }
    return { packageName: "cartex", version: pkgVer, entryCount: tzLines.length };
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

async function defaultRunNpmInstall(npmPrefix: string, tgzPath: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  await execFileAsync(
    npmCmd,
    ["install", "-g", "--prefix", npmPrefix, tgzPath, "--no-audit", "--no-fund", "--prefer-offline"],
    {
      env,
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
}

/** 构造防 cgroup 自杀的 `systemctl --user restart --no-block <unit>` 环境变量。 */
export function buildSystemdRestartEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (!nextEnv.XDG_RUNTIME_DIR && typeof process.getuid === "function") {
    nextEnv.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
  if (!nextEnv.DBUS_SESSION_BUS_ADDRESS && nextEnv.XDG_RUNTIME_DIR) {
    nextEnv.DBUS_SESSION_BUS_ADDRESS = `unix:path=${nextEnv.XDG_RUNTIME_DIR}/bus`;
  }
  return nextEnv;
}

function defaultScheduleSystemdRestart(unit: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!SYSTEMD_UNIT_RE.test(unit) || USER_MANAGER_UNIT_RE.test(unit)) return;
  const restartEnv = buildSystemdRestartEnv(env);
  const timer = setTimeout(() => {
    try {
      const child = spawn("systemctl", ["--user", "restart", "--no-block", unit], {
        detached: true,
        stdio: "ignore",
        env: restartEnv,
      });
      child.unref();
    } catch {
      // 静默兜底
    }
  }, 500);
  timer.unref?.();
}

/**
 * 执行 Cartex 安全升级（仅对 `npm-global` 生效；支持在线官方源与 CLI `--tarball` 离线安装包）：
 * 1. 严格校验部署形态与写权限；
 * 2. 禁止外部任意 URL 与默认降级（CLI `--force` 除外）；
 * 3. 下载至临时目录并进行完整 `tar -tvzf` 安全审计与版本核验；
 * 4. 安装到精确 `npmPrefix`（`--prefer-offline --no-audit --no-fund`）；
 * 5. 仅在同时满足 systemd 单元 + 固定端口 + 固定 Token 时延迟 500ms 触发 `--no-block` 平滑重启。
 */
export async function performSafeUpgrade(options: PerformUpgradeOptions = {}): Promise<UpgradeResult> {
  const env = options.env ?? process.env;
  const currentVersion = normalizeSemver(options.currentVersion ?? CARTEX_VERSION) ?? CARTEX_VERSION;
  const environment = enrichEnvironmentManualCommand(
    options.environment ?? detectInstallEnvironment({ ...options.detectOptions, env }),
    options.targetVersion,
    env,
  );

  if (options.systemdUnitOverride !== undefined) {
    const u = options.systemdUnitOverride.trim();
    if (!SYSTEMD_UNIT_RE.test(u) || USER_MANAGER_UNIT_RE.test(u)) {
      return {
        ok: false,
        previousVersion: currentVersion,
        willRestart: false,
        message: `无效的 systemd 服务单元名：${options.systemdUnitOverride}（示例：cartex-hub.service）`,
        error: "invalid-systemd-unit",
        environment,
      };
    }
  }

  if (environment.mode !== "npm-global" || !environment.npmPrefix) {
    return {
      ok: false,
      previousVersion: currentVersion,
      willRestart: false,
      message: environment.reason ?? "当前安装形态不支持在线一键升级，请使用手动升级命令。",
      ...(environment.manualCommand ? { manualCommand: environment.manualCommand } : {}),
      error: `unsupported-install-mode:${environment.mode}`,
      environment,
    };
  }

  if (!environment.writable) {
    return {
      ok: false,
      previousVersion: currentVersion,
      willRestart: false,
      message: environment.reason ?? `安装目录 ${environment.npmPrefix} 无写权限，请手动升级。`,
      ...(environment.manualCommand ? { manualCommand: environment.manualCommand } : {}),
      error: "permission-denied",
      environment,
    };
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "cartex-upgrade-"));
  try {
    let localTarball: string;
    let targetVersion: string;

    if (options.tarballPath) {
      const resolvedTarball = resolve(options.tarballPath);
      if (!existsSync(resolvedTarball)) {
        return {
          ok: false,
          previousVersion: currentVersion,
          willRestart: false,
          message: `指定的离线安装包不存在：${resolvedTarball}`,
          error: "tarball-not-found",
          environment,
        };
      }
      const audited = await auditCartexTarball(resolvedTarball);
      targetVersion = audited.version;
      if (!options.force && compareSemver(targetVersion, currentVersion) <= 0) {
        return {
          ok: false,
          previousVersion: currentVersion,
          targetVersion,
          willRestart: false,
          message: `安装包版本 v${targetVersion} 不高于当前版本 v${currentVersion}（如需重装/降级请在 CLI 使用 --force）。`,
          error: "downgrade-or-same-version",
          environment,
        };
      }
      localTarball = resolvedTarball;
    } else {
      let requested = options.targetVersion;
      if (requested !== undefined) {
        const norm = normalizeSemver(requested);
        if (!norm) {
          return {
            ok: false,
            previousVersion: currentVersion,
            willRestart: false,
            message: `无效的目标版本号：${requested}`,
            error: "invalid-version",
            environment,
          };
        }
        requested = norm;
      } else {
        const check = await checkForUpdates({
          ...options.checkOptions,
          force: true,
          currentVersion,
          env,
          environment,
        });
        if (!check.latestVersion) {
          return {
            ok: false,
            previousVersion: currentVersion,
            willRestart: false,
            message: check.offline
              ? "当前无法连接到 GitHub Releases，请配置 HTTPS_PROXY / CARTEX_GITHUB_MIRROR 或使用 `cartex upgrade --tarball <file>` 离线升级。"
              : "未检测到可用的新版本。",
            error: "check-failed",
            environment,
          };
        }
        requested = check.latestVersion;
      }

      if (!options.force && compareSemver(requested, currentVersion) <= 0) {
        return {
          ok: false,
          previousVersion: currentVersion,
          targetVersion: requested,
          willRestart: false,
          message: `当前已是最新版本 v${currentVersion}（目标 v${requested} 不高于当前版本）。`,
          error: "already-up-to-date",
          environment,
        };
      }

      targetVersion = requested;
      const downloadUrl = buildOfficialTarballUrl(targetVersion, env);
      localTarball = join(tmpDir, `cartex-${targetVersion}.tgz`);
      const downloader = options.downloadFile ?? ((u: string, d: string) => downloadTarballSecure(u, d, env));
      await downloader(downloadUrl, localTarball);
      await auditCartexTarball(localTarball, targetVersion);
    }

    const installer = options.runNpmInstall ?? ((prefix: string, tgz: string) => defaultRunNpmInstall(prefix, tgz, env));
    await installer(environment.npmPrefix, localTarball);

    const restartUnit = options.systemdUnitOverride?.trim()
      ? options.systemdUnitOverride.trim()
      : options.allowRestart !== false && environment.canAutoRestart
        ? environment.systemdUnit
        : undefined;
    const willRestart = Boolean(restartUnit);
    if (restartUnit) {
      const restarter = options.scheduleRestart ?? ((u: string) => defaultScheduleSystemdRestart(u, env));
      restarter(restartUnit);
    }

    const prefixLabel = basename(environment.npmPrefix) === ".local" ? "~/.local" : environment.npmPrefix;
    const message = willRestart
      ? `已升级到 v${targetVersion}（${prefixLabel}），正在自动重启 ${restartUnit}…`
      : `已升级到 v${targetVersion}（${prefixLabel}）。请手动重启正在运行的服务或重新打开终端生效。`;

    return {
      ok: true,
      previousVersion: currentVersion,
      targetVersion,
      willRestart,
      message,
      environment: enrichEnvironmentManualCommand(environment, targetVersion, env),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      previousVersion: currentVersion,
      willRestart: false,
      message: `升级失败（已保留原版本 v${currentVersion}）：${errMsg}`,
      ...(environment.manualCommand ? { manualCommand: environment.manualCommand } : {}),
      error: errMsg,
      environment,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
