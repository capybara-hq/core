import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { supportsEngineRuntime } from "../../extensions/isolated/engine-policy.js";
import { MAX_JSON_RESPONSE } from "./engine-wire.js";
import { refuse } from "./reasons.js";
import { isStrictObject, parseStrictJson } from "./strict-json.js";

/** K is 256 bits (spec §2.3). */
export const ENGINE_KEY_BYTES = 32;
export const K_CMP_INFO = "cap engine compare v1";
export const K_KC_INFO = "cap engine key-confirm v1";
const TAG_DOMAIN = Buffer.from("engine-id");

/** The two current canonical forms of an Engine ID: a lower-case UUID, or 12 base32 groups. */
const CANONICAL_ID =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Z2-7]{4}(?::[A-Z2-7]{4}){11})$/;

export interface EngineKeys {
  cmp: Buffer;
  kc: Buffer;
}

/** K_cmp and K_kc by HKDF-SHA-256 with domain separation (an empty salt; K is uniform). */
export function deriveEngineKeys(k: Buffer): EngineKeys {
  if (k.length !== ENGINE_KEY_BYTES) refuse("key_missing");
  const derive = (info: string) =>
    Buffer.from(hkdfSync("sha256", k, Buffer.alloc(0), Buffer.from(info), 32));
  return { cmp: derive(K_CMP_INFO), kc: derive(K_KC_INFO) };
}

/** HMAC(K_cmp, "engine-id" ‖ ID): the only form in which an Engine ID leaves a guard. */
export function engineTag(cmp: Buffer, id: string): Buffer {
  return createHmac("sha256", cmp).update(TAG_DOMAIN).update(id, "utf8").digest();
}

/** Only the runsc guard signs the extra domain. The Engine tag is stable across profiles. */
export function keyConfirm(
  kc: Buffer,
  nonce: Buffer,
  tag: Buffer,
  runtime: "userns" | "runsc" = "userns",
): Buffer {
  const proof = createHmac("sha256", kc).update(nonce).update(tag);
  if (runtime === "runsc") proof.update("cap extension runsc v1");
  return proof.digest();
}

/**
 * Reads K read-only: a regular file (no symlink) of exactly 32 bytes. Anything else, including a
 * missing or unreadable file, refuses `key_missing`.
 */
export async function readEngineKey(path: string): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size !== ENGINE_KEY_BYTES) refuse("key_missing");
    const key = Buffer.alloc(ENGINE_KEY_BYTES + 1);
    const { bytesRead } = await handle.read(key, 0, key.length, 0);
    if (bytesRead !== ENGINE_KEY_BYTES) refuse("key_missing");
    return key.subarray(0, ENGINE_KEY_BYTES);
  } catch {
    return refuse("key_missing");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The device guard is K's only creator: it creates K once and never regenerates it while it
 * exists. The new key is written under a temporary name opened with O_EXCL and then linked to its
 * path, which also fails if the path exists, so a crash never leaves a short key behind. An existing
 * key of the wrong size refuses rather than being replaced.
 */
export async function ensureEngineKey(path: string): Promise<void> {
  try {
    await readEngineKey(path);
    return;
  } catch (error) {
    const exists = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).then(
      async (handle) => {
        await handle.close();
        return true;
      },
      (cause: NodeJS.ErrnoException) => cause.code !== "ENOENT",
    );
    if (exists) throw error;
  }
  const temporary = join(dirname(path), `.k-${randomBytes(8).toString("hex")}`);
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o440,
  );
  try {
    await handle.writeFile(randomBytes(ENGINE_KEY_BYTES));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  } finally {
    await unlink(temporary);
  }
  await readEngineKey(path);
}

export interface EngineFacts {
  seccomp: boolean;
  apparmor: boolean;
  cgroupV2: boolean;
  /** runsc is registered with `--oci-seccomp`, so the container's seccomp profile applies. */
  runsc: boolean;
  userns: boolean;
}

