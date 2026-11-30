// canvas#bundle（L2 契约）：单文件 HTML 画布产物路径与 HostBridge（含 WebHostBridge）/ ELK 布局 / 视图转换公开接口。
import type {
  CANVAS_BUNDLE_REL_PATH,
  HostBridge,
  LayoutResult,
  TransformedView,
  WebHostBridge,
  computeElkLayout,
  transformCanvasView,
} from "../../../packages/canvas/src/index.ts";

export type { HostBridge, LayoutResult, TransformedView, WebHostBridge };

export interface CanvasBundleContract {
  readonly CANVAS_BUNDLE_REL_PATH: typeof CANVAS_BUNDLE_REL_PATH;
  computeElkLayout: typeof computeElkLayout;
  transformCanvasView: typeof transformCanvasView;
}
