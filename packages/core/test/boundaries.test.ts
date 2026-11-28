// 包边界检查（AGENTS.md）：包之间只能通过对方的 src/index.ts 引用；core 不依赖任何其他 @cartex/* 包；
// 正式包不得引用 spikes/。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGES = join(REPO, "packages");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    if (f === "node_modules" || f === "fixtures" || f === "dist") return [];
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(m?[jt]s|tsx)$/.test(f) ? [p] : [];
  });
}

const IMPORT = /(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|^import\s+["']([^"']+)["']/gm;

function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3]!);
}

describe("package boundaries", () => {
  const packages = readdirSync(PACKAGES).filter((p) => statSync(join(PACKAGES, p)).isDirectory());

  it("never imports another package's internal files", () => {
    const violations: string[] = [];
    for (const pkg of packages) {
      for (const file of walk(join(PACKAGES, pkg))) {
        for (const spec of importsOf(file)) {
          const where = relative(REPO, file);
          if (/^@cartex\/[^/]+\/.+/.test(spec)) violations.push(`${where} → ${spec}（只能引用 @cartex/<pkg>）`);
          if (spec.startsWith(".")) {
            const target = resolve(file, "..", spec);
            const rel = relative(PACKAGES, target).split(sep);
            if (rel[0] === "..") {
              if (relative(REPO, target).startsWith("spikes")) violations.push(`${where} → ${spec}（正式包不得引用 spikes/）`);
              continue;
            }
            if (rel[0] !== pkg) violations.push(`${where} → ${spec}（跨包相对引用）`);
          }
          if (spec.includes("spikes/")) violations.push(`${where} → ${spec}（正式包不得引用 spikes/）`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps core free of other @cartex/* packages", () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGES, "core/package.json"), "utf8"));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
    expect(deps.filter((d) => d.startsWith("@cartex/"))).toEqual([]);
    const imports = walk(join(PACKAGES, "core")).flatMap(importsOf);
    expect(imports.filter((s) => s.startsWith("@cartex/"))).toEqual([]);
  });

  it("only depends on @cartex packages that .cartex declares", () => {
    // 包名 @cartex/<x> 与节点 ID 相同；package.json 中的 @cartex 依赖必须在 .cartex/edges 里有对应的 depends
    const edges = new Set(readdirSync(join(REPO, ".cartex/edges")).map((f) => f.replace(/\.yaml$/, "")));
    const missing: string[] = [];
    for (const p of packages) {
      const pkg = JSON.parse(readFileSync(join(PACKAGES, p, "package.json"), "utf8"));
      for (const d of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
        if (!d.startsWith("@cartex/")) continue;
        const to = d.slice("@cartex/".length);
        if (!edges.has(`${p}--depends--${to}`)) missing.push(`${p} → ${to}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
