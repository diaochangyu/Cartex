// @cartex/mcp 的唯一对外入口。其他包只能引用这里导出的内容。
export {
  APP_TOOL_NAMES,
  MODEL_TOOL_NAMES,
  createCartexMcpServer,
  type CartexMcpInstance,
} from "./server.ts";
export { APP_ONLY_META, registerAppTools } from "./tools-app.ts";
export { registerModelTools } from "./tools-model.ts";
export {
  CANVAS_MIME_TYPE,
  CANVAS_RESOURCE_URI,
  FALLBACK_CANVAS_HTML,
  loadCanvasHtml,
} from "./resource.ts";
export {
  CartexRuntime,
  computeMilestoneProgress,
  findExistingCartexDir,
  mergeLayouts,
  projectShouldBeStale,
  readActiveWorkspaceFile,
  resolveCartexDir,
  selectCartexDirFromRoots,
  type AutoRescanConfig,
} from "./state.ts";
export {
  SnapshotLruCache,
  listCartexHistory,
  loadCartexSnapshot,
  readGitHeadSha,
} from "./history.ts";
export {
  ABSENT_HASH,
  captureHashes,
  classifyProposalZone,
  fileHash,
  findStaleHashes,
  normalizeContractPath,
  reviewProposal,
  safeCartexRelPath,
  submitProposal,
  touchedFiles,
} from "./proposals.ts";
export { propagateDeprecationStale, runVerify, syncStalePropagation } from "./verify.ts";
export {
  AppNoteInputSchema,
  ConfirmCriterionInputSchema,
  MarkReviewedInputSchema,
  ModelNoteInputSchema,
  ProposalOpSchema,
  ProposeInputSchema,
  ReviewProposalInputSchema,
  SetMaturityInputSchema,
  type CartexServerOptions,
  type ProposeResult,
  type ReviewProposalResult,
  type SetMaturityResult,
  type VerifyRunResult,
} from "./types.ts";
