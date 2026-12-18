import { randomBytes } from "node:crypto";
import { type FSWatcher, lstatSync, readFileSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import {
  type LowerCeiling,
  type MachineConsent,
  parseLowerCeiling,
  parseMachineConsent,
} from "@capybara-hq/plugin-sdk";
import { digest } from "../exec/operation-types.js";
import { currentPairDir, readCredential, withStateLock, writePrivate } from "../state.js";
import { isSafeText } from "./texts.js";
export const CONSENT_FILE = "ceiling.json";
/** The consent file of the connection's current login generation ({@link currentPairDir}). */
export const consentFilePath = (stateDir: string): string =>
  join(currentPairDir(stateDir), CONSENT_FILE);
export const CONSENT_POLL_MS = 2000;
export const newConsentEpoch = () => randomBytes(16).toString("base64url");
export class ConsentFileError extends Error {
  constructor(file: string, why: string) {
    super(
      `Cannot use ${file}: ${why}; remove it, then allow again with capybara-device services enable`,
    );
    this.name = "ConsentFileError";
  }
}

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

type Switch = "outsideSandbox" | "hostServices";
interface Receipt {
  lower: LowerCeiling;
  reply: MachineConsent;
  complete: boolean;
}
interface RecordOnDisk {
  consent: MachineConsent;
  withdrawals: Record<Switch, number>;
  receipts: Receipt[];
  enrollment?: string;
}
const same = (a: LowerCeiling, b: LowerCeiling) => JSON.stringify(a) === JSON.stringify(b);
const initial = (): RecordOnDisk => ({
  consent: empty(),
  withdrawals: { outsideSandbox: 0, hostServices: 0 },
  receipts: [],
});
const empty = () => ({
  epoch: newConsentEpoch(),
  revision: 1,
  outsideSandbox: false,
  hostServices: false,
});
/** The receipt and the ceiling share a single atomic write under the enrollment lock. */
export class ConsentStore {
  readonly file: string;
  constructor(
    private readonly dir: string,
    private readonly credential?: string,
  ) {
    this.file = consentFilePath(dir);
  }
  exists() {
    try {
      lstatSync(this.file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  read(): MachineConsent {
    return (
      this.load()?.consent ??
      withStateLock(this.dir, () => this.load()?.consent ?? this.persist(initial()))
    );
  }
  readFile(): MachineConsent {
    return this.load()?.consent ?? empty();
  }
  initialize(outsideSandbox: boolean, hostServices: boolean, credential?: string) {
    return withStateLock(this.dir, () =>
      this.persist(
        { ...initial(), consent: { ...empty(), outsideSandbox, hostServices } },
        credential,
      ),
    );
  }
  /** Whether a reduction was applied here but not yet acknowledged by the deployment. */
  pendingReductions(): boolean {
    return this.load()?.receipts.some((r) => !r.complete) ?? false;
  }
  /**
   * {@link pendingReductions} of a logged-out connection: the file is read whatever login it was
   * bound to (its credential is gone).
   */
  pendingReductionsOfAnyLogin(): boolean {
    return this.load(true)?.receipts.some((r) => !r.complete) ?? false;
  }
  /** A raise cannot make work from before a withdrawal current again. */
  binding(key: Switch) {
    const record = this.load();
    if (!record?.consent[key]) return undefined;
    return record.consent.epoch + "." + record.withdrawals[key];
  }
  set(key: Switch, value: boolean) {
    return withStateLock(this.dir, () => {
      const record = this.load() ?? initial();
      const old = record.consent;
      if (old[key] === value) return old;
      if (value && record.receipts.some((r) => !r.complete && r.lower[key] === false))
        throw Error("Withdrawal cleanup pending");
      record.consent = { ...old, [key]: value, revision: old.revision + 1 };
      if (!value) record.withdrawals[key] = record.consent.revision;
      return this.persist(record);
    });
  }
  lower(input: LowerCeiling): Receipt {
    const lower = parseLowerCeiling(input);
    return withStateLock(this.dir, () => {
      const record = this.load();
      if (!record || record.consent.epoch !== lower.epoch) throw Error("Wrong ceiling epoch");
      const prior = record.receipts.find((r) => same(r.lower, lower));
      if (prior) return prior;
      if (
        lower.revision !== record.consent.revision + 1 ||
        record.receipts.some((r) => !r.complete)
      )
        throw Error("Unexpected ceiling revision");
      const reply = parseMachineConsent({ ...record.consent, ...lower });
      for (const key of ["outsideSandbox", "hostServices"] as const)
        if (lower[key] === false) record.withdrawals[key] = reply.revision;
      const receipt = { lower, reply, complete: false };
      record.consent = reply;
      record.receipts = [...record.receipts.slice(-15), receipt];
      this.persist(record);
      return receipt;
    });
  }
  complete(input: LowerCeiling) {
    const lower = parseLowerCeiling(input);
    return withStateLock(this.dir, () => {
      const record = this.load();
      const receipt = record?.receipts.find((r) => same(r.lower, lower));
      if (!record || !receipt) throw Error("Missing withdrawal");
      receipt.complete = true;
      this.persist(record);
      return receipt.reply;
    });
  }
  private persist(
    record: RecordOnDisk,
    credential = this.credential ?? readCredential(this.dir)?.credential,
  ) {
    const consent = parseMachineConsent(record.consent);
    writePrivate(
      this.file,
      JSON.stringify({ ...record, consent, ...(credential && { enrollment: digest(credential) }) }),
    );
    return consent;
  }
  private load(anyLogin = false): RecordOnDisk | undefined {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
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

    const record = raw as RecordOnDisk;
    if (record.enrollment !== undefined && !anyLogin) {
      const credential = this.credential ?? readCredential(this.dir)?.credential;
      if (!credential || record.enrollment !== digest(credential))
        throw new ConsentFileError(this.file, "different enrollment");
    }
    const consent = parseMachineConsent(record.consent);
    const { receipts, withdrawals } = record;
    for (const key of ["outsideSandbox", "hostServices"] as const) {
      const value = withdrawals?.[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > consent.revision)
        throw new ConsentFileError(this.file, "invalid withdrawal");
    }
    if (!Array.isArray(receipts) || receipts.length > 16)
      throw new ConsentFileError(this.file, "invalid receipts");
    let last = 0;
    for (const r of receipts) {
      const lower = parseLowerCeiling(r.lower),
        reply = parseMachineConsent(r.reply);
      if (
        lower.epoch !== consent.epoch ||
        lower.revision <= last ||
        lower.revision > consent.revision ||
        typeof r.complete !== "boolean" ||
        Object.entries(lower).some(([k, v]) => reply[k as keyof MachineConsent] !== v)
      )
        throw new ConsentFileError(this.file, "invalid receipt");
      last = lower.revision;
    }
    return { consent, withdrawals, receipts };
  }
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
      watcher = watch(dirname(this.file), { persistent: false }, (_event, name) => {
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
}
