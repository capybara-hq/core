import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  type DebtChallenge,
  type DebtEvidence,
  type DebtReceipt,
  type DebtWork,
  debtProofBytes,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "./boot-id.js";
import { type Credential, readCredential, withStateLock, writePrivate } from "./state.js";

const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const bootUuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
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
  if (key.asymmetricKeyType !== "ed25519") throw Error("Invalid settlement key");
  return key;
}
function read(path: string, scope: string): KeyRecord {
  const st = lstatSync(path);
  if (
    !st.isFile() ||
    st.nlink !== 1 ||
    st.uid !== process.getuid?.() ||
    (st.mode & 0o777) !== 0o600 ||
    st.size > 1024
  )
    throw Error("Unsafe settlement record");
  const row = JSON.parse(readFileSync(path, "utf8")) as KeyRecord;
  if (
    row.scope !== scope ||
    typeof row.key !== "string" ||
    (row.machineId !== undefined && !uuid.test(row.machineId))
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

// One independent settlement key per credential. The filename is a local
// index, never a credential that can authenticate to the deployment.
export class DebtKeys {
  private bound: string | undefined;
  constructor(
    private stateDir: string,
    private cred: Credential,
    private boot = currentBootId,
  ) {}
  machineId = () => this.bound;
  private active() {
    const stored = readCredential(this.stateDir);
    return (
      this.cred.protocol === 9 &&
      stored?.protocol === 9 &&
      deployment(stored) === deployment(this.cred) &&
      stored.credential === this.cred.credential
    );
  }
  open(bootId: string | undefined) {
    if (!bootId || !bootUuid.test(bootId) || bootId !== this.boot() || !this.active()) return;
    const url = new URL(this.cred.connectUrl);
    if (
      url.protocol !== "wss:" &&
      !(url.protocol === "ws:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    )
      return;
    return withStateLock(this.stateDir, () => {
      if (!this.active()) return;
      const scope = deployment(this.cred);
      const dir = join(this.stateDir, "debt-" + scope);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const safe = () => {
        const st = lstatSync(dir);
        if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o700)
          throw Error("Unsafe settlement directory");
      };
      safe();
      const file = join(dir, hash([scope, this.cred.credential]) + ".json");
      const files = readdirSync(dir)
        .filter((n) => /^[0-9a-f]{64}\.json$/.test(n))
        .sort()
        .map((n) => join(dir, n));
      if (!files.includes(file)) {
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
      const pub = createPublicKey(privateKey(own)).export({ format: "jwk" }).x;
      if (!pub) throw Error("Missing settlement public key");
      const debtCommitment = Buffer.from(pub, "base64url").toString("hex");
      const available = new Map<string, string>();
      for (const path of files) {
        if (path === file) continue;
        try {
          const old = read(path, scope);
          if (
            old.machineId &&
            old.machineId !== own.machineId &&
            old.bootId &&
            bootUuid.test(old.bootId)
          )
            available.set(old.machineId, path);
        } catch {
          /* Missing evidence never earns a receipt. */
        }
      }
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
      const debtOrigins = ids.slice(offset).concat(ids.slice(0, offset)).slice(0, 16);
      let target = own.machineId;
      const attempts = new Set<string>();
      let expires = 0;
      const validate = () => {
        safe();
        const current = read(file, scope);
        if (
          !this.active() ||
          this.boot() !== bootId ||
          current.key !== own.key ||
          (current.machineId && current.machineId !== target)
        )
          throw Error("Enrollment changed");
      };
      return {
        program: { debtCommitment, ...(debtOrigins.length ? { debtOrigins } : {}) },
        ready: (machineId: string | undefined) => {
          if (!machineId) return;
          validate();
          if ((target && target !== machineId) || !uuid.test(machineId))
            throw Error("Mismatched enrollment");
          target = machineId;
          writePrivate(file, JSON.stringify({ ...own, machineId, bootId }));
          this.bound = machineId;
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
              challenge.currentBootId !== bootId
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
            const reboot = challenge.bootId.toLowerCase() !== bootId.toLowerCase();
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
              bootId,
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
