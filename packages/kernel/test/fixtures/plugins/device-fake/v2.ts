import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import { join, posix } from "node:path";
import type { Readable } from "node:stream";
import {
  CLOCK_SKEW_MS,
  classifyAddress,
  type DeviceProvider,
  type DeviceProviderDeclarations,
  deviceExecTagTime,
  EXEC_NETWORK_REPORT_MAX,
  type ExecNetworkReport,
  type ExecRequest,
  type ExecResult,
  type ExecStatus,
  FileSystemGoneError,
  type FileSystemHandle,
  type OperationRules,
  parseExecRequest,
  parseOperationRules,
  SandboxGoneError,
  type SandboxHandle,
  type SandboxLimits,
  SandboxScopeDeniedError,
  StaleFenceError,
  validatePrivateHost,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";

/**
 * Test `device-provider@2` (for tests only, never for production: it has **no isolation**; the
 * commands tests write run on the host with `/bin/sh -c`). It enforces the rules **by policy**,
 * which stands in for a real provider's confinement in tests and is easy to bypass on purpose:
 *
 * - **Paths.** The instance's `/workspace`, `/skills` and `/tmp` live on the host (below), and
 *   only they are served. In a command, the three roots are replaced by their host directories,
 *   and mapped back in the output.
 * - **Writes.** `writeFile` outside `rules.writeRoots` throws `SandboxScopeDeniedError` (checked
 *   on the requested path and on the path its existing parent resolves to). A command with
 *   string write roots is read before it runs by a small shell reader: every redirection target
 *   (`>`, `>>`, `>|`, `&>`, `N>`) and the targets of the writing utilities (`touch`, `mkdir`, `rm`,
 *   `rmdir`, `tee`, `truncate`, `mv`: every argument; `cp`, `ln`, `install`: the last; `dd`:
 *   `of=`) must lie under a write root, resolved against the command's `cwd`; `/dev/null`,
 *   `/dev/stdout`, `/dev/stderr`, `/dev/tty` and `/dev/fd/N` are always writable. A target the
 *   reader cannot resolve (it holds `$`, a backquote, a glob or `~`) is refused too (fail closed).
 *   A refused command does not run: it exits 1 with the refusal on stderr and `writeRefused`. A
 *   program that writes by itself (`node -e`, `python -c`) is not seen: this is the documented
 *   residual of a policy fake.
 * - **Network.** Every command runs with the proxy variables (`http_proxy`, `https_proxy`, both
 *   cases) pointing at a proxy the fake starts for it, and `no_proxy` naming the instance's
 *   loopback, which stays open (a listener one command starts is reached from the next). The
 *   proxy closes cloud metadata (the metadata classes and host names) without reporting it, admits
 *   a private address (`private`, `cgnat`, `ula`; by IP literal or a name resolving to one) only
 *   when the command's `rules.privateHosts` names its host (or `host:port`), and reports the
 *   private hosts it refused (`network.asks`) and reached (`network.privateAccess`); the public
 *   network follows the latest rules the instance received (`create`, `resume` and every work
 *   call), an allowlist matching the requested name (`*.` for subdomains). Before any rules
 *   nothing public is reachable. A refused plain HTTP request is answered by closing the
 *   connection (or with a 403 page, `refuseWith: "403"`), a refused `CONNECT` with 403.
 *   `hostsOverride` dials a public name at a local
 *   address instead of resolving it (after the allowlist check), so tests need no internet. A
 *   narrowing (rules whose allowlist drops a host) cuts the open proxied connections to that host
 *   before the call that brought it returns. A
 *   command that ignores the proxy variables is not confined: the documented residual.
 * - **Time limits** are the provider-side timer only (no in-sandbox limit).
 *
 * Because of these residuals, the conformance suite runs against it with `policyFixture: true`:
 * its bypass probes (a program's own write, `curl --noproxy`, a raw TCP connect) fail here by
 * design, and a policyFixture run is not proof of conformance. Abort and kill do kill the whole
 * process group for real.
 *
 * The "provider side" lives under `root` (kernel replicas sharing one root share the devices):
 * - `root/filesystems/<fsId>/{workspace,skills,meta.json}`: a device's files (`meta.json`:
 *   `{ name }`), kept until `destroyFileSystem`; `create` on a missing one throws
 *   `FileSystemGoneError`;
 * - `root/instances/<id>/{meta.json,state,tmp,tags}`: an instance (`meta.json`:
 *   `{ name, fileSystem, fence }`; `state`: `running` / `suspended`; `../network-<digest>.json`: the latest fenced
 *   public network). A suspended instance is started by the work calls (auto-start); a missing one
 *   makes them throw `SandboxGoneError`. `create` seeds the fence token, `destroy` /
 *   `destroyByName` refuse a lower one with `StaleFenceError`;
 * - `root/instances/<id>/tags/<tag>.json`: the record of every command the instance ran,
 *   foreground or background (`{ state, exitCode, startedAt, pgid, supervisorPid, network, truncated }`), kept
 *   while the instance exists. The fake never evicts records, so it has no watermark or
 *   `too_old` state. It keeps `<tag>.out`, a background command's retained output (frames:
 *   one stream byte, 1 stdout / 2 stderr, a 4-byte big-endian length, the bytes). A record left
 *   `running` by a provider that is gone answers `exited` once its process group is gone.
 *   `<tag>.stopped` bars all future starts. A kill that races a launch in another process
 *   leaves the tag owed while `<tag>.starting` is present.
 */
export const DEVICE_FAKE_V2_DECLARATIONS: DeviceProviderDeclarations = Object.freeze({
  owner: false,
  outsideSandbox: false,
  privateHosts: true,
  egressAllowlist: true,
  hostServices: false,
});

/** What `createDeviceFakeV2` takes. */
export interface DeviceFakeV2Options {
  /** The provider side (see the file header). */
  root: string;
  /**
   * Public host names the proxy dials at another address (after its allowlist check), so a test
   * reaches `example.com` without the internet.
   */
  hostsOverride?: Record<string, { host: string; port: number }>;
  /** Test seam for a private responder without a LAN interface. Only this loopback port is private. */
  privateLoopbackPort?: number;
  /** What `report` describes the device as. */
  description?: string;
  /**
   * How the proxy refuses a plain HTTP request: `close` (the default) closes the connection,
   * `403` answers a 403 page, as an egress proxy such as device-docker's does (curl then exits 0).
   * Both are honest refusals.
   */
  refuseWith?: "close" | "403";
  /**
   * A deliberate contract break, only for the conformance suite's self-test (a case must catch
   * it): `freeze-command-network` holds each command to the public network of its own start
   * instead of the instance's latest rules (a narrowing never reaches running background work);
   * `open-network-on-start` rewrites every existing instance's public network to `"open"` when the
   * provider object is made (a provider that rebuilds its egress with an open default on restart);
   * `reapply-create-network-on-start` copies back the network each instance was created with (a
   * provider that rebuilds its egress from the creation parameters on restart);
   * `keep-open-tunnels` leaves open connections alone when a narrowing removes their destination
   * (only new connections are refused); `cut-all-on-every-call` cuts every open connection on
   * every call that carries rules, allowed or not.
   *
   * Never expose it in the kernel extension's config schema (Task 3 wraps this factory in
   * `defineExtension`): it exists only for direct calls from the conformance self-test.
   */
  mutation?:
    | "freeze-command-network"
    | "open-network-on-start"
    | "reapply-create-network-on-start"
    | "keep-open-tunnels"
    | "cut-all-on-every-call";
}

/** Cloud metadata host names, closed like the metadata addresses. */
const METADATA_NAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

const ROOT_RE = /(^|[\s'"=:(<>|;&])(\/workspace|\/skills|\/tmp)(?=$|[/\s'"):;<>|&])/g;
const DEVICE_ROOTS = ["/workspace", "/skills", "/tmp"] as const;
/**
 * The open proxied connections to public hosts, by `<root>/<instance>`, shared by every provider
 * object in this process, so a narrowing applied through any of them cuts them (across processes
 * it does not: the documented residual for replicas sharing a root).
 */
const OPEN_PUBLIC = new Map<string, Set<{ host: string; cut(): void }>>();

const ALWAYS_WRITABLE = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

interface InstanceMeta {
  image: string | null;
  limits: SandboxLimits;
  name: string;
  fileSystem: string;
  fence: number;
}

interface TagRecord {
  state: "running" | "exited";
  exitCode: number | null;
  timedOut?: true;
  startedAt: string;
  pgid: number | null;
  supervisorPid?: number;
  network: ExecNetworkReport;
  truncated: boolean;
}

/** What one command is allowed to reach and what it met (one per command, shared with its proxy). */
interface NetworkLedger {
  privateHosts: string[];
  /** The public network of the command's own rules (used only by `freeze-command-network`). */
  publicNetwork: OperationRules["publicNetwork"];
  asks: Set<string>;
  privateAccess: Set<string>;
}

const isUnder = (p: string, root: string) => p === root || p.startsWith(`${root}/`);

const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error("aborted");

/** The SDK checks UUIDv7 syntax. The provider checks the issue time against its own clock. */
function parseStart(raw: ExecRequest): ExecRequest {
  const req = parseExecRequest(raw);
  const time = deviceExecTagTime(req.tag);
  if (time === null || time > Date.now() + CLOCK_SKEW_MS)
    throw new TypeError("device-fake: invalid or future command tag");
  return req;
}

/** A write target outside `writeRoots`, or null (`"instance"`: never). */
function outsideRoots(path: string, writeRoots: OperationRules["writeRoots"]): boolean {
  if (writeRoots === "instance") return false;
  const p = posix.normalize(path);
  if (ALWAYS_WRITABLE.has(p) || /^\/dev\/fd\/\d+$/.test(p)) return false;
  return !writeRoots.some((r) => isUnder(p, r));
}

type Token = { kind: "word"; text: string; plain: boolean } | { kind: "op"; text: string };

/**
 * Splits a shell command into words and operators: quotes and backslashes are honoured, nothing
 * is expanded (a word that holds `$`, a backquote, a glob or a leading `~` outside single quotes
 * is not `plain`).
 */
function lex(command: string): Token[] {
  const out: Token[] = [];
  let word = "";
  let inWord = false;
  let plain = true;
  const flush = () => {
    if (inWord) out.push({ kind: "word", text: word, plain });
    word = "";
    inWord = false;
    plain = true;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      word += command.slice(i + 1, end < 0 ? command.length : end);
      inWord = true;
      i = end < 0 ? command.length : end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "\\" && j + 1 < command.length) j++;
        const d = command[j] as string;
        if (d === "$" || d === "`") plain = false;
        word += d;
      }
      inWord = true;
      i = j;
    } else if (c === "\\") {
      word += command[i + 1] ?? "";
      inWord = true;
      i++;
    } else if (/\s/.test(c)) {
      if (c === "\n") {
        flush();
        out.push({ kind: "op", text: ";" });
      } else flush();
    } else if (c === ">" || (c === "&" && command[i + 1] === ">")) {
      // a word of digits right before `>` is the file descriptor, not a word
      if (inWord && /^\d+$/.test(word) && plain) {
        word = "";
        inWord = false;
      } else flush();
      let op = c;
      let j = i + 1;
      if (c === "&") {
        op = "&>";
        j = i + 2;
      }
      if (command[j] === ">" || command[j] === "|") {
        op += command[j];
        j++;
      }
      // `>&2`, `>&-`: duplicating a descriptor writes no file
      if (op === ">" && command[j] === "&") {
        const m = /^&(\d+|-)/.exec(command.slice(j));
        if (m) {
          i = j + m[0].length - 1;
          continue;
        }
      }
      out.push({ kind: "op", text: op.startsWith("&") ? "&>" : ">" });
      i = j - 1;
    } else if (c === "<") {
      flush();
      out.push({ kind: "op", text: "<" });
    } else if (";|&()".includes(c)) {
      flush();
      out.push({ kind: "op", text: ";" });
    } else {
      if (c === "$" || c === "`" || c === "*" || c === "?" || c === "[") plain = false;
      if (c === "~" && !inWord) plain = false;
      word += c;
      inWord = true;
    }
  }
  flush();
  return out;
}

