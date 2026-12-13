/**
 * The machine's signature checks (device model simplification design §5.4, §6.1 phase 2): every
 * widening part of an operation's rules is admitted only by a signed approval of a pinned key, a
 * recorded project directory or a delegation, verified here in the program process before the
 * operation reaches a backend, a consent dialog or a worker. Recorded statements (machine consent,
 * keys, project directories) and revocations arrive as the `signed` operation.
 */

import type { ServiceVerifyResult } from "@capybara-hq/plugin-sdk";
import {
  APPROVAL_KINDS,
  type ApprovalKind,
  CLOCK_SKEW_MS,
  type DelegationBody,
  type DeviceSignedOp,
  type DeviceSignedResult,
  delegationAdmits,
  hostServiceArgsDigest,
  hostServiceStartSubject,
  isDeferredStatement,
  isRecordedStatement,
  keyFingerprint,
  type Lifetime,
  machineConsentSubject,
  OPERATION_RULES_MAX_APPROVALS,
  type OperationRules,
  outsideSandboxSubject,
  type PinnedKey,
  parseDelegationBody,
  parseMachineConsentSubject,
  parseSigningKeySubject,
  type SandboxOperationRef,
  type SignedAdmissionReason,
  type SignedApproval,
  signedApprovalRefusalMessage,
  statementDigestId,
  type VerifyBinding,
  type VerifyReason,
  verifySignedApproval,
} from "@capybara-hq/plugin-sdk";
import type { DeviceSignatureRefused } from "@capybara-hq/plugin-sdk/device-protocol";
import type { CommandLog, CommandLogEntry } from "../command-log.js";
import type { ConsentStore, SignedBy } from "../consent/consent-store.js";
import type { PromptsQueue } from "../consent/prompts-queue.js";
import { resolveMachinePath } from "../rules/fixed.js";
import { withStateLock } from "../state.js";
import { KeyStore, type RetiredKey } from "./key-store.js";
import { ReplayStore, type SpentNonce } from "./replay-store.js";
import { Revocations, revocationSubjects } from "./revocations.js";
import { SignedStore, type VerifiedStatement } from "./signed-store.js";

/** What a machine without pinned keys says for a widening part (Global Constraints). */
export const NO_KEY_TEXT = "Connect a signing key: run capybara-device keys add on the computer.";

/** Said for a project directory recorded before this computer's keys were enrolled again. */
export const EARLIER_ENROLLMENT_DIRECTORY_TEXT =
  "This directory was signed before this computer was logged in again; sign it again.";

/** The deployment and device a statement must name: `origin` is `http.publicUrl`, `rpId` its host. */
export interface SignatureContext {
  origin: string;
  rpId: string;
  orgId: string;
  deviceId: string;
}

/** The signature context of a credential: its URL's origin and host, its org and device. */
export function signatureContext(cred: {
  url: string;
  orgId: string;
  deviceId: string;
}): SignatureContext {
  const u = new URL(cred.url);
  return { origin: u.origin, rpId: u.hostname, orgId: cred.orgId, deviceId: cred.deviceId };
}

/**
 * The operation whose widening parts are admitted: its id (a retry of the same operation is the
 * same use of a `call` nonce), its exec as sent on the wire (the outside-sandbox subject), or a
 * host-service start (the service and the SDK digest of its files).
 */
export interface WideningOp {
  /** Only a caller that strips the refused host before dispatch may continue without it. */
  onRememberedHostRefused?: (
    host: string,
    drop: boolean,
    reason: VerifyReason,
    digest?: string,
  ) => void;
  operationId?: string;
  exec?: {
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs: number;
    background?: { outputPath: string; retainUntilMs: number };
  };
  /** A host start: the service, the SDK digest of its files and the entry it runs. */
  hostStart?: { service: string; digest: string; entry: string; args: readonly string[] };
}

/** One signature that admitted a part, as `commands.log` records it. */
export interface Admission {
  keyId: string;
  kind: ApprovalKind;
  digest: string;
  /** How: a signed approval, a delegation, or a recorded project directory. */
  via: "approval" | "delegation" | "recorded";
}

/** The verdict on an operation's widening parts. */
export type AdmitResult =
  | { ok: true; admitted: Admission[] }
  | {
      ok: false;
      reason: SignedAdmissionReason;
      kind: ApprovalKind;
      digest?: string;
      /** The scope denial's message: the SDK head, then the machine's text. */
      message: string;
    };

/**
 * The check of a host start ({@link MachineSignatures.admitHostStart}): refused, or admissible
 * with the `commit` to run when the start is admitted.
 */
export type HostStartCheck =
  | Exclude<AdmitResult, { ok: true }>
  | { ok: true; commit: () => AdmitResult };

type Part =
  | { kind: "directory"; path: string }
  | { kind: "private-host"; host: string }
  | { kind: "outside-sandbox"; subject: string }
  | {
      kind: "host-service";
      service: string;
      digest: string;
      entry: string;
      /** The {@link hostServiceArgsDigest} of the start's arguments. */
      argsDigest: string;
      /** The {@link hostServiceStartSubject} a `host-service` statement must name. */
      subject: string;
    };

/** A verified statement, not yet committed (nonce spent, sign count stored). */
interface Verified {
  approval: SignedApproval;
  digest: string;
  keyId: string;
  newSignCount: number;
  /** First verification (no remembered count used): its count is stored. */
  fresh: boolean;
  /** The enrollment it was verified under (`keys.json` epoch). */
  epoch: string;
  /** Verified by a retired key (a remembered approval it had verified before its removal). */
  retired: boolean;
}

// WebAuthn stores the unsigned counter at offset 33. A zero counter is unsupported
// by the authenticator and exempt from the monotonicity check.
function assertedCount(a: SignedApproval): number {
  if (a.signature.type !== "webauthn") return 0;
  const bytes = Buffer.from(a.signature.authenticatorData, "base64url");
  return bytes.length >= 37 ? bytes.readUInt32BE(33) : 0;
}

function verificationEntry(v: Verified, now: number): VerifiedStatement {
  const s = v.approval.statement;
  return {
    digest: v.digest,
    keyId: v.keyId,
    signCount: v.newSignCount,
    expiresAt: s.lifetime === "device" && s.kind !== "delegation" ? null : s.expiresAt,
    verifiedAt: now,
    ...(isDeferredStatement(s) && { deferred: true as const }),
  };
}

type VerifyOutcome =
  | { ok: true; v: Verified }
  | { ok: false; reason: VerifyReason; digest?: string };

