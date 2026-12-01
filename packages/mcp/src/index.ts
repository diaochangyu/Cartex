// @cartex/mcp 的唯一对外入口。其他包只能引用这里导出的内容。
export {
  APP_TOOL_NAMES,
  MODEL_TOOL_NAMES,
  clientSupportsMcpAppsUi,
  createCartexMcpServer,
  startStdioMcpServer,
  type CartexMcpInstance,
} from "./server.ts";
export {
  APP_ONLY_META,
  READONLY_APP_TOOL_NAMES,
  executeAppTool,
  registerAppTools,
  type AppToolCallResult,
} from "./tools-app.ts";
export { registerModelTools, type ModelToolsCanvasOptions } from "./tools-model.ts";
export {
  openBrowserUrl,
  safeTokenEqual,
  startWebCanvasServer,
  type WebCanvasServerHandle,
  type WebCanvasServerOptions,
} from "./web-canvas.ts";
export {
  startHttpMcpServer,
  type HttpMcpServerHandle,
  type HttpMcpServerOptions,
} from "./http-mcp.ts";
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
  readKnownWorkspaces,
  resolveCartexDir,
  scanHubWorkspaces,
  selectCartexDirFromRoots,
  selectInitialWorkspace,
  type AutoRescanConfig,
} from "./state.ts";
export {
  SnapshotLruCache,
  listCartexHistory,
  loadCartexSnapshot,
  readGitHeadSha,
  resolveGitContextForPath,
} from "./history.ts";
export {
  AtlasLruCache,
  BlobTextLruCache,
  ParsedGraphLruCache,
  clearHistoryV2Caches,
  createHistoryV2Caches,
  loadContractTextDiff,
  loadHistoryAtlas,
  resolveSafeGitRef,
  type HistoryV2Caches,
} from "./history-v2.ts";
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
  type AppToolsMode,
  type CartexServerOptions,
  type ProposeResult,
  type ReviewProposalResult,
  type SetMaturityResult,
  type VerifyRunResult,
  type WebCanvasClientConfig,
} from "./types.ts";
