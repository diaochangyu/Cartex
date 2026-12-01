// InferRefinement 的 zod 校验，以及无宿主精化时的启发式默认精化生成器。
import { z } from "zod";
import {
  DocLinkSchema,
  LocalIdSchema,
  NodeIdSchema,
  RuleSchema,
  type InferRefinement,
  type InferTask,
} from "@cartex/core";
import { toNodeId } from "./skeleton.ts";

const InterfaceInputSchema = z.strictObject({
  id: LocalIdSchema,
  summary: z.string().min(1),
});

export const RefinedModuleSchema = z.strictObject({
  id: NodeIdSchema,
  name: z.string().min(1),
  summary: z.string().min(1),
  parent: NodeIdSchema.optional(),
  unitIds: z.array(z.string().min(1)).default([]),
  subDirs: z.array(z.string().min(1)).optional(),
  shallowDirs: z.array(z.string().min(1)).optional(),
  public: z.array(z.string().min(1)).optional(),
  axes: z.record(z.string(), z.string()).optional(),
  docs: z.array(DocLinkSchema).optional(),
  interfaces: z.array(InterfaceInputSchema).optional(),
});

export const RefinedExternalSchema = z.strictObject({
  id: NodeIdSchema,
  name: z.string().min(1),
  summary: z.string().min(1),
  packages: z.array(z.string().min(1)).min(1),
  interfaces: z.array(InterfaceInputSchema).optional(),
});

/** 严格拒绝任何 edges 字段，从输入结构上杜绝凭空造边。 */
export const InferRefinementSchema = z.strictObject({
  generatorId: z.string().min(1),
  system: z.strictObject({
    name: z.string().min(1),
    summary: z.string().min(1),
    docs: z.array(DocLinkSchema).optional(),
    axes: z
      .record(
        z.string().regex(/^[a-z0-9-]+$/),
        z.strictObject({
          values: z.array(z.string().regex(/^[a-z0-9-]+$/)).min(1),
          summary: z.string().optional(),
        }),
      )
      .optional(),
    rules: z.array(RuleSchema).optional(),
    principles: z.array(z.string().min(1)).optional(),
  }),
  modules: z.array(RefinedModuleSchema).min(1),
  externals: z.array(RefinedExternalSchema).optional(),
});

/** 不依赖任何模型的确定性启发式精化，供一步快速建图或离线回退使用。 */
export function buildHeuristicRefinement(task: InferTask): InferRefinement {
  const rootReadme = task.docs.find((d) => /^readme\.md$/i.test(d.path));
  const archDoc = task.docs.find((d) => /(?:^|\/)architecture\.md$/i.test(d.path));
  const systemDocs = [rootReadme, archDoc]
    .filter((d): d is NonNullable<typeof d> => Boolean(d))
    .map((d) => ({ path: d.path, ...(d.headings[0]?.anchor ? { anchor: d.headings[0].anchor } : {}) }));

  const modules =
    task.units.length > 0
      ? task.units.map((u) => {
          const symbolHint = u.exportedSymbols.length
            ? `导出 ${u.exportedSymbols.slice(0, 6).join("、")}`
            : `包含 ${u.fileCount} 个源码文件`;
          const summary = u.description ?? `${u.suggestedName} 模块（${symbolHint}）。`;
          const docs = u.relatedDocs.slice(0, 2).map((path) => ({ path }));
          return {
            id: u.suggestedId,
            name: u.suggestedName,
            summary,
            unitIds: [u.unitId],
            ...(docs.length ? { docs } : {}),
            interfaces: [
              {
                id: "public-api",
                summary: u.exportedSymbols.length
                  ? `公开导出：${u.exportedSymbols.slice(0, 8).join(", ")}`
                  : `${u.suggestedName} 对外能力`,
              },
            ],
          };
        })
      : [
          {
            id: toNodeId(task.repoName),
            name: task.repoName,
            summary: rootReadme?.lead ?? `${task.repoName} 设计期架构草稿（尚未检测到代码单元，后续可补充模块与 paths）。`,
            unitIds: [],
            ...(task.docs.length ? { docs: task.docs.slice(0, 4).map((d) => ({ path: d.path })) } : {}),
            interfaces: [{ id: "public-api", summary: `${task.repoName} 规划对外能力` }],
          },
        ];

  return {
    generatorId: "cartex-heuristic/v0",
    system: {
      name: task.repoName,
      summary: rootReadme?.lead ?? `${task.repoName} 的反向生成架构草稿（由确定性骨架自动推导）。`,
      ...(systemDocs.length ? { docs: systemDocs } : {}),
    },
    modules,
  };
}
