// 发现"改名"：基线中消失的节点文件与新出现的节点文件内容高度相似时，视为试图修改 ID（ADR-0012）。
// 只做纯计算；读取 Git 基线由调用方负责。

export interface RenameSuspect {
  from: string;
  to: string;
  /** 行相似度，0～1。 */
  similarity: number;
}

function lines(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^name:/.test(l));
}

/** Dice 系数：共同行数 × 2 / 两边总行数。改名通常只改 name，因此比较时忽略 name 行。 */
export function lineSimilarity(a: string, b: string): number {
  const la = lines(a);
  const lb = lines(b);
  if (!la.length && !lb.length) return 1;
  const counts = new Map<string, number>();
  for (const l of la) counts.set(l, (counts.get(l) ?? 0) + 1);
  let common = 0;
  for (const l of lb) {
    const c = counts.get(l) ?? 0;
    if (c > 0) {
      common++;
      counts.set(l, c - 1);
    }
  }
  return (2 * common) / (la.length + lb.length);
}

/**
 * base / current：节点 ID → 文件内容。返回被删除的 ID 与新增 ID 中最相似、且相似度不低于阈值的配对。
 * 删除节点本身是允许的；只有"删除 + 内容几乎相同的新增"才被视为改名。
 */
export function detectRenames(base: Map<string, string>, current: Map<string, string>, threshold = 0.6): RenameSuspect[] {
  const removed = [...base.keys()].filter((id) => !current.has(id));
  const added = [...current.keys()].filter((id) => !base.has(id));
  const out: RenameSuspect[] = [];
  const used = new Set<string>();
  for (const from of removed) {
    let best: RenameSuspect | undefined;
    for (const to of added) {
      if (used.has(to)) continue;
      const similarity = lineSimilarity(base.get(from)!, current.get(to)!);
      if (similarity >= threshold && (!best || similarity > best.similarity)) best = { from, to, similarity };
    }
    if (best) {
      used.add(best.to);
      out.push(best);
    }
  }
  return out;
}