/** The most signature verifications one operation may ask for; past it the operation is refused. */
export const VERIFICATIONS_PER_OP_MAX = 64;

/**
 * The most running operations admitted by delegations this machine follows (to stop them when the
 * key or the delegation is revoked); past it a new one is refused rather than one forgotten.
 */
export const DELEGATED_OPERATIONS_MAX = 1024;

const within = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** The text after a refusal's head, for the machine's log and the provider's relay. */
function refusalText(reason: SignedAdmissionReason, kind: ApprovalKind, noKeys: boolean): string {
  if (noKeys) return NO_KEY_TEXT;
  if (reason === "missing")
    return `This machine needs the person's signature to allow this ${kind}; none admits it.`;
  if (reason === "revoked")
    return `This machine refused the signed ${kind} approval (revoked): it was revoked on this computer, or signed for an earlier enrollment of its keys, or just before a revocation here; sign it again, and if it was revoked here a moment ago, try again in a couple of minutes.`;
  return `This machine refused the signed ${kind} approval (${reason}).`;
}

/**
 * The machine's signature stores for one connection (`keys.json`, `replay.json`, `revoked.json`,
 * `signed.json`) and the checks on them. Every store is read fresh (the CLI edits them in another
 * process) and written durably. Runs only in the program process.
 */
export class MachineSignatures {
  readonly keys: KeyStore;
  readonly replay: ReplayStore;
  readonly revocations: Revocations;
  readonly signed: SignedStore;
  private readonly now: () => number;
  /** Operations admitted by a delegation, by id: stopped when its key or digest is revoked. */
  private readonly delegated = new Map<
    string,
    { ref: SandboxOperationRef; keyIds: Set<string>; digests: Set<string> }
  >();
  private readonly revokedListeners = new Set<(refs: SandboxOperationRef[]) => void>();
  /** Who reports a refused signature to the kernel (the connection's `signature.refused`). */
  private readonly refusalListeners = new Set<(e: DeviceSignatureRefused) => void>();

  constructor(
    private readonly o: {
      dir: string;
      context: () => SignatureContext;
      /**
       * The write roots that need no signature: the device workspace (free mode's root) and the
       * temporary directory, resolved by this program (never named by the deployment).
       */
      baseRoots: () => readonly string[];
      consent?: ConsentStore;
      prompts?: PromptsQueue;
      log?: CommandLog;
      now?: () => number;
      /**
       * Test seam: runs between the verifications and their use under the lock (a recorded
       * statement's application, an operation's admission), to force an interleaving (a
       * revocation on the machine meanwhile). Never set in production.
       */
      beforeApply?: () => void | Promise<void>;
    },
  ) {
    this.keys = new KeyStore(o.dir);
    this.replay = new ReplayStore(o.dir);
    this.revocations = new Revocations(o.dir);
    this.signed = new SignedStore(o.dir);
    this.now = o.now ?? Date.now;
  }

  /** Whether any key is pinned (the texts add "allow it from Capybara with your key"). */
  hasKeys(): boolean {
    return this.keys.keys().length > 0;
  }

  /** Sort hints are untrusted. Each signed assertion is verified before its count is stored. */
  async rememberPending(approvals: readonly SignedApproval[], now = this.now()) {
    const own = approvals.filter((a) => !a.rememberOnly);
    const keys = new Set(own.map((a) => a.keyId));
    const pending = approvals.filter((a) => a.rememberOnly);
    if (
      approvals.length > OPERATION_RULES_MAX_APPROVALS ||
      pending.some((a) => !keys.has(a.keyId))
    ) {
      return this.refusal("malformed", pending[0]?.statement.kind ?? "delegation");
    }
    // An authority proof can double as its pending remember. Include deferred authority
    // for the same key in counter order, but never grant scope from a remember-only proof.
    const pendingKeys = new Set(pending.map((a) => a.keyId));
    pending.push(
      ...own.filter((a) => pendingKeys.has(a.keyId) && isDeferredStatement(a.statement)),
    );
    pending.sort((a, b) =>
      a.keyId === b.keyId ? assertedCount(a) - assertedCount(b) : a.keyId < b.keyId ? -1 : 1,
    );
    for (const { rememberOnly: _marker, ...approval } of pending) {
      const answer = await this.applySigned({ type: "remember", approval }, now);
      if (!answer.applied)
        return this.refusal(
          answer.reason === "never" ? "malformed" : answer.reason,
          approval.statement.kind,
        );
    }
    return { ok: true as const, approvals: own };
  }

  /**
   * Admits the widening parts of `rules` for `op` at `now` (§5.4): each write root beyond the base
   * needs a `directory` approval (lifetime `conversation`), a recorded project directory or a
   * delegation admitting it; each private host a `private-host` approval or a delegation; running
   * outside the sandbox an `outside-sandbox` approval whose subject is this exec's, or a delegation
   * with that kind; a host start a `host-service` approval for exactly this service and files, or a
   * delegation listing the service. The dispatcher may drop a refused remembered host.
   * On success the `call` nonces are spent and fresh sign counts stored.
   */
  async admitWidening(
    op: WideningOp,
    rules: OperationRules | undefined,
    now: number = this.now(),
  ): Promise<AdmitResult> {
    const prepared = await this.prepareWidening(op, rules, now);
    if (!prepared.ok) return prepared;
    await this.o.beforeApply?.();
    return prepared.commit();
  }

