// 提取 Markdown 标题并生成与 GitHub 风格一致的锚点（slug），供 validate、probes、infer、eval 共用。

export interface MarkdownHeading {
  level: number;
  text: string;
  anchor: string;
}

/** 把标题文本转为锚点：保留中英文字符、数字、连字符与下划线，空白折成单个 `-`。 */
export function slugifyHeading(raw: string): string {
  return raw
    .trim()
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s\-_]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

/** 解析 Markdown 文件中的 ATX 标题（跳过代码块），重复标题按 GitHub 规则追加 `-1`、`-2`。 */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  const counts = new Map<string, number>();
  let inFence = false;
  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trimStart();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(trimmed);
    if (!m) continue;
    const level = m[1]!.length;
    const text = m[2]!.trim();
    const base = slugifyHeading(text);
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    const anchor = seen === 0 ? base : `${base}-${seen}`;
    headings.push({ level, text, anchor });
  }
  return headings;
}

export function markdownHasAnchor(markdown: string, anchor: string): boolean {
  const target = anchor.startsWith("#") ? anchor.slice(1) : anchor;
  const normalized = slugifyHeading(target);
  return extractMarkdownHeadings(markdown).some((h) => h.anchor === target || h.anchor === normalized || h.text === target);
}
