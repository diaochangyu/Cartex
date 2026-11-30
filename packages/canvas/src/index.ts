// @cartex/canvas 的唯一对外入口。其他包只能引用这里导出的内容。
export const CANVAS_BUNDLE_REL_PATH = "packages/canvas/dist/canvas.html";

export { CartexCanvasApp, type CartexCanvasAppProps } from "./App.tsx";
export { McpAppHostBridge } from "./bridge/mcp-app.ts";
export { WebHostBridge } from "./bridge/web.ts";
export { MockHostBridge, type RecordedHostAction } from "./bridge/mock.ts";
export type {
  AppConfirmCriterionInput,
  AppConfirmCriterionOutput,
  AppGetStateOutput,
  AppMarkReviewedInput,
  AppMarkReviewedOutput,
  AppReviewProposalInput,
  AppReviewProposalOutput,
  AppSaveLayoutOutput,
  AppSetMaturityInput,
  AppSetMaturityOutput,
  AppUpdateNoteInput,
  AppUpdateNoteOutput,
  HostBridge,
} from "./bridge/types.ts";
export {
  aggregateCollapsedGraph,
  computeElkLayout,
  type AggregatedEdge,
  type LayoutResult,
  type NodeBox,
} from "./layout/elk.ts";
export {
  computeClientImpact,
  transformCanvasView,
  type NodeHighlight,
  type TransformedView,
  type ViewEdgeModel,
  type ViewNodeModel,
} from "./graph/transform.ts";
