// applyInferRefinement 与 inferRepo：校验精化方案、通过 probes.scan 确定性生成全部边、处理冲突规则并原子写入 .cartex/。
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import picomatch from "picomatch";
import {
  CartexError,
  IntentStore,
  SCHEMA_VERSION,
  describeRule,
  edgeId,
  markdownHasAnchor,
  ruleViolations,
  slugifyHeading,
  validate,
  validateDir,
  type CartexEdge,
  type CartexNode,
  type DemotedRule,
  type DependsEdge,
  type DocLink,
  type DroppedDocLink,
  type ExternalNode,
  type FileGraph,
  type InferRefinement,
  type InferResult,
  type InferTask,
  type IntentGraph,
  type LlmCompleter,
  type ModuleNode,
  type NodeId,
  type Note,
  type Rule,
  type System,
} from "@cartex/core";
import { claimFiles, isTestFile, scan, scanFileGraph } from "@cartex/probes";
import { InferRefinementSchema, buildHeuristicRefinement } from "./refinement.ts";
import { prepareInferTask } from "./skeleton.ts";

function sanitizeDocLinks(
  repoRoot: string,
  owner: string,
  links: readonly DocLink[] | undefined,
  dropped: DroppedDocLink[],
): DocLink[] {
  if (!links?.length) return [];
  const valid: DocLink[] = [];
  for (const d of links) {
    const clean = normalize(d.path).replace(/\\/g, "/");
    if (d.path.startsWith("/") || clean.startsWith("../") || clean === "..") {
      dropped.push({ owner, path: d.path, ...(d.anchor ? { anchor: d.anchor } : {}), reason: "非仓库内相对路径" });
      continue;
    }
    const full = join(repoRoot, clean);
    let isValidFile = false;
    try {
      isValidFile = statSync(full).isFile();
    } catch {
      isValidFile = false;
    }
    if (!isValidFile) {
      dropped.push({ owner, path: clean, ...(d.anchor ? { anchor: d.anchor } : {}), reason: "文件不存在" });
      continue;
    }
    if (d.anchor !== undefined && /\.(?:md|mdx)$/i.test(clean)) {
      let md: string;
      try {
        md = readFileSync(full, "utf8");
      } catch {
        dropped.push({ owner, path: clean, anchor: d.anchor, reason: "文件无法读取" });
        continue;
      }
      const rawAnchor = d.anchor.startsWith("#") ? d.anchor.slice(1) : d.anchor;
      const slug = slugifyHeading(rawAnchor);
      if (markdownHasAnchor(md, rawAnchor)) {
        valid.push({ path: clean, anchor: slug || rawAnchor, ...(d.summary ? { summary: d.summary } : {}) });
      } else {
        dropped.push({ owner, path: clean, anchor: d.anchor, reason: "Markdown 标题锚点不存在" });
      }
      continue;
    }
    valid.push({ path: clean, ...(d.anchor ? { anchor: d.anchor } : {}), ...(d.summary ? { summary: d.summary } : {}) });
  }
  return valid;
}

/** 计算节点在父子层级中的深度（顶层节点为 1，子节点为 2，以此类推）。 */
function computeDepth(id: NodeId, parentOf: Map<NodeId, NodeId | undefined>): number {
  let depth = 1;
  let cur = parentOf.get(id);
  const seen = new Set<NodeId>([id]);
  while (cur) {
    if (seen.has(cur)) break;
    seen.add(cur);
    depth++;
    cur = parentOf.get(cur);
  }
  return depth;
}

/** 仅替换意图图本体（system.yaml、nodes/、edges/、notes/），完整保留 .runtime/、contracts/、milestones/ 等。 */
function replaceIntentEntities(stageDir: string, outDir: string): void {
  mkdirSync(outDir, { recursive: true });
  const targets = ["system.yaml", "nodes", "edges", "notes"] as const;
  for (const name of targets) {
    const dest = join(outDir, name);
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    const src = join(stageDir, name);
    if (existsSync(src)) cpSync(src, dest, { recursive: true });
  }
}

export interface ApplyInferOptions {
  /** 输出的 `.cartex/` 目录（默认 `<repoRoot>/.cartex`）。 */
  outDir?: string;
  mode?: "heuristic" | "refined";
  fileGraph?: FileGraph;
  task?: InferTask;
}

