import { randomBytes } from "node:crypto";
import { type FSWatcher, lstatSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import {
  type ConsentState,
  DEVICE_SERVICE_ID_RE,
  MACHINE_CONSENT_EPOCH_RE,
  MACHINE_CONSENT_MAX_REVISION,
  MACHINE_CONSENT_MAX_SERVICES,
  type MachineConsent,
} from "@capybara-hq/plugin-sdk";
import { type RevocationSubject, Revocations } from "../keys/revocations.js";
import { withStateLock, writePrivate } from "../state.js";
import { CONSENT_TEXT_DIGEST, isSafeText } from "./texts.js";

/** The consent file's name in a connection's directory (`<machineDir>/connections/<deviceId>`). */
export const CONSENT_FILE = "consent.json";

/** The SDK's files digest (`deviceServiceFilesDigest`): `sha256:` and 64 lowercase hex. */
export const SERVICE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** How often {@link ConsentStore.watch} reads the file besides its change notifications. */
export const CONSENT_POLL_MS = 2_000;

/**
 * The key that answered a consent question remotely (a verified signed `machine-consent`, §5.4):
 * its id, the client's name and its fingerprint (`keyFingerprint`).
 */
export interface SignedBy {
  keyId: string;
  clientName: string;
  fingerprint: string;
}

/** A host service the owner approved, bound to the digest of its files and its entry. */
export interface ServiceApproval {
  /** `<extension>.<service>`, the device service id. */
  id: string;
  digest: string;
  /** The entry file it runs, relative to its code directory (the program the owner was shown). */
  entry: string;
  /** ISO 8601. */
  allowedAt: string;
  /** Present when a signed statement approved it, not the machine. */
  signedBy?: SignedBy;
}

/** The consent file (`connections/<deviceId>/consent.json`, 0600). */
export interface ConsentFile {
  version: 1;
  /**
   * Names this file: random, made when the file is created and kept for its life, so a deleted or
   * recreated file reports a new epoch ({@link newConsentEpoch}).
   */
  epoch: string;
  /** The digest of the consent text the owner was shown (`CONSENT_TEXT_DIGEST`). */
  textDigest: string;
  /** ISO 8601: when the file was first written. */
  consentedAt: string;
  outsideSandbox: ConsentState;
  hostServices: ConsentState;
  services: ServiceApproval[];
  /** Grows with every change, at most `MACHINE_CONSENT_MAX_REVISION` (then a new epoch). */
  revision: number;
  /** Which switch a signed statement turned on (absent: set on the machine). */
  signedBy?: { outsideSandbox?: SignedBy; hostServices?: SignedBy };
}

/** A new consent epoch: 22 characters of `A-Z a-z 0-9 _ -` (128 random bits). */
export const newConsentEpoch = (): string => randomBytes(16).toString("base64url");

/** The epoch {@link ConsentStore.readFile} reports while no file exists (never sent). */
const NO_FILE_EPOCH = "none";

/** The consent file cannot be trusted or read: everything it would allow is refused. */
export class ConsentFileError extends Error {
  constructor(file: string, why: string) {
    super(
      `Cannot use ${file}: ${why}; remove it, then allow again with capybara-device services enable`,
    );
    this.name = "ConsentFileError";
  }
}

/** An approval would exceed {@link MACHINE_CONSENT_MAX_SERVICES}; nothing was written. */
export class ConsentFullError extends Error {
  constructor() {
    super(
      `At most ${MACHINE_CONSENT_MAX_SERVICES} host services can be approved on this machine; revoke one first (capybara-device services revoke)`,
    );
    this.name = "ConsentFullError";
  }
}

/**
 * The characters a host service's file and entry paths may use (they are shown to the owner in
 * the consent dialog): letters, digits and `. _ - / @ +`, no spaces, at most 200.
 */
export const HOST_PATH_RE = /^[A-Za-z0-9._\-/@+]{1,200}$/;

/** A host service path: {@link HOST_PATH_RE}, relative, without empty, `.` or `..` segments. */
export function validHostPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    HOST_PATH_RE.test(path) &&
    isSafeText(path) &&
    path.split("/").every((s) => s !== "" && s !== "." && s !== "..")
  );
}

/** A service entry as an approval stores it ({@link validHostPath}). */
export const validServiceEntry = validHostPath;