function securityOption(entry: string) {
  return Object.fromEntries(
    entry.split(",").map((part) => {
      const at = part.indexOf("=");
      return at < 0 ? [part, ""] : [part.slice(0, at), part.slice(at + 1)];
    }),
  ) as Record<string, string>;
}

/**
 * Whether runsc applies the container's seccomp profile: gVisor ignores it unless runsc runs with
 * `--oci-seccomp` (Go flags: one or two dashes, a boolean value, the last occurrence wins). The
 * daemon reports a runtime's arguments as `runtimeArgs`.
 */
function runscAppliesSeccomp(runsc: unknown): boolean {
  if (!isStrictObject(runsc)) return false;
  const args = runsc.runtimeArgs ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) refuse("info_invalid");
  let on = false;
  for (const arg of args as string[]) {
    const match = /^--?oci-seccomp(?:=(.*))?$/.exec(arg);
    if (match) on = match[1] === undefined || match[1] === "true" || match[1] === "1";
  }
  return on;
}

/**
 * The strict `/info` parse (spec §2.2): a bounded body, exactly one canonical top-level `ID`
 * (exact case; a case variant is a conflict the JSON parse refuses), and the measured facts of
 * the attest table. Fields of the wrong type refuse rather than reading as false.
 */
/**
 * The oldest Engine the guard pairs with: 26.0.0 stopped forwarding a container's DNS queries to
 * external servers when it is attached only to internal networks (moby/moby#47589,
 * CVE-2024-29018, also in 25.0.5). Below it, a device's instance could resolve names, and so
 * leak data through DNS, past its egress proxy.
 */
export const MIN_ENGINE_VERSION = [26, 0, 0] as const;
/** A release `MAJOR.MINOR.PATCH`, optionally with a distribution suffix (`-ce`, `+dfsg1`). */
const SERVER_VERSION =
  /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})(?:[-+~][A-Za-z0-9.+~-]{1,64})?$/;

/** Whether `/info`'s ServerVersion is at least {@link MIN_ENGINE_VERSION}; unparsable is not. */
export function engineVersionSupported(version: string | undefined): boolean {
  const match = version === undefined ? null : SERVER_VERSION.exec(version);
  if (!match) return false;
  const parts = match.slice(1, 4).map(Number);
  for (const [at, min] of MIN_ENGINE_VERSION.entries()) {
    const part = parts[at] as number;
    if (part !== min) return part > min;
  }
  return true;
}

export function parseEngineInfo(body: Buffer): {
  id: string;
  sharedRunsc: boolean;
  facts: EngineFacts;
  version: string | undefined;
} {
  const info = parseStrictJson(body, MAX_JSON_RESPONSE);
  if (!isStrictObject(info)) refuse("info_invalid");
  const id = info.ID;
  if (typeof id !== "string" || !CANONICAL_ID.test(id)) refuse("info_invalid");
  const options = info.SecurityOptions ?? [];
  if (!Array.isArray(options) || options.some((entry) => typeof entry !== "string"))
    refuse("info_invalid");
  const parsed = (options as string[]).map(securityOption);
  const runtimes = info.Runtimes ?? {};
  if (!isStrictObject(runtimes)) refuse("info_invalid");
  const cgroup = info.CgroupVersion;
  if (cgroup !== undefined && typeof cgroup !== "string") refuse("info_invalid");
  const version = info.ServerVersion;
  if (version !== undefined && typeof version !== "string") refuse("info_invalid");
  return {
    id,
    version,
    sharedRunsc: supportsEngineRuntime(info, "runsc"),
    facts: {
      seccomp: parsed.some((o) => o.name === "seccomp" && o.profile === "builtin"),
      apparmor: parsed.some((o) => o.name === "apparmor"),
      cgroupV2: cgroup === "2",
      runsc: runscAppliesSeccomp(runtimes.runsc),
      userns: parsed.some((o) => o.name === "userns"),
    },
  };
}
