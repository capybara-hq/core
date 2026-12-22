import type { CleanupReservation } from "../storage-cleanup-policy.js";

type Issue = (
  config: unknown,
  signal: AbortSignal,
  remainingMs: number,
) => Promise<CleanupReservation>;

/** A host closure local to one descriptor. Neither a child handle nor a structural
 * copy can supply its private issuance function. */
export class PersonalStorageAdmission {
  readonly #issue: Issue;
  constructor(issue: Issue) {
    this.#issue = issue;
  }
  static reserve(owner: PersonalStorageAdmission, ...args: Parameters<Issue>) {
    return owner.#issue(...args);
  }
}