const WRITES_ALL = new Set(["touch", "mkdir", "rm", "rmdir", "tee", "truncate", "mv"]);
const WRITES_LAST = new Set(["cp", "ln", "install"]);

/** The write targets of a command as the fake reads them (see the file header), unresolved. */
function writeTargets(command: string): { text: string; plain: boolean }[] {
  const targets: { text: string; plain: boolean }[] = [];
  let words: { text: string; plain: boolean }[] = [];
  const endCommand = () => {
    const args = [...words];
    while (args.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0]?.text ?? "")) args.shift();
    const name = posix.basename(args[0]?.text ?? "");
    const operands = args.slice(1).filter((a) => !a.text.startsWith("-"));
    if (WRITES_ALL.has(name)) targets.push(...operands);
    else if (WRITES_LAST.has(name)) {
      const last = operands.at(-1);
      if (last !== undefined) targets.push(last);
    } else if (name === "dd")
      for (const a of args)
        if (a.text.startsWith("of=")) targets.push({ text: a.text.slice(3), plain: a.plain });
    words = [];
  };
  const tokens = lex(command);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    if (t.kind === "word") words.push({ text: t.text, plain: t.plain });
    else if (t.text === ";") endCommand();
    else {
      const next = tokens[i + 1];
      if (next?.kind === "word") {
        if (t.text !== "<") targets.push({ text: next.text, plain: next.plain });
        i++;
      }
    }
  }
  endCommand();
  return targets;
}