/**
 * 将精化方案应用到仓库：校验纯容器层级 DAG、模块领地不重叠、过滤失真文档链接、用 probes.scan 确定性推导全部依赖边，
 * 将与现有代码冲突的候选规则降级为 open 批注，先在临时目录校验通过后再原子替换写入 `.cartex/`。
 */
export function applyInferRefinement(repoRoot: string, rawRefinement: unknown, options: ApplyInferOptions = {}): InferResult {
  const root = resolve(repoRoot);
  const outDir = resolve(options.outDir ?? join(root, ".cartex"));
  if (outDir === root) {
    throw new CartexError("unsafe-outdir", `输出目录 outDir 不能与仓库根目录相同：${outDir}`);
  }

  const parsed = InferRefinementSchema.safeParse(rawRefinement);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new CartexError("invalid-refinement", `精化方案不符合 InferRefinement 结构：${detail}`);
  }
  const refinement = parsed.data;
  const fg = options.fileGraph ?? scanFileGraph(root);
  const task = options.task ?? prepareInferTask(root, fg);
  const unitsById = new Map(task.units.map((u) => [u.unitId, u]));

  // 检查节点 ID 唯一性
  const seenIds = new Set<string>();
  for (const item of [...refinement.modules, ...(refinement.externals ?? [])]) {
    if (seenIds.has(item.id)) throw new CartexError("duplicate-id", `精化方案中节点 ID ${item.id} 重复`);
    seenIds.add(item.id);
  }

  // 校验 parent 存在性、无环 DAG，并识别纯容器父模块集合
  const rawModuleById = new Map(refinement.modules.map((m) => [m.id, m]));
  const parentIds = new Set<NodeId>();
  const parentOf = new Map<NodeId, NodeId | undefined>();
  for (const m of refinement.modules) {
    parentOf.set(m.id, m.parent);
    if (m.parent !== undefined) {
      if (!rawModuleById.has(m.parent)) {
        throw new CartexError("invalid-parent", `模块 ${m.id} 的父模块 ${m.parent} 不存在或不是模块`);
      }
      parentIds.add(m.parent);
    }
  }
  for (const m of refinement.modules) {
    const visiting = new Set<NodeId>([m.id]);
    let cur = m.parent;
    while (cur !== undefined) {
      if (visiting.has(cur)) {
        throw new CartexError("parent-cycle", `模块 ${m.id} 的 parent 链存在循环引用（经过 ${cur}）`);
      }
      visiting.add(cur);
      cur = rawModuleById.get(cur)?.parent;
    }
  }

  // 预计算每个模块的显式有效 axes，并沿祖先链继承缺省 axes
  const declaredAxes = new Map<NodeId, Record<string, string>>();
  for (const m of refinement.modules) {
    const axes: Record<string, string> = {};
    for (const [axis, val] of Object.entries(m.axes ?? {})) {
      if (refinement.system.axes?.[axis]?.values.includes(val)) axes[axis] = val;
    }
    declaredAxes.set(m.id, axes);
  }
  const resolveInheritedAxes = (id: NodeId): Record<string, string> => {
    const merged: Record<string, string> = {};
    const chain: NodeId[] = [];
    let cur: NodeId | undefined = id;
    while (cur !== undefined) {
      chain.push(cur);
      cur = parentOf.get(cur);
    }
    // 从最顶层祖先向当前节点覆盖，最近祖先优先、自身声明最高优先
    for (let i = chain.length - 1; i >= 0; i--) {
      Object.assign(merged, declaredAxes.get(chain[i]!) ?? {});
    }
    return merged;
  };

  const droppedDocLinks: DroppedDocLink[] = [];
  const systemDocs = sanitizeDocLinks(root, "system", refinement.system.docs, droppedDocLinks);

  // 组装模块节点：严格区分纯容器父模块与叶子模块
  const nodes = new Map<string, CartexNode>();
  let leafCount = 0;
  for (const m of refinement.modules) {
    const isContainer = parentIds.has(m.id);
    const unitIds = m.unitIds ?? [];

    if (isContainer) {
      if (unitIds.length > 0 || (m.subDirs?.length ?? 0) > 0 || (m.shallowDirs?.length ?? 0) > 0) {
        throw new CartexError(
          "container-has-paths",
          `父容器模块 ${m.id} 含有子模块，必须是纯容器（unitIds 须为空，且不得设置 subDirs / shallowDirs）`,
        );
      }
      const mod: ModuleNode = {
        id: m.id,
        kind: "module",
        name: m.name,
        summary: m.summary,
        ...(m.parent ? { parent: m.parent } : {}),
        maturity: "draft",
        origin: "inferred",
        reviewed: false,
        axes: resolveInheritedAxes(m.id),
        paths: [],
        public: [],
        docs: sanitizeDocLinks(root, m.id, m.docs, droppedDocLinks),
        interfaces: [],
        criteria: [],
      };
      nodes.set(mod.id, mod);
      continue;
    }

    // 叶子模块：若仓库存在候选代码单元，则必须认领至少一个；
    // 若仓库为纯文档/设计先行（units.length === 0），允许创建设计期 draft 概念模块（paths: []）。
    if (unitIds.length === 0) {
      if (unitsById.size > 0) {
        throw new CartexError("empty-leaf", `叶子模块 ${m.id} 没有子模块，必须通过 unitIds 认领至少一个候选单元`);
      }
      leafCount++;
      const interfaces = (m.interfaces?.length ? m.interfaces : [{ id: "public-api", summary: `${m.name} 规划接口` }]).map((i) => ({
        id: i.id,
        level: "L0" as const,
        summary: i.summary,
      }));
      const mod: ModuleNode = {
        id: m.id,
        kind: "module",
        name: m.name,
        summary: m.summary,
        ...(m.parent ? { parent: m.parent } : {}),
        maturity: "draft",
        origin: "inferred",
        reviewed: false,
        axes: resolveInheritedAxes(m.id),
        paths: [],
        public: [],
        docs: sanitizeDocLinks(root, m.id, m.docs, droppedDocLinks),
        interfaces,
        criteria: [],
      };
      nodes.set(mod.id, mod);
      continue;
    }
    leafCount++;

    const chosenUnits = unitIds.map((uid) => {
      const u = unitsById.get(uid);
      if (!u) throw new CartexError("unknown-unit", `模块 ${m.id} 引用了不存在的候选单元 ${uid}`);
      return u;
    });

    const hasSubDirs = Boolean(m.subDirs?.length);
    const hasShallowDirs = Boolean(m.shallowDirs?.length);
    let paths: string[];

    if (hasSubDirs || hasShallowDirs) {
      const derived: string[] = [];
      for (const sd of m.subDirs ?? []) {
        const cleanSd = normalize(sd).replace(/\\/g, "/").replace(/\/+$/, "");
        const insideUnit = chosenUnits.some((u) => {
          const matcher = picomatch(u.paths, { dot: true });
          return fg.sourceFiles.some((f) => f.startsWith(`${cleanSd}/`) && matcher(f));
        });
        if (!insideUnit) {
          throw new CartexError("invalid-subdir", `模块 ${m.id} 的拆分目录 ${sd} 不在所选单元 ${unitIds.join(",")} 的源码范围内`);
        }
        derived.push(`${cleanSd}/**`);
      }
      for (const sh of m.shallowDirs ?? []) {
        const cleanSh = normalize(sh).replace(/\\/g, "/").replace(/\/+$/, "");
        const insideUnit = chosenUnits.some((u) => {
          const matcher = picomatch(u.paths, { dot: true });
          return fg.sourceFiles.some((f) => {
            const d = dirname(f);
            return (cleanSh === "." ? d === "." : d === cleanSh) && matcher(f);
          });
        });
        if (!insideUnit) {
          throw new CartexError("invalid-subdir", `模块 ${m.id} 的非递归目录 ${sh} 在所选单元 ${unitIds.join(",")} 中没有直接源码文件`);
        }
        derived.push(cleanSh === "." ? "*.*" : `${cleanSh}/*.*`);
      }
      paths = [...new Set(derived)];
    } else {
      paths = [...new Set(chosenUnits.flatMap((u) => u.paths))];
    }

    const matcher = picomatch(paths, { dot: true });
    const matchedFiles = fg.sourceFiles.filter((f) => matcher(f));
    if (!matchedFiles.length) {
      throw new CartexError("empty-paths", `模块 ${m.id} 的 paths（${paths.join(", ")}）没有匹配任何源码文件`);
    }

    const matchedSet = new Set(matchedFiles);
    const nonTestMatched = matchedFiles.filter((f) => !isTestFile(f));
    const nonTestSet = new Set(nonTestMatched);

    // 1. 若显式提供 m.public，支持精确路径与 glob（校验命中模块内非测试文件且不越界匹配模块外源码）
    const explicitPub: string[] = [];
    for (const pat of m.public ?? []) {
      const cleanPat = normalize(pat).replace(/\\/g, "/");
      if (!cleanPat || cleanPat.startsWith("../")) continue;
      if (nonTestMatched.length > 0 && isTestFile(cleanPat)) continue;
      const pm = picomatch(cleanPat, { dot: true });
      const hitsInside = (nonTestMatched.length > 0 ? nonTestMatched : matchedFiles).some((f) => pm(f));
      const leaksOutside = fg.sourceFiles.some((f) => !matchedSet.has(f) && pm(f));
      if (hitsInside && !leaksOutside) explicitPub.push(cleanPat);
    }

    // 2. 推导默认 public：多语言公开入口（Go 正向浅层 *.go 跳过 internal、Python __init__.py、Rust src/lib.rs|main.rs、TS/JS index.*）
    let pub = explicitPub;
    if (!pub.length) {
      // Go 模块：按包级正向浅层边界推导（跳过含 internal 的包目录；严禁在 picomatch 数组中使用 "!..."）
      if (nonTestMatched.length > 0 && nonTestMatched.every((f) => f.endsWith(".go"))) {
        const goDirs = [...new Set(nonTestMatched.map((f) => dirname(f)))]
          .filter((d) => !d.split("/").includes("internal"))
          .sort();
        if (goDirs.length > 0) {
          pub = goDirs.map((d) => (d === "." ? "*.go" : `${d}/*.go`));
        }
      }
    }
    if (!pub.length) {
      const INDEX_NAMES = [
        "index.ts",
        "index.tsx",
        "index.mts",
        "index.cts",
        "index.js",
        "index.jsx",
        "index.mjs",
        "index.cjs",
        "__init__.py",
        "src/lib.rs",
        "src/main.rs",
        "lib.rs",
        "main.rs",
      ];
      const dirIndexEntries: string[] = [];
      for (const d of [...(m.subDirs ?? []), ...(m.shallowDirs ?? [])]) {
        const cleanD = normalize(d).replace(/\\/g, "/").replace(/\/+$/, "");
        const prefix = cleanD === "." ? "" : `${cleanD}/`;
        for (const idx of INDEX_NAMES) {
          const cand = `${prefix}${idx}`;
          if (nonTestSet.has(cand)) {
            dirIndexEntries.push(cand);
            break;
          }
        }
      }
      const unitEntries = chosenUnits.flatMap((u) => u.publicEntries).filter((p) => nonTestSet.has(p));

      // 统计被模块外非测试源码直接引用的本模块非测试文件
      const externallyImported = new Set<string>();
      for (const e of fg.fileEdges) {
        if (!isTestFile(e.from) && !matchedSet.has(e.from) && nonTestSet.has(e.to)) {
          externallyImported.add(e.to);
        }
      }

      const barrelEntries = [...new Set([...dirIndexEntries, ...unitEntries])];
      if (barrelEntries.length > 0 && externallyImported.size <= barrelEntries.length) {
        pub = barrelEntries;
      } else if (externallyImported.size > 5) {
        // 多入口目录（如 components/、utils/、middleware/、helper/）：对外直接暴露模块 paths
        pub = paths;
      } else if (externallyImported.size > 0) {
        pub = [...new Set([...barrelEntries, ...externallyImported])].sort();
      } else if (barrelEntries.length > 0) {
        pub = barrelEntries;
      } else if (nonTestMatched.length > 0) {
        pub = nonTestMatched.slice(0, 1);
      } else {
        pub = matchedFiles.slice(0, 1);
      }
    }

    const interfaces = (m.interfaces?.length ? m.interfaces : [{ id: "public-api", summary: `${m.name} 对外能力` }]).map((i) => ({
      id: i.id,
      level: "L0" as const,
      summary: i.summary,
    }));

    const mod: ModuleNode = {
      id: m.id,
      kind: "module",
      name: m.name,
      summary: m.summary,
      ...(m.parent ? { parent: m.parent } : {}),
      maturity: "draft",
      origin: "inferred",
      reviewed: false,
      axes: resolveInheritedAxes(m.id),
      paths,
      public: pub,
      docs: sanitizeDocLinks(root, m.id, m.docs, droppedDocLinks),
      interfaces,
      criteria: [],
    };
    nodes.set(mod.id, mod);
  }

  // 组装外部节点（确保包名不重复归属）
  const claimedPkgs = new Set<string>();
  for (const ext of refinement.externals ?? []) {
    const pkgs = ext.packages.filter((p) => {
      if (claimedPkgs.has(p)) return false;
      claimedPkgs.add(p);
      return true;
    });
    if (!pkgs.length) continue;
    const interfaces = (ext.interfaces?.length ? ext.interfaces : [{ id: "api", summary: `${ext.name} 使用到的接口` }]).map((i) => ({
      id: i.id,
      level: "L0" as const,
      summary: i.summary,
    }));
    const extNode: ExternalNode = {
      id: ext.id,
      kind: "external",
      name: ext.name,
      summary: ext.summary,
      origin: "inferred",
      reviewed: false,
      packages: pkgs,
      interfaces,
    };
    nodes.set(extNode.id, extNode);
  }

  // 检查认领冲突（严禁两个模块认领同一文件）
  const baseSystem: System = {
    schema: SCHEMA_VERSION,
    name: refinement.system.name,
    summary: refinement.system.summary,
    docs: systemDocs,
    axes: refinement.system.axes ?? {},
    rules: [],
    principles: refinement.system.principles ?? [],
  };
  const draftGraph: IntentGraph = {
    system: baseSystem,
    nodes,
    edges: new Map(),
    milestones: new Map(),
    notes: new Map(),
    fingerprints: new Map(),
  };

  const claims = claimFiles(draftGraph, fg.sourceFiles);
  if (claims.conflicts.length > 0) {
    const first = claims.conflicts[0]!;
    throw new CartexError(
      "claim-conflict",
      `精化方案产生了文件认领冲突：${first.file} 同时被 ${first.claimants.join("、")} 认领`,
    );
  }

  // 核心原则：调用 probes.scan 从真实代码确定性地生成全部依赖边（绝不凭空造边）
  const reality = scan(root, draftGraph, { files: fg.sourceFiles });
  const edges = new Map<string, CartexEdge>();
  for (const dep of reality.dependencies) {
    const provider = nodes.get(dep.to);
    if (!provider || provider.kind === "spike") continue;
    const ifaceId = provider.interfaces[0]?.id;
    const id = edgeId(dep.from, "depends", dep.to);
    const edge: DependsEdge = {
      id,
      kind: "depends",
      from: dep.from,
      to: dep.to,
      via: "call",
      uses: ifaceId ? [ifaceId] : [],
      origin: "inferred",
      reviewed: false,
    };
    edges.set(id, edge);
  }
  draftGraph.edges = edges;

  // 检验候选规则：合法且与现有代码无冲突的写入 system.yaml，有冲突的降级为 open 批注供人审阅
  const acceptedRules: Rule[] = [];
  const notes = new Map<string, Note>();
  const demotedRules: DemotedRule[] = [];
  for (const candidateRule of refinement.system.rules ?? []) {
    const singleRuleGraph: IntentGraph = { ...draftGraph, system: { ...baseSystem, rules: [candidateRule] } };
    const selectorErrors = validate(singleRuleGraph).filter((i) => i.code === "rule-selector" || i.code === "duplicate");
    if (selectorErrors.length > 0) continue;

    const violatingEdges = [...edges.values()].filter(
      (e) => e.kind === "depends" && ruleViolations(singleRuleGraph, e.from, e.to).length > 0,
    );
    if (violatingEdges.length === 0) {
      acceptedRules.push(candidateRule);
    } else {
      const noteId = `candidate-rule-${candidateRule.id}`;
      const note: Note = {
        id: noteId,
        target: { edge: violatingEdges[0]!.id },
        status: "open",
        author: "ai",
        title: `候选规则 ${candidateRule.id} 与现有代码存在 ${violatingEdges.length} 处冲突`,
        body: [
          `反向生成识别到候选规则 \`${candidateRule.id}\`（${describeRule(candidateRule)}），但当前代码中以下依赖与之冲突，因此未直接写入 \`system.yaml\`：`,
          "",
          ...violatingEdges.map((e) => `- \`${e.id}\``),
          "",
          "请确认该规则是否成立：若成立可将其移入 `system.yaml` 并安排重构；若不成立可关闭本批注。",
          "",
        ].join("\n"),
      };
      notes.set(noteId, note);
      demotedRules.push({ ruleId: candidateRule.id, noteId, violations: violatingEdges.length });
    }
  }
  draftGraph.system = { ...baseSystem, rules: acceptedRules };
  draftGraph.notes = notes;

  // 安全先验后换原子落盘：先写入临时目录并通过 validateDir，再精细替换 system.yaml/nodes/edges/notes（保留 .runtime 等）
  const stageDir = mkdtempSync(join(tmpdir(), "cartex-infer-stage-"));
  try {
    const store = new IntentStore(stageDir, root);
    store.saveSystem(draftGraph.system);
    for (const node of draftGraph.nodes.values()) store.createNode(node);
    for (const edge of draftGraph.edges.values()) store.createEdge(edge);
    for (const note of draftGraph.notes.values()) store.saveNote(note);
    store.align("all-edges", "missing");

    const validation = validateDir(stageDir, { repoRoot: root });
    if (!validation.ok) {
      const msg = validation.issues
        .filter((i) => i.severity === "error")
        .map((i) => i.message)
        .join("；");
      throw new CartexError("infer-invalid", `反向生成结果未通过自检：${msg}`);
    }

    replaceIntentEntities(stageDir, outDir);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  // 当嵌套深度 > 2 或叶子节点数 > 20 时，冷启动写入默认折叠的 layout.json，保持首屏清爽
  const maxDepth = refinement.modules.reduce((acc, m) => Math.max(acc, computeDepth(m.id, parentOf)), 1);
  if (parentIds.size > 0 && (maxDepth > 2 || leafCount > 20)) {
    const defaultCollapsed =
      maxDepth > 2
        ? [...parentIds].filter((id) => computeDepth(id, parentOf) >= 2).sort()
        : [...parentIds].sort();
    if (defaultCollapsed.length > 0) {
      const layoutPath = join(outDir, "layout.json");
      let existing: Record<string, unknown> = {};
      if (existsSync(layoutPath)) {
        try {
          const raw = JSON.parse(readFileSync(layoutPath, "utf8")) as unknown;
          if (raw && typeof raw === "object" && !Array.isArray(raw)) existing = raw as Record<string, unknown>;
        } catch {
          existing = {};
        }
      }
      writeFileSync(layoutPath, `${JSON.stringify({ ...existing, collapsed: defaultCollapsed }, null, 2)}\n`);
    }
  }

  // 清理旧的个人布局覆盖，避免冷启动生成的新默认折叠被过期 ui-state.json 遮蔽
  const uiStatePath = join(outDir, ".runtime", "ui-state.json");
  if (existsSync(uiStatePath)) rmSync(uiStatePath, { force: true });

  const mode = options.mode ?? "refined";
  const result: InferResult = {
    outDir,
    mode,
    generatorId: refinement.generatorId,
    moduleCount: [...nodes.values()].filter((n) => n.kind === "module").length,
    externalCount: [...nodes.values()].filter((n) => n.kind === "external").length,
    edgeCount: edges.size,
    droppedDocLinks,
    demotedRules,
  };

  mkdirSync(join(outDir, ".runtime"), { recursive: true });
  writeFileSync(
    join(outDir, ".runtime", "infer-meta.json"),
    `${JSON.stringify({ ...result, timestamp: new Date().toISOString() }, null, 2)}\n`,
  );

  return result;
}