const STATES: readonly string[] = ["on", "off", "never"];
const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

/**
 * The owner's consent on the machine for one connection (device model spec §6.1): whether approved
 * calls may run outside the sandbox, whether trusted platform plugins may run programs as the
 * owner (host services), and the host services approved, each bound to the digest of its files.
 * It is the ceiling a compromised deployment cannot exceed.
 *
 * The file lives in the connection's directory, which sandboxed work can neither read nor write.
 * It is read fresh on every check (the CLI and the running program are different processes), every
 * read-modify-write runs under the connection's state lock, and every change bumps `revision`. A
 * file that is not a private regular file of this user, or not in the format, throws
 * {@link ConsentFileError}; callers refuse on it (fail closed). No file: everything off.
 */
export class ConsentStore {
  readonly file: string;

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = join(dir, CONSENT_FILE);
  }

  /**
   * The consent as the machine reports it; throws {@link ConsentFileError}. A missing file is
   * created first (everything off, a new epoch), so the epoch reported stays the file's.
   */
  read(): MachineConsent {
    if (!this.exists()) this.initialize("off");
    const f = this.readFile();
    return Object.freeze({
      epoch: f.epoch,
      revision: f.revision,
      outsideSandbox: f.outsideSandbox,
      hostServices: f.hostServices,
      services: Object.freeze(f.services.map((s) => Object.freeze({ id: s.id, digest: s.digest }))),
    }) as MachineConsent;
  }

  /** Whether the consent file exists (in any state). */
  exists(): boolean {
    try {
      lstatSync(this.file);
      return true;
    } catch {
      return false;
    }
  }

  /** The whole file (the default when there is none); throws {@link ConsentFileError}. */
  readFile(): ConsentFile {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.empty();
      throw new ConsentFileError(this.file, (error as Error).message);
    }
    if (!st.isFile()) throw new ConsentFileError(this.file, "it is not a regular file");
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
      throw new ConsentFileError(this.file, `it belongs to another user (uid ${st.uid})`);
    if ((st.mode & 0o077) !== 0)
      throw new ConsentFileError(this.file, "other users can read or write it");
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      throw new ConsentFileError(this.file, `it is not JSON (${(error as Error).message})`);
    }
    return parseConsentFile(raw, this.file);
  }

  /**
   * Sets one switch; a change bumps the revision. `signedBy` names the key of a verified signed
   * statement that set it; set on the machine, the switch carries no signer. Turning a switch off
   * or to never is a revocation: its time is recorded, so a signed statement about the switch
   * issued before it is refused (§5.4 "Replay after revoke").
   */
  set(kind: "outsideSandbox" | "hostServices", state: ConsentState, signedBy?: SignedBy): void {
    if (!STATES.includes(state)) throw new Error(`Invalid consent state ${String(state)}`);
    // the switch and its revocation time under one lock: no signed statement is checked between
    withStateLock(this.dir, () => {
      this.update((f) => {
        const was = f.signedBy?.[kind];
        const same =
          f[kind] === state && JSON.stringify(was ?? null) === JSON.stringify(signedBy ?? null);
        return same ? undefined : withSwitchSigner({ ...f, [kind]: state }, kind, signedBy);
      });
      if (state !== "on")
        this.revoked(kind === "outsideSandbox" ? "switch:outside-sandbox" : "switch:host-services");
    });
  }

  /**
   * Records a revocation time for `subject` now, retried once. A failure throws (loudly: the
   * caller's command fails) after the consent itself was written, so the switch stays off.
   */
  private revoked(subject: RevocationSubject): void {
    const write = () => new Revocations(this.dir).revokeSubject(subject, this.now().getTime());
    try {
      write();
    } catch {
      try {
        write();
      } catch (error) {
        throw new Error(
          `The consent was changed, but the time of this revocation could not be recorded (${(error as Error).message}); fix the file and run the command again`,
        );
      }
    }
  }

  /**
   * A signed `machine-consent` for the host-services switch with a service's first start (the
   * combined form): the approval and the switch in one write.
   */
  allowServiceWithSwitch(id: string, digest: string, entry: string, signedBy: SignedBy): void {
    checkId(id);
    if (!SERVICE_DIGEST_RE.test(digest)) throw new Error(`Invalid files digest ${digest}`);
    if (!validServiceEntry(entry))
      throw new Error(`Invalid service entry ${JSON.stringify(entry)}`);
    this.update((f) => {
      const others = f.services.filter((x) => x.id !== id);
      if (others.length >= MACHINE_CONSENT_MAX_SERVICES) throw new ConsentFullError();
      return withSwitchSigner(
        {
          ...f,
          hostServices: "on",
          services: [
            ...others,
            { id, digest, entry, allowedAt: this.now().toISOString(), signedBy },
          ],
        },
        "hostServices",
        signedBy,
      );
    });
  }

  /**
   * The clean slate (ruling 1): every answer a signed statement gave is taken back (a signed
   * switch goes off, a signed service approval goes), unless `keep` says its signer is still
   * pinned (a re-enrollment keeps what the keys it pins again signed; `logout` keeps nothing).
   * What the owner set on the machine stays. True when something changed.
   */
  clearSigned(keep: (keyId: string) => boolean = () => false): boolean {
    let changed = false;
    const gone = (s: SignedBy | undefined) => s !== undefined && !keep(s.keyId);
    this.update((f) => {
      const services = f.services.filter((s) => !gone(s.signedBy));
      const outside = gone(f.signedBy?.outsideSandbox);
      const host = gone(f.signedBy?.hostServices);
      if (services.length === f.services.length && !outside && !host) return undefined;
      changed = true;
      let next: ConsentFile = {
        ...f,
        services,
        ...(outside && f.outsideSandbox === "on" && { outsideSandbox: "off" as const }),
        ...(host && f.hostServices === "on" && { hostServices: "off" as const }),
      };
      if (outside) next = withSwitchSigner(next, "outsideSandbox");
      if (host) next = withSwitchSigner(next, "hostServices");
      return next;
    });
    return changed;
  }

  /**
   * Writes the connection's first consent file with the consent text's digest, the time and the
   * owner's answer to the login question; false (nothing written) when there is one already.
   */
  initialize(hostServices: ConsentState): boolean {
    if (!STATES.includes(hostServices)) throw new Error(`Invalid consent state ${hostServices}`);
    return withStateLock(this.dir, () => {
      try {
        lstatSync(this.file);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      writePrivate(
        this.file,
        `${JSON.stringify({ ...this.empty(), epoch: newConsentEpoch(), hostServices, revision: 1 }, null, 2)}\n`,
      );
      return true;
    });
  }

  /**
   * Approves `id` with exactly `digest` and `entry`, replacing an earlier approval of the service.
   * Throws {@link ConsentFullError} (writing nothing) past {@link MACHINE_CONSENT_MAX_SERVICES}.
   */
  allowService(id: string, digest: string, entry: string, signedBy?: SignedBy): void {
    checkId(id);
    if (!SERVICE_DIGEST_RE.test(digest)) throw new Error(`Invalid files digest ${digest}`);
    if (!validServiceEntry(entry))
      throw new Error(`Invalid service entry ${JSON.stringify(entry)}`);
    this.update((f) => {
      if (
        f.services.some(
          (s) =>
            s.id === id &&
            s.digest === digest &&
            s.entry === entry &&
            JSON.stringify(s.signedBy ?? null) === JSON.stringify(signedBy ?? null),
        )
      )
        return undefined;
      const others = f.services.filter((s) => s.id !== id);
      if (others.length >= MACHINE_CONSENT_MAX_SERVICES) throw new ConsentFullError();
      return {
        ...f,
        services: [
          ...others,
          {
            id,
            digest,
            entry,
            allowedAt: this.now().toISOString(),
            ...(signedBy && { signedBy }),
          },
        ],
      };
    });
  }

  /** Removes the approval of `id`; true when there was one. */
  revokeService(id: string): boolean {
    checkId(id);
    let was = false;
    withStateLock(this.dir, () => {
      this.update((f) => {
        was = f.services.some((s) => s.id === id);
        return was ? { ...f, services: f.services.filter((s) => s.id !== id) } : undefined;
      });
      this.revoked(`service:${id}`);
    });
    return was;
  }

  /** `services revoke --all`: host services off (asked on the next request), no approvals. */
  revokeAllServices(): void {
    withStateLock(this.dir, () => {
      this.update((f) =>
        f.hostServices === "off" && f.services.length === 0
          ? undefined
          : withSwitchSigner({ ...f, hostServices: "off", services: [] }, "hostServices"),
      );
      this.revoked("switch:host-services");
    });
  }

  /**
   * Whether the host service `id` may run `entry` from the files of `digest`: host services on and
   * the service approved with exactly this digest and entry. False on any doubt (fail closed).
   */
  holds(id: string, digest: string | undefined, entry: string): boolean {
    if (digest === undefined) return false;
    try {
      const f = this.readFile();
      return (
        f.hostServices === "on" &&
        f.services.some((s) => s.id === id && s.digest === digest && s.entry === entry)
      );
    } catch {
      return false;
    }
  }

  /**
   * Calls `cb` on every change notification of the file (its directory's: the file is replaced by
   * a rename) and on every poll ({@link CONSENT_POLL_MS}), with the consent read then, or undefined
   * when the file cannot be trusted (fail closed). A caller that needs only changes compares
   * `revision`. The poll covers file systems without notifications and missed ones.
   */
  watch(
    cb: (consent: MachineConsent | undefined) => void,
    o: { pollMs?: number } = {},
  ): { close(): void } {
    const fire = () => {
      let c: MachineConsent | undefined;
      try {
        c = this.read();
      } catch {
        c = undefined;
      }
      cb(c);
    };
    let watcher: FSWatcher | undefined;
    try {
      watcher = watch(this.dir, { persistent: false }, (_event, name) => {
        if (name === null || name === CONSENT_FILE || name.startsWith(`${CONSENT_FILE}.`)) fire();
      });
      watcher.on("error", () => watcher?.close());
    } catch {
      // no notifications here: the poll alone
      watcher = undefined;
    }
    const timer = setInterval(fire, o.pollMs ?? CONSENT_POLL_MS);
    timer.unref();
    return {
      close() {
        watcher?.close();
        clearInterval(timer);
      },
    };
  }

  private empty(): ConsentFile {
    return {
      version: 1,
      epoch: NO_FILE_EPOCH,
      textDigest: CONSENT_TEXT_DIGEST,
      consentedAt: this.now().toISOString(),
      outsideSandbox: "off",
      hostServices: "off",
      services: [],
      revision: 0,
    };
  }

  private update(fn: (f: ConsentFile) => ConsentFile | undefined): void {
    withStateLock(this.dir, () => {
      const current = this.readFile();
      const next = fn(current);
      if (!next) return;
      // a new file gets its epoch; a revision past the bound starts a new epoch
      const fresh =
        current.epoch === NO_FILE_EPOCH || current.revision >= MACHINE_CONSENT_MAX_REVISION;
      writePrivate(
        this.file,
        `${JSON.stringify(
          {
            ...next,
            epoch: fresh ? newConsentEpoch() : current.epoch,
            revision: fresh ? 1 : current.revision + 1,
          },
          null,
          2,
        )}\n`,
      );
    });
  }
}