  /**
   * {@link admitWidening} in two steps: every check, then `commit` (synchronous, under the state
   * lock), which checks every statement again against the stores as they are then, spends the
   * call nonces and stores the sign counts. Nothing is spent until `commit` runs, so a caller can
   * commit only once the operation is admitted (a host start: after the owner's consent).
   */
  private async prepareWidening(
    op: WideningOp,
    rules: OperationRules | undefined,
    now: number,
  ): Promise<
    | Exclude<AdmitResult, { ok: true }>
    | { ok: true; commit: () => AdmitResult; verified?: Verified[] }
  > {
    if (rules?.approvals?.some((a) => a.rememberOnly)) {
      const prepared = await this.rememberPending(rules.approvals, now);
      if (!prepared.ok) return prepared;
      rules = { ...rules, approvals: prepared.approvals };
    }
    const found = await this.partsOf(op, rules);
    if ("link" in found)
      return this.refusal(
        "missing",
        "directory",
        undefined,
        false,
        `The write root ${found.link} is reached through a link on this machine; a signature names the directory itself.`,
      );
    const { parts } = found;
    if (parts.length === 0) return { ok: true, commit: () => ({ ok: true, admitted: [] }) };
    const file = this.keys.readSafe();
    const keys = file?.keys ?? [];
    if (!file || keys.length === 0) {
      const kind = (parts[0] as Part).kind;
      return this.refusal("missing", kind, undefined, true);
    }
    // the same approval sent twice is verified once
    const seenApprovals = new Set<string>();
    const approvals = (rules?.approvals ?? []).filter((a) => {
      const key = JSON.stringify(a);
      if (seenApprovals.has(key)) return false;
      seenApprovals.add(key);
      return true;
    });
    const ctx = {
      ...this.o.context(),
      keys,
      retired: file.retired,
      epoch: file.epoch,
      now,
      enrolledAt: file.enrolledAt,
    };
    let verifications = 0;
    const budget = () => ++verifications <= VERIFICATIONS_PER_OP_MAX;
    // each delegation verified at most once per operation
    const delegations: { a: SignedApproval; out: Promise<VerifyOutcome> }[] = [];
    for (const a of approvals) {
      if (a.statement.kind !== "delegation") continue;
      if (!budget()) return this.refusal("malformed", "delegation");
      delegations.push({
        a,
        out: this.verify(a, { expect: { kind: "delegation" } }, ctx, op.operationId),
      });
    }
    const used = new Map<string, Verified>();
    /** The recorded project directories admitting a part, checked again under the lock. */
    const recorded: { root: string; digest: string }[] = [];
    const admitted: Admission[] = [];
    for (const part of parts) {
      let firstFailure: { reason: VerifyReason; digest?: string } | undefined;
      let ok: Admission | undefined;
      let earlier = false;
      let alternateFailure: Exclude<VerifyOutcome, { ok: true }> | undefined;
      let refusedHost: Exclude<VerifyOutcome, { ok: true }> | undefined;
      for (const a of approvals) {
        const expect = candidate(part, a);
        if (expect === undefined) continue;
        if (!budget()) return this.refusal("malformed", part.kind);
        // a machine consent answering this start was delivered as a recorded statement first:
        // its nonce is spent under its own digest, so only that same statement passes here
        const useId =
          expect.kind === "machine-consent"
            ? (digest: string) => `record:${digest}`
            : op.operationId;
        // a remembered approval (a private host, a conversation's directory) still verifies with
        // a key retired after the machine verified it; a call never does
        const out = await this.verify(
          a,
          { expect },
          ctx,
          useId,
          expect.kind !== "machine-consent" && expect.lifetime !== "call",
        );
        if (out.ok) {
          used.set(out.v.digest, out.v);
          ok = { keyId: out.v.keyId, kind: part.kind, digest: out.v.digest, via: "approval" };
          break;
        }
        if (expect.kind === "private-host" && expect.lifetime === "device") refusedHost ??= out;
        else if (expect.kind === "private-host") alternateFailure ??= out;
        firstFailure ??= out;
      }
      if (!ok && part.kind === "directory") {
        const r = this.recordedDirectory(part.path, file.epoch);
        if (r === "earlier") earlier = true;
        else if (r) {
          ok = r;
          recorded.push({ root: part.path, digest: r.digest });
        }
      }
      if (!ok)
        for (const d of delegations) {
          const out = await d.out;
          if (!out.ok) {
            if (part.kind === "private-host" && refusedHost) {
              try {
                if (parseDelegationBody(d.a.statement.subject).hosts?.includes(part.host))
                  alternateFailure ??= out;
              } catch {
                // An unparseable delegation cannot be ruled out as a competing proof.
                alternateFailure ??= out;
              }
            }
            firstFailure ??= out;
            continue;
          }
          const body: DelegationBody = parseDelegationBody(d.a.statement.subject);
          if (!delegationAdmits(body, delegationRequest(part), now)) continue;
          used.set(out.v.digest, out.v);
          ok = { keyId: out.v.keyId, kind: part.kind, digest: out.v.digest, via: "delegation" };
          break;
        }
      // Try every alternative proof first. Missing authority and other crossings still fail closed.
      if (part.kind === "private-host" && refusedHost && op.onRememberedHostRefused) {
        const { reason, digest } = refusedHost;
        this.noteRefused(part.kind, reason, digest, part.host);
        op.onRememberedHostRefused(part.host, !ok, reason, digest);
        if (alternateFailure)
          return this.refusal(alternateFailure.reason, part.kind, alternateFailure.digest);
        if (!ok) continue;
      }
      // a project directory signed for an earlier enrollment: say so, so it is signed again
      if (!ok && earlier && firstFailure === undefined)
        return this.refusal(
          "revoked",
          "directory",
          undefined,
          false,
          EARLIER_ENROLLMENT_DIRECTORY_TEXT,
        );
      if (!ok)
        return this.refusal(firstFailure?.reason ?? "missing", part.kind, firstFailure?.digest);
      admitted.push(ok);
    }
    if (
      admitted.some((a) => a.via === "delegation") &&
      op.operationId !== undefined &&
      !this.delegated.has(op.operationId) &&
      this.delegated.size >= DELEGATED_OPERATIONS_MAX
    )
      return this.refusal(
        "missing",
        (admitted.find((a) => a.via === "delegation") as Admission).kind,
        undefined,
        false,
        `This machine already follows ${DELEGATED_OPERATIONS_MAX} running operations admitted by delegations; wait for one to end.`,
      );
    // commit, under the state lock: every statement checked again against the stores as they
    // are now (a revocation on the machine meanwhile refuses it), then the call nonces spent, the
    // fresh sign counts and the remembered verifications stored
    const spend: SpentNonce[] = [];
    const remember: VerifiedStatement[] = [];
    for (const v of used.values()) {
      const s = v.approval.statement;
      if (s.lifetime === "call")
        spend.push({
          nonce: s.nonce,
          expiresAt: s.expiresAt,
          ...(op.operationId !== undefined && { operationId: op.operationId }),
        });
      // a recorded statement (a machine consent answering a start) is the consent's to keep
      else if (v.fresh && !isRecordedStatement(s)) remember.push(verificationEntry(v, now));
    }
    const commit = () =>
      withStateLock(this.o.dir, (): AdmitResult => {
        for (const v of used.values()) {
          const why = this.stillValid(v);
          if (why) return this.refusal(why, v.approval.statement.kind, v.digest);
        }
        // a recorded directory revoked or re-enrolled since it was found
        for (const r of recorded) {
          const current = this.recordedDirectory(r.root, this.keys.readSafe()?.epoch ?? "");
          if (typeof current !== "object" || current.digest !== r.digest)
            return this.refusal("revoked", "directory", r.digest);
        }
        if (!this.signed.fits(remember, now)) {
          const first = remember[0] as VerifiedStatement;
          const kind = (used.get(first.digest) as Verified).approval.statement.kind;
          return this.refusal(
            "full",
            kind,
            first.digest,
            false,
            "This computer has too many remembered approvals; revoke some on the device page.",
          );
        }
        if (!this.replay.spend(spend, now)) {
          const first = [...used.values()].find((v) => v.approval.statement.lifetime === "call");
          return this.refusal(
            "replayed",
            first?.approval.statement.kind ?? "outside-sandbox",
            first?.digest,
          );
        }
        this.commitCounts([...used.values()], remember, now);
        return { ok: true, admitted };
      });
    return { ok: true, commit, verified: [...used.values()] };
  }

