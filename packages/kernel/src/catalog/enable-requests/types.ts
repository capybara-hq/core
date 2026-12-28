import { ApiError, type ErrorCode } from "../../errors.js";
import type { EnableTarget } from "../enable-targets.js";

/**
 * A subject resolved to the switch that turns it on (the target, and the plugin it needs on), or
 * refused. `on`: refused because the subject is usable already (or is coming on with its plugin).
 */
export type EnableResolution =
  | {
      ok: true;
      target: EnableTarget;
      bundle: string | null;
      /**
       * The subject to record when it differs from what was asked: a model of a provider that is
       * off and whose list cannot be read is recorded as the provider extension, so no notice
       * claims that model.
       */
      subject?: EnableTarget;
    }
  | { ok: false; error: ApiError; on?: true };

/**
 * The org's model catalog as its providers list it (`ProviderRegistry.catalog`): per provider the
 * status and the models the platform left on, with the ones the org disabled.
 */
export type ModelListing = ReadonlyMap<
  string,
  { status: string; listed: ReadonlySet<string>; disabled: ReadonlySet<string> }
>;

/**
 * The deployment's live state a resolution may use, read once by the caller: what the providers
 * list for the org (`models`) and on the platform (`platformModels`, a provider off in the org),
 * and the extensions loaded here (`loaded`: a config-declared extension has no install row).
 */
export interface EnableLive {
  models?: ModelListing;
  platformModels?: ModelListing;
  loaded?: ReadonlySet<string>;
}

/** What a picker entry carries when the caller can ask an org admin to turn it on. */
export interface RequestableFields {
  requestable: true;
  /** The org's pending request for the entry's owning switch (anyone's), else null. */
  pendingRequestId: string | null;
}

/** One settled outcome: approved, or cancelled because another switch is needed now. */
export type EnableOutcome = "approved" | "target_changed";

/**
 * How `settleRequestRows` judges each subject (the requester's and every follower's):
 * `on` (`target` was just turned on: a subject that is the target, or usable now, is approved);
 * `final` (an admin's decision with nothing written: usable now is approved); `reconcile` (a
 * platform change: a request whose owning switch is still its target stays pending).
 */
export type SettleMode =
  | { kind: "on"; target: EnableTarget }
  | { kind: "final" }
  | { kind: "reconcile" };

/** Who settles a row and what its audit carries. */
export interface Settler {
  actor: string | null;
  actorTokenId?: string | undefined;
  /** Merged into the row's audit (never another request's id). */
  auditDetail?: Record<string, unknown> | undefined;
}

/** Builds a {@link ModelListing} from `ProviderRegistry.catalog(orgId)`. */
export function modelListingOf(
  catalog: readonly {
    provider: string;
    status: string;
    models: readonly { id: string; disabled?: boolean }[];
  }[],
): ModelListing {
  return new Map(
    catalog.map((p) => [
      p.provider,
      {
        status: p.status,
        listed: new Set(p.models.map((m) => m.id)),
        disabled: new Set(p.models.filter((m) => m.disabled === true).map((m) => m.id)),
      },
    ]),
  );
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const refuse = (code: ErrorCode, message: string): EnableResolution => ({
  ok: false,
  error: new ApiError(code, message),
});

export const alreadyOn = (what: string): EnableResolution => ({
  ok: false,
  on: true,
  error: new ApiError(
    "catalog.request_invalid",
    `This ${what} is already on in this organization; there is nothing to ask for`,
  ),
});

export const blocked = (what: string): EnableResolution =>
  refuse(
    "catalog.item_disabled",
    `The super admin disabled this ${what} on the platform; an org admin cannot turn it on`,
  );

export const pluginNotFound = (): EnableResolution =>
  refuse("catalog.item_not_found", "Catalog item not found");

export const extensionNotFound = (name: string): EnableResolution =>
  refuse("extension.not_found", `Extension ${name} not found`);

export const modelNotFound = (): EnableResolution => refuse("model.not_found", "Model not found");

export const decided = (): ApiError =>
  new ApiError("catalog.request_decided", "This request has already been decided");

/** Whether a resolution says the subject is usable (or coming on with its plugin). */
export const usableNow = (r: EnableResolution | undefined): boolean =>
  r !== undefined && !r.ok && r.on === true;
