// Spike: elk-nested-layout
// 测试无 Worker 同步版 elkjs 在 14（Cartex 自举）、50、200 节点多层嵌套图及折叠汇总边上的性能与可读性。
import { performance } from "node:perf_hooks";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ELK from "elkjs/lib/elk.bundled.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const elk = new ELK();

const ELK_OPTIONS = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.hierarchyHandling": "INCLUDE_CHILDREN",
  "elk.layered.spacing.nodeNodeBetweenLayers": "64",
  "elk.spacing.nodeNode": "32",
  "elk.padding": "[top=40,left=20,bottom=20,right=20]",
  "elk.edgeRouting": "ORTHOGONAL",
};

function buildCartexSelfGraph() {
  const nodesDir = join(REPO_ROOT, ".cartex", "nodes");
  const edgesDir = join(REPO_ROOT, ".cartex", "edges");
  const nodeIds = readdirSync(nodesDir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => basename(f, ".yaml"))
    .sort();
  const children = nodeIds.map((id) => ({ id, width: 200, height: 76 }));
  const edges = readdirSync(edgesDir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => basename(f, ".yaml"))
    .map((id) => {
      const [from, , to] = id.split("--");
      return { id, sources: [from], targets: [to] };
    });
  return { id: "root", layoutOptions: ELK_OPTIONS, children, edges };
}

function buildSyntheticNestedGraph(targetNodes, collapseHalf = false) {
  const groups = Math.max(4, Math.floor(targetNodes / 10));
  const perGroup = Math.floor((targetNodes - groups) / groups);
  const children = [];
  const leafIds = [];
  const groupOf = new Map();

  for (let g = 0; g < groups; g++) {
    const gid = `grp-${g}`;
    const sub = [];
    for (let i = 0; i < perGroup; i++) {
      const id = `n-${g}-${i}`;
      leafIds.push(id);
      groupOf.set(id, gid);
      sub.push({ id, width: 190, height: 70 });
    }
    if (collapseHalf && g % 2 === 1) {
      // 折叠容器表现为单个汇总节点
      children.push({ id: gid, width: 220, height: 84 });
    } else {
      children.push({
        id: gid,
        layoutOptions: { "elk.padding": "[top=36,left=16,bottom=16,right=16]" },
        children: sub,
      });
    }
  }

  const edges = [];
  const seenAgg = new Set();
  for (let idx = 0; idx < leafIds.length; idx++) {
    const src = leafIds[idx];
    const dst1 = leafIds[(idx + 1) % leafIds.length];
    const dst2 = leafIds[(idx + perGroup + 2) % leafIds.length];
    for (const dst of [dst1, dst2]) {
      const sGrp = groupOf.get(src);
      const dGrp = groupOf.get(dst);
      const sCollapsed = collapseHalf && Number(sGrp.split("-")[1]) % 2 === 1;
      const dCollapsed = collapseHalf && Number(dGrp.split("-")[1]) % 2 === 1;
      const from = sCollapsed ? sGrp : src;
      const to = dCollapsed ? dGrp : dst;
      if (from === to) continue;
      const key = `${from}->${to}`;
      if (seenAgg.has(key)) continue;
      seenAgg.add(key);
      edges.push({ id: `e-${edges.length}`, sources: [from], targets: [to] });
    }
  }
  return { id: "root", layoutOptions: ELK_OPTIONS, children, edges };
}

function checkOverlaps(node) {
  let overlaps = 0;
  const kids = node.children ?? [];
  for (let i = 0; i < kids.length; i++) {
    const a = kids[i];
    for (let j = i + 1; j < kids.length; j++) {
      const b = kids[j];
      if (
        a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y
      ) {
        overlaps++;
      }
    }
    overlaps += checkOverlaps(a);
  }
  return overlaps;
}

const cases = [
  { name: "cartex-self (14 nodes)", graph: buildCartexSelfGraph() },
  { name: "nested-50 (expanded)", graph: buildSyntheticNestedGraph(50, false) },
  { name: "nested-200 (expanded)", graph: buildSyntheticNestedGraph(200, false) },
  { name: "nested-200 (half-collapsed + aggregated edges)", graph: buildSyntheticNestedGraph(200, true) },
];

const results = [];
for (const c of cases) {
  const t0 = performance.now();
  const laid = await elk.layout(c.graph);
  const ms = Math.round(performance.now() - t0);
  const overlaps = checkOverlaps(laid);
  results.push({
    name: c.name,
    edges: c.graph.edges.length,
    ms,
    width: Math.round(laid.width ?? 0),
    height: Math.round(laid.height ?? 0),
    overlaps,
  });
}

const elkBundlePath = fileURLToPath(import.meta.resolve("elkjs/lib/elk.bundled.js"));
const elkBundleKiB = Math.round(statSync(elkBundlePath).size / 1024);

console.log(JSON.stringify({ elkBundleKiB, results }, null, 2));
