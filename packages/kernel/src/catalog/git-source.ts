import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { GIT_MARKETPLACE_USERNAME_DEFAULT, GIT_USERNAME_RE } from "@capybara-hq/plugin-sdk";
import git, { type GitHttpRequest, type GitHttpResponse, type HttpClient } from "isomorphic-git";
import type { KernelFetch } from "../net/kernel-fetch-owner.js";
import { NetDeniedError, type NetPolicy } from "../net/public-address.js";
import { describeFetchError, NetBodyTooLargeError, safeFetch } from "../net/safe-fetch.js";
import {
  type MarketplaceNetCode,
  marketplaceNetCode,
  marketplaceUrlProblem,
} from "./marketplace-fetch.js";

/**
 * Reading plugins from git (spec §5.1, §5.2; Decision 2): isomorphic-git (pure JS, any smart-HTTP
 * host) over the kernel's public-address network layer. The repo is hostile input:
 * - https smart HTTP only (`GET info/refs` + `POST git-upload-pack`), each request through
 *   `net/safeFetch` (public addresses, pinned connection, no redirects); the token goes only to
 *   `tokenOrigin`;
 * - one commit, depth 1, no tags, no submodules (never fetched); the pack is at most `maxBytes`;
 * - before isomorphic-git indexes the pack (which inflates every object), the pack is scanned with
 *   bounded inflation: at most {@link GIT_LIMITS}`.maxObjects` objects and 4 × `maxBytes` of declared
 *   content in all, so a deflate bomb is refused before it is expanded;
 * - files are read from the object store (`readTree` / `readBlob`), never checked out; symlinks and
 *   submodule entries under `path` are refused; at most 5000 files and 4 × `maxBytes`; LFS pointer
 *   files are ordinary files;
 * - the object store is a temp dir removed after each operation; 120 s per operation.
 */

export const GIT_LIMITS = {
  maxFiles: 5000,
  /** Objects in one pack (a depth-1 commit: the commit, its trees and blobs). */
  maxObjects: 20_000,
  /** Unpacked bytes (pack content and files read) at most this × `maxBytes`. */
  unpackedFactor: 4,
  timeoutMs: 120_000,
} as const;

