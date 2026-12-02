import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CARTEX_VERSION } from "@cartex/core";
import {
  CartexRuntime,
  READONLY_APP_TOOL_NAMES,
  assertSafeHttpsUrl,
  auditCartexTarball,
  buildManualUpgradeCommand,
  buildSystemdRestartEnv,
  checkForUpdates,
  compareSemver,
  detectInstallEnvironment,
  detectSystemdUnit,
  isHubNoiseDirName,
  performSafeUpgrade,
  scanHubWorkspaces,
  startWebCanvasServer,
  validateMirrorBaseUrl,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCartexTarball(dir: string, pkgName: string, version: string, extraSetup?: (stage: string) => void): string {
  const stage = join(dir, `stage-${Math.random().toString(16).slice(2)}`);
  const pkgDir = join(stage, "package");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: pkgName, version, type: "module" }, null, 2),
    "utf8",
  );
  writeFileSync(join(pkgDir, "README.md"), "# Cartex\n", "utf8");
  extraSetup?.(stage);
  const tgzPath = join(dir, `${pkgName}-${version}.tgz`);
  execFileSync("tar", ["-czf", tgzPath, "-C", stage, "package"]);
  return tgzPath;
}

function makeRawTarGz(outPath: string, entries: Array<{ name: string; content: string }>): void {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, "utf8");
    const hdr = Buffer.alloc(512, 0);
    hdr.write(entry.name, 0, Math.min(entry.name.length, 100), "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr.write("0", 156, 1, "ascii");
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  writeFileSync(outPath, gzipSync(Buffer.concat(blocks)));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P13a Hub 3 层 Worktree 发现、缓存与噪音过滤 [AC:mcp-2]", () => {
  it("准确过滤高熵 mktemp 与 URL 编码噪音目录，不误杀 .github / .backend / .vercel / .python 合法目录 [AC:mcp-2]", () => {
    expect(isHubNoiseDirName("g03-clip-review.u6QAHxvX", false)).toBe(true);
    expect(isHubNoiseDirName("p08-check.DpCqOf", false)).toBe(true);
    expect(isHubNoiseDirName("%E8%89%B2%E5%BD%A9", false)).toBe(true);
    // 已建图目录永不误杀
    expect(isHubNoiseDirName("g03-clip-review.u6QAHxvX", true)).toBe(false);
    // 合法纯小写后缀目录不得误杀
    expect(isHubNoiseDirName("foo.github", false)).toBe(false);
    expect(isHubNoiseDirName("app.backend", false)).toBe(false);
    expect(isHubNoiseDirName("site.vercel", false)).toBe(false);
    expect(isHubNoiseDirName("tool.python", false)).toBe(false);
  });

  it("支持 3 层 worktree 发现、相对 gitdir/commondir 主仓归组、Detached HEAD 与预算上限 [AC:mcp-2]", () => {
    const root = makeTempDir("cartex-hub-p13a-");
    const projectsRoot = join(root, "projects");
    const workspacesRoot = join(root, "workspaces");

    // 1. projects/planar-mosaic 主仓（含普通 .git 目录）
    const mainRepo = join(projectsRoot, "planar-mosaic");
    const mainGit = join(mainRepo, ".git");
    mkdirSync(join(mainGit, "worktrees", "feat-align"), { recursive: true });
    writeFileSync(join(mainGit, "HEAD"), "ref: refs/heads/main\n");

    // 2. workspaces/planar-mosaic/feat-align（使用相对路径 gitdir 与 commondir）
    const wtA = join(workspacesRoot, "planar-mosaic", "feat-align");
    mkdirSync(wtA, { recursive: true });
    const wtAGitDir = join(mainGit, "worktrees", "feat-align");
    writeFileSync(join(wtAGitDir, "HEAD"), "ref: refs/heads/feat/align\n");
    writeFileSync(join(wtAGitDir, "commondir"), "../..\n");
    writeFileSync(join(wtA, ".git"), `gitdir: ../../../projects/planar-mosaic/.git/worktrees/feat-align\n`);

    // 3. workspaces/planar-mosaic/detached-wt（Detached HEAD 40位哈希）
    const wtB = join(workspacesRoot, "planar-mosaic", "detached-wt");
    const wtBGitDir = join(mainGit, "worktrees", "detached-wt");
    mkdirSync(wtBGitDir, { recursive: true });
    mkdirSync(wtB, { recursive: true });
    writeFileSync(join(wtBGitDir, "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    writeFileSync(join(wtBGitDir, "commondir"), "../..\n");
    writeFileSync(join(wtB, ".git"), `gitdir: ${wtBGitDir}\n`);

    // 4. 噪音目录与合法后缀目录
    const noiseDir = join(projectsRoot, "g03-clip.u6QAHxvX");
    mkdirSync(join(noiseDir, ".git"), { recursive: true });
    const legitDir = join(projectsRoot, "site.vercel");
    mkdirSync(join(legitDir, ".git"), { recursive: true });
    writeFileSync(join(legitDir, ".git", "HEAD"), "ref: refs/heads/main\n");

    const found = scanHubWorkspaces([workspacesRoot, projectsRoot]);
    const byRoot = new Map(found.map((e) => [e.repoRoot, e]));

    expect(byRoot.has(noiseDir)).toBe(false);
    expect(byRoot.has(legitDir)).toBe(true);

    // 主仓自动归入 planar-mosaic 分组并标记 isMainRepo
    expect(byRoot.get(mainRepo)?.group).toBe("planar-mosaic");
    expect(byRoot.get(mainRepo)?.isMainRepo).toBe(true);
    expect(byRoot.get(mainRepo)?.branch).toBe("main");

    // 相对路径 worktree 与 Detached HEAD 均解析成功
    expect(byRoot.get(wtA)?.group).toBe("planar-mosaic");
    expect(byRoot.get(wtA)?.branch).toBe("feat/align");
    expect(byRoot.get(wtB)?.group).toBe("planar-mosaic");
    expect(byRoot.get(wtB)?.branch).toBe("@0123456");

    // 预算控制：maxDirsVisited = 1 限制遍历深度
    const budgeted = scanHubWorkspaces([workspacesRoot], 128, { maxDirsVisited: 1 });
    expect(budgeted.length).toBe(0);
  });

  it("CartexRuntime 支持 15s Hub 扫描缓存与显式失效刷新 [AC:mcp-2]", () => {
    const hub = makeTempDir("cartex-hub-cache-");
    const repoA = join(hub, "alpha");
    mkdirSync(join(repoA, ".git"), { recursive: true });
    writeFileSync(join(repoA, ".git", "HEAD"), "ref: refs/heads/main\n");

    const runtime = new CartexRuntime(join(repoA, ".cartex"), repoA);
    runtime.setHubRoots([hub]);
    expect(runtime.listAvailableWorkspaces().map((w) => w.name)).toEqual(["alpha"]);

    // 15s TTL 内新增仓库命中缓存
    const repoB = join(hub, "beta");
    mkdirSync(join(repoB, ".git"), { recursive: true });
    writeFileSync(join(repoB, ".git", "HEAD"), "ref: refs/heads/dev\n");
    expect(runtime.listAvailableWorkspaces().map((w) => w.name)).toEqual(["alpha"]);

    // 显式失效刷新后立刻可见
    runtime.invalidateWorkspaceCache();
    expect(runtime.listAvailableWorkspaces().map((w) => w.name).sort()).toEqual(["alpha", "beta"]);
    expect(runtime.buildCanvasState().cartexVersion).toBe(CARTEX_VERSION);

    // 禁止 switchWorkspace 切入 Hub 下的任意非仓库深层子目录（如 node_modules/foo）
    const deepNonRepo = join(repoA, "node_modules", "foo");
    mkdirSync(deepNonRepo, { recursive: true });
    expect(() => runtime.switchWorkspace(deepNonRepo)).toThrow(/不在允许的 Hub 工作区范围内/);
  });
});

describe("P13a 环境体检、安全护栏与升级引擎 [AC:mcp-2]", () => {
  it("准确识别 4 种部署形态与 systemd 叶子单元 + 三条件自动重启门禁 [AC:mcp-2]", () => {
    const cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/cartex-hub.service\n";
    expect(detectSystemdUnit({ INVOCATION_ID: "abc123" }, cgroup)).toBe("cartex-hub.service");
    expect(detectSystemdUnit({}, cgroup)).toBeUndefined();

    const npmEnv = detectInstallEnvironment({
      entryPath: "/home/orcaadmin/.local/lib/node_modules/cartex/bin/cartex.mjs",
      env: { INVOCATION_ID: "abc123" },
      cgroupText: cgroup,
      checkWritable: () => true,
      autoRestart: { hasFixedPort: true, hasFixedToken: true },
    });
    expect(npmEnv.mode).toBe("npm-global");
    expect(npmEnv.npmPrefix).toBe("/home/orcaadmin/.local");
    expect(npmEnv.systemdUnit).toBe("cartex-hub.service");
    expect(npmEnv.canAutoUpgrade).toBe(true);
    expect(npmEnv.canAutoRestart).toBe(true);

    // 缺少固定 Token 时禁用自动重启（防重启后永久 403）
    const randomTokenEnv = detectInstallEnvironment({
      entryPath: "/home/orcaadmin/.local/lib/node_modules/cartex/bin/cartex.mjs",
      env: { INVOCATION_ID: "abc123" },
      cgroupText: cgroup,
      checkWritable: () => true,
      autoRestart: { hasFixedPort: true, hasFixedToken: false },
    });
    expect(randomTokenEnv.canAutoUpgrade).toBe(true);
    expect(randomTokenEnv.canAutoRestart).toBe(false);

    const agyEnv = detectInstallEnvironment({
      entryPath: "/Users/me/.gemini/config/plugins/cartex/bin/server.mjs",
    });
    expect(agyEnv.mode).toBe("agy-plugin");
    expect(agyEnv.canAutoUpgrade).toBe(false);

    const claudeEnv = detectInstallEnvironment({
      entryPath: "/Users/me/.claude/plugins/cartex/bin/server.mjs",
    });
    expect(claudeEnv.mode).toBe("claude-plugin");
    expect(claudeEnv.canAutoUpgrade).toBe(false);

    const srcEnv = detectInstallEnvironment({
      entryPath: "/Users/me/Cartex/packages/cli/bin/cartex.mjs",
    });
    expect(srcEnv.mode).toBe("source-dev");
    expect(srcEnv.canAutoUpgrade).toBe(false);

    const restartEnv = buildSystemdRestartEnv({ PATH: "/usr/bin" });
    if (typeof process.getuid === "function") {
      expect(restartEnv.XDG_RUNTIME_DIR).toBe(`/run/user/${process.getuid()}`);
      expect(restartEnv.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=/run/user/${process.getuid()}/bus`);
    }
  });

  it("semver 比较与 Mirror 防 SSRF 校验严格生效 [AC:mcp-2]", () => {
    expect(compareSemver("0.1.6", "0.1.5")).toBe(1);
    expect(compareSemver("0.1.5", "0.1.5")).toBe(0);
    expect(compareSemver("0.1.5-rc.1", "0.1.5")).toBe(-1);
    expect(compareSemver("0.1.5-rc.2", "0.1.5-rc.1")).toBe(1);

    expect(validateMirrorBaseUrl("https://mirror.example.com/gh/")).toBe("https://mirror.example.com/gh");
    expect(() => validateMirrorBaseUrl("http://mirror.example.com")).toThrow(/https/);
    expect(() => validateMirrorBaseUrl("https://127.0.0.1/gh")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://169.254.169.254/latest")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://10.0.0.5/gh")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://localhost/gh")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://localhost./gh")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://metadata.google.internal./latest")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://[::1]/gh")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://[fe90::1]/gh")).toThrow(/本地或内网/);
    expect(() => validateMirrorBaseUrl("https://224.0.0.1/gh")).toThrow(/本地或内网/);
    expect(() => assertSafeHttpsUrl("http://github.com/a/b")).toThrow(/https/);

    // 手动升级命令严格对应真实版本号资产名，未获知版本时回退 Releases 首页（绝不拼接 404 链接）
    expect(buildManualUpgradeCommand("agy-plugin")).toBe("https://github.com/diaochangyu/Cartex/releases/latest");
    expect(buildManualUpgradeCommand("agy-plugin", { version: "0.1.6" })).toContain("cartex-agy-plugin-v0.1.6.tar.gz");
    expect(buildManualUpgradeCommand("npm-global", { npmPrefix: "/home/u/.local", version: "0.1.6" })).toContain(
      "cartex-0.1.6.tgz",
    );
  });

  it("tarball 审计拦截带空格 Zip-Slip 穿越、符号链接条目、错误包名与版本不匹配，放行合法包 [AC:mcp-2]", async () => {
    const work = makeTempDir("cartex-tar-audit-test-");
    const validTgz = makeCartexTarball(work, "cartex", "0.1.6");
    const info = await auditCartexTarball(validTgz, "0.1.6");
    expect(info.packageName).toBe("cartex");
    expect(info.version).toBe("0.1.6");

    await expect(auditCartexTarball(validTgz, "0.1.7")).rejects.toThrow(/不一致/);

    const wrongPkg = makeCartexTarball(work, "evil-pkg", "0.1.6");
    await expect(auditCartexTarball(wrongPkg)).rejects.toThrow(/包名不匹配/);

    const symlinkTgz = makeCartexTarball(work, "cartex", "0.1.6", (stage) => {
      symlinkSync("/etc/passwd", join(stage, "package", "leak.txt"));
    });
    await expect(auditCartexTarball(symlinkTgz)).rejects.toThrow(/非普通文件/);

    // 带空格的 Zip-Slip 穿越路径（防御 tar -tvzf 仅取末段 token 的绕过）
    const spaceZipSlip = join(work, "space-slip.tgz");
    makeRawTarGz(spaceZipSlip, [
      { name: "package/package.json", content: JSON.stringify({ name: "cartex", version: "0.1.6" }) },
      { name: "../../etc/cron.d/evil file", content: "pwned\n" },
    ]);
    await expect(auditCartexTarball(spaceZipSlip, "0.1.6")).rejects.toThrow(/Zip-Slip/);
  });

  it("checkForUpdates 支持禁用、离线降级与 12h 缓存命中 [AC:mcp-2]", async () => {
    const cacheDir = makeTempDir("cartex-upd-cache-");
    const cacheFile = join(cacheDir, "update-check.json");

    const disabled = await checkForUpdates({
      env: { CARTEX_NO_UPDATE_CHECK: "1" },
      cacheFile,
    });
    expect(disabled.disabled).toBe(true);
    expect(disabled.updateAvailable).toBe(false);

    const offline = await checkForUpdates({
      env: {},
      cacheFile,
      currentVersion: "0.1.5",
      fetchLatestVersion: async () => null,
    });
    expect(offline.offline).toBe(true);

    const live = await checkForUpdates({
      env: {},
      cacheFile,
      currentVersion: "0.1.5",
      fetchLatestVersion: async () => "0.1.6",
      fetchReleaseNotes: async () => "Bug fixes",
    });
    expect(live.updateAvailable).toBe(true);
    expect(live.latestVersion).toBe("0.1.6");
    expect(live.releaseNotes).toBe("Bug fixes");
    expect(live.cached).toBeUndefined();

    // 第二次不传 force 直接命中磁盘缓存
    const fetcher = vi.fn(async () => "0.9.9");
    const cached = await checkForUpdates({
      env: {},
      cacheFile,
      currentVersion: "0.1.5",
      fetchLatestVersion: fetcher,
    });
    expect(cached.cached).toBe(true);
    expect(cached.latestVersion).toBe("0.1.6");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("performSafeUpgrade 拒绝降级与非 npm-global 形态，合法 npm-global 升级后按三条件触发平滑重启 [AC:mcp-2]", async () => {
    const work = makeTempDir("cartex-upgrade-run-");
    const validTgz = makeCartexTarball(work, "cartex", "0.1.6");

    const cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/cartex-hub.service\n";
    const npmEnv = detectInstallEnvironment({
      entryPath: "/home/orcaadmin/.local/lib/node_modules/cartex/bin/cartex.mjs",
      env: { INVOCATION_ID: "abc" },
      cgroupText: cgroup,
      checkWritable: () => true,
      autoRestart: { hasFixedPort: true, hasFixedToken: true },
    });

    // 默认禁止降级/同版本
    const sameRes = await performSafeUpgrade({
      currentVersion: "0.1.6",
      tarballPath: validTgz,
      environment: npmEnv,
    });
    expect(sameRes.ok).toBe(false);
    expect(sameRes.error).toBe("downgrade-or-same-version");

    // 正常升级 + 触发 systemd 重启
    const installed: Array<{ prefix: string; tgz: string }> = [];
    const restarted: string[] = [];
    const okRes = await performSafeUpgrade({
      currentVersion: "0.1.5",
      targetVersion: "0.1.6",
      environment: npmEnv,
      downloadFile: async (_url, dest) => {
        execFileSync("cp", [validTgz, dest]);
      },
      runNpmInstall: async (prefix, tgz) => {
        installed.push({ prefix, tgz });
      },
      scheduleRestart: (unit) => {
        restarted.push(unit);
      },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.willRestart).toBe(true);
    expect(okRes.targetVersion).toBe("0.1.6");
    expect(installed).toHaveLength(1);
    expect(installed[0]?.prefix).toBe("/home/orcaadmin/.local");
    expect(restarted).toEqual(["cartex-hub.service"]);

    // 非 npm-global（agy-plugin）拒绝在线一键升级并返回清晰指引
    const agyRes = await performSafeUpgrade({
      currentVersion: "0.1.5",
      targetVersion: "0.1.6",
      environment: detectInstallEnvironment({
        entryPath: "/Users/me/.gemini/config/plugins/cartex/bin/server.mjs",
      }),
    });
    expect(agyRes.ok).toBe(false);
    expect(agyRes.manualCommand).toBeTruthy();
  });

  it("Web 画布只读 Token 允许 check_update 但严格拒绝 cartex_app_upgrade（HTTP 403）[AC:mcp-2]", async () => {
    expect(READONLY_APP_TOOL_NAMES.has("cartex_app_check_update")).toBe(true);
    expect(READONLY_APP_TOOL_NAMES.has("cartex_app_upgrade")).toBe(false);

    const repo = makeTempDir("cartex-web-upg-auth-");
    const runtime = new CartexRuntime(join(repo, ".cartex"), repo);
    const server = await startWebCanvasServer(runtime, { port: 0 });
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      const resUpgrade = await fetch(`${origin}/api/app/cartex_app_upgrade`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "X-Cartex-Token": server.readToken,
        },
        body: JSON.stringify({}),
      });
      expect(resUpgrade.status).toBe(403);

      // 只读 Token 也禁止强制击穿 15s Hub 扫描缓存
      const resRefreshWs = await fetch(`${origin}/api/app/cartex_app_get_state`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "X-Cartex-Token": server.readToken,
        },
        body: JSON.stringify({ refreshWorkspaces: true }),
      });
      expect(resRefreshWs.status).toBe(403);

      const prevEnv = process.env.CARTEX_NO_UPDATE_CHECK;
      process.env.CARTEX_NO_UPDATE_CHECK = "1";
      try {
        const resCheck = await fetch(`${origin}/api/app/cartex_app_check_update`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            "X-Cartex-Token": server.readToken,
          },
          body: JSON.stringify({}),
        });
        expect(resCheck.status).toBe(200);
        const body = (await resCheck.json()) as { structuredContent?: { currentVersion?: string; disabled?: boolean } };
        expect(body.structuredContent?.currentVersion).toBe(CARTEX_VERSION);
        expect(body.structuredContent?.disabled).toBe(true);
      } finally {
        if (prevEnv === undefined) delete process.env.CARTEX_NO_UPDATE_CHECK;
        else process.env.CARTEX_NO_UPDATE_CHECK = prevEnv;
      }
    } finally {
      await server.close();
    }
  });
});