  /**
   * Checks a host service start (spec §6.1 phase 2, §6.10). A device with an owner needs, among
   * `approvals`, a `host-service` call for exactly this service, files and arguments, the machine
   * consent answering exactly this start (alone or with the host-services switch, and applied on
   * this machine), or a delegation listing the service; without enrolled keys every start is
   * refused (`missing`, "Connect a signing key", the kernel's `signature_unavailable`: no
   * deployment-trusted fallback). Checked before the owner's consent dialog, so a forged approval
   * never shows one; nothing is spent here.
   *
   * `commit` (synchronous, under the state lock) checks every statement again and spends it: a
   * call's nonce, or for a machine consent a start marker, so the same consent starts the service
   * once. The caller runs it only when the start is admitted, in the turn that commits the launch,
   * so a start refused for the owner's consent leaves the approval usable for the retry. A refusal
   * is logged and reported.
   */
  async admitHostStart(
    o: {
      service: string;
      digest: string;
      entry: string;
      args: readonly string[];
      approvals?: readonly SignedApproval[];
    },
    now: number = this.now(),
  ): Promise<HostStartCheck> {
    let file: ReturnType<KeyStore["read"]>;
    try {
      file = this.keys.read();
    } catch {
      file = undefined;
    }
    // a device with an owner and no (trusted) enrolled key starts nothing outside the sandbox
    if (!file || file.keys.length === 0)
      return this.reported(this.refusal("missing", "host-service", undefined, true));
    const prepared = await this.prepareWidening(
      { hostStart: { service: o.service, digest: o.digest, entry: o.entry, args: o.args } },
      {
        writeRoots: [],
        privateHosts: [],
        publicNetwork: "open",
        ...(o.approvals && o.approvals.length > 0 && { approvals: [...o.approvals] }),
      },
      now,
    );
    if (!prepared.ok) return this.reported(prepared);
    const verified = prepared.verified ?? [];
    // a machine consent admitting the start: spent by a marker of its own, once per consent
    const consents = await Promise.all(
      verified
        .filter((v) => v.approval.statement.kind === "machine-consent")
        .map(async (v) => ({ v, marker: await startMarker(v.digest) })),
    );
    for (const { v, marker } of consents)
      if (this.replay.seen(marker))
        return this.reported(this.refusal("replayed", "host-service", v.digest));
    // the sign count is checked at the first verification (the coordinator's ruling): a start
    // call checked now but refused for the owner's consent is remembered as verified, so the retry
    // with the same statement (after the person signed the consent, a newer count) passes; only
    // when it fits, so a count is never raised without the remembered one to go with it
    const fresh = verified.filter((v) => v.fresh && v.approval.statement.lifetime === "call");
    const remember = fresh.map((v) => verificationEntry(v, now));
    if (remember.length > 0)
      try {
        withStateLock(this.o.dir, () => {
          if (this.signed.fits(remember, now)) this.commitCounts(fresh, remember, now);
        });
      } catch {
        // not remembered: a retry verifies against the key's latest count
      }
    return {
      ok: true,
      commit: () =>
        withStateLock(this.o.dir, (): AdmitResult => {
          for (const { v, marker } of consents) {
            // the consent was applied on this machine (delivered as its recorded statement)
            const applied = this.replay
              .list()
              .some(
                (n) =>
                  n.applied === true &&
                  n.nonce === v.approval.statement.nonce &&
                  n.operationId === `record:${v.digest}`,
              );
            if (!applied)
              return this.reported(
                this.refusal(
                  "missing",
                  "host-service",
                  v.digest,
                  false,
                  "The machine consent for this start was not applied on this computer.",
                ),
              );
            if (this.replay.seen(marker))
              return this.reported(this.refusal("replayed", "host-service", v.digest));
          }
          const r = prepared.commit();
          if (!r.ok) return this.reported(r);
          const markers = consents.map(({ v, marker }) => ({
            nonce: marker,
            expiresAt: v.approval.statement.expiresAt,
          }));
          if (!this.replay.spend(markers, now))
            return this.reported(this.refusal("replayed", "host-service", consents[0]?.v.digest));
          return r;
        }),
    };
  }

  /**
   * A host service asked to verify past the rate (`rate_limited`, spec §6.10): logged and reported
   * for the kernel's audit, once per second (the caller's window).
   */
  reportRateLimited(service: string): void {
    this.note({ op: "signature.refused", detail: `refused verifies of ${service}: rate_limited` });
    this.report({ kind: "host-call", reason: "rate_limited" });
  }

  /** The keys epoch now (undefined without a live pinned key): a revive needs the same one. */
  keysEpoch(): string | undefined {
    const file = this.keys.readSafe();
    return file?.keys.length ? file.epoch : undefined;
  }

