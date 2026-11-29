// core#store（L2 契约）：读写 .cartex/ 目录，保证一实体一文件、ID 与来源不可修改，以及契约指纹对齐写入。
import type { CartexEdge, CartexNode, IntentStore, Milestone, Note, ReadResult, System } from "../../../packages/core/src/index.ts";

export interface CoreStoreContract {
  readIntentGraph(root: string): ReadResult;
  IntentStore: new (root: string) => IntentStore & {
    read(): ReadResult;
    saveSystem(system: System): void;
    createNode(node: CartexNode): void;
    updateNode(id: string, node: CartexNode): void;
    deleteNode(id: string): void;
    createEdge(edge: CartexEdge): void;
    updateEdge(id: string, edge: CartexEdge): void;
    deleteEdge(id: string): void;
    align(edgeIds: readonly string[] | "all-edges", mode?: "all" | "missing"): string[];
    saveMilestone(milestone: Milestone): void;
    saveNote(note: Note): void;
  };
}
