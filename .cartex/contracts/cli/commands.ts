// cli#commands（L2 契约）：cartex 命令行公开入口与 Mermaid 渲染 API。
import type {
  CLASS_DEFS,
  CliIO,
  LEGEND,
  USAGE,
  findCartexDir,
  formatImpact,
  renderGraphMarkdown,
  renderMermaid,
  run,
} from "../../../packages/cli/src/index.ts";

export type { CliIO };

export interface CliCommandsContract {
  readonly USAGE: typeof USAGE;
  readonly CLASS_DEFS: typeof CLASS_DEFS;
  readonly LEGEND: typeof LEGEND;
  run: typeof run;
  findCartexDir: typeof findCartexDir;
  formatImpact: typeof formatImpact;
  renderMermaid: typeof renderMermaid;
  renderGraphMarkdown: typeof renderGraphMarkdown;
}