  /**
   * Verifies a signed statement for the running host service `service` (§6.10 `verify`): a
   * `host-call` of this service or a delegation listing it, against the pinned keys, the
   * enrollment, revocations and the replay store (a call is spent here, once). The result echoes
   * the statement digest; a delegation answers its scope for this service. A refusal is logged and
   * reported.
   */
  async verifyForService(
    service: string,
    approval: SignedApproval,
    now: number = this.now(),
  ): Promise<ServiceVerifyResult> {
    const refuse = (
      reason: VerifyReason,
      kind: ApprovalKind,
      digest?: string,
    ): ServiceVerifyResult => {
      this.noteRefused(kind, reason, digest);
      this.report({ kind, reason, ...(digest !== undefined && { digest }) });
      return { valid: false, reason, ...(digest !== undefined && { digest }) };
    };
    const kind = approvalKindOf(approval);
    const file = this.keys.readSafe();
    if (!file || file.keys.length === 0) {
      let digest: string | undefined;
      try {
        digest = await statementDigestId(approval.statement);
      } catch {
        // malformed: no digest to name
      }
      return refuse(digest === undefined ? "malformed" : "unknown_key", kind, digest);
    }
    const ctx = {
      ...this.o.context(),
      keys: file.keys,
      retired: [],
      epoch: file.epoch,
      now,
      enrolledAt: file.enrolledAt,
    };
    const out = await this.verify(approval, { service }, ctx, undefined);
    if (!out.ok) return refuse(out.reason, kind, out.digest);
    const v = out.v;
    const s = v.approval.statement;
    const committed = withStateLock(this.o.dir, (): VerifyReason | null => {
      const why = this.stillValid(v);
      if (why) return why;
      if (s.lifetime === "call") {
        // a host-call is used once: spent at its first verify
        if (!this.replay.spend([{ nonce: s.nonce, expiresAt: s.expiresAt }], now))
          return "replayed";
        this.commitCounts([v], [], now);
        return null;
      }
      const remember = v.fresh ? [verificationEntry(v, now)] : [];
      // a delegation not remembered (the store is full) verifies now and against the key's
      // latest count later
      this.commitCounts([v], this.signed.fits(remember, now) ? remember : [], now);
      return null;
    });
    if (committed) return refuse(committed, s.kind, v.digest);
    const key = file.keys.find((k) => k.keyId === v.keyId) as PinnedKey;
    const claims = {
      valid: true as const,
      digest: v.digest,
      service,
      issuedAt: s.issuedAt,
      expiresAt: s.expiresAt,
      keyId: v.keyId,
      clientName: key.clientName,
    };
    if (s.kind === "host-call")
      return {
        ...claims,
        ...(s.conversationId !== undefined && { conversationId: s.conversationId }),
        kind: "host-call",
        scope: s.scope ?? null,
        lifetime: "call",
      };
    const body = parseDelegationBody(s.subject);
    const scope = body.serviceScopes?.[service];
    return {
      ...claims,
      ...(body.conversationId !== undefined && { conversationId: body.conversationId }),
      ...(body.taskId !== undefined && { taskId: body.taskId }),
      kind: "delegation",
      lifetime: s.lifetime === "device" ? "device" : "conversation",
      ...(scope !== undefined && { scope }),
    };
  }

  /** Calls `cb` with every signature refusal to report to the kernel (`signature.refused`). */
  onRefusal(cb: (e: DeviceSignatureRefused) => void): () => void {
    this.refusalListeners.add(cb);
    return () => this.refusalListeners.delete(cb);
  }

  private report(e: Omit<DeviceSignatureRefused, "type">): void {
    for (const cb of this.refusalListeners)
      try {
        cb({ type: "signature.refused", ...e });
      } catch {
        // a report never changes the refusal
      }
  }

  /** `r` (a refusal), reported to the kernel. */
  private reported<R extends AdmitResult>(r: R): R {
    if (!r.ok)
      this.report({
        kind: r.kind,
        reason: r.reason,
        ...(r.digest !== undefined && { digest: r.digest }),
      });
    return r;
  }

  /**
   * Remembers which keys and statements admitted the operation `ref` through a delegation, so a
   * removal of the key or a revocation of the delegation stops it at once (Review Focus 6).
   */
  track(ref: SandboxOperationRef, admitted: readonly Admission[]): void {
    const by = admitted.filter((a) => a.via === "delegation");
    if (by.length === 0) return;
    this.delegated.set(ref.operationId, {
      ref,
      keyIds: new Set(by.map((a) => a.keyId)),
      digests: new Set(by.map((a) => a.digest)),
    });
    // never evicted: admission refuses a new one past DELEGATED_OPERATIONS_MAX instead, and
    // every end (an exec's answer, a background task's end) untracks it
  }

  /** The operation ended: nothing to stop for it any more. */
  untrack(operationId: string): void {
    this.delegated.delete(operationId);
  }

  /** Calls `cb` with the operations to stop when a key or a delegation is revoked. */
  onRevokedOperations(cb: (refs: SandboxOperationRef[]) => void): () => void {
    this.revokedListeners.add(cb);
    return () => this.revokedListeners.delete(cb);
  }

  /** Stops the operations admitted by delegations of `keyIds` or of `digests`. */
  revokeAdmitted(r: { keyIds?: readonly string[]; digests?: readonly string[] }): void {
    const refs: SandboxOperationRef[] = [];
    for (const [id, t] of this.delegated) {
      const hit =
        (r.keyIds ?? []).some((k) => t.keyIds.has(k)) ||
        (r.digests ?? []).some((d) => t.digests.has(d));
      if (!hit) continue;
      refs.push(t.ref);
      this.delegated.delete(id);
    }
    if (refs.length === 0) return;
    for (const cb of this.revokedListeners)
      try {
        cb(refs);
      } catch {
        // a listener never fails the revocation
      }
  }

  /**
   * Follows the pinned keys: a key removed on the machine (`keys remove`, another process) stops
   * the operations its delegations admitted. The caller closes it.
   */
  watchKeys(o: { pollMs?: number } = {}): { close(): void } {
    const snapshot = () => {
      const f = this.keys.readSafe();
      return { epoch: f?.epoch, ids: new Set((f?.keys ?? []).map((k) => k.keyId)) };
    };
    let known = snapshot();
    return this.keys.watch(() => {
      const now = snapshot();
      // a new enrollment (or no keys at all) is a clean slate: every delegation is gone
      const reenrolled = now.epoch !== known.epoch;
      const gone = reenrolled
        ? [...this.delegated.values()].flatMap((t) => [...t.keyIds])
        : [...known.ids].filter((k) => !now.ids.has(k));
      known = now;
      if (gone.length > 0) this.revokeAdmitted({ keyIds: gone });
    }, o);
  }

