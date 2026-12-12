import { randomBytes, type webcrypto } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ApprovalKind,
  DelegationBody,
  Lifetime,
  OperationRules,
  SignedApproval,
  SignedStatement,
} from "@capybara-hq/plugin-sdk";
import {
  CLOCK_SKEW_MS,
  delegationSubject,
  hostServiceArgsDigest,
  hostServiceStartSubject,
  type PinnedKey,
  statementDigest,
} from "@capybara-hq/plugin-sdk";
import { CommandLog } from "../../src/command-log.js";
import { ConsentStore } from "../../src/consent/consent-store.js";
import { PromptsQueue } from "../../src/consent/prompts-queue.js";
import { MachineSignatures } from "../../src/keys/admit.js";

export const ORIGIN = "https://cap.example.com";
export const RP_ID = "cap.example.com";
export const ORG = "org-1";
export const DEVICE = "dev-1";
/** The machine's free-mode root in these tests. */
export const WORKSPACE = "/srv/me/.capybara/workspace/dev-1";
/**
 * The tests' time: five minutes ago (the CLI commands record revocations at the real time, so a
 * statement issued at T0 lies before them).
 */
export const T0 = Math.floor(Date.now() / 1000) * 1000 - 300_000;
/**
 * When the helper's keys were enrolled: a statement issued up to the clock skew after a cutoff
 * counts as before it, so the keys are enrolled that much (and a second) before {@link T0}.
 */
export const ENROLLED_AT = T0 - CLOCK_SKEW_MS - 1000;
/** The keys epoch the helper's machine is enrolled under; statements name it by default. */
export const EPOCH = "test-epoch";

// A software signing key of the device's own tests: `check:deps` keeps packages/device from
// importing anything outside its package, the testing package's fake authenticator included.

/** A software signing key: its pinned form and a signer. */
export interface FakeAuthenticator {
  readonly key: PinnedKey;
  sign(statement: SignedStatement, o?: { origin?: string }): Promise<SignedApproval>;
}

const subtle = globalThis.crypto.subtle;
const b64url = (b: Uint8Array | ArrayBuffer) =>
  Buffer.from(b instanceof ArrayBuffer ? new Uint8Array(b) : b).toString("base64url");
const sha256 = async (b: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await subtle.digest("SHA-256", b));

/** A raw `r‖s` P-256 signature as DER. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = b.slice(i);
    return (v[0] as number) & 0x80 ? [0x02, v.length + 1, 0, ...v] : [0x02, v.length, ...v];
  };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

async function p256() {
  const pair = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as webcrypto.CryptoKeyPair;
  const spki = b64url(await subtle.exportKey("spki", pair.publicKey));
  const sign = async (data: Uint8Array<ArrayBuffer>) =>
    rawToDer(
      new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data)),
    );
  return { spki, sign };
}

/** An ES256 passkey whose assertions have UP and UV set and a growing sign count. */
export async function createFakePasskey(o: {
  rpId: string;
  origin: string;
  clientName?: string;
}): Promise<FakeAuthenticator> {
  const { spki, sign } = await p256();
  let count = 0;
  const key: PinnedKey = {
    keyId: `k-${randomBytes(9).toString("base64url")}`,
    kind: "webauthn",
    alg: -7,
    publicKeySpki: spki,
    clientName: o.clientName ?? "Test browser",
    signCount: 0,
  };
  return {
    key,
    async sign(statement, over = {}) {
      const clientData = new TextEncoder().encode(
        JSON.stringify({
          type: "webauthn.get",
          challenge: b64url(await statementDigest(statement)),
          origin: over.origin ?? o.origin,
          crossOrigin: false,
        }),
      );
      const authData = new Uint8Array(37);
      authData.set(await sha256(new TextEncoder().encode(o.rpId)), 0);
      authData[32] = 0x05;
      new DataView(authData.buffer).setUint32(33, ++count);
      const signed = new Uint8Array([...authData, ...(await sha256(clientData))]);
      return {
        statement,
        keyId: key.keyId,
        signature: {
          type: "webauthn",
          credentialId: b64url(randomBytes(16)),
          authenticatorData: b64url(authData),
          clientDataJSON: b64url(clientData),
          signature: b64url(await sign(signed)),
        },
      };
    },
  };
}

/** A mobile app key: ECDSA P-256 over the statement digest, DER-encoded. */
export async function createFakeAppKey(
  o: { clientName?: string } = {},
): Promise<FakeAuthenticator> {
  const { spki, sign } = await p256();
  const key: PinnedKey = {
    keyId: `k-${randomBytes(9).toString("base64url")}`,
    kind: "app",
    alg: -7,
    publicKeySpki: spki,
    clientName: o.clientName ?? "Test phone",
    signCount: 0,
  };
  return {
    key,
    async sign(statement) {
      const digest = new Uint8Array(await statementDigest(statement));
      return {
        statement,
        keyId: key.keyId,
        signature: { type: "app", signature: b64url(await sign(digest)) },
      };
    },
  };
}

