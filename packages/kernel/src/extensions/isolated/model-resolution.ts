import type { ModelInfo } from "@capybara-hq/plugin-sdk";
import type { ModelListingScope } from "./model-credentials.js";
/** Registry-only metadata, never serialized to a provider or the child. */
export const MODEL_RESOLUTION = Symbol("registry model resolution");

export type ModelResolution =
  | (ModelListingScope & {
      /** The listing's end, lane cold start included (`isolatedCallBudget`). */
      deadline: number;
      /**
       * The listing's own limit (`models.listTimeoutMs`), counted from its ready lane: the cold
       * start budget in `deadline` covers only the lane start (#1519).
       */
      limitMs?: number;
      info?: never;
      mediaBytes?: never;
      idleMs?: never;
    })
  | {
      scope: "org";
      orgId: string;
      info: ModelInfo;
      mediaBytes: number;
      idleMs: number;
      deadline?: never;
      limitMs?: never;
    };
