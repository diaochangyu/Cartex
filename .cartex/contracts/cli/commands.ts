// cli#commands（L2 契约）：cartex 命令行公开入口（含 serve / mcp / setup）、多终端配置生成与 Mermaid 渲染 API。
import type {
  CLASS_DEFS,
  CliIO,
  LEGEND,
  SetupResult,
  SetupTarget,
  USAGE,
  findCartexDir,
  formatImpact,
  renderGraphMarkdown,
  renderMermaid,
  run,
  runSetup,
} from "../../../packages/cli/src/index.ts";

export type { CliIO, SetupResult, SetupTarget };

export interface CliCommandsContract {
  readonly USAGE: typeof USAGE;
  readonly CLASS_DEFS: typeof CLASS_DEFS;
  readonly LEGEND: typeof LEGEND;
  run: typeof run;
  runSetup: typeof runSetup;
  findCartexDir: typeof findCartexDir;
  formatImpact: typeof formatImpact;
  renderMermaid: typeof renderMermaid;
  renderGraphMarkdown: typeof renderGraphMarkdown;
}