/** A statement of this deployment and device, issued at `at`, with a fresh nonce. */
export function statement(
  kind: ApprovalKind,
  subject: string,
  lifetime: Lifetime,
  at: number,
  extra: Partial<SignedStatement> = {},
): SignedStatement {
  const span =
    lifetime === "call" || kind === "machine-consent" || kind === "machine-consent-remove"
      ? 900_000
      : kind === "key-add" ||
          kind === "key-remove" ||
          (kind === "directory" && lifetime === "device")
        ? 900_000
        : lifetime === "conversation"
          ? 86_400_000
          : 365 * 86_400_000;
  return {
    v: 1,
    origin: ORIGIN,
    orgId: ORG,
    deviceId: DEVICE,
    keysEpoch: EPOCH,
    kind,
    subject,
    lifetime,
    issuedAt: at,
    expiresAt: at + span,
    nonce: randomBytes(16).toString("base64url"),
    ...extra,
  };
}

/** The subject of a `host-service` start statement for files `digest` and `args`. */
export async function startSubject(digest: string, args: readonly string[] = []): Promise<string> {
  return hostServiceStartSubject({
    filesDigest: digest,
    argsDigest: await hostServiceArgsDigest(args),
  });
}

/** A conversation delegation statement for `body` (deviceId and times filled in). */
export function delegation(
  body: Omit<DelegationBody, "deviceId" | "notBefore" | "expiresAt">,
  at: number,
): SignedStatement {
  const expiresAt = at + 3_600_000;
  const full: DelegationBody = {
    ...body,
    deviceId: DEVICE,
    notBefore: at,
    expiresAt,
    ...(body.taskId === undefined && body.conversationId === undefined && { conversationId: "c1" }),
  };
  return {
    ...statement("delegation", delegationSubject(full), "conversation", at),
    expiresAt,
  };
}

/** The rules of one operation: write roots, private hosts, outside the sandbox, approvals. */
export function rules(o: {
  writeRoots?: string[];
  privateHosts?: string[];
  outsideSandbox?: boolean;
  approvals?: SignedApproval[];
}): OperationRules {
  return {
    writeRoots: o.writeRoots ?? [WORKSPACE],
    privateHosts: o.privateHosts ?? [],
    publicNetwork: "open",
    ...(o.outsideSandbox && { outsideSandbox: true }),
    ...(o.approvals && { approvals: o.approvals }),
  };
}

/** A connection directory with its stores and a clock the test moves. */
export interface Machine {
  dir: string;
  clock: { now: number };
  signatures: MachineSignatures;
  consent: ConsentStore;
  prompts: PromptsQueue;
  log: CommandLog;
  /** The command log's entries. */
  logged(): Array<Record<string, unknown>>;
  /** A pinned passkey (enrolled at {@link ENROLLED_AT}). */
  passkey: FakeAuthenticator;
  cleanup(): void;
}

/** A machine with one enrolled passkey (or none: `keys: []`). */
export async function machine(
  o: {
    keys?: FakeAuthenticator[];
    /** The base write roots (default: {@link WORKSPACE}). */
    base?: string[];
    /** Runs between a recorded statement's verification and its application. */
    beforeApply?: () => void | Promise<void>;
  } = {},
): Promise<Machine> {
  const dir = mkdtempSync(join(tmpdir(), "cap-sig-"));
  const clock = { now: T0 };
  const passkey = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN, clientName: "Laptop" });
  const consent = new ConsentStore(dir, () => new Date(clock.now));
  consent.initialize("off");
  const prompts = new PromptsQueue(dir);
  const log = new CommandLog(dir);
  const signatures = new MachineSignatures({
    dir,
    context: () => ({ origin: ORIGIN, rpId: RP_ID, orgId: ORG, deviceId: DEVICE }),
    baseRoots: () => o.base ?? [WORKSPACE],
    consent,
    prompts,
    log,
    now: () => clock.now,
    ...(o.beforeApply && { beforeApply: o.beforeApply }),
  });
  const keys = o.keys ?? [passkey];
  if (keys.length > 0)
    signatures.keys.enroll(
      keys.map((k) => k.key),
      ENROLLED_AT,
      EPOCH,
    );
  return {
    dir,
    clock,
    signatures,
    consent,
    prompts,
    log,
    passkey,
    logged() {
      try {
        return readFileSync(join(dir, "commands.log"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
