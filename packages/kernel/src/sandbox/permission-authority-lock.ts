import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  assertNotSharedAdmission,
  currentStore,
  TransactionHost,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
export type AuthorityLevel = "platform" | "org" | "device" | "root";
export type AuthoritySubject = { orgId?: string; deviceId?: string; rootConversationId?: string };
export type AuthorityLockIntent =
  | { kind: "platform-read"; deviceWrite?: never; reserveRoot?: never }
  | { kind: "admit"; deviceWrite?: never; reserveRoot?: never }
  | { kind: "write"; level: AuthorityLevel; deviceWrite?: never; reserveRoot?: never }
  | { kind: "write"; level: "root"; deviceWrite?: true; reserveRoot?: true };
export const authorityEntries = (s: AuthoritySubject): [AuthorityLevel, string][] => [
  ["platform", "platform"],
  ...(s.orgId ? [["org", s.orgId] as [AuthorityLevel, string]] : []),
  ...(s.deviceId ? [["device", s.deviceId] as [AuthorityLevel, string]] : []),
  ...(s.rootConversationId ? [["root", s.rootConversationId] as [AuthorityLevel, string]] : []),
];
const keyOf = (kind: AuthorityLevel, id: string) => `permission-authority-${kind}-${id}`;
/**
 * An internal error (a kernel bug, never a user refusal): a permission authority lock was asked for
 * inside a transaction a run fence already admitted, outside its ordered prelude, which would take
 * it after the fence's conversation rows and invert the global lock order (org row → permission
 * authority locks → root conversation → conversation).
 */
export class PermissionLockOrderError extends Error {
  override readonly name = "PermissionLockOrderError";
  constructor(readonly keys: readonly string[]) {
    super(
      `Permission authority locks inside a fenced transaction are taken only in its ordered prelude ` +
        `(missing: ${keys.join(", ")}); take them with withOrderedLocks / withTransactionFencePrelude ` +
        "before the transaction opens",
    );
  }
}
type WantedLock = { key: string; mode: "shared" | "exclusive" };

function isPlatformIntent(intent: AuthorityLockIntent): boolean {
  return (
    intent.kind === "platform-read" || (intent.kind === "write" && intent.level === "platform")
  );
}

function buildWantedLocks(subject: AuthoritySubject, intent: AuthorityLockIntent): WantedLock[] {
  const entries = authorityEntries(subject);
  const stop =
    intent.kind === "write"
      ? entries.findIndex(([level]) => level === intent.level)
      : entries.length - 1;
  if (stop < 0) throw new Error("The changed authority level is missing");
  // Enabling device consent while deciding a call also validates the candidate at its
  // conversation root. Take that shared lock in the same ordered acquisition as the device
  // writer. A root change that also enables device consent needs both writers up front.
  const through = intent.kind === "write" && intent.level === "device" ? entries.length : stop + 1;
  return entries.slice(0, through).map(([level, id], index) => ({
    key: keyOf(level, id),
    mode:
      intent.kind === "write" && (index === stop || (intent.deviceWrite && level === "device"))
        ? ("exclusive" as const)
        : ("shared" as const),
  }));
}

function assertLockClaimsAllowed(
  claims: Map<string, "shared" | "exclusive">,
  wanted: readonly WantedLock[],
  hasAdmission: boolean,
): void {
  // Validate the whole acquisition before taking any locks; upgrading or reordering can deadlock.
  for (const item of wanted) {
    if (claims.get(item.key) === "shared" && item.mode === "exclusive") {
      throw new Error(
        "Authority lock upgrades are forbidden; choose the highest write intent first",
      );
    }
  }
  if (claims.size && wanted.some((item) => !claims.has(item.key))) {
    throw new Error("Acquire the complete authority subject once in fixed order");
  }
  // the global lock order puts these locks after the org row and before the conversation rows:
  // a transaction a run fence already admitted holds its conversation rows, so a new authority
  // lock there (shared or exclusive) would invert the order. Readers (context, managed writer,
  // admission, review) and ceiling writers (deletion, device, org, platform and account writes
  // a Platform operation reaches from a tool step) take theirs in the ordered prelude instead
  // (`withTransactionFencePrelude`, `withOrderedLocks`), which runs inside the fence before
  // those rows; the body may then name the same, already held, subject again
  const missing = wanted.filter((item) => !claims.has(item.key));
  if (hasAdmission && missing.length) {
    throw new PermissionLockOrderError(missing.map((item) => item.key));
  }
}

