import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  type DebtChallenge,
  type DebtEvidence,
  type DebtReceipt,
  type DebtWork,
  debtProofBytes,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_PROTOCOL_VERSION } from "@capybara-hq/plugin-sdk/device-protocol";
import { currentBootId, isBootUuid } from "./boot-id.js";
import { createRestartResponder, type RestartLink } from "./restart-responder.js";
import {
  type Credential,
  mkdirDurable,
  pinCredential,
  readCredential,
  samePin,
  withStateLock,
  writePrivate,
} from "./state.js";

const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
interface KeyRecord {
  scope: string;
  key: string;
  machineId?: string;
  bootId?: string;
  pending?: { attempt: string; newMachineId: string; replacement: string; origin: string };
}
function privateKey(record: KeyRecord) {
  const key = createPrivateKey({
    key: Buffer.from(record.key, "base64"),
    format: "der",
    type: "pkcs8",
  });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    key.export({ format: "der", type: "pkcs8" }).toString("base64") !== record.key
  )
    throw Error("Invalid settlement key");
  return key;
}
function readPrivate(path: string) {
  const st = lstatSync(path);
  if (
    !st.isFile() ||
    st.nlink !== 1 ||
    st.uid !== process.getuid?.() ||
    (st.mode & 0o777) !== 0o600 ||
    st.size > 1024
  )
    throw Error("Unsafe settlement record");
  return readFileSync(path, "utf8");
}
function read(path: string, scope: string): KeyRecord {
  const row = JSON.parse(readPrivate(path)) as KeyRecord;
  if (
    row.scope !== scope ||
    typeof row.key !== "string" ||
    (row.machineId !== undefined &&
      (typeof row.machineId !== "string" || !uuid.test(row.machineId))) ||
    (row.bootId !== undefined && (typeof row.bootId !== "string" || !isBootUuid(row.bootId)))
  )
    throw Error("Invalid settlement record");
  return row;
}

function deployment(cred: Credential) {
  return hash([
    cred.url.replace(/\/+$/, ""),
    new URL(cred.connectUrl).origin,
    cred.orgId,
    cred.deviceId,
  ]);
}

function commitment(record: KeyRecord) {
  const pub = createPublicKey(privateKey(record)).export({ format: "jwk" }).x;
  if (!pub) throw Error("Missing settlement public key");
  return Buffer.from(pub, "base64url").toString("hex");
}

function safeDirectory(dir: string) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o700)
    throw Error("Unsafe settlement directory");
}

