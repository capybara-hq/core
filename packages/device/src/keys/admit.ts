/**
 * The machine's signature checks (device model simplification design §5.4, §6.1 phase 2): every
 * widening part of an operation's rules is admitted only by a signed approval of a pinned key, a
 * recorded project directory or a delegation, verified here in the program process before the
 * operation reaches a backend, a consent dialog or a worker. Recorded statements (machine consent,
 * keys, project directories) and revocations arrive as the `signed` operation.
 */

import {
  type ApprovalKind,
  type DelegationBody,
  type DeviceSignedOp,
  type DeviceSignedResult,
  delegationAdmits,
  isRecordedStatement,
  keyFingerprint,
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
import type { CommandLog, CommandLogEntry } from "../command-log.js";
import type { ConsentStore, SignedBy } from "../consent/consent-store.js";
import type { PromptsQueue } from "../consent/prompts-queue.js";
import { KeyStore, type RetiredKey } from "./key-store.js";
import { ReplayStore, type SpentNonce } from "./replay-store.js";
import { Revocations, revocationSubjects } from "./revocations.js";
import { SignedStore, type VerifiedStatement } from "./signed-store.js";

/** What a machine without pinned keys says for a widening part (Global Constraints). */
export const NO_KEY_TEXT = "Connect a signing key: run capybara-device keys add on the computer.";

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
  operationId?: string;
  exec?: {
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs: number;
    background?: { outputPath: string; retainUntilMs: number };
  };
  hostStart?: { service: string; digest: string };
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

type Part =
  | { kind: "directory"; path: string }
  | { kind: "private-host"; host: string }
  | { kind: "outside-sandbox"; subject: string }
  | { kind: "host-service"; service: string; digest: string };

/** A verified statement, not yet committed (nonce spent, sign count stored). */
interface Verified {
  approval: SignedApproval;
  digest: string;
  keyId: string;
  newSignCount: number;
  /** First verification (no remembered count used): its count is stored. */
  fresh: boolean;
}

type VerifyOutcome =
  | { ok: true; v: Verified }
  | { ok: false; reason: VerifyReason; digest?: string };

const within = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** The text after a refusal's head, for the machine's log and the provider's relay. */
function refusalText(reason: SignedAdmissionReason, kind: ApprovalKind, noKeys: boolean): string {
  if (noKeys) return NO_KEY_TEXT;
  if (reason === "missing")
    return `This machine needs the person's signature to allow this ${kind}; none admits it.`;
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

  /**
   * Admits the widening parts of `rules` for `op` at `now` (§5.4): each write root beyond the base
   * needs a `directory` approval (lifetime `conversation`), a recorded project directory or a
   * delegation admitting it; each private host a `private-host` approval or a delegation; running
   * outside the sandbox an `outside-sandbox` approval whose subject is this exec's, or a delegation
   * with that kind; a host start a `host-service` approval for exactly this service and files, or a
   * delegation listing the service. The first part refused refuses the operation. On success the
   * `call` nonces are spent and fresh sign counts stored.
   */
  async admitWidening(
    op: WideningOp,
    rules: OperationRules | undefined,
    now: number = this.now(),
  ): Promise<AdmitResult> {
    const parts = await this.partsOf(op, rules);
    if (parts.length === 0) return { ok: true, admitted: [] };
    const file = this.keys.readSafe();
    const keys = file?.keys ?? [];
    if (keys.length === 0) {
      const kind = (parts[0] as Part).kind;
      return this.refusal("missing", kind, undefined, true);
    }
    const approvals = rules?.approvals ?? [];
    const ctx = {
      ...this.o.context(),
      keys,
      retired: file?.retired ?? [],
      now,
      enrolledAt: file?.enrolledAt,
    };
    // each delegation verified at most once per operation
    const delegations: { a: SignedApproval; out: Promise<VerifyOutcome> }[] = approvals
      .filter((a) => a.statement.kind === "delegation")
      .map((a) => ({
        a,
        out: this.verify(a, { expect: { kind: "delegation" } }, ctx, op.operationId),
      }));
    const used = new Map<string, Verified>();
    const admitted: Admission[] = [];
    for (const part of parts) {
      let firstFailure: { reason: VerifyReason; digest?: string } | undefined;
      let ok: Admission | undefined;
      for (const a of approvals) {
        const lifetime = expectedLifetime(part, a);
        if (lifetime === undefined) continue;
        const subject = part.kind === "host-service" ? part.digest : subjectOf(part);
        // a remembered approval (a private host, a conversation's directory) still verifies with
        // a key retired after it was signed; a call never does
        const out = await this.verify(
          a,
          { expect: { kind: part.kind, subject, lifetime } },
          ctx,
          op.operationId,
          lifetime !== "call",
        );
        if (out.ok) {
          used.set(out.v.digest, out.v);
          ok = { keyId: out.v.keyId, kind: part.kind, digest: out.v.digest, via: "approval" };
          break;
        }
        firstFailure ??= out;
      }
      if (!ok && part.kind === "directory")
        ok = this.recordedDirectory(part.path, file?.enrolledAt);
      if (!ok)
        for (const d of delegations) {
          const out = await d.out;
          if (!out.ok) {
            firstFailure ??= out;
            continue;
          }
          const body: DelegationBody = parseDelegationBody(d.a.statement.subject);
          if (!delegationAdmits(body, delegationRequest(part), now)) continue;
          used.set(out.v.digest, out.v);
          ok = { keyId: out.v.keyId, kind: part.kind, digest: out.v.digest, via: "delegation" };
          break;
        }
      if (!ok)
        return this.refusal(firstFailure?.reason ?? "missing", part.kind, firstFailure?.digest);
      admitted.push(ok);
    }
    // commit: the call nonces spent (refused when spent meanwhile or the store is full), the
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
      else if (v.fresh)
        remember.push({
          digest: v.digest,
          keyId: v.keyId,
          signCount: v.newSignCount,
          expiresAt: s.lifetime === "device" && s.kind !== "delegation" ? null : s.expiresAt,
        });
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
    // bounded: the oldest admissions go first (stopping an ended operation is harmless anyway)
    while (this.delegated.size > 1024) {
      const oldest = this.delegated.keys().next();
      if (oldest.done) break;
      this.delegated.delete(oldest.value);
    }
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
    let known = new Set(this.keys.keys().map((k) => k.keyId));
    return this.keys.watch(() => {
      const now = new Set(this.keys.keys().map((k) => k.keyId));
      const gone = [...known].filter((k) => !now.has(k));
      known = now;
      if (gone.length > 0) this.revokeAdmitted({ keyIds: gone });
    }, o);
  }

  /**
   * The `signed` operation (§5.4): revocations of statement digests, or one recorded statement
   * verified with its delivery window and applied once (`machine-consent` never over `never`,
   * `machine-consent-remove`, `key-add`, `key-remove`, a project's `directory`).
   */
  async applySigned(op: DeviceSignedOp, now: number = this.now()): Promise<DeviceSignedResult> {
    if (op.type === "revocations") {
      const entries = op.digests.map((digest) => {
        const known = this.knownExpiry(digest);
        return { digest, until: known };
      });
      this.revocations.revokeDigests(entries, now);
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
    const ctx = { ...this.o.context(), keys, retired: [], now, enrolledAt: file?.enrolledAt };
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
    if (
      !this.replay.spend(
        [{ nonce: a.statement.nonce, expiresAt: null, operationId: `record:${v.digest}` }],
        now,
      )
    ) {
      this.noteRefused(a.statement.kind, "replayed", v.digest);
      return { applied: false, reason: "replayed" };
    }
    this.commitCounts([v], [], now);
    const key = keys.find((k) => k.keyId === v.keyId) as PinnedKey;
    const signer: SignedBy = {
      keyId: key.keyId,
      clientName: key.clientName,
      fingerprint: await keyFingerprint(key.publicKeySpki),
    };
    const result = this.applyRecorded(v, signer, now);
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
        // the approval first: past the limit it writes nothing and the switch stays as it was
        consent.allowService(svc.service, svc.digest, svc.entry, signer);
        if ("switch" in q) consent.set("hostServices", "on", signer);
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
      now: number;
      enrolledAt: number | undefined;
    },
    useId: string | undefined,
    /** Whether a key retired after the statement was issued may verify it (remembered only). */
    allowRetired = false,
  ): Promise<VerifyOutcome> {
    let digest: string;
    try {
      digest = await statementDigestId(a.statement);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    // a statement verified before keeps the count it was verified with (the sign-count ruling)
    const remembered =
      a.statement.lifetime !== "call" && !isRecordedStatement(a.statement)
        ? this.signed.verified(digest, a.keyId)
        : undefined;
    // a retired key verifies only what it signed before its removal; its removal time then
    // refuses nothing it signed earlier (it is the point of retiring it), the subjects' times do
    const retired =
      allowRetired && !ctx.keys.some((k) => k.keyId === a.keyId)
        ? ctx.retired.find((r) => r.key.keyId === a.keyId && a.statement.issuedAt < r.removedAt)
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
        ...(ctx.enrolledAt !== undefined && { enrolledAt: ctx.enrolledAt }),
        seen: (nonce) => this.replay.seen(nonce, useId),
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
      },
    };
  }

  /** A recorded project directory for exactly `root`, when no revocation or enrollment refuses it. */
  private recordedDirectory(root: string, enrolledAt: number | undefined): Admission | undefined {
    const d = this.signed.directories().find((x) => x.root === root);
    if (!d) return undefined;
    if (enrolledAt === undefined || d.issuedAt < enrolledAt) return undefined;
    if (this.revocations.isRevoked(d.digest)) return undefined;
    // its key's removal does not refuse it: a remembered approval stays until revoked (§5.4)
    const revokedAt = this.revocations.revokedBefore(
      { kind: "directory", subject: root },
      undefined,
    );
    if (revokedAt !== undefined && d.issuedAt < revokedAt) return undefined;
    return { keyId: d.keyId, kind: "directory", digest: d.digest, via: "recorded" };
  }

  private commitCounts(used: Verified[], remember: VerifiedStatement[], now: number): void {
    for (const v of used) if (v.fresh) this.keys.setSignCount(v.keyId, v.newSignCount);
    try {
      this.signed.remember(remember, now);
    } catch {
      // not remembered: the next use verifies against the key's latest count
    }
  }

  /** The expiry of a statement this machine verified (`null`: device lifetime, or unknown). */
  private knownExpiry(digest: string): number | null {
    try {
      return this.signed.read().verified.find((v) => v.digest === digest)?.expiresAt ?? null;
    } catch {
      return null;
    }
  }

  private async partsOf(op: WideningOp, rules: OperationRules | undefined): Promise<Part[]> {
    const parts: Part[] = [];
    if (rules) {
      if (rules.writeRoots !== "instance") {
        const base = this.o.baseRoots();
        for (const path of rules.writeRoots)
          if (!base.some((b) => within(path, b))) parts.push({ kind: "directory", path });
      }
      for (const host of rules.privateHosts) parts.push({ kind: "private-host", host });
      if (rules.outsideSandbox === true) {
        if (!op.exec)
          // nothing but an exec runs outside the sandbox: a file operation stays inside
          parts.push({ kind: "outside-sandbox", subject: "" });
        else parts.push({ kind: "outside-sandbox", subject: await outsideSandboxSubject(op.exec) });
      }
    }
    if (op.hostStart) parts.push({ kind: "host-service", ...op.hostStart });
    return parts;
  }

  private refusal(
    reason: SignedAdmissionReason,
    kind: ApprovalKind,
    digest?: string,
    noKeys = false,
  ): AdmitResult {
    this.noteRefused(kind, reason, digest);
    return {
      ok: false,
      reason,
      kind,
      ...(digest !== undefined && { digest }),
      message: signedApprovalRefusalMessage({ reason, kind }, refusalText(reason, kind, noKeys)),
    };
  }

  private noteRefused(kind: ApprovalKind, reason: SignedAdmissionReason, digest?: string): void {
    this.note({
      op: "signature.refused",
      detail: `refused ${kind}: ${reason}`,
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

function subjectOf(part: Exclude<Part, { kind: "host-service" }>): string {
  return part.kind === "directory"
    ? part.path
    : part.kind === "private-host"
      ? part.host
      : part.subject;
}

/**
 * The lifetime an approval must have to admit `part`, or undefined when `a` is not a candidate
 * (another kind or subject): a conversation's directory; a private host for the conversation or
 * the device; a call for outside the sandbox and a host start (whose service must match too).
 */
function expectedLifetime(
  part: Part,
  a: SignedApproval,
): "call" | "conversation" | "device" | undefined {
  const s = a.statement;
  if (s.kind !== part.kind) return undefined;
  switch (part.kind) {
    case "directory":
      return s.subject === part.path ? "conversation" : undefined;
    case "private-host":
      if (s.subject !== part.host) return undefined;
      return s.lifetime === "device" ? "device" : "conversation";
    case "outside-sandbox":
      return s.subject === part.subject && part.subject !== "" ? "call" : undefined;
    case "host-service":
      return s.subject === part.digest && s.service === part.service ? "call" : undefined;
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