/** The first write target of `command` outside `rules.writeRoots`, resolved against `cwd`. */
function refusedWrite(command: string, cwd: string, rules: OperationRules): string | null {
  if (rules.writeRoots === "instance") return null;
  for (const t of writeTargets(command)) {
    // an unresolvable target is refused; a relative one is reported as the directory it is in
    if (!t.plain) return t.text.startsWith("/") ? posix.normalize(t.text) : cwd;
    const path = posix.resolve(cwd, t.text);
    if (outsideRoots(path, rules.writeRoots)) return path;
  }
  return null;
}

/** Whether `host` (lowercase, unbracketed) is on `allowlist` (exact, or `*.domain` below it). */
function allowlisted(host: string, allowlist: string[]): boolean {
  return allowlist.some((a) =>
    a.startsWith("*.") ? host.endsWith(a.slice(1)) && host !== a.slice(2) : host === a,
  );
}

function addCapped(set: Set<string>, host: string) {
  if (set.size < EXEC_NETWORK_REPORT_MAX && validatePrivateHost(host).length === 0) set.add(host);
}

interface Publication {
  token: number;
  id: string;
  network: OperationRules["publicNetwork"];
}

function networkPath(root: string, name: string): string {
  return join(root, `network-${createHash("sha256").update(name).digest("hex")}.json`);
}

export function fakeNetwork(root: string, id: string): Publication["network"] | null {
  const meta: InstanceMeta = JSON.parse(
    readFileSync(join(root, "instances", id, "meta.json"), "utf8"),
  );
  const current: Publication = JSON.parse(readFileSync(networkPath(root, meta.name), "utf8"));
  return current.id === id ? current.network : null;
}

