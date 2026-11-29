// applyInferRefinement 与 inferRepo：校验精化方案、通过 probes.scan 确定性生成全部边、处理冲突规则并写入 .cartex/。
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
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
  type Note,
  type Rule,
  type System,
} from "@cartex/core";
import { claimFiles, scan, scanFileGraph } from "@cartex/probes";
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
    if (!existsSync(full) || !statSync(full).isFile()) {
      dropped.push({ owner, path: clean, ...(d.anchor ? { anchor: d.anchor } : {}), reason: "文件不存在" });
      continue;
    }
    if (d.anchor !== undefined && /\.(?:md|mdx)$/i.test(clean)) {
      const md = readFileSync(full, "utf8");
      const rawAnchor = d.anchor.startsWith("#") ? d.anchor.slice(1) : d.anchor;
      const slug = slugifyHeading(rawAnchor);
      if (markdownHasAnchor(md, rawAnchor)) {
        valid.push({ path: clean, anchor: slug || rawAnchor, ...(d.summary ? { summary: d.summary } : {}) });
      } else {
        dropped.push({ owner, path: clean, anchor: d.anchor, reason: "Markdown 标题锚点不存在" });
        // 文件本身存在时保留不带锚点的文件链接？不，宁可剔除失真锚点并记录，或降级为文件级链接？
        // 直接剔除该失真链接，严格遵守"不留幻觉链接"。
      }
      continue;
    }
    valid.push({ path: clean, ...(d.anchor ? { anchor: d.anchor } : {}), ...(d.summary ? { summary: d.summary } : {}) });
  }
  return valid;
}

export interface ApplyInferOptions {
  /** 输出的 `.cartex/` 目录（默认 `<repoRoot>/.cartex`）。 */
  outDir?: string;
  mode?: "heuristic" | "refined";
  fileGraph?: FileGraph;
  task?: InferTask;
}

/**
 * 将精化方案应用到仓库：校验模块领地不重叠、过滤失真文档链接、用 probes.scan 确定性推导全部依赖边，
 * 将与现有代码冲突的候选规则降级为 open 批注，写入 `.cartex/` 并建立契约指纹基线。
 */
export function applyInferRefinement(repoRoot: string, rawRefinement: unknown, options: ApplyInferOptions = {}): InferResult {
  const root = resolve(repoRoot);
  const outDir = resolve(options.outDir ?? join(root, ".cartex"));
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

  const droppedDocLinks: DroppedDocLink[] = [];
  const systemDocs = sanitizeDocLinks(root, "system", refinement.system.docs, droppedDocLinks);

  // 组装模块节点，严格从候选单元推导 paths
  const nodes = new Map<string, CartexNode>();
  for (const m of refinement.modules) {
    const chosenUnits = m.unitIds.map((uid) => {
      const u = unitsById.get(uid);
      if (!u) throw new CartexError("unknown-unit", `模块 ${m.id} 引用了不存在的候选单元 ${uid}`);
      return u;
    });

    let paths: string[];
    if (m.subDirs?.length) {
      for (const sd of m.subDirs) {
        const cleanSd = normalize(sd).replace(/\\/g, "/").replace(/\/+$/, "");
        const insideUnit = chosenUnits.some((u) => {
          const matcher = picomatch(u.paths, { dot: true });
          return fg.sourceFiles.some((f) => f.startsWith(`${cleanSd}/`) && matcher(f));
        });
        if (!insideUnit) {
          throw new CartexError("invalid-subdir", `模块 ${m.id} 的拆分目录 ${sd} 不在所选单元 ${m.unitIds.join(",")} 的源码范围内`);
        }
      }
      paths = m.subDirs.map((sd) => `${normalize(sd).replace(/\\/g, "/").replace(/\/+$/, "")}/**`);
    } else {
      paths = [...new Set(chosenUnits.flatMap((u) => u.paths))];
    }

    const matcher = picomatch(paths, { dot: true });
    const matchedFiles = fg.sourceFiles.filter((f) => matcher(f));
    if (!matchedFiles.length) {
      throw new CartexError("empty-paths", `模块 ${m.id} 的 paths（${paths.join(", ")}）没有匹配任何源码文件`);
    }

    const defaultPublic = chosenUnits.flatMap((u) => u.publicEntries).filter((p) => matchedFiles.includes(p));
    const pub = (m.public?.length ? m.public : defaultPublic).filter((p) => matchedFiles.includes(p));
    const interfaces = (m.interfaces?.length ? m.interfaces : [{ id: "public-api", summary: `${m.name} 对外能力` }]).map((i) => ({
      id: i.id,
      level: "L0" as const,
      summary: i.summary,
    }));

    const axes: Record<string, string> = {};
    for (const [axis, val] of Object.entries(m.axes ?? {})) {
      if (refinement.system.axes?.[axis]?.values.includes(val)) axes[axis] = val;
    }

    const mod: ModuleNode = {
      id: m.id,
      kind: "module",
      name: m.name,
      summary: m.summary,
      maturity: "draft",
      origin: "inferred",
      reviewed: false,
      axes,
      paths,
      public: pub.length ? pub : matchedFiles.slice(0, 1),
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

  // 清理目标目录中旧的生成产物，按一实体一文件写回
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const store = new IntentStore(outDir);
  store.saveSystem(draftGraph.system);
  for (const node of draftGraph.nodes.values()) store.createNode(node);
  for (const edge of draftGraph.edges.values()) store.createEdge(edge);
  for (const note of draftGraph.notes.values()) store.saveNote(note);
  store.align("all-edges", "missing");

  const validation = validateDir(outDir, { repoRoot: root });
  if (!validation.ok) {
    const msg = validation.issues
      .filter((i) => i.severity === "error")
      .map((i) => i.message)
      .join("；");
    throw new CartexError("infer-invalid", `反向生成结果未通过自检：${msg}`);
  }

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
