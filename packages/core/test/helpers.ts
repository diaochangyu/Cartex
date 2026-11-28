import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { readIntentGraph, type CartexNode, type IntentGraph, type Maturity } from "../src/index.ts";

export const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
export const REPO_CARTEX = fileURLToPath(new URL("../../../.cartex/", import.meta.url));

export function fixture(name: string): string {
  return join(FIXTURES, name);
}

export function loadFixture(name = "valid"): IntentGraph {
  const { graph, issues } = readIntentGraph(fixture(name));
  if (issues.some((i) => i.severity === "error")) throw new Error(`fixture ${name} has read errors`);
  return graph;
}

export function loadRepo(): IntentGraph {
  return readIntentGraph(REPO_CARTEX).graph;
}

/** 返回把若干模块改成指定成熟度后的副本。 */
export function withMaturity(graph: IntentGraph, changes: Record<string, Maturity>): IntentGraph {
  const nodes = new Map(graph.nodes);
  for (const [id, maturity] of Object.entries(changes)) {
    const n = nodes.get(id);
    if (!n || n.kind !== "module") throw new Error(`${id} is not a module`);
    nodes.set(id, { ...n, maturity });
  }
  return { ...graph, nodes };
}

/** 返回替换了若干节点字段后的副本。 */
export function withNode<T extends CartexNode>(graph: IntentGraph, id: string, patch: Partial<T>): IntentGraph {
  const nodes = new Map(graph.nodes);
  const n = nodes.get(id);
  if (!n) throw new Error(`${id} not found`);
  nodes.set(id, { ...n, ...patch } as CartexNode);
  return { ...graph, nodes };
}