/** Shared readers and exclusive changed-level writers, held until the caller commits. */
@Injectable()
export class PermissionAuthorityLock {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly locks: XactLock,
  ) {}
  @Transactional({ propagation: "mandatory" })
  async acquire(subject: AuthoritySubject, intent: AuthorityLockIntent): Promise<void> {
    assertNotSharedAdmission("the permission authority lock");
    if (intent.deviceWrite && (!subject.deviceId || !subject.rootConversationId))
      throw new Error("Combined authority writes require both device and root IDs");
    await this.verifyOrgScope(subject, intent);
    const store = currentStore();
    if (!store) throw new Error("Authority locks require a transaction");
    store.permissionLocks ??= new Map();
    const claims = store.permissionLocks;
    const wanted = buildWantedLocks(subject, intent);
    assertLockClaimsAllowed(claims, wanted, store.admission !== undefined);
    for (const item of wanted) {
      if (claims.has(item.key)) continue;
      if (item.mode === "exclusive") await this.locks.lock(item.key);
      else await this.locks.shared(item.key);
      claims.set(item.key, item.mode);
    }
    await this.verifyDescendantRows(subject, intent);
  }

  private async verifyOrgScope(
    subject: AuthoritySubject,
    intent: AuthorityLockIntent,
  ): Promise<void> {
    if (isPlatformIntent(intent)) {
      if (subject.orgId || subject.deviceId || subject.rootConversationId) {
        throw new Error(
          intent.kind === "platform-read"
            ? "Platform reads cannot acquire descendant locks"
            : "Platform writes cannot acquire descendant locks",
        );
      }
      return;
    }
    const orgRow = subject.orgId
      ? await this.db
          .selectFrom("orgs")
          .select("id")
          .where("id", "=", subject.orgId)
          .executeTakeFirst()
      : undefined;
    if (!orgRow) throw new ApiError("org.not_found", "The authority organization does not exist");
  }

  private async verifyDescendantRows(
    subject: AuthoritySubject,
    intent: AuthorityLockIntent,
  ): Promise<void> {
    if (subject.deviceId) {
      const orgId = subject.orgId;
      const row =
        orgId === undefined
          ? undefined
          : await this.db
              .selectFrom("devices")
              .select("org_id")
              .where("id", "=", subject.deviceId)
              .where("org_id", "=", orgId)
              .executeTakeFirst();
      if (!row || row.org_id !== orgId) throw new ApiError("device.not_found", "Device not found");
    }
    if (subject.rootConversationId) {
      // org-filter: reads org_id and compares below: another org's conversation must fail, not
      // read as an absent id that a root write may reserve
      const row = await this.db
        .selectFrom("conversations")
        .select("org_id")
        .where("id", "=", subject.rootConversationId)
        .executeTakeFirst();
      if (row && row.org_id !== subject.orgId)
        throw new ApiError("conversation.not_found", "Conversation not found");
      // A root-write may reserve the random ID before its first insert.
      if (!row && !(intent.kind === "write" && intent.level === "root" && intent.reserveRoot))
        throw new ApiError("conversation.not_found", "Conversation not found");
    }
  }
  assertHeld(kind: AuthorityLevel, id: string, exclusive = false): void {
    assertAuthorityHeld(kind, id, exclusive);
  }
}
/** The current transaction holds this authority lock (exclusively when asked); else throws. */
export function assertAuthorityHeld(kind: AuthorityLevel, id: string, exclusive = false): void {
  const held = currentStore()?.permissionLocks?.get(keyOf(kind, id));
  if (!held || (exclusive && held !== "exclusive"))
    throw new Error("The matching authority lock is required");
}

/**
 * The current transaction holds the writer at `level` and its ancestors on `subject`
 * ({@link PermissionAuthorityLock.acquire}): each level above `level` (shared or stronger) and
 * `level` itself exclusively; else throws before the caller writes anything.
 */
export function assertAuthorityWriteHeld(subject: AuthoritySubject, level: AuthorityLevel): void {
  const entries = authorityEntries(subject);
  const stop = entries.findIndex(([l]) => l === level);
  if (stop < 0) throw new Error("The changed authority level is missing");
  entries.slice(0, stop + 1).forEach(([l, id], i) => {
    assertAuthorityHeld(l, id, i === stop);
  });
}