/** `./a/b/` -> `a/b`; the root is `.`. */
export const normalGitPath = (path: string | undefined): string => {
  const p = (path ?? ".").replace(/^\.\//, "").replace(/\/+$/, "");
  return p === "" ? "." : p;
};

/**
 * The identity of a git location, `<host>/<repo>:<path>` (host lower case, the repo without a
 * leading `/` or a trailing `.git`, `path` as {@link normalGitPath}).
 */
export function gitLocationIdentity(l: { host: string; repo: string; path: string }): string {
  return `${l.host.toLowerCase()}/${l.repo.replace(/^\/+/, "").replace(/\.git$/, "")}:${normalGitPath(l.path)}`;
}

/** {@link gitLocationIdentity} of a repo URL and a path in it. */
export function gitUrlIdentity(url: string, path: string | undefined): string {
  const u = new URL(url);
  return gitLocationIdentity({ host: u.host, repo: u.pathname, path: normalGitPath(path) });
}

export type GitLocation = { url: string; ref?: string; commit?: string; path?: string };

export type GitOptions = {
  net: NetPolicy;
  token?: string;
  /**
   * The Basic auth username sent with `token` (empty or absent:
   * {@link GIT_MARKETPLACE_USERNAME_DEFAULT}); one outside `GIT_USERNAME_RE` is refused.
   */
  username?: string;
  /** The token is sent only to this origin (the marketplace URL's). */
  tokenOrigin?: string;
  signal: AbortSignal;
  /** `packages.maxBytes`: the largest pack. */
  maxBytes: number;
  /** Where the temp object store is created (default the OS temp dir); tests only. */
  tempRoot?: string;
  /** Retry of transient failures (connection errors, HTTP 502 / 503 / 504); tests shorten it. */
  retry?: { attempts?: number; backoffMs?: number };
  /**
   * The operation's transport (connection reuse); default: one dispatcher per request. Its owner
   * serves this operation's credential only.
   */
  fetch?: KernelFetch;
};

export type GitSourceErrorCode =
  | "marketplace.git_failed"
  | "marketplace.git_too_large"
  | "marketplace.git_unsupported_entry";

/**
 * What a git failure names, for API error details (localized by the web): `host` the host the
 * network rules refused, `path` the refused tree entry (symlink, submodule, invalid name), `hint`
 * `git_suffix` when a redirect came from a repo URL not ending in `.git` (GitLab, Gitea redirect it).
 */
export interface GitErrorDetail {
  host?: string;
  path?: string;
  hint?: "git_suffix";
}

/** A git read failed. English message without the token; `netCode` when the network rules refused. */
export class GitSourceError extends Error {
  readonly netCode: MarketplaceNetCode | undefined;
  readonly detail: GitErrorDetail;
  /** The pinned commit the server would not send by its sha (the message advises a ref tip). */
  readonly refusedCommit: string | undefined;
  constructor(
    readonly code: GitSourceErrorCode,
    message: string,
    options?: {
      cause?: unknown;
      netCode?: MarketplaceNetCode;
      detail?: GitErrorDetail;
      refusedCommit?: string;
    },
  ) {
    super(message, options);
    this.name = "GitSourceError";
    this.netCode = options?.netCode;
    this.detail = options?.detail ?? {};
    this.refusedCommit = options?.refusedCommit;
  }
}

/**
 * The details of a git failure's API error: the host (the one the network rules refused, else the
 * repo's), the repo path, the ref or commit asked for, and the refused entry. Lets the web name them
 * in localized copy; the English message stays for logs and API users.
 */
export function gitErrorDetails(
  e: GitSourceError,
  loc: Pick<GitLocation, "url" | "ref" | "commit">,
): Record<string, string> {
  let host = e.detail.host;
  let repo: string | undefined;
  try {
    const u = new URL(loc.url);
    host ??= u.hostname;
    repo = u.pathname
      .replace(/\/+$/, "")
      .replace(/\.git$/, "")
      .replace(/^\/+/, "");
  } catch {
    // not a URL: the message says so
  }
  return {
    ...(host !== undefined && host !== "" && { host }),
    ...(repo !== undefined && repo !== "" && { repo }),
    ...(loc.ref !== undefined && { ref: loc.ref }),
    ...(loc.commit !== undefined && { commit: loc.commit }),
    ...(e.detail.path !== undefined && { path: e.detail.path }),
    ...(e.detail.hint !== undefined && { hint: e.detail.hint }),
  };
}

const SHA_RE = /^[0-9a-f]{40}$/i;
const SHORTHAND_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})$/;

/** `owner/repo` -> `https://github.com/owner/repo.git`; anything else is returned unchanged. */
export function expandGitUrl(input: string): string {
  const m = SHORTHAND_RE.exec(input);
  if (m === null) return input;
  const repo = (m[2] as string).replace(/\.git$/, "");
  if (repo === "" || repo === "." || repo === "..") return input;
  return `https://github.com/${m[1]}/${repo}.git`;
}

const failed = (message: string, cause?: unknown) =>
  new GitSourceError("marketplace.git_failed", message, cause === undefined ? {} : { cause });
const tooLarge = (message: string) => new GitSourceError("marketplace.git_too_large", message);
const unsupported = (message: string, path: string) =>
  new GitSourceError("marketplace.git_unsupported_entry", message, { detail: { path } });

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function collect(body: AsyncIterableIterator<Uint8Array> | undefined): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  if (body !== undefined) for await (const c of body) parts.push(c);
  return Buffer.concat(parts);
}