/** `f` with the signer of `kind` set to `signedBy` (or removed). */
function withSwitchSigner(
  f: ConsentFile,
  kind: "outsideSandbox" | "hostServices",
  signedBy?: SignedBy,
): ConsentFile {
  const { signedBy: old, ...rest } = f;
  const next = { ...old, [kind]: signedBy };
  if (signedBy === undefined) delete next[kind];
  return Object.keys(next).length === 0 ? rest : { ...rest, signedBy: next };
}

/** A signer as the consent file stores it, or undefined when malformed. */
function parseSignedBy(v: unknown): SignedBy | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>;
  if (
    Object.keys(r).some((k) => k !== "keyId" && k !== "clientName" && k !== "fingerprint") ||
    typeof r.keyId !== "string" ||
    r.keyId.length === 0 ||
    r.keyId.length > 128 ||
    typeof r.clientName !== "string" ||
    r.clientName.length > 200 ||
    !isSafeText(r.clientName) ||
    typeof r.fingerprint !== "string" ||
    !/^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/.test(r.fingerprint)
  )
    return undefined;
  return { keyId: r.keyId, clientName: r.clientName, fingerprint: r.fingerprint };
}

const FILE_KEYS = [
  "signedBy",
  "version",
  "epoch",
  "textDigest",
  "consentedAt",
  "outsideSandbox",
  "hostServices",
  "services",
  "revision",
];

