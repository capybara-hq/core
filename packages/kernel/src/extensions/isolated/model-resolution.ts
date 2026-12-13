import type { ModelInfo } from "@capybara-hq/plugin-sdk";
import type { ModelListingScope } from "./model-credentials.js";
/** Registry-only metadata, never serialized to a provider or the child. */
export const MODEL_RESOLUTION = Symbol("registry model resolution");

export type ModelResolution =
  | (ModelListingScope & { deadline: number; info?: never; mediaBytes?: never; idleMs?: never })
  | {
      scope: "org";
      orgId: string;
      info: ModelInfo;
      mediaBytes: number;
      idleMs: number;
      deadline?: never;
    };