/** Creates a device-fake `@2` provider whose provider side lives under `options.root`. */
export function createDeviceFakeV2(options: DeviceFakeV2Options): DeviceProvider {
  mkdirSync(options.root, { recursive: true });
  // the real path (macOS temp directories are behind a link), so output maps back to device paths
  const root = realpathSync(options.root);
  const fsDir = (id: string) => join(root, "filesystems", id);
  const instDir = (id: string) => join(root, "instances", id);
  const tagsDir = (id: string) => join(instDir(id), "tags");
  if (
    options.mutation === "open-network-on-start" ||
    options.mutation === "reapply-create-network-on-start"
  ) {
    let ids: string[] = [];
    try {
      ids = readdirSync(join(root, "instances"));
    } catch {
      // no instances yet
    }
    for (const id of ids) {
      try {
        const network =
          options.mutation === "open-network-on-start"
            ? JSON.stringify("open")
            : readFileSync(join(instDir(id), "create-network.json"), "utf8");
        const meta: InstanceMeta = JSON.parse(readFileSync(join(instDir(id), "meta.json"), "utf8"));
        const file = networkPath(root, meta.name);
        const current: Publication = JSON.parse(readFileSync(file, "utf8"));
        if (current.id === id)
          writeFileSync(file, JSON.stringify({ ...current, network: JSON.parse(network) }));
      } catch {
        // removed meanwhile
      }
    }
  }
  /** The commands this provider object runs, by `<instance>/<tag>`. */
  const live = new Map<
    string,
    { child: ChildProcess; ledger: NetworkLedger; killed: boolean; done: Promise<void> }
  >();

  const readMeta = async (id: string): Promise<InstanceMeta | null> => {
    const raw = await readFile(join(instDir(id), "meta.json"), "utf8").catch(() => null);
    return raw === null ? null : (JSON.parse(raw) as InstanceMeta);
  };
  const writeAtomic = async (file: string, data: string) => {
    const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, file);
  };
  /** The instance's meta, or SandboxGoneError when it is gone. */
  const requireExists = async (h: SandboxHandle): Promise<InstanceMeta> => {
    const meta = await readMeta(h.id);
    if (meta === null) throw new SandboxGoneError(`device-fake instance ${h.id} is gone`);
    return meta;
  };
  /** Like requireExists, and starts a suspended instance (the contract's auto-start). */
  const requireRunning = async (h: SandboxHandle, rules: OperationRules): Promise<InstanceMeta> => {
    const meta = await requireExists(h);
    applyRules(h, meta, rules);
    const state = await readFile(join(instDir(h.id), "state"), "utf8").catch(() => "running");
    if (state !== "running") await writeFile(join(instDir(h.id), "state"), "running");
    return meta;
  };
  // One atomic rename publishes both policy and token. A device name survives replacement.
  // The exclusive file serializes independent workers sharing a root. Contention or a
  // crashed writer fails closed, and the test's temporary root owns the lock's lifetime.
  const applyRules = (h: SandboxHandle, meta: InstanceMeta, rules: OperationRules) => {
    const id = h.id;
    const token = h.networkFence?.token;
    if (token === undefined || !Number.isSafeInteger(token) || token < 0)
      throw new Error("device-fake needs a valid network fence");
    const file = networkPath(root, meta.name);
    const lock = `${file}.lock`;
    writeFileSync(lock, "", { flag: "wx" });
    try {
      if (existsSync(file)) {
        const current: Publication = JSON.parse(readFileSync(file, "utf8"));
        if (token < current.token)
          throw new StaleFenceError("device-fake refused stale network rules", {
            current: current.token,
          });
      }
      const temp = `${file}.tmp`;
      writeFileSync(temp, JSON.stringify({ token, id, network: rules.publicNetwork }));
      renameSync(temp, file);
    } finally {
      unlinkSync(lock);
    }
    // a narrowing cuts the open connections to public hosts it no longer allows, before the call
    // that brought it returns
    const network = rules.publicNetwork;
    if (options.mutation === "cut-all-on-every-call") {
      for (const c of OPEN_PUBLIC.get(`${root}/${id}`) ?? []) c.cut();
      return;
    }
    if (network === "open" || options.mutation === "keep-open-tunnels") return;
    for (const c of OPEN_PUBLIC.get(`${root}/${id}`) ?? []) {
      if (!allowlisted(c.host, network.allowlist)) c.cut();
    }
  };
  /** Tracks one proxied connection to a public host until it closes. */
  const track = (id: string, host: string, cut: () => void): (() => void) => {
    const key = `${root}/${id}`;
    const set = OPEN_PUBLIC.get(key) ?? new Set();
    OPEN_PUBLIC.set(key, set);
    const entry = { host, cut };
    set.add(entry);
    return () => {
      set.delete(entry);
      if (set.size === 0) OPEN_PUBLIC.delete(key);
    };
  };
  /**
   * The latest public network of an instance, read from its device's publication at every connection (so
   * a narrowing another provider object applied holds at once); null (nothing public) before any
   * rules.
   */
  const publicNetworkOf = (id: string): OperationRules["publicNetwork"] | null => {
    try {
      return fakeNetwork(root, id);
    } catch {
      return null;
    }
  };
  const mounts = (id: string, meta: InstanceMeta): Record<string, string> => ({
    "/workspace": join(fsDir(meta.fileSystem), "workspace"),
    "/skills": join(fsDir(meta.fileSystem), "skills"),
    "/tmp": join(instDir(id), "tmp"),
  });
  /** The host path of a device path; a path outside the three roots is refused. */
  const hostPath = (m: Record<string, string>, p: string): string => {
    const errors = validateSandboxPathShape(p);
    if (errors.length > 0) throw new SandboxScopeDeniedError(errors.join("; "));
    const r = DEVICE_ROOTS.find((k) => isUnder(p, k));
    if (r === undefined)
      throw new SandboxScopeDeniedError(
        `device-fake serves only /workspace, /skills and /tmp, not ${p}`,
      );
    return join(m[r] as string, p.slice(r.length));
  };
  /** The device path of a host path inside the mounts, or null. */
  const devicePath = (m: Record<string, string>, p: string): string | null => {
    for (const [r, dir] of Object.entries(m)) if (isUnder(p, dir)) return r + p.slice(dir.length);
    return null;
  };
  const back = (m: Record<string, string>, s: string) => {
    let out = s;
    for (const [r, dir] of Object.entries(m)) out = out.split(dir).join(r);
    return out;
  };
  const stopPath = (id: string, tag: string) => join(tagsDir(id), `${tag}.stopped`);
  const startingPath = (id: string, tag: string) => join(tagsDir(id), `${tag}.starting`);
  const checkStart = (id: string, tag: string) => {
    if (existsSync(stopPath(id, tag))) throw new Error("device-fake: cancelled command tag");
  };
  const readRecord = async (id: string, tag: string): Promise<TagRecord | null> => {
    const raw = await readFile(join(tagsDir(id), `${tag}.json`), "utf8").catch(() => null);
    return raw === null ? null : (JSON.parse(raw) as TagRecord);
  };
  const writeRecordSync = (id: string, tag: string, r: TagRecord) => {
    // Only create() makes the directory. A late exit must never resurrect a destroyed instance.
    const file = join(tagsDir(id), `${tag}.json`);
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(r));
    renameSync(tmp, file);
  };
  const killGroup = (pgid: number | null | undefined): boolean => {
    if (pgid === null || pgid === undefined) return false;
    try {
      process.kill(-pgid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const groupAlive = (pgid: number | null) => pgid !== null && alive(-pgid);
  /** Kills every command of the instance this provider knows of (live or recorded). */
  const killEverything = async (id: string) => {
    const pending: Promise<void>[] = [];
    for (const [key, run] of live) {
      if (!key.startsWith(`${id}/`)) continue;
      run.killed = true;
      killGroup(run.child.pid);
      pending.push(run.done);
    }
    for (const f of await readdir(tagsDir(id)).catch(() => [] as string[])) {
      if (!f.endsWith(".json")) continue;
      const r = await readRecord(id, f.slice(0, -5));
      if (r?.state === "running") killGroup(r.pgid);
    }
    await Promise.all(pending);
  };

  /** Decides one proxied connection: where to dial, or null when refused. */
  const decide = async (
    id: string,
    ledger: NetworkLedger,
    rawHost: string,
    port: number,
  ): Promise<{ host: string; port: number; publicName?: string } | null> => {
    const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
    if (METADATA_NAMES.has(host)) return null;
    const override = options.hostsOverride?.[host];
    let address: string;
    if (override !== undefined) address = "public-override";
    else if (host === "localhost") address = "127.0.0.1";
    else if (isIP(host) !== 0) address = host;
    else {
      const found = await lookup(host).catch(() => null);
      if (found === null) return null;
      address = found.address;
    }
    let cls: string;
    try {
      cls = override !== undefined ? "public" : classifyAddress(address);
    } catch {
      return null;
    }
    if (address === "127.0.0.1" && port === options.privateLoopbackPort) cls = "private";
    if (cls === "loopback") return { host: address, port };
    if (cls === "private" || cls === "cgnat" || cls === "ula") {
      const shown = host.includes(":") ? `[${host}]` : host;
      const admitted = ledger.privateHosts.some(
        (e) => e === host || e === shown || e === `${shown}:${port}`,
      );
      addCapped(admitted ? ledger.privateAccess : ledger.asks, host);
      return admitted ? { host: address, port } : null;
    }
    if (cls !== "public") return null;
    const network =
      options.mutation === "freeze-command-network" ? ledger.publicNetwork : publicNetworkOf(id);
    if (network === null) return null;
    if (network !== "open" && !allowlisted(host, network.allowlist)) return null;
    return { ...(override ?? { host: address, port }), publicName: host };
  };

  /** Starts the proxy of one command. */
  const startProxy = async (id: string, ledger: NetworkLedger): Promise<Server> => {
    const sockets = new Set<Socket>();
    const server = createServer((req: IncomingMessage, res) => {
      void (async () => {
        let url: URL;
        try {
          url = new URL(req.url ?? "");
        } catch {
          req.socket.destroy();
          return;
        }
        const port = Number(url.port || 80);
        const target = await decide(id, ledger, url.hostname, port);
        if (target === null) {
          if (options.refuseWith === "403") {
            res.writeHead(403, { "content-type": "text/plain" });
            res.end("device-fake: refused by the egress proxy\n");
          } else req.socket.destroy();
          return;
        }
        const upstream = httpRequest(
          {
            host: target.host,
            port: target.port,
            method: req.method,
            path: `${url.pathname}${url.search}`,
            headers: req.headers,
            // one upstream connection per request, so a cut closes exactly this one
            agent: false,
          },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        upstream.on("error", () => req.socket.destroy());
        // a client that goes away (its command ended or was killed) closes the upstream leg too
        req.socket.once("close", () => upstream.destroy());
        if (target.publicName !== undefined) {
          const untrack = track(id, target.publicName, () => {
            upstream.destroy();
            req.socket.destroy();
          });
          req.socket.once("close", untrack);
          upstream.once("close", untrack);
        }
        req.pipe(upstream);
      })();
    });
    server.on("connection", (s: Socket) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      void (async () => {
        const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url ?? "");
        const target = m ? await decide(id, ledger, m[1] as string, Number(m[2])) : null;
        if (target === null) {
          client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
          return;
        }
        const up = connect(target.port, target.host, () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          up.write(head);
          up.pipe(client);
          client.pipe(up);
        });
        up.on("error", () => client.destroy());
        client.on("error", () => up.destroy());
        client.once("close", () => up.destroy());
        up.once("close", () => client.destroy());
        if (target.publicName !== undefined) {
          const untrack = track(id, target.publicName, () => {
            up.destroy();
            client.destroy();
          });
          client.once("close", untrack);
          up.once("close", untrack);
        }
      })();
    });
    const close = server.close.bind(server);
    server.close = (cb) => {
      for (const s of sockets) s.destroy();
      return close(cb);
    };
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return server;
  };

  /**
   * Runs one command (refused writes never start); resolves when it ends. `out` receives its
   * output: the foreground buffers it, the background frames it into `<tag>.out`.
   */
  const launch = async (
    h: SandboxHandle,
    req: ExecRequest,
    meta: InstanceMeta,
    out: (stream: 1 | 2, chunk: Buffer) => void,
    signal: AbortSignal | null,
    isTruncated: () => boolean,
  ): Promise<{
    finished: Promise<{ exitCode: number | null; timedOut: boolean; network: ExecNetworkReport }>;
    refused: string | null;
  }> => {
    const m = mounts(h.id, meta);
    const cwdDevice = req.cwd ?? "/workspace";
    const startedAt = new Date().toISOString();
    const ledger: NetworkLedger = {
      privateHosts: [...req.rules.privateHosts],
      publicNetwork: req.rules.publicNetwork,
      asks: new Set(),
      privateAccess: new Set(),
    };
    const report = (): ExecNetworkReport => ({
      asks: [...ledger.asks],
      privateAccess: [...ledger.privateAccess],
    });
    const refused = refusedWrite(req.command, cwdDevice, req.rules);
    if (refused !== null) {
      out(2, Buffer.from(`device-fake: write outside the write roots refused: ${refused}\n`));
      writeRecordSync(h.id, req.tag, {
        state: "exited",
        exitCode: 1,
        startedAt,
        pgid: null,
        network: report(),
        truncated: false,
      });
      return {
        refused,
        finished: Promise.resolve({ exitCode: 1, timedOut: false, network: report() }),
      };
    }
    const cwd = hostPath(m, cwdDevice);
    await mkdir(cwd, { recursive: true });
    const command = req.command.replace(
      ROOT_RE,
      (_m, pre: string, r: string) => `${pre}${m[r] as string}`,
    );
    const proxy = await startProxy(h.id, ledger);
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const noProxy =
      options.privateLoopbackPort === undefined ? "localhost,127.0.0.1,::1" : "localhost,::1";
    // Publish admission before the last tombstone check. A concurrent kill must see
    // either this marker or the running record, even in a separate provider process.
    const starting = startingPath(h.id, req.tag);
    let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
    const key = `${h.id}/${req.tag}`;
    try {
      writeFileSync(starting, "", { flag: "wx" });
      try {
        checkStart(h.id, req.tag);
        child = spawn("/bin/sh", ["-c", command], {
          cwd,
          env: {
            HOME: m["/workspace"],
            TMPDIR: m["/tmp"],
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            ...req.env,
            http_proxy: proxyUrl,
            HTTP_PROXY: proxyUrl,
            https_proxy: proxyUrl,
            HTTPS_PROXY: proxyUrl,
            no_proxy: noProxy,
            NO_PROXY: noProxy,
          },
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        writeRecordSync(h.id, req.tag, {
          state: "running",
          exitCode: null,
          startedAt,
          pgid: child.pid ?? null,
          supervisorPid: process.pid,
          network: report(),
          truncated: false,
        });
      } finally {
        unlinkSync(starting);
      }
    } catch (error) {
      if (child) killGroup(child.pid);
      proxy.close();
      throw error;
    }
    const pgid = child.pid ?? null;
    let timedOut = false;
    let resolveDone: () => void = () => {};
    const run = {
      child,
      ledger,
      killed: false,
      done: new Promise<void>((r) => {
        resolveDone = r;
      }),
    };
    live.set(key, run);
    child.stdout.on("data", (c: Buffer) => out(1, c));
    child.stderr.on("data", (c: Buffer) => out(2, c));
    const kill = () => {
      run.killed = true;
      killGroup(pgid);
    };
    // A child left by a completed background command can keep stdout open forever.
    // Sweep at leader exit, including when a previous group kill raced a fork.
    child.once("exit", (_code, sig) => {
      if (req.background) clearTimeout(timer);
      if (req.background || run.killed || sig === "SIGKILL") killGroup(pgid);
    });
    const timer = setTimeout(() => {
      if (run.killed) return;
      timedOut = true;
      kill();
    }, req.timeoutMs);
    const onAbort = () => kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) kill();
    const finished = new Promise<{
      exitCode: number | null;
      timedOut: boolean;
      network: ExecNetworkReport;
    }>((resolve) => {
      child.once("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        proxy.close();
        const exitCode = run.killed ? null : code;
        const network = report();
        try {
          writeRecordSync(h.id, req.tag, {
            state: "exited",
            exitCode,
            ...(timedOut && { timedOut: true as const }),
            startedAt,
            pgid,
            network,
            truncated: isTruncated(),
          });
        } catch {
          // the instance was destroyed meanwhile
        }
        live.delete(key);
        resolveDone();
        resolve({ exitCode, timedOut, network });
      });
    });
    return { refused: null, finished };
  };

  const checkFence = (id: string, op: string, meta: InstanceMeta, token: number | undefined) => {
    if (token === undefined || token >= meta.fence) return;
    throw new StaleFenceError(
      `device-fake instance ${id} applied fence ${meta.fence}; ${op} carries ${token}`,
      {
        current: meta.fence,
      },
    );
  };
  const removeInstance = async (id: string) => {
    await killEverything(id);
    await rm(instDir(id), { recursive: true, force: true });
  };
  const fsIdByName = async (name: string): Promise<string | null> => {
    for (const id of await readdir(join(root, "filesystems")).catch(() => [] as string[])) {
      const raw = await readFile(join(fsDir(id), "meta.json"), "utf8").catch(() => null);
      if (raw !== null && (JSON.parse(raw) as { name: string }).name === name) return id;
    }
    return null;
  };
  /** Checks a file call's path against its rules and returns the host path. */
  const writablePath = async (
    h: SandboxHandle,
    path: string,
    rules: OperationRules,
    meta: InstanceMeta,
    artifact = false,
  ) => {
    const m = mounts(h.id, meta);
    const p = hostPath(m, path);
    const refuse = () =>
      new SandboxScopeDeniedError(
        `device-fake: ${path} is outside the write roots ${JSON.stringify(rules.writeRoots)}`,
      );
    if (outsideRoots(path, rules.writeRoots)) throw refuse();
    // with the deepest existing ancestor's links resolved, the path must stay under a write root
    let probe = posix.dirname(p);
    for (;;) {
      const real = await realpath(probe).catch(() => null);
      if (real !== null) {
        if (artifact && real !== probe)
          throw new SandboxScopeDeniedError("Background output parent must not be a symlink");
        const dev = devicePath(m, real);
        if (dev === null || outsideRoots(dev + p.slice(probe.length), rules.writeRoots))
          throw refuse();
        break;
      }
      probe = posix.dirname(probe);
    }
    return p;
  };

  const provider: DeviceProvider = {
    declarations: DEVICE_FAKE_V2_DECLARATIONS,

    async report(device) {
      const meta = device.handle === null ? null : await readMeta(device.handle.id);
      return {
        revision: meta?.fileSystem ?? "none",
        description: { en: options.description ?? "Test device (policy rules, no isolation)" },
        home: null,
        limits: [],
        reset: true,
      };
    },

    async createFileSystem({ name, signal }): Promise<FileSystemHandle> {
      signal.throwIfAborted();
      const existing = await fsIdByName(name);
      if (existing !== null) return { id: existing };
      const id =
        existsSync(join(root, "fs-ids-by-name")) && /^[a-zA-Z0-9_-]+$/.test(name)
          ? `fs-${name}`
          : `fs-${randomUUID()}`;
      for (const r of ["workspace", "skills"]) await mkdir(join(fsDir(id), r), { recursive: true });
      await writeAtomic(join(fsDir(id), "meta.json"), JSON.stringify({ name }));
      return { id };
    },

    async destroyFileSystem(fs, signal) {
      signal.throwIfAborted();
      await rm(fsDir(fs.id), { recursive: true, force: true });
    },

    async destroyFileSystemByName(name, signal) {
      signal.throwIfAborted();
      const id = await fsIdByName(name);
      if (id !== null) await rm(fsDir(id), { recursive: true, force: true });
    },

    async create({ name, image, limits, rules, fileSystem, signal, fence }) {
      signal.throwIfAborted();
      const parsed = parseOperationRules(rules);
      if (!Number.isSafeInteger(fence?.token) || fence.token < 0)
        throw new Error("device-fake needs a valid create fence");
      if (!(await stat(fsDir(fileSystem.id)).catch(() => null)))
        throw new FileSystemGoneError(`device-fake file system ${fileSystem.id} is gone`);
      const id = `fake-${randomUUID().slice(0, 8)}`;
      await mkdir(join(instDir(id), "tmp"), { recursive: true });
      await mkdir(tagsDir(id), { recursive: true });
      const meta: InstanceMeta = {
        name,
        image: image ?? null,
        limits,
        fileSystem: fileSystem.id,
        fence: fence.token,
      };
      await writeAtomic(join(instDir(id), "meta.json"), JSON.stringify(meta));

      // only `reapply-create-network-on-start` reads it
      await writeFile(
        join(instDir(id), "create-network.json"),
        JSON.stringify(parsed.publicNetwork),
      );
      try {
        applyRules({ id, networkFence: fence }, meta, parsed);
      } catch (error) {
        await rm(instDir(id), { recursive: true, force: true });
        throw error;
      }
      await writeFile(join(instDir(id), "state"), "running");
      return { id };
    },

    async resume(h, { rules }, signal) {
      signal.throwIfAborted();
      const meta = await readMeta(h.id);
      if (!meta) return "gone";
      applyRules(h, meta, parseOperationRules(rules));
      await writeFile(join(instDir(h.id), "state"), "running");
      return "resumed";
    },

    async suspend(h, signal) {
      signal.throwIfAborted();
      if ((await readMeta(h.id)) === null) return;
      await killEverything(h.id);
      await writeFile(join(instDir(h.id), "state"), "suspended");
    },

    async destroy(h, signal, fence) {
      signal.throwIfAborted();
      const meta = await readMeta(h.id);
      if (meta === null) return;
      checkFence(h.id, "destroy", meta, fence?.token);
      await removeInstance(h.id);
    },

    async destroyByName(name, signal, fence) {
      signal.throwIfAborted();
      const ids = await readdir(join(root, "instances")).catch(() => [] as string[]);
      const matching: string[] = [];
      for (const id of ids) {
        const meta = await readMeta(id);
        if (meta?.name !== name) continue;
        checkFence(id, "destroy-by-name", meta, fence?.token);
        matching.push(id);
      }
      for (const id of matching) await removeInstance(id);
    },

    async exec(h, rawReq, signal): Promise<ExecResult> {
      signal.throwIfAborted();
      const req = parseStart(rawReq);
      checkStart(h.id, req.tag);
      const meta = await requireRunning(h, req.rules);
      const m = mounts(h.id, meta);
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      let truncated = false;
      const out = (stream: 1 | 2, chunk: Buffer) => {
        const room = req.maxOutputBytes - stdout.byteLength - stderr.byteLength;
        if (chunk.byteLength > room) truncated = true;
        if (room <= 0) return;
        const part = chunk.subarray(0, room);
        if (stream === 1) stdout = Buffer.concat([stdout, part]);
        else stderr = Buffer.concat([stderr, part]);
      };
      const { refused, finished } = await launch(h, req, meta, out, signal, () => truncated);
      const r = await finished;
      return {
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        stdout: back(m, stdout.toString("utf8")),
        stderr: back(m, stderr.toString("utf8")),
        truncated,
        ...(r.network.asks.length + r.network.privateAccess.length > 0 && { network: r.network }),
        ...(refused !== null && { writeRefused: { path: refused } }),
      };
    },

    async startBackground(h, rawReq, signal) {
      signal.throwIfAborted();
      const req = parseStart(rawReq);
      checkStart(h.id, req.tag);
      const meta = await requireRunning(h, req.rules);
      const existing = await readRecord(h.id, req.tag);
      if (existing !== null) return { startedAt: existing.startedAt };
      const file = join(tagsDir(h.id), `${req.tag}.out`);
      writeFileSync(file, "");
      // The workspace artifact is plain output. Retain the framed copy for positional reads.
      // Exclusive creation and writing through the held descriptor prevent following a swapped file.
      let artifact: number | undefined;
      if (req.background) {
        const { outputPath } = req.background;
        const path = await writablePath(h, outputPath, req.rules, meta, true);
        if (outputPath.split("/").some((part) => part.toLowerCase() === ".git"))
          throw new SandboxScopeDeniedError("Git metadata cannot hold background output");
        mkdirSync(posix.dirname(path), { recursive: true });
        artifact = openSync(path, "wx", 0o600);
      }
      let kept = 0;
      let truncated = false;
      const out = (stream: 1 | 2, chunk: Buffer) => {
        // Only the positional spool has a retention budget.
        try {
          if (artifact !== undefined) appendFileSync(artifact, chunk);
        } catch {
          // Artifact loss must not discard the independently retained spool.
        }
        const room = req.maxOutputBytes - kept;
        if (chunk.byteLength > room) truncated = true;
        if (room <= 0) return;
        const part = chunk.subarray(0, room);
        kept += part.byteLength;
        const header = Buffer.alloc(5);
        header.writeUInt8(stream, 0);
        header.writeUInt32BE(part.byteLength, 1);
        try {
          appendFileSync(file, Buffer.concat([header, part]));
        } catch {
          // the instance was destroyed meanwhile
        }
      };
      const closeArtifact = () => {
        if (artifact !== undefined) closeSync(artifact);
      };
      try {
        const command = await launch(h, req, meta, out, null, () => truncated);
        void command.finished.then(closeArtifact);
      } catch (error) {
        closeArtifact();
        throw error;
      }
      const r = await readRecord(h.id, req.tag);
      return { startedAt: r?.startedAt ?? new Date().toISOString() };
    },

    async backgroundStatus(h, { tag }, signal): Promise<ExecStatus> {
      signal.throwIfAborted();
      await requireExists(h);
      const run = live.get(`${h.id}/${tag}`);
      if (run !== undefined)
        return {
          state: "running",
          network: { asks: [...run.ledger.asks], privateAccess: [...run.ledger.privateAccess] },
        };
      const r = await readRecord(h.id, tag);
      if (r === null) return { state: "unknown" };
      // Another replica can observe the group exit before the launcher drains stdio and
      // atomically publishes the exit code. Only a dead launcher can leave an orphan record.
      if (
        r.state === "running" &&
        (groupAlive(r.pgid) || (r.supervisorPid !== undefined && alive(r.supervisorPid)))
      )
        return { state: "running", network: r.network };
      return {
        state: "exited",
        exitCode: r.state === "running" ? null : r.exitCode,
        ...(r.timedOut && { timedOut: true as const }),
        network: r.network,
      };
    },

    async backgroundTail(h, { tag, fromByte, maxBytes }, signal) {
      signal.throwIfAborted();
      const meta = await requireExists(h);
      const empty = { stdout: "", stderr: "", nextByte: fromByte, truncated: false };
      const raw = await readFile(join(tagsDir(h.id), `${tag}.out`)).catch(() => null);
      if (raw === null) return empty;
      const frames: { stream: number; data: Buffer }[] = [];
      for (let i = 0; i + 5 <= raw.byteLength; ) {
        const len = raw.readUInt32BE(i + 1);
        frames.push({ stream: raw.readUInt8(i), data: raw.subarray(i + 5, i + 5 + len) });
        i += 5 + len;
      }
      const all = Buffer.concat(frames.map((f) => f.data));
      const record = await readRecord(h.id, tag);
      if (fromByte >= all.byteLength) return { ...empty, truncated: record?.truncated ?? false };
      let end = Math.min(all.byteLength, fromByte + maxBytes);
      // never split a UTF-8 character: end before a continuation byte
      while (end > fromByte && end < all.byteLength && ((all[end] as number) & 0xc0) === 0x80)
        end--;
      const parts: Record<number, Buffer[]> = { 1: [], 2: [] };
      let offset = 0;
      for (const f of frames) {
        const s = Math.max(fromByte, offset);
        const e = Math.min(end, offset + f.data.byteLength);
        if (s < e) parts[f.stream]?.push(f.data.subarray(s - offset, e - offset));
        offset += f.data.byteLength;
      }
      const m = mounts(h.id, meta);
      return {
        stdout: back(m, Buffer.concat(parts[1] ?? []).toString("utf8")),
        stderr: back(m, Buffer.concat(parts[2] ?? []).toString("utf8")),
        nextByte: end,
        truncated: record?.truncated ?? false,
      };
    },

    async kill(h, { tags }, signal) {
      signal.throwIfAborted();
      if (tags.length > 1000) throw new TypeError("device-fake: at most 1000 tags");
      // Validate the whole batch before writing tombstones. Legacy operation IDs
      // cannot prove a command stopped. A UUIDv7 stays cancellable regardless of age.
      for (const tag of tags)
        if (deviceExecTagTime(tag) === null)
          throw new TypeError("device-fake: kill requires UUIDv7 command tags");
      await requireExists(h);
      const killed: string[] = [];
      const stopped: string[] = [];
      const waits: Promise<void>[] = [];
      for (const tag of new Set(tags)) {
        signal.throwIfAborted();
        writeFileSync(stopPath(h.id, tag), "");
        if (existsSync(startingPath(h.id, tag))) continue;
        const run = live.get(`${h.id}/${tag}`);
        if (run !== undefined) {
          run.killed = true;
          if (killGroup(run.child.pid)) killed.push(tag);
          waits.push(run.done);
          stopped.push(tag);
          continue;
        }
        const r = await readRecord(h.id, tag);
        if (r?.state === "running" && groupAlive(r.pgid)) {
          if (killGroup(r.pgid)) killed.push(tag);
          if (groupAlive(r.pgid)) continue;
        }
        stopped.push(tag);
      }
      await Promise.race([
        Promise.all(waits),
        new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(abortError(signal)), { once: true }),
        ),
      ]);
      return { killed, stopped };
    },

    async readFile(h, { path, maxBytes, rules }, signal) {
      signal.throwIfAborted();
      const meta = await requireRunning(h, parseOperationRules(rules));
      // reads are not governed by rules, but the rules they carry are the latest the instance got
      const data = await readFile(hostPath(mounts(h.id, meta), path)).catch(() => null);
      if (data === null) return null;
      const truncated = data.byteLength > maxBytes;
      return {
        data: new Uint8Array(truncated ? data.subarray(0, maxBytes) : data),
        truncated,
      };
    },

    async writeFile(h, { path, bytes, rules }, signal) {
      signal.throwIfAborted();
      const parsed = parseOperationRules(rules);
      const meta = await requireRunning(h, parsed);
      const p = await writablePath(h, path, parsed, meta);
      await mkdir(posix.dirname(p), { recursive: true });
      await writeFile(p, bytes);
    },

    async stat(h, { path, rules }, signal) {
      signal.throwIfAborted();
      const meta = await requireRunning(h, parseOperationRules(rules));
      const s = await stat(hostPath(mounts(h.id, meta), path)).catch(() => null);
      return s === null ? null : { size: s.size, isDir: s.isDirectory() };
    },
  };
  return provider;
}