/** One operation: its signal (caller's + 120 s), the http client, and what went wrong on the wire. */
interface Op {
  signal: AbortSignal;
  http: HttpClient;
  /** The url without a trailing slash. */
  url: string;
  /** Set when a response body went over `maxBytes`. */
  state: { overLimit: boolean };
}

function startOp(loc: GitLocation, o: GitOptions): Op {
  const problem = marketplaceUrlProblem(loc.url, o.net.allowInsecureLoopback);
  if (problem !== null) throw failed(`invalid git URL: ${problem}`);
  // abort-any(rare): once per marketplace git operation (refresh or import)
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(GIT_LIMITS.timeoutMs)]);
  // A ':' in the username would move the split of the Basic credential
  if (o.username !== undefined && o.username !== "" && !GIT_USERNAME_RE.test(o.username)) {
    throw failed("invalid git username");
  }
  const state = { overLimit: false };
  const auth =
    o.token === undefined
      ? undefined
      : `Basic ${Buffer.from(`${o.username || GIT_MARKETPLACE_USERNAME_DEFAULT}:${o.token}`).toString("base64")}`;
  const http: HttpClient = {
    async request(req: GitHttpRequest): Promise<GitHttpResponse> {
      const target = new URL(req.url);
      const headers: Record<string, string> = { ...req.headers };
      delete headers.authorization;
      delete headers.Authorization;
      if (auth !== undefined && o.tokenOrigin === target.origin) headers.authorization = auth;
      const method = req.method ?? "GET";
      const body = req.body === undefined ? undefined : await collect(req.body);
      const res = await (o.fetch ?? safeFetch)(
        target.href,
        { method, headers, ...(body !== undefined && { body }), signal },
        o.net,
        // both git requests only read (`info/refs`, `git-upload-pack`) and the body is a Buffer
        { maxBytes: o.maxBytes, retry: o.retry ?? {} },
      );
      const stream = res.body;
      async function* chunks(): AsyncGenerator<Uint8Array> {
        if (stream === null) return;
        try {
          for await (const c of stream) yield c;
        } catch (e) {
          if (e instanceof NetBodyTooLargeError) state.overLimit = true;
          throw e;
        }
      }
      return {
        url: target.href,
        method,
        statusCode: res.status,
        statusMessage: res.statusText,
        headers: Object.fromEntries(res.headers),
        body: chunks(),
      };
    },
  };
  return { signal, http, url: loc.url.replace(/\/+$/, ""), state };
}

/** Maps anything thrown during an operation to a {@link GitSourceError} (the caller's abort stays). */
function mapError(e: unknown, op: Op, o: GitOptions, what: string): unknown {
  if (o.signal.aborted) return o.signal.reason;
  if (e instanceof GitSourceError) return e;
  if (op.state.overLimit || e instanceof NetBodyTooLargeError) {
    return tooLarge(`${what}: the git server sent more than ${o.maxBytes} bytes`);
  }
  if (op.signal.aborted) {
    return failed(`${what}: timed out after ${GIT_LIMITS.timeoutMs / 1000} s`, e);
  }
  if (e instanceof NetDeniedError) {
    const netCode = marketplaceNetCode(e);
    // GitLab and Gitea redirect a repo URL without `.git` to the one with it
    const suffix = netCode === "marketplace.redirect" && !/\.git$/i.test(new URL(op.url).pathname);
    return new GitSourceError(
      "marketplace.git_failed",
      `${what}: ${e.message}${suffix ? " Use the repository URL ending in .git." : ""}`,
      {
        cause: e,
        ...(netCode !== undefined && { netCode }),
        detail: { host: e.host, ...(suffix && { hint: "git_suffix" as const }) },
      },
    );
  }
  const cause = (e as { cause?: unknown })?.cause;
  if (cause instanceof NetDeniedError) return mapError(cause, op, o, what);
  const status = (e as { data?: { statusCode?: unknown } })?.data?.statusCode;
  if (typeof status === "number") {
    const text = (e as { data?: { statusMessage?: unknown } }).data?.statusMessage;
    return failed(
      `${what}: the git server answered ${status}${typeof text === "string" && text !== "" ? ` ${text}` : ""}`,
      e,
    );
  }
  return failed(`${what}: ${describeFetchError(e)}`, e);
}