export interface InferRepoOptions {
  outDir?: string;
  /** 可选：注入结构化生成回调一步完成精化；省略则走确定性启发式直出。 */
  completer?: LlmCompleter;
  /** 可选：直接提供宿主 Agent 已填好的精化方案。 */
  refinement?: InferRefinement;
}

/** 一步运行仓库反向生成。 */
export async function inferRepo(repoRoot: string, options: InferRepoOptions = {}): Promise<InferResult> {
  const root = resolve(repoRoot);
  const fg = scanFileGraph(root);
  const task = prepareInferTask(root, fg);
  const outOpt = options.outDir !== undefined ? { outDir: options.outDir } : {};
  if (options.refinement) {
    return applyInferRefinement(root, options.refinement, { ...outOpt, mode: "refined", fileGraph: fg, task });
  }
  if (options.completer) {
    const refinement = await options.completer.completeJson<InferRefinement>({
      system: "你是软件架构师，负责基于确定性代码骨架整理模块职责与文档链接，严禁输出任何连线。",
      user: JSON.stringify(task, null, 2),
      schemaHint: task.instructions,
    });
    return applyInferRefinement(
      root,
      { ...refinement, generatorId: refinement.generatorId || options.completer.modelId },
      { ...outOpt, mode: "refined", fileGraph: fg, task },
    );
  }
  return applyInferRefinement(root, buildHeuristicRefinement(task), { ...outOpt, mode: "heuristic", fileGraph: fg, task });
}
