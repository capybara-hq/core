/**
 * Web UI and design package rules (`check:web-ui`).
 *
 * Thin facade re-exporting all public constants, types, helpers, and `checkWebUi`
 * from `./web-ui/*` and sibling rule modules.
 */
export { DUAL_RENDER_PENDING, type DualRenderPending } from "./design-dual-render.js";
export type { Finding } from "./source.js";
export { ICON_CHARS } from "./web-ui/common-rules.js";
export { kernelReaders, type ReaderMap } from "./web-ui/query.js";
export { checkWebUi, type ResponsiveLists } from "./web-ui/run.js";
export { WEB_UI_TEMPLATES } from "./web-ui/shared.js";
export { SIZE_BRANCH_ALLOWED, type SizeBranchAllowed } from "./web-ui-responsive.js";