/**
 * The commit to read (40 lower-case hex): `commit` when given (it wins over `ref`), otherwise the
 * head of `ref` (a branch, a tag or a full `refs/…` name) or of the remote HEAD.
 */
export async function resolveGitCommit(loc: GitLocation, o: GitOptions): Promise<string> {
  if (loc.commit !== undefined) {
    if (!SHA_RE.test(loc.commit)) throw failed(`"${loc.commit}" is not a full commit sha`);
    return loc.commit.toLowerCase();
  }
  const ref = loc.ref ?? "HEAD";
  if (SHA_RE.test(ref)) return ref.toLowerCase();
  const op = startOp(loc, o);
  const what = `cannot list the refs of ${op.url}`;
  let refs: { ref: string; oid: string; peeled?: string | undefined }[];
  try {
    const info = await git.getRemoteInfo2({ http: op.http, url: op.url, protocolVersion: 1 });
    refs = info.refs ?? [];
  } catch (e) {
    throw mapError(e, op, o, what);
  }
  const names = refCandidateNames(ref);
  for (const name of names) {
    const r = refs.find((x) => x.ref === name);
    if (r !== undefined) {
      const oid = r.peeled ?? r.oid;
      if (SHA_RE.test(oid)) return oid.toLowerCase();
    }
  }
  throw failed(`${op.url}: ref "${ref}" not found`);
}

function refCandidateNames(ref: string): string[] {
  if (ref === "HEAD") return ["HEAD"];
  if (ref.startsWith("refs/")) return [ref];
  return [`refs/heads/${ref}`, `refs/tags/${ref}`];
}

/** The delta's result size (the second varint of the delta header). */
function deltaTargetSize(delta: Buffer): number {
  let pos = 0;
  const varint = () => {
    let n = 0;
    let shift = 0;
    let c: number;
    do {
      if (pos >= delta.length || shift > 49) throw failed("corrupt git pack: bad delta header");
      c = delta[pos++] as number;
      n += (c & 0x7f) * 2 ** shift;
      shift += 7;
    } while (c & 0x80);
    return n;
  };
  varint();
  return varint();
}

function readPackObjectHeader(
  b: Buffer,
  startPos: number,
  end: number,
): { type: number; size: number; pos: number } {
  const truncated = () => failed("corrupt git pack: truncated");
  let pos = startPos;
  if (pos >= end) throw truncated();
  let c = b[pos++] as number;
  const type = (c >> 4) & 7;
  let size = c & 15;
  let shift = 4;
  while (c & 0x80) {
    if (pos >= end || shift > 49) throw truncated();
    c = b[pos++] as number;
    size += (c & 0x7f) * 2 ** shift;
    shift += 7;
  }
  if (type === 6) {
    do {
      if (pos >= end) throw truncated();
      c = b[pos++] as number;
    } while (c & 0x80);
  } else if (type === 7) {
    pos += 20;
  } else if (type < 1 || type > 4) {
    throw failed(`corrupt git pack: object type ${type}`);
  }
  return { type, size, pos };
}

function inflatePackObject(
  b: Buffer,
  pos: number,
  end: number,
  size: number,
): { buffer: Buffer; bytesWritten: number } {
  let out: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    out = inflateSync(b.subarray(pos, end), {
      info: true,
      maxOutputLength: Math.max(size, 1),
    } as never) as unknown as typeof out;
  } catch (e) {
    throw failed(`corrupt git pack: ${errMsg(e)}`, e);
  }
  if (out.buffer.length !== size) throw failed("corrupt git pack: object size mismatch");
  return { buffer: out.buffer, bytesWritten: out.engine.bytesWritten };
}