// Bound the whole connection, even across deployment changes. Silence is not
// confirmation. Prefer pending receipts and their replacement keys to older
// enrollments for which the gateway has not yet requested evidence.
function retain(state: string, current: string, scope: string) {
  const records: { path: string; time: bigint; record?: KeyRecord; pin?: string }[] = [];
  const pending = new Set<string>();
  for (const name of readdirSync(state)) {
    if (!/^debt-[a-f0-9]{64}$/.test(name)) continue;
    const dir = join(state, name);
    safeDirectory(dir);
    for (const file of readdirSync(dir)) {
      const path = join(dir, file);
      if (path === current || !/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const time = lstatSync(path, { bigint: true }).mtimeNs;
      try {
        const record = read(path, name.slice(5));
        const pin = commitment(record);
        records.push({ path, time, record, pin });
        if (record.pending) pending.add(record.pending.replacement);
      } catch {
        // A transient read failure is not proof of settlement. Count it toward the cap.
        records.push({ path, time });
      }
    }
  }
  const priority = (r: (typeof records)[number]) =>
    Number(!!r.record?.pending || (!!r.pin && pending.has(r.pin)));
  records.sort((a, b) => priority(b) - priority(a) || Number(b.time - a.time));
  const available = new Map<string, string>();
  let kept = 0;
  for (const { path, record, pin } of records) {
    if ((record && !record.machineId && pin && !pending.has(pin)) || kept >= 8) {
      unlinkSync(path);
      continue;
    }
    kept++;
    if (record?.scope === scope && record.machineId && record.bootId)
      available.set(record.machineId, path);
  }
  return available;
}

// One independent settlement key per credential. The filename is a local
// index, never a credential that can authenticate to the deployment.
export class DebtKeys {
  private bound: string | undefined;
  private latest = Symbol();
  private disabled = false;
  private disable() {
    if (this.disabled) return;
    this.disabled = true;
    this.warn("Device continuity key unavailable. Automatic settlement is disabled.");
  }
  constructor(
    private stateDir: string,
    private cred: Credential,
    private boot = currentBootId,
    private warn: (message: string) => void = console.error,
  ) {}
  machineId = () => this.bound;
  private active() {
    const stored = readCredential(this.stateDir);
    return (
      this.cred.protocol === DEVICE_PROTOCOL_VERSION &&
      stored?.protocol === DEVICE_PROTOCOL_VERSION &&
      deployment(stored) === deployment(this.cred) &&
      stored.credential === this.cred.credential
    );
  }
  open(bootId: string | undefined) {
    // Even a failed new hello permanently supersedes the previous responder.
    this.latest = Symbol();
    if (!this.active()) return;
    if (!this.disabled) {
      try {
        const session = this.prepare(bootId);
        if (session) return session;
      } catch {
        this.disable();
      }
    }
    return {
      restartMachine: undefined,
      readEnrollment: undefined,
      program: {} as { debtCommitment?: string; debtOrigins?: string[] },
      ready: (machineId: string | undefined, _link?: RestartLink) => {
        this.bind(machineId);
        return undefined;
      },
      settle: async ({ machineId, attempt }: DebtChallenge): Promise<DebtReceipt> => ({
        type: "debt.settled",
        machineId,
        attempt,
        ok: false,
      }),
      complete: () => {},
    };
  }
  private checkBinding(machineId: string | undefined) {
    if (!this.active()) throw Error("Enrollment changed");
    if (machineId && (!uuid.test(machineId) || (this.bound && machineId !== this.bound)))
      throw Error("Mismatched enrollment");
  }
  private bind(machineId: string | undefined) {
    this.checkBinding(machineId);
    this.bound = machineId;
  }
  private prepare(bootId: string | undefined) {
    if (!bootId || !isBootUuid(bootId) || bootId !== this.boot()) return;
    // The current boot on the wire must match the canonical hello exactly.
    const wireBootId = bootId.toLowerCase();
    const url = new URL(this.cred.connectUrl);
    if (
      url.protocol !== "wss:" &&
      !(url.protocol === "ws:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    )
      return;
    return withStateLock(this.stateDir, () => {
      if (!this.active()) return;
      const generation = this.latest;
      const login = pinCredential(this.stateDir);
      const scope = deployment(this.cred);
      const dir = join(this.stateDir, `debt-${scope}`);
      mkdirDurable(dir);
      const safe = () => safeDirectory(dir);
      safe();
      const id = hash([scope, this.cred.credential]);
      const file = join(dir, `${id}.json`);
      const available = retain(this.stateDir, file, scope);
      // A missing file for an already initialized credential is key loss.
      // Keep only a public fingerprint outside the key directory.
      const marker = join(this.stateDir, "continuity");
      const prior = lstatSync(marker, { throwIfNoEntry: false }) ? readPrivate(marker) : undefined;
      if (prior !== undefined && !/^[0-9a-f]{128}$/.test(prior))
        throw Error("Invalid settlement marker");
      if (!lstatSync(file, { throwIfNoEntry: false })) {
        if (prior?.startsWith(id)) throw Error("Missing settlement key");
        const { privateKey: key } = generateKeyPairSync("ed25519");
        writePrivate(
          file,
          JSON.stringify({
            scope,
            key: key.export({ format: "der", type: "pkcs8" }).toString("base64"),
          }),
        );
      }
      const own = read(file, scope);
      const debtCommitment = commitment(own);
      const fingerprint = id + debtCommitment;
      if (prior?.startsWith(id) && prior !== fingerprint) throw Error("Changed settlement key");
      if (prior !== fingerprint) writePrivate(marker, fingerprint);
      if (own.machineId) available.delete(own.machineId);
      const ids = [...available.keys()];
      const cursor = join(dir, "cursor");
      let offset = 0;
      if (ids.length > 1) {
        try {
          const pos = Number(readFileSync(cursor, "utf8"));
          if (Number.isSafeInteger(pos) && pos >= 0) offset = pos % ids.length;
        } catch {}
        // Advance by one even when the frame cap trims a batch to a single origin.
        writePrivate(cursor, String((offset + 1) % ids.length));
      }
      const debtOrigins = ids.slice(offset).concat(ids.slice(0, offset));
      let target = own.machineId;
      const attempts = new Set<string>();
      let expires = 0;
      const validate = () => {
        safe();
        const current = read(file, scope);
        if (
          this.disabled ||
          !this.active() ||
          this.boot() !== bootId ||
          current.key !== own.key ||
          (current.machineId && current.machineId !== target)
        )
          throw Error("Enrollment changed");
        return current;
      };
      let admitted = false;
      let readUnchanged = true;
      const restartMachine =
        prior === fingerprint && own.bootId && !own.pending && !("refused" in login)
          ? own.machineId
          : undefined;
      // Each optional lane gets a separate irreversible loss latch. Never hand
      // the read transport a key or the settlement responder.
      const liveBinding = (machineId: string, reading = false) => {
        let lost = false;
        return () => {
          if (
            lost ||
            !admitted ||
            (reading && !readUnchanged) ||
            generation !== this.latest ||
            this.bound !== machineId ||
            "refused" in login
          )
            return false;
          try {
            const record = validate();
            const selected = pinCredential(this.stateDir);
            if (
              record.machineId === machineId &&
              record.bootId === bootId &&
              !record.pending &&
              !("refused" in selected) &&
              samePin(selected, login) &&
              readPrivate(marker) === fingerprint
            )
              return true;
          } catch {
            // Do not reacquire identity on the same connection.
          }
          lost = true;
          return false;
        };
      };
      const restart = (machineId: string, link: RestartLink) => {
        if (!link.negotiated || restartMachine !== machineId || "refused" in login) return;
        const valid = liveBinding(machineId);
        if (!valid()) return;
        return createRestartResponder(
          {
            stateDir: this.stateDir,
            cred: this.cred,
            machineId,
            bootId,
            key: privateKey(own),
            pin: debtCommitment,
            valid,
          },
          link,
        );
      };
      return {
        restartMachine,
        readEnrollment: restartMachine
          ? {
              machineId: restartMachine,
              orgId: this.cred.orgId,
              deviceId: this.cred.deviceId,
              current: liveBinding(restartMachine, true),
            }
          : undefined,
        program: { debtCommitment, ...(debtOrigins.length ? { debtOrigins } : {}) },
        ready: (machineId: string | undefined, link?: RestartLink) => {
          if (machineId && target && target !== machineId) throw Error("Mismatched enrollment");
          if (link && (admitted || generation !== this.latest)) {
            this.checkBinding(machineId);
            return;
          }
          admitted = true;
          this.bind(machineId);
          if (!machineId) return;
          target = machineId;
          try {
            withStateLock(this.stateDir, () => {
              const current = validate();
              // Ordinary ready persists the new boot even without restart support.
              // Latch any intervening record change before that write hides it.
              const unchanged =
                current.machineId === own.machineId &&
                current.bootId === own.bootId &&
                !current.pending;
              readUnchanged &&= unchanged;
              if (link && (!unchanged || readPrivate(marker) !== fingerprint))
                throw Error("Enrollment changed");
              writePrivate(file, JSON.stringify({ ...own, machineId, bootId }));
            });
          } catch {
            if (!this.active()) throw Error("Enrollment changed");
            this.disable();
            return;
          }
          if (link) return restart(machineId, link);
        },
        settle: async (
          challenge: DebtChallenge,
          verify: (id: string, work: DebtWork[]) => Promise<DebtWork[]>,
        ): Promise<DebtReceipt> => {
          const { machineId, newMachineId, attempt } = challenge;
          const no = { type: "debt.settled", machineId, attempt, ok: false } as const;
          try {
            validate();
            if (!expires) expires = performance.now() + 15000;
            if (
              attempts.size >= 16 ||
              attempts.has(attempt) ||
              !debtOrigins.includes(machineId) ||
              (target && target !== newMachineId) ||
              challenge.currentBootId !== wireBootId
            )
              return no;
            attempts.add(attempt);
            target = newMachineId;
            const path = available.get(machineId);
            if (!path) return no;
            const record = read(path, scope);
            if (
              record.machineId !== machineId ||
              record.bootId?.toLowerCase() !== challenge.bootId.toLowerCase()
            )
              return no;
            const reboot = challenge.bootId.toLowerCase() !== wireBootId;
            const work = reboot ? [] : await verify(machineId, challenge.work);
            if (!reboot && !work.length) return no;
            validate();
            const again = read(path, scope);
            if (
              performance.now() >= expires ||
              again.key !== record.key ||
              again.machineId !== machineId ||
              again.bootId !== record.bootId
            )
              return no;
            const evidence: DebtEvidence = {
              type: "debt.settled",
              attempt,
              machineId,
              ok: true,
              mode: reboot ? "reboot" : "exact",
              bootId: wireBootId,
              work: [...work],
            };
            // A signature can make the receipt larger than the challenge.
            // Return an ordered prefix of verified exits that fits the frame.
            let size = Buffer.byteLength(JSON.stringify({ ...evidence, proof: "0".repeat(128) }));
            while (size > this.cred.maxFrameBytes && evidence.work.length > 1) {
              size -= Buffer.byteLength(JSON.stringify(evidence.work.pop())) + 1;
            }
            if (size > this.cred.maxFrameBytes) return no;
            const proof = sign(
              null,
              debtProofBytes(challenge, evidence),
              privateKey(record),
            ).toString("hex");
            // The gateway can commit and lose its reply before ready. Record the
            // exact replacement key as well as its ID before sending any proof.
            withStateLock(this.stateDir, () => {
              validate();
              if (hash(read(path, scope)) !== hash(record)) throw Error("Origin changed");
              writePrivate(
                path,
                JSON.stringify({
                  ...record,
                  pending: {
                    attempt,
                    newMachineId,
                    replacement: debtCommitment,
                    origin: hash(record.key),
                  },
                }),
              );
            });
            if (performance.now() >= expires) return no;
            return { ...evidence, proof };
          } catch {
            return no;
          }
        },
        complete: (frame: { attempt: string; machineId: string; newMachineId: string }) => {
          const { machineId, newMachineId, attempt } = frame;
          if (!debtOrigins.includes(machineId) || (target && newMachineId !== target)) return;
          const path = available.get(machineId);
          if (!path) return;
          try {
            withStateLock(this.stateDir, () => {
              validate();
              const old = read(path, scope);
              const pending = old.pending;
              if (
                old.machineId !== machineId ||
                !pending ||
                pending.attempt !== attempt ||
                pending.newMachineId !== newMachineId ||
                pending.replacement !== debtCommitment ||
                pending.origin !== hash(old.key)
              )
                return;
              target = newMachineId;
              unlinkSync(path);
            });
          } catch {
            // A missing key or failed local erase cannot prevent new admission.
          }
        },
      };
    });
  }
}