function parseConsentFile(raw: unknown, file: string): ConsentFile {
  const bad = (why: string) => new ConsentFileError(file, why);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("not an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!FILE_KEYS.includes(k)) throw bad(`unknown field ${k}`);
  if (o.version !== 1) throw bad(`format version ${JSON.stringify(o.version)} is not 1`);
  if (
    typeof o.epoch !== "string" ||
    !MACHINE_CONSENT_EPOCH_RE.test(o.epoch) ||
    o.epoch === NO_FILE_EPOCH
  )
    throw bad("epoch must be 1 to 64 characters of A-Z a-z 0-9 _ -");
  if (typeof o.textDigest !== "string" || !SERVICE_DIGEST_RE.test(o.textDigest))
    throw bad("textDigest must be sha256:<64 hex>");
  if (!isIso(o.consentedAt)) throw bad("consentedAt must be a time");
  for (const k of ["outsideSandbox", "hostServices"] as const)
    if (typeof o[k] !== "string" || !STATES.includes(o[k] as string))
      throw bad(`${k} must be on, off or never`);
  if (
    typeof o.revision !== "number" ||
    !Number.isSafeInteger(o.revision) ||
    o.revision < 0 ||
    o.revision > MACHINE_CONSENT_MAX_REVISION
  )
    throw bad(`revision must be an integer from 0 to ${MACHINE_CONSENT_MAX_REVISION}`);
  if (!Array.isArray(o.services) || o.services.length > MACHINE_CONSENT_MAX_SERVICES)
    throw bad(`services must be a list of at most ${MACHINE_CONSENT_MAX_SERVICES}`);
  const seen = new Set<string>();
  const services = o.services.map((e: unknown): ServiceApproval => {
    if (typeof e !== "object" || e === null || Array.isArray(e))
      throw bad("a service is not an object");
    const r = e as Record<string, unknown>;
    const signedBy = r.signedBy === undefined ? undefined : parseSignedBy(r.signedBy);
    if (r.signedBy !== undefined && signedBy === undefined)
      throw bad("a service's signer is malformed");
    if (
      Object.keys(r).some(
        (k) =>
          k !== "id" && k !== "digest" && k !== "entry" && k !== "allowedAt" && k !== "signedBy",
      ) ||
      typeof r.id !== "string" ||
      !DEVICE_SERVICE_ID_RE.test(r.id) ||
      typeof r.digest !== "string" ||
      !SERVICE_DIGEST_RE.test(r.digest) ||
      !validServiceEntry(r.entry) ||
      !isIso(r.allowedAt)
    )
      throw bad("a service is malformed");
    if (seen.has(r.id)) throw bad(`the service ${r.id} repeats`);
    seen.add(r.id);
    return {
      id: r.id,
      digest: r.digest,
      entry: r.entry,
      allowedAt: r.allowedAt,
      ...(signedBy && { signedBy }),
    };
  });
  let signedBy: ConsentFile["signedBy"];
  if (o.signedBy !== undefined) {
    if (typeof o.signedBy !== "object" || o.signedBy === null || Array.isArray(o.signedBy))
      throw bad("signedBy is malformed");
    const sb = o.signedBy as Record<string, unknown>;
    signedBy = {};
    for (const [k, v] of Object.entries(sb)) {
      const parsed = parseSignedBy(v);
      if ((k !== "outsideSandbox" && k !== "hostServices") || !parsed)
        throw bad("signedBy is malformed");
      signedBy[k] = parsed;
    }
  }
  return {
    version: 1,
    epoch: o.epoch,
    textDigest: o.textDigest,
    consentedAt: o.consentedAt,
    outsideSandbox: o.outsideSandbox as ConsentState,
    hostServices: o.hostServices as ConsentState,
    services,
    revision: o.revision,
    ...(signedBy && Object.keys(signedBy).length > 0 && { signedBy }),
  };
}

function checkId(id: string): void {
  if (!DEVICE_SERVICE_ID_RE.test(id))
    throw new Error(`Invalid host service ${JSON.stringify(id)}: use <extension>.<service>`);
}