  /**
   * The `signed` operation (§5.4): revocations, a deferred verification, or one recorded statement
   * verified with its delivery window and applied once (`machine-consent` never over `never`,
   * `machine-consent-remove`, `key-add`, `key-remove`, a project's `directory`).
   */
  async applySigned(op: DeviceSignedOp, now: number = this.now()): Promise<DeviceSignedResult> {
    if (op.type === "revocations") {
      // a digest of a statement this machine has a record of is kept until it expires; one it
      // never saw is kept apart and capped, so the revocations cannot crowd out the known ones
      const entries = op.digests.map((digest) => this.revokedEntry(digest));
      this.revocations.revokeDigests(entries, now);
      // a revoked statement is no longer remembered: its room is free again
      try {
        this.signed.forget(op.digests);
      } catch {
        // an unwritable file: the revocation alone already refuses them
      }
      this.note({
        op: "signed.revocations",
        detail: `revoked ${op.digests.length} signed statement(s)`,
      });
      this.revokeAdmitted({ digests: op.digests });
      return { applied: true };
    }
    const a = op.approval;
    const file = this.keys.readSafe();
    const keys = file?.keys ?? [];
    const ctx = {
      ...this.o.context(),
      keys,
      retired: [],
      epoch: file?.epoch ?? "none",
      now,
      enrolledAt: file?.enrolledAt,
    };
    if (op.type === "remember") {
      const s = a.statement;
      if (!isDeferredStatement(s)) return { applied: false, reason: "malformed" };
      // Verify the assertion now, but leave the operation binding and nonce spend to actual use.
      const expect =
        s.kind === "delegation"
          ? { kind: s.kind }
          : { kind: s.kind, subject: s.subject, lifetime: s.lifetime };
      const checked = await this.verify(a, { expect }, ctx, undefined, false, true);
      if (!checked.ok) {
        this.noteRefused(s.kind, checked.reason, checked.digest);
        return { applied: false, reason: checked.reason };
      }
      const v = checked.v;
      await this.o.beforeApply?.();
      return withStateLock(this.o.dir, (): DeviceSignedResult => {
        const why = this.stillValid(v);
        if (why) return { applied: false, reason: why };
        if (this.signed.verified(v.digest, v.keyId)) return { applied: true };
        if (this.replay.seen(s.nonce)) return { applied: false, reason: "replayed" };
        const entry = verificationEntry(v, now);
        if (!this.signed.fits([entry], now)) return { applied: false, reason: "full" };
        this.keys.setSignCount(v.keyId, v.newSignCount);
        if (!this.signed.remember([entry], now)) return { applied: false, reason: "full" };
        return { applied: true };
      });
    }
    let digest: string | undefined;
    try {
      digest = await statementDigestId(a.statement);
    } catch {
      // malformed: refused below
    }
    // a redelivery of the same record (its answer lost) applies again; another use is a replay
    const out = await this.verify(a, { recorded: true }, ctx, digest && `record:${digest}`);
    if (!out.ok) {
      this.noteRefused(a.statement.kind, out.reason, out.digest);
      return { applied: false, reason: out.reason };
    }
    const v = out.v;
    const key = keys.find((k) => k.keyId === v.keyId) as PinnedKey;
    const signer: SignedBy = {
      keyId: key.keyId,
      clientName: key.clientName,
      fingerprint: await keyFingerprint(key.publicKeySpki),
    };
    await this.o.beforeApply?.();
    // checked again and applied under one state lock: a revocation, a never or a new enrollment
    // on the machine after the verification is seen here, and nothing lands in between
    const result = withStateLock(this.o.dir, (): DeviceSignedResult => {
      const why = this.stillValid(v);
      if (why) return { applied: false, reason: why };
      if (
        !this.replay.spend(
          [{ nonce: a.statement.nonce, expiresAt: null, operationId: `record:${v.digest}` }],
          now,
        )
      )
        return { applied: false, reason: "replayed" };
      this.commitCounts([v], [], now);
      const result = this.applyRecorded(v, signer, now);
      if (result.applied && a.statement.kind === "machine-consent")
        this.replay.markConsentApplied(a.statement.nonce, v.digest);
      return result;
    });
    if (result.applied === false && result.reason !== "never")
      this.noteRefused(a.statement.kind, result.reason, v.digest);
    this.note({
      op: "signed.record",
      detail:
        result.applied === true
          ? `applied ${a.statement.kind} ${a.statement.subject.slice(0, 300)}`
          : `not applied ${a.statement.kind}: ${result.reason}`,
      signatures: [{ keyId: v.keyId, kind: a.statement.kind, digest: v.digest }],
      signedBy: signer,
    });
    return result;
  }

  /**
   * Why a verified statement no longer holds against the stores as they are now (under the
   * state lock, just before it is used), or null: another enrollment, its key gone, its digest
   * revoked, or a revocation of its subject or key since (with the clock-skew margin).
   */
  private stillValid(v: Verified): VerifyReason | null {
    const file = this.keys.readSafe();
    if (!file || file.epoch !== v.epoch) return "revoked";
    const held = v.retired
      ? file.retired.find((r) => r.key.keyId === v.keyId)?.key
      : file.keys.find((k) => k.keyId === v.keyId);
    if (!held) return "unknown_key";
    if (this.revocations.isRevoked(v.digest)) return "revoked";
    const s = v.approval.statement;
    const at = this.revocations.revokedBefore(s, v.retired ? undefined : v.keyId);
    if (at !== undefined && s.issuedAt < at + CLOCK_SKEW_MS) return "revoked";
    // A concurrent delivery may have stored this exact proof before the key advanced.
    // Only a digest still new under the lock must meet the current counter.
    const count = assertedCount(v.approval);
    if (
      v.fresh &&
      count !== 0 &&
      count < held.signCount &&
      !this.signed.verified(v.digest, v.keyId)
    )
      return "bad_signature";
    return null;
  }

