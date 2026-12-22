import type { CleanupReservation } from "../storage-cleanup-policy.js";
import type { CleanupOwners } from "./cleanup-guard.js";

type Issue = (
  config: unknown,
  signal: AbortSignal,
  remainingMs: number,
) => Promise<CleanupReservation>;

/** A host closure local to one descriptor. Neither a child handle nor a structural
 * copy can supply its private issuance function. */
export class PersonalStorageAdmission {
  readonly #issue: Issue;
  readonly #serving: () => boolean;
  constructor(
    issue: Issue,
    serving: () => boolean,
    readonly owners?: CleanupOwners,
  ) {
    this.#serving = serving;
    this.#issue = issue;
  }
  static serving(owner: PersonalStorageAdmission) {
    return owner.#serving();
  }
  static reserve(owner: PersonalStorageAdmission, ...args: Parameters<Issue>) {
    return owner.#issue(...args);
  }
}

/** A lost release reply leaves the durable attempt to expire. Never retry the upload. */
export async function releaseReservation(
  reservation: CleanupReservation,
  log?: { warn(message: string): void },
) {
  try {
    await reservation.finish();
  } catch {
    log?.warn("Object storage multipart reservation release unconfirmed");
  }
}