/**
 * Walks a pack (v2/v3) with bounded inflation before anything else expands it: object count and the
 * declared content sizes (objects, and delta results) must fit; an object that inflates beyond its
 * declared size is refused.
 */
export function scanPack(pack: Uint8Array, maxUnpacked: number): void {
  const b = Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength);
  if (b.length < 32 || b.toString("latin1", 0, 4) !== "PACK") throw failed("not a git pack");
  const count = b.readUInt32BE(8);
  if (count > GIT_LIMITS.maxObjects) {
    throw tooLarge(`the git pack holds ${count} objects; at most ${GIT_LIMITS.maxObjects}`);
  }
  const end = b.length - 20;
  let pos = 12;
  let total = 0;
  for (let i = 0; i < count; i++) {
    const header = readPackObjectHeader(b, pos, end);
    if (header.size > maxUnpacked - total) {
      throw tooLarge(`the git content is larger than ${maxUnpacked} bytes unpacked`);
    }
    const inflated = inflatePackObject(b, header.pos, end, header.size);
    pos = header.pos + inflated.bytesWritten;
    total += header.type >= 6 ? deltaTargetSize(inflated.buffer) : header.size;
    if (total > maxUnpacked) {
      throw tooLarge(`the git content is larger than ${maxUnpacked} bytes unpacked`);
    }
  }
}

const PACK_FILE_RE = /[/\\]objects[/\\]pack[/\\]pack-[0-9a-f]*\.pack$/;

/** node fs for isomorphic-git, with the pack scanned before it is written (and then indexed). */
function scanningFs(maxUnpacked: number) {
  // isomorphic-git retries a failed write after creating the directory: scan each pack once
  const verdicts = new WeakMap<Uint8Array, unknown>();
  const scan = (data: Uint8Array) => {
    if (!verdicts.has(data)) {
      try {
        scanPack(data, maxUnpacked);
        verdicts.set(data, null);
      } catch (e) {
        verdicts.set(data, e);
      }
    }
    const verdict = verdicts.get(data);
    if (verdict !== null) throw verdict;
  };
  return {
    promises: {
      ...fsp,
      writeFile: (async (path: string, data: string | Uint8Array, opts?: unknown) => {
        if (PACK_FILE_RE.test(path) && typeof data !== "string") scan(data);
        return fsp.writeFile(path, data, opts as never);
      }) as typeof fsp.writeFile,
    },
  };
}

/** A pinned commit the server would not send. */
const refusedCommit = (what: string, commit: string, cause?: unknown) =>
  new GitSourceError(
    "marketplace.git_failed",
    `${what}: the server refused to serve commit ${commit}; pin a branch or tag tip instead`,
    { ...(cause !== undefined && { cause }), refusedCommit: commit },
  );

/** isomorphic-git's error for a want the server did not answer (an unknown or unadvertised sha). */
function refusedWant(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  if (code === "NotFoundError") return true;
  return /not our ref|unadvertised object|want .* not valid/i.test(errMsg(e));
}

/** `path` as segments ([] = the repo root); undefined when it is not a safe relative path. */
function pathSegments(path: string | undefined): string[] | undefined {
  if (path === undefined) return [];
  let p = path;
  if (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/$/, "");
  if (p === "" || p === ".") return [];
  const segs = p.split("/");
  return segs.every(
    (s) => s !== "" && s !== "." && s !== ".." && !s.includes("\\") && !s.includes("\0"),
  )
    ? segs
    : undefined;
}

/**
 * The files under `path` at `commit` (paths relative to `path`, `/`-separated, sorted). Throws
 * {@link GitSourceError}: `marketplace.git_failed` (network, server, missing commit or path),
 * `marketplace.git_too_large` (limits), `marketplace.git_unsupported_entry` (symlink, submodule).
 */