  private applyRecorded(v: Verified, signer: SignedBy, now: number): DeviceSignedResult {
    const s = v.approval.statement;
    const consent = this.o.consent;
    switch (s.kind) {
      case "machine-consent": {
        if (!consent) throw new Error("This program keeps no consent to record it in");
        const q = parseMachineConsentSubject(s.subject);
        const f = consent.readFile();
        if ("switch" in q && q.switch === "outside-sandbox") {
          // never stays local: only the machine changes it
          if (f.outsideSandbox === "never") return { applied: false, reason: "never" };
          consent.set("outsideSandbox", "on", signer);
          this.dropPrompt({ kind: "outside-sandbox" });
          return { applied: true };
        }
        const svc = q as { service: string; digest: string; entry: string };
        if (f.hostServices === "never") return { applied: false, reason: "never" };
        // the combined form: the approval and the switch in one write
        if ("switch" in q)
          consent.allowServiceWithSwitch(svc.service, svc.digest, svc.entry, signer);
        else consent.allowService(svc.service, svc.digest, svc.entry, signer);
        this.dropPrompt({ serviceId: svc.service, digest: svc.digest, entry: svc.entry });
        return { applied: true };
      }
      case "machine-consent-remove": {
        if (!consent) throw new Error("This program keeps no consent to record it in");
        const q = parseMachineConsentSubject(s.subject);
        if ("switch" in q && q.switch === "outside-sandbox") {
          if (consent.readFile().outsideSandbox === "on") consent.set("outsideSandbox", "off");
        } else {
          const svc = q as { service: string };
          consent.revokeService(svc.service);
          if ("switch" in q && consent.readFile().hostServices === "on")
            consent.set("hostServices", "off");
        }
        // every applied signed removal records its time, whatever the switch was
        for (const subject of revocationSubjects(s))
          this.revocations.revokeSubject(subject as never, now);
        return { applied: true };
      }
      case "key-add": {
        const key = parseSigningKeySubject(s.subject);
        this.keys.add({ ...key, signCount: 0 });
        return { applied: true };
      }
      case "key-remove": {
        // retired, not forgotten: the remembered approvals it signed before now stay (§5.4)
        this.keys.remove(s.subject, now);
        this.revocations.revokeKey(s.subject, now);
        this.revocations.revokeSubject(`key:${s.subject}`, now);
        this.revokeAdmitted({ keyIds: [s.subject] });
        return { applied: true };
      }
      case "directory": {
        this.signed.recordDirectory({
          root: s.subject,
          digest: v.digest,
          keyId: v.keyId,
          issuedAt: s.issuedAt,
          keysEpoch: s.keysEpoch,
        });
        return { applied: true };
      }
      default:
        // the verifier's `recorded` binding admits recorded statements only
        return { applied: false, reason: "malformed" };
    }
  }

  private dropPrompt(
    subject: { kind: "outside-sandbox" } | { serviceId: string; digest: string; entry: string },
  ): void {
    try {
      this.o.prompts?.dropAnswered(subject);
    } catch {
      // a prompts file it cannot read keeps its copy; the switch is what counts
    }
  }

  /** The verdict on one approval, against the pinned keys and the machine's stores. */
  private async verify(
    a: SignedApproval,
    binding: VerifyBinding,
    ctx: SignatureContext & {
      keys: PinnedKey[];
      retired: readonly RetiredKey[];
      epoch: string;
      now: number;
      enrolledAt: number | undefined;
    },
    /** Who may use the statement's nonce again (the same operation), or a function of its digest. */
    useIdOf: string | undefined | ((digest: string) => string),
    /** Whether a key retired after the statement was issued may verify it (remembered only). */
    allowRetired = false,
    rememberDelivery = false,
  ): Promise<VerifyOutcome> {
    let digest: string;
    try {
      digest = await statementDigestId(a.statement);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const useId = typeof useIdOf === "function" ? useIdOf(digest) : useIdOf;
    // a statement verified before keeps the count it was verified with (the sign-count ruling)
    // (a call is remembered only when its first verification did not use it: a host start
    // refused for the owner's consent, retried with the same statement)
    const remembered = !isRecordedStatement(a.statement)
      ? this.signed.verified(digest, a.keyId)
      : undefined;
    // a retired key verifies only a remembered approval this machine had already verified with it
    // before its removal: never a statement first seen afterwards, whatever date it carries (a
    // backdated one included); its removal time then refuses nothing it approved earlier (the
    // point of retiring it), the subjects' times still do
    const retired =
      allowRetired && remembered && !ctx.keys.some((k) => k.keyId === a.keyId)
        ? ctx.retired.find(
            (r) =>
              r.key.keyId === a.keyId &&
              remembered.verifiedAt < r.removedAt &&
              a.statement.issuedAt < r.removedAt,
          )
        : undefined;
    const candidates = retired ? [...ctx.keys, retired.key] : ctx.keys;
    const keys = remembered
      ? candidates.map((k) => (k.keyId === a.keyId ? { ...k, signCount: remembered.signCount } : k))
      : candidates;
    let r: Awaited<ReturnType<typeof verifySignedApproval>>;
    try {
      r = await verifySignedApproval(a, {
        ...binding,
        keys,
        origin: ctx.origin,
        rpId: ctx.rpId,
        orgId: ctx.orgId,
        deviceId: ctx.deviceId,
        now: ctx.now,
        // the enrollment is bound by the keys epoch the statement names, exactly
        keysEpoch: ctx.epoch,
        // Late delivery can acknowledge a verified call even after use. Never reset its spend.
        seen: (nonce) => !(rememberDelivery && remembered) && this.replay.seen(nonce, useId),
        revokedBefore: (s) => this.revocations.revokedBefore(s, retired ? undefined : a.keyId),
      } as Parameters<typeof verifySignedApproval>[1]);
    } catch {
      return { ok: false, reason: "malformed", digest };
    }
    if (!r.valid) return { ok: false, reason: r.reason, digest };
    if (this.revocations.isRevoked(digest)) return { ok: false, reason: "revoked", digest };
    return {
      ok: true,
      v: {
        approval: a,
        digest,
        keyId: r.keyId,
        newSignCount: r.newSignCount,
        fresh: remembered === undefined,
        epoch: ctx.epoch,
        retired: retired !== undefined,
      },
    };
  }

  /**
   * A recorded project directory for exactly `root`, recorded under the current enrollment `epoch`
   * and not revoked since; `earlier` when one was recorded under an earlier enrollment (it must be
   * signed again).
   */
  private recordedDirectory(root: string, epoch: string): Admission | "earlier" | undefined {
    const d = this.signed.directories().find((x) => x.root === root);
    if (!d) return this.signed.isStale(root) ? "earlier" : undefined;
    if (d.keysEpoch !== epoch) return "earlier";
    if (this.revocations.isRevoked(d.digest)) return undefined;
    // its key's removal does not refuse it: a remembered approval stays until revoked (§5.4)
    const revokedAt = this.revocations.revokedBefore(
      { kind: "directory", subject: root },
      undefined,
    );
    if (revokedAt !== undefined && d.issuedAt < revokedAt + CLOCK_SKEW_MS) return undefined;
    return { keyId: d.keyId, kind: "directory", digest: d.digest, via: "recorded" };
  }

  private commitCounts(used: Verified[], remember: VerifiedStatement[], now: number): void {
    for (const v of used)
      if (v.fresh && !v.retired) this.keys.setSignCount(v.keyId, v.newSignCount);
    try {
      // checked to fit just before, under the same lock
      this.signed.remember(remember, now);
    } catch {
      // an unwritable file: the next use verifies against the key's latest count
    }
  }

  /** How a revoked `digest` is kept: until its known expiry, or apart when the machine never saw it. */
  private revokedEntry(digest: string): {
    digest: string;
    until: number | null;
    unknown?: true;
  } {
    let f: ReturnType<SignedStore["read"]>;
    try {
      f = this.signed.read();
    } catch {
      return { digest, until: null };
    }
    const verified = f.verified.find((v) => v.digest === digest);
    if (verified) return { digest, until: verified.expiresAt };
    if (f.directories.some((d) => d.digest === digest)) return { digest, until: null };
    return { digest, until: null, unknown: true };
  }

  /**
   * The widening parts of an operation, each write root deduplicated and resolved exactly as the
   * backend resolves it (`resolveMachinePath`). A root reached through a link, or one that cannot
   * be resolved, is refused (`link`): a signature, a delegation root and the base name the
   * directory itself, and the backend refuses such a root too (`effectiveWriteRoots`), so
   * nothing admitted here is written elsewhere.
   */
  private async partsOf(
    op: WideningOp,
    rules: OperationRules | undefined,
  ): Promise<{ parts: Part[] } | { link: string }> {
    const parts: Part[] = [];
    if (rules) {
      if (rules.writeRoots !== "instance") {
        const base = this.o.baseRoots();
        for (const path of new Set(rules.writeRoots)) {
          let resolved: string;
          try {
            resolved = resolveMachinePath(path);
          } catch {
            return { link: path };
          }
          if (resolved !== path) return { link: path };
          if (!base.some((b) => within(path, b))) parts.push({ kind: "directory", path });
        }
      }
      for (const host of new Set(rules.privateHosts)) parts.push({ kind: "private-host", host });
      if (rules.outsideSandbox === true) {
        if (!op.exec)
          // nothing but an exec runs outside the sandbox: a file operation stays inside
          parts.push({ kind: "outside-sandbox", subject: "" });
        else parts.push({ kind: "outside-sandbox", subject: await outsideSandboxSubject(op.exec) });
      }
    }
    if (op.hostStart) {
      const { service, digest, entry, args } = op.hostStart;
      // the start's arguments are bound with its files
      const argsDigest = await hostServiceArgsDigest(args);
      parts.push({
        kind: "host-service",
        service,
        digest,
        entry,
        argsDigest,
        subject: await hostServiceStartSubject({ filesDigest: digest, argsDigest }),
      });
    }
    return { parts };
  }

  private refusal(
    reason: SignedAdmissionReason,
    kind: ApprovalKind,
    digest?: string,
    noKeys = false,
    text?: string,
  ): Exclude<AdmitResult, { ok: true }> {
    this.noteRefused(kind, reason, digest);
    return {
      ok: false,
      reason,
      kind,
      ...(digest !== undefined && { digest }),
      message: signedApprovalRefusalMessage(
        { reason, kind },
        text ?? refusalText(reason, kind, noKeys),
      ),
    };
  }

  private noteRefused(
    kind: ApprovalKind,
    reason: SignedAdmissionReason,
    digest?: string,
    host?: string,
  ): void {
    this.note({
      op: "signature.refused",
      detail: host
        ? `The remembered approval for ${host} was refused (${reason}). Please remove and re-approve it on the device page.`
        : `refused ${kind}: ${reason}`,
      ...(digest !== undefined && { signatures: [{ keyId: "", kind, digest }] }),
    });
  }

  private note(e: Omit<CommandLogEntry, "time" | "tag" | "actor" | "exitCode">): void {
    try {
      this.o.log?.append({
        time: new Date().toISOString(),
        tag: null,
        actor: null,
        exitCode: null,
        ...e,
      });
    } catch {
      // the local log never fails a check
    }
  }
}

/**
 * The replay store's marker of a machine consent used as a start approval: 22 base64url
 * characters of the SHA-256 of `start:<digest>`, apart from every statement nonce.
 */
async function startMarker(digest: string): Promise<string> {
  const bytes = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(`start:${digest}`)),
  );
  return Buffer.from(bytes).toString("base64url").slice(0, 22);
}

