/**
 * `check:web-api-parity` (issue #117): the web's hand-written API types (`apiFetch<T>(…)` in
 * `apps/web/src`) against the kernel routes they call. `apps/web` never imports the kernel, so this
 * is a parity check, not a dependency: one TypeScript program per side (the repo's own TypeScript,
 * through its checker API), each type reduced to a neutral JSON shape (`Shape`), and the shapes
 * compared per route.
 *
 * Thin facade re-exporting all public types, constants, helpers, and check entry points from
 * `./web-api-parity/*`.
 */
export { type AllowEntry, WEB_API_PARITY_ALLOW } from "./web-api-parity/allow.js";
export { compareShapes, type Mismatch } from "./web-api-parity/compare.js";
export type { KernelRoute } from "./web-api-parity/kernel-routes.js";
export { matchRoute } from "./web-api-parity/match.js";
export {
  checkWebApiParity,
  checkWebApiParityRepo,
  type ParityOptions,
  type ParityResult,
} from "./web-api-parity/run.js";
export { CLIENT_ONLY_TAG, type Prop, type Shape, showShape } from "./web-api-parity/shapes.js";
export type { WebCall } from "./web-api-parity/web-calls.js";