export async function readGitTree(
  loc: GitLocation & { commit: string },
  o: ReadGitTreeOptions,
): Promise<Map<string, Uint8Array>> {
  return (await readGitTreeAndOids(loc, o)).files;
}

/** Options of {@link readGitTree}. */
export type ReadGitTreeOptions = GitOptions & {
  /**
   * Which entries under `path` to read (`path` relative to it): a tree for which it returns false
   * is not descended, a blob is not read. Entries left out are not checked either (a symlink
   * elsewhere in a marketplace repo does not matter to its manifest). Default: everything.
   */
  include?: (path: string, type: "tree" | "blob") => boolean;
};

/**
 * The git tree oid of a directory holding exactly `files` (paths relative to it, `/`-separated) as
 * regular files of mode 100644: git's own blob and tree hashing, so it is the oid
 * {@link readGitTreeAndOids} gives that directory when none of its files is executable (symlinks and
 * submodules are refused there). For files known without reading git, e.g. the verified offline
 * pack of a bootstrap git entry; an executable file in the repository only makes the oids differ.
 */
export function gitTreeOidOf(files: ReadonlyMap<string, Uint8Array>): string {
  type Dir = Map<string, Uint8Array | Dir>;
  const root: Dir = new Map();
  for (const [path, data] of files) {
    const segs = path.split("/");
    let dir = root;
    for (const seg of segs.slice(0, -1)) {
      let sub = dir.get(seg);
      if (!(sub instanceof Map)) {
        sub = new Map();
        dir.set(seg, sub);
      }
      dir = sub;
    }
    dir.set(segs[segs.length - 1] as string, data);
  }
  const hash = (type: "blob" | "tree", body: Uint8Array): Buffer =>
    createHash("sha1").update(`${type} ${body.byteLength}\0`).update(body).digest();
  const tree = (dir: Dir): Buffer => {
    // git orders entries by their bytes, a directory as if its name ended in "/"
    const entries = [...dir].map(([name, v]) =>
      v instanceof Map
        ? { key: Buffer.from(`${name}/`), head: `40000 ${name}\0`, oid: tree(v) }
        : { key: Buffer.from(name), head: `100644 ${name}\0`, oid: hash("blob", v) },
    );
    entries.sort((a, b) => Buffer.compare(a.key, b.key));
    return hash("tree", Buffer.concat(entries.flatMap((e) => [Buffer.from(e.head), e.oid])));
  };
  return tree(root).toString("hex");
}

type GitStore = { fs: ReturnType<typeof scanningFs>; gitdir: string; cache: object };

async function fetchCommitTree(
  store: GitStore,
  op: Op,
  commit: string,
  what: string,
): Promise<string> {
  const { fs, gitdir, cache } = store;
  await git.init({ fs, gitdir, bare: true });
  // fetch needs a remote with a refspec; the commit is fetched by sha and matches no refspec
  await git.addRemote({ fs, gitdir, remote: "origin", url: op.url });
  let res: Awaited<ReturnType<typeof git.fetch>>;
  try {
    res = await git.fetch({
      fs,
      http: op.http,
      gitdir,
      cache,
      url: op.url,
      ref: commit,
      singleBranch: true,
      depth: 1,
      tags: false,
    });
  } catch (e) {
    // A commit that is not a ref tip needs the server to allow reachable-sha wants (GitHub does;
    // GitLab / Gitea depend on their configuration); the server then sends nothing for it
    if (refusedWant(e)) throw refusedCommit(what, commit, e);
    throw e;
  }
  if (res.fetchHead !== commit) throw refusedCommit(what, commit);
  op.signal.throwIfAborted();
  try {
    const { commit: c } = await git.readCommit({ fs, gitdir, oid: commit, cache });
    return c.tree;
  } catch (e) {
    // the server answered the fetch without the commit
    if (refusedWant(e)) throw refusedCommit(what, commit, e);
    throw e;
  }
}