/** The kind an approval claims, for a refusal report (a malformed one: a host call). */
function approvalKindOf(a: SignedApproval): ApprovalKind {
  const k = (a as { statement?: { kind?: unknown } }).statement?.kind;
  return typeof k === "string" && (APPROVAL_KINDS as readonly string[]).includes(k)
    ? (k as ApprovalKind)
    : "host-call";
}

/**
 * What an approval must be to admit `part`, or undefined when `a` is not a candidate (another
 * kind or subject): a conversation's directory; a private host for the conversation or the device;
 * a call for outside the sandbox; for a host start, a call for exactly this service and files, or
 * the machine consent (alone, or with the host-services switch) answering exactly this start.
 */
function candidate(
  part: Part,
  a: SignedApproval,
): { kind: Exclude<ApprovalKind, "delegation">; subject: string; lifetime: Lifetime } | undefined {
  const s = a.statement;
  if (part.kind === "host-service" && s.kind === "machine-consent") {
    const q = {
      service: part.service,
      digest: part.digest,
      entry: part.entry,
      argsDigest: part.argsDigest,
    };
    const forms = [
      machineConsentSubject(q),
      machineConsentSubject({ switch: "host-services", ...q }),
    ];
    return forms.includes(s.subject)
      ? { kind: "machine-consent", subject: s.subject, lifetime: "device" }
      : undefined;
  }
  if (s.kind !== part.kind) return undefined;
  switch (part.kind) {
    case "directory":
      return s.subject === part.path
        ? { kind: "directory", subject: part.path, lifetime: "conversation" }
        : undefined;
    case "private-host":
      if (s.subject !== part.host) return undefined;
      return {
        kind: "private-host",
        subject: part.host,
        lifetime: s.lifetime === "device" ? "device" : "conversation",
      };
    case "outside-sandbox":
      return s.subject === part.subject && part.subject !== ""
        ? { kind: "outside-sandbox", subject: part.subject, lifetime: "call" }
        : undefined;
    case "host-service":
      return s.subject === part.subject && s.service === part.service
        ? { kind: "host-service", subject: part.subject, lifetime: "call" }
        : undefined;
  }
}

function delegationRequest(part: Part): Parameters<typeof delegationAdmits>[1] {
  switch (part.kind) {
    case "directory":
      return { kind: "directory", path: part.path };
    case "private-host":
      return { kind: "private-host", host: part.host };
    case "outside-sandbox":
      return { kind: "outside-sandbox" };
    case "host-service":
      return { kind: "host-service", service: part.service };
  }
}
