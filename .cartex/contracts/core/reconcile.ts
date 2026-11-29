// core#reconcile（L2 契约）：意图图与现实图对账，按使用方成熟度产出差异列表、认领覆盖率与可观测比例。
import type { DependsEdge, IntentGraph, Maturity, RealityGraph, ReconcileResult } from "../../../packages/core/src/index.ts";

export interface CoreReconcileContract {
  reconcile(intent: IntentGraph, reality: RealityGraph): ReconcileResult;
  isObservable(intent: IntentGraph, edge: DependsEdge): boolean;
  isStrict(maturity: Maturity | undefined): boolean;
}
