import { randomBytes } from "node:crypto";
import { type FSWatcher, lstatSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import {
  type LowerCeiling,
  type MachineConsent,
  parseLowerCeiling,
  parseMachineConsent,
} from "@capybara-hq/plugin-sdk";
import { digest } from "../exec/operation-types.js";
import { readCredential, withStateLock, writePrivate } from "../state.js";
import { isSafeText } from "./texts.js";
export const CONSENT_FILE = "ceiling.json";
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

type RecordOnDisk = { consent: MachineConsent; reduction?: LowerCeiling; enrollment?: string };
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
    this.file = join(dir, CONSENT_FILE);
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
      withStateLock(this.dir, () => this.load()?.consent ?? this.persist(empty()))
    );
  }
  readFile(): MachineConsent {
    return this.load()?.consent ?? empty();
  }
  initialize(outsideSandbox: boolean, hostServices: boolean, credential?: string) {
    return withStateLock(this.dir, () =>
      this.persist({ ...empty(), outsideSandbox, hostServices }, undefined, credential),
    );
  }
  set(key: "outsideSandbox" | "hostServices", value: boolean) {
    return withStateLock(this.dir, () => {
      const old = this.readFile();
      if (old[key] === value) return old;
      return this.persist({ ...old, [key]: value, revision: old.revision + 1 });
    });
  }
  lower(input: LowerCeiling) {
    const lower = parseLowerCeiling(input);
    return withStateLock(this.dir, () => {
      const record = this.load();
      if (!record || record.consent.epoch !== lower.epoch) throw Error("Wrong ceiling epoch");
      const { consent, reduction } = record;
      if (JSON.stringify(reduction) === JSON.stringify(lower)) return consent;
      if (lower.revision !== consent.revision + 1) throw Error("Unexpected ceiling revision");
      return this.persist({ ...consent, ...lower }, lower);
    });
  }
  private persist(
    value: MachineConsent,
    reduction?: LowerCeiling,
    credential = this.credential ?? readCredential(this.dir)?.credential,
  ) {
    const consent = parseMachineConsent(value);
    writePrivate(
      this.file,
      JSON.stringify({ consent, reduction, ...(credential && { enrollment: digest(credential) }) }),
    );
    return consent;
  }
  private load(): RecordOnDisk | undefined {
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
    if (record.enrollment !== undefined) {
      const credential = this.credential ?? readCredential(this.dir)?.credential;
      if (!credential || record.enrollment !== digest(credential))
        throw new ConsentFileError(this.file, "different enrollment");
    }
    const consent = parseMachineConsent(record.consent);
    if (record.reduction === undefined) return { consent };
    const reduction = parseLowerCeiling(record.reduction);
    if (Object.entries(reduction).some(([k, v]) => consent[k as keyof MachineConsent] !== v))
      throw new ConsentFileError(this.file, "invalid receipt");
    return { consent, reduction };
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
}