async function descendTreeSegments(
  store: GitStore,
  rootTree: string,
  segs: string[],
  what: string,
): Promise<string> {
  let tree = rootTree;
  const shown: string[] = [];
  for (const seg of segs) {
    shown.push(seg);
    const { tree: entries } = await git.readTree({ ...store, oid: tree });
    const e = entries.find((x) => x.path === seg);
    if (e === undefined) throw failed(`${what}: ${shown.join("/")} not found`);
    if (e.mode === "120000") throw unsupported(`${shown.join("/")} is a symlink`, shown.join("/"));
    if (e.type === "commit")
      throw unsupported(`${shown.join("/")} is a submodule`, shown.join("/"));
    if (e.type !== "tree") throw failed(`${what}: ${shown.join("/")} is not a directory`);
    tree = e.oid;
  }
  return tree;
}

function assertValidTreeEntryName(name: string, prefix: string): void {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused
  if (name === "" || name === "." || name === ".." || /[/\\\u0000-\u001f\u007f]/.test(name)) {
    throw unsupported(
      `invalid entry name ${JSON.stringify(name)} in ${prefix || "."}`,
      prefix || ".",
    );
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

async function readTreeFiles(
  store: GitStore,
  treeOid: string,
  signal: AbortSignal,
  maxUnpacked: number,
  include: ReadGitTreeOptions["include"],
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  let bytes = 0;
  // Every entry visited counts, trees included: a tree-only DAG (one subtree referenced many
  // times at every level) is a handful of objects but exponentially many visits.
  let visits = 0;
  // Parsed trees by oid: a subtree referenced many times (a DAG, or identical directories) is
  // read and parsed once; re-parsing it on every reference made a 20 000-entry walk cost
  // hundreds of tree reads (seconds under load). The visit count above still bounds the walk.
  const parsed = new Map<string, Awaited<ReturnType<typeof git.readTree>>["tree"]>();

  const readBlobEntry = async (oid: string, p: string): Promise<void> => {
    if (files.size >= GIT_LIMITS.maxFiles) throw tooLarge(`more than ${GIT_LIMITS.maxFiles} files`);
    const { blob } = await git.readBlob({ ...store, oid });
    bytes += blob.byteLength;
    if (bytes > maxUnpacked) throw tooLarge(`the files are larger than ${maxUnpacked} bytes`);
    files.set(p, blob);
    signal.throwIfAborted();
  };

  const walk = async (oid: string, prefix: string): Promise<void> => {
    signal.throwIfAborted();
    let entries = parsed.get(oid);
    if (entries === undefined) {
      ({ tree: entries } = await git.readTree({ ...store, oid }));
      parsed.set(oid, entries);
    }
    for (const e of entries) {
      if (++visits > GIT_LIMITS.maxObjects) {
        throw tooLarge(`the tree has more than ${GIT_LIMITS.maxObjects} entries`);
      }
      assertValidTreeEntryName(e.path, prefix);
      const p = prefix === "" ? e.path : `${prefix}/${e.path}`;
      if (include !== undefined && !include(p, e.type === "tree" ? "tree" : "blob")) continue;
      if (e.type === "commit") throw unsupported(`${p} is a submodule`, p);
      if (e.mode === "120000") throw unsupported(`${p} is a symlink`, p);
      if (e.type === "tree") {
        await walk(e.oid, p);
        continue;
      }
      if (e.type !== "blob") throw unsupported(`${p} is a ${e.type}`, p);
      await readBlobEntry(e.oid, p);
    }
  };
  await walk(treeOid, "");
  return new Map([...files.entries()].sort(([a], [b]) => compareStrings(a, b)));
}

async function resolveExtraTrees(
  store: GitStore,
  rootTree: string,
  dirs: string[],
): Promise<Map<string, string>> {
  const trees = new Map<string, string>();
  for (const dir of dirs) {
    const want = pathSegments(dir === "." ? undefined : dir);
    if (want === undefined) continue;
    let oid: string | undefined = rootTree;
    for (const seg of want) {
      const { tree: entries } = await git.readTree({ ...store, oid });
      const e = entries.find((x) => x.path === seg);
      oid = e?.type === "tree" && e.mode !== "120000" ? e.oid : undefined;
      if (oid === undefined) break;
    }
    if (oid !== undefined) trees.set(dir, oid);
  }
  return trees;
}

async function resolveExtraBlobs(
  store: GitStore,
  rootTree: string,
  paths: string[],
  maxBytes: number,
): Promise<Map<string, Uint8Array>> {
  const blobs = new Map<string, Uint8Array>();
  for (const path of paths.slice(0, GIT_LIMITS.maxFiles)) {
    const want = pathSegments(path);
    if (want === undefined || want.length === 0 || blobs.has(path)) continue;
    let oid: string | undefined = rootTree;
    for (const [i, seg] of want.entries()) {
      const { tree: entries } = await git.readTree({ ...store, oid });
      const e = entries.find((x) => x.path === seg);
      const expectedType = i === want.length - 1 ? "blob" : "tree";
      oid = e !== undefined && e.mode !== "120000" && e.type === expectedType ? e.oid : undefined;
      if (oid === undefined) break;
    }
    if (oid === undefined) continue;
    const { blob } = await git.readBlob({ ...store, oid });
    if (blob.byteLength <= maxBytes) blobs.set(path, blob);
  }
  return blobs;
}

/**
 * {@link readGitTree}, plus the git tree oids of directories at the same commit: `trees` gets the
 * files read and returns directory paths relative to the repository root (`.` is the root); each
 * one that exists and is a directory gets its tree oid (equal oids mean equal contents, so a
 * plugin directory that did not change keeps its oid across commits). `blobs` likewise names more
 * files (paths relative to the root, from the same fetched commit, nothing else is downloaded):
 * each that exists as a plain file of at most `maxBytes` is in `blobs` of the result; a missing
 * path, a directory, a symlink, a submodule or a larger file is left out (never an error).
 */
export async function readGitTreeAndOids(
  loc: GitLocation & { commit: string },
  o: ReadGitTreeOptions & {
    trees?: (files: Map<string, Uint8Array>) => string[];
    blobs?: { paths: (files: Map<string, Uint8Array>) => string[]; maxBytes: number };
  },
): Promise<{
  files: Map<string, Uint8Array>;
  trees: Map<string, string>;
  blobs: Map<string, Uint8Array>;
}> {
  if (!SHA_RE.test(loc.commit)) throw failed(`"${loc.commit}" is not a full commit sha`);
  const commit = loc.commit.toLowerCase();
  const segs = pathSegments(loc.path);
  if (segs === undefined) throw failed(`invalid path "${loc.path}" in the repository`);
  const op = startOp(loc, o);
  const what = `cannot read ${op.url} at ${commit.slice(0, 12)}`;
  const maxUnpacked = GIT_LIMITS.unpackedFactor * o.maxBytes;
  const gitdir = await fsp.mkdtemp(join(o.tempRoot ?? tmpdir(), "capybara-git-"));
  const store: GitStore = { fs: scanningFs(maxUnpacked), gitdir, cache: {} };
  try {
    const rootTree = await fetchCommitTree(store, op, commit, what);
    const tree = await descendTreeSegments(store, rootTree, segs, what);
    const sorted = await readTreeFiles(store, tree, op.signal, maxUnpacked, o.include);
    const trees = await resolveExtraTrees(store, rootTree, o.trees?.(sorted) ?? []);
    const blobs =
      o.blobs === undefined
        ? new Map<string, Uint8Array>()
        : await resolveExtraBlobs(store, rootTree, o.blobs.paths(sorted), o.blobs.maxBytes);
    return { files: sorted, trees, blobs };
  } catch (e) {
    throw mapError(e, op, o, what);
  } finally {
    await fsp.rm(gitdir, { recursive: true, force: true });
  }
}
