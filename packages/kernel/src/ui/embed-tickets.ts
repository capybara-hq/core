import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type EmbedClaims,
  type OrgEmbedClaims,
  type PlatformEmbedClaims,
  type ShareEmbedClaims,
  SKILL_LIMITS,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import type { Keyring } from "../ctx/secrets.js";
import { KEYRING } from "../infra/tokens.js";
import { ORG_ROLES } from "../orgs/roles.js";

/** An embed ticket's lifetime in seconds; the web app renews it 60 seconds before it expires. */
export const EMBED_TICKET_TTL_SECONDS = 300;
/** The clock skew between replicas `exp` allows when verified, in seconds. */
export const EMBED_TICKET_SKEW_SECONDS = 30;
/**
 * The HKDF purpose of the ticket key (`capybara:capybara-embed-ticket/1` in the keyring
 * derivation), also the domain prefix of the signed input. Tokens of the earlier format
 * (`capybara-embed/1`, no prefix) never verify (plan task 3.2c).
 */
export const EMBED_TICKET_KEY_INFO = "capybara-embed-ticket/1";
/**
 * Every embed ticket starts with this, so the kernel's API auth can refuse one by its type
 * (`auth.embed_ticket`) before any lookup, and the web's `/plugin-ui` proxy forwards exactly these.
 */
export const EMBED_TICKET_PREFIX = "cap_emb_";
/** The claims format version a ticket carries (`v`). */
const TICKET_VERSION = 1;

/** Whether `value` is an embed ticket by its type (its prefix), valid or not. */
export function isEmbedTicket(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(EMBED_TICKET_PREFIX);
}

/**
 * The longest token accepted. Claims are bounded (ids ≤ 100 characters, a skill file path ≤
 * {@link SKILL_LIMITS.pathMaxChars} code points, at most about 3 KiB as JSON): well below this.
 */
const TOKEN_MAX = 8192;
const MAC_LEN = 32;
const B64URL = /^[A-Za-z0-9_-]+$/;
const PLUGIN_RE = /^[a-z][a-z0-9-]{1,40}$/;
const CLAIM_KEYS = new Set([
  "v",
  "plugin",
  "viewerBinding",
  "scope",
  "orgId",
  "accountId",
  "role",
  "conversationId",
  "agentId",
  "fileId",
  "skillFile",
  "shareId",
  "generation",
  "contribution",
  "exp",
]);

const ROLES: ReadonlySet<unknown> = new Set(ORG_ROLES);

const isId = (v: unknown): v is string => typeof v === "string" && v !== "" && v.length <= 100;

/** A skill file reference: exactly `skillId`, a positive `version` and a non-empty `path`. */
function parseSkillFile(v: unknown): OrgEmbedClaims["skillFile"] | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const f = v as Record<string, unknown>;
  const keys = Object.keys(f);
  if (keys.length !== 3 || !keys.every((k) => k === "skillId" || k === "version" || k === "path")) {
    return null;
  }
  if (!isId(f.skillId)) return null;
  if (typeof f.version !== "number" || !Number.isSafeInteger(f.version) || f.version < 1) {
    return null;
  }
  if (typeof f.path !== "string" || f.path === "") return null;
  if ([...f.path].length > SKILL_LIMITS.pathMaxChars) return null;
  return { skillId: f.skillId, version: f.version, path: f.path };
}

/**
 * Strict base64url decoding: only the alphabet, no padding, and the canonical encoding (decoding
 * and encoding again gives the input back), so the same bytes have exactly one spelling.
 */
function decodeStrict(s: string): Buffer | null {
  if (!B64URL.test(s)) return null;
  const buf = Buffer.from(s, "base64url");
  return buf.toString("base64url") === s ? buf : null;
}

/**
 * Checks the claims field by field: known fields only, each of the right type; returns a new
 * object with the known fields only. The scope decides the shape:
 * `"platform"` exactly when `orgId` is absent and `role` is `"superAdmin"`, with no
 * `conversationId` / `agentId` / `fileId`; `"org"` needs an `orgId` and one of the org roles (a
 * `fileId` names a file of `conversationId`, or without one a library file of the account's own);
 * `"share"` (file sharing spec §7) see {@link parseShareClaims}. `shareId` / `generation` only in
 * the share scope. `skillFile` (a skill file's previewer, skill file browser spec) only in the org
 * scope and never with `conversationId`, `agentId` or `fileId`.
 */
function parsePlatformClaims(
  c: Record<string, unknown>,
  plugin: string,
  accountId: string,
  contribution: string,
  exp: number,
): EmbedClaims | null {
  if (c.orgId !== undefined || c.role !== "superAdmin") return null;
  if (
    c.conversationId !== undefined ||
    c.agentId !== undefined ||
    c.fileId !== undefined ||
    c.skillFile !== undefined
  ) {
    return null;
  }
  return {
    plugin,
    scope: "platform",
    accountId,
    role: "superAdmin",
    contribution,
    exp,
  };
}

function parseOrgClaims(
  c: Record<string, unknown>,
  plugin: string,
  accountId: string,
  contribution: string,
  exp: number,
): OrgEmbedClaims | null {
  if (c.scope !== "org" || !isId(c.orgId) || !ROLES.has(c.role)) return null;
  if (c.conversationId !== undefined && !isId(c.conversationId)) return null;
  if (c.agentId !== undefined && (!isId(c.agentId) || c.conversationId !== undefined)) return null;
  // a file of the conversation, or without one a library file of the account's own
  if (c.fileId !== undefined && (!isId(c.fileId) || c.agentId !== undefined)) return null;
  let skillFile: OrgEmbedClaims["skillFile"];
  if (c.skillFile !== undefined) {
    if (c.conversationId !== undefined || c.agentId !== undefined || c.fileId !== undefined) {
      return null;
    }
    skillFile = parseSkillFile(c.skillFile) ?? undefined;
    if (skillFile === undefined) return null;
  }
  return {
    plugin,
    scope: "org",
    orgId: c.orgId,
    accountId,
    role: c.role as OrgEmbedClaims["role"],
    ...(typeof c.viewerBinding === "string" && { viewerBinding: c.viewerBinding }),
    ...(c.conversationId !== undefined && { conversationId: c.conversationId }),
    ...(c.agentId !== undefined && { agentId: c.agentId }),
    ...(c.fileId !== undefined && { fileId: c.fileId }),
    ...(skillFile !== undefined && { skillFile }),
    contribution,
    exp,
  };
}

function parseClaims(v: unknown): EmbedClaims | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const c = v as Record<string, unknown>;
  if (Object.keys(c).some((k) => !CLAIM_KEYS.has(k))) return null;
  if (c.v !== TICKET_VERSION) return null;
  if (typeof c.plugin !== "string" || !PLUGIN_RE.test(c.plugin)) return null;
  if (!isId(c.contribution)) return null;
  if (typeof c.exp !== "number" || !Number.isSafeInteger(c.exp)) return null;
  if (
    c.viewerBinding !== undefined &&
    (c.scope !== "org" ||
      !isId(c.conversationId) ||
      typeof c.viewerBinding !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(c.viewerBinding) ||
      c.fileId !== undefined)
  )
    return null;
  if (c.scope === "share") return parseShareClaims(c, c.plugin, c.contribution, c.exp);
  // the share fields belong to the share scope only
  if (c.shareId !== undefined || c.generation !== undefined) return null;
  if (!isId(c.accountId)) return null;
  if (c.scope === "platform") {
    return parsePlatformClaims(c, c.plugin, c.accountId, c.contribution, c.exp);
  }
  return parseOrgClaims(c, c.plugin, c.accountId, c.contribution, c.exp);
}

/**
 * A share token's claims: `orgId`, `shareId` and a positive safe integer `generation`, and none of
 * an account, role, conversation, agent or file (the share's snapshot is the only file it names).
 */
function parseShareClaims(
  c: Record<string, unknown>,
  plugin: string,
  contribution: string,
  exp: number,
): ShareEmbedClaims | null {
  if (!isId(c.orgId) || !isId(c.shareId)) return null;
  if (typeof c.generation !== "number" || !Number.isSafeInteger(c.generation)) return null;
  if (c.generation < 1) return null;
  for (const k of ["accountId", "role", "conversationId", "agentId", "fileId", "skillFile"]) {
    if (c[k] !== undefined) return null;
  }
  return {
    plugin,
    scope: "share",
    orgId: c.orgId,
    shareId: c.shareId,
    generation: c.generation,
    contribution,
    exp,
  };
}

/** Optional provider: the clock {@link EmbedTickets} issues and checks with (default `Date.now`; tests). */
export const EMBED_TICKET_CLOCK = Symbol("EMBED_TICKET_CLOCK");

/**
 * Embed tickets (plan task 3.2c): `cap_emb_` + `base64url(JSON claims with v: 1)` + `.` +
 * `base64url(HMAC-SHA256(key, "capybara-embed-ticket/1." + the claims part))`.
 * - A fixed format with no header (no alg to confuse); the key is derived from the master keyring
 *   by HKDF, and after a rotation a ticket signed with the previous master key verifies until it
 *   expires.
 * - Verification: the prefix, strict base64url, the signature compared in constant time against
 *   every candidate key, each claim checked (`v` included), `exp` within
 *   {@link EMBED_TICKET_SKEW_SECONDS} of skew and never past now + lifetime + skew, `plugin` the
 *   caller's extension; any failure is null, without a reason.
 * - A ticket carries no kernel API authority: the API's auth refuses its type (`auth.embed_ticket`).
 * Stateless (no database, no Redis): every replica verifies with the same master key. One
 * provider: the UI routes issue tickets with it and every extension's `ctx` verifies them with it.
 */
@Injectable()
export class EmbedTickets {
  private readonly current: Buffer;
  private readonly keys: Buffer[];

  constructor(
    @Inject(KEYRING) keyring: Keyring,
    @Optional() @Inject(EMBED_TICKET_CLOCK) private readonly now: () => number = Date.now,
  ) {
    const derived = keyring.deriveKey(EMBED_TICKET_KEY_INFO);
    const ids = [derived.currentId, ...keyring.toJSON().previousIds];
    this.current = derived.current;
    this.keys = ids.map((id) => derived.byId(id)).filter((k): k is Buffer => k !== undefined);
  }

  /** Issues a ticket: `exp` is now plus {@link EMBED_TICKET_TTL_SECONDS}. */
  issue(
    c:
      | (Omit<OrgEmbedClaims, "exp"> & { viewerBinding?: string })
      | Omit<PlatformEmbedClaims, "exp">
      | Omit<ShareEmbedClaims, "exp">,
  ): {
    token: string;
    claims: EmbedClaims;
    expiresAt: Date;
  } {
    const exp = Math.floor(this.now() / 1000) + EMBED_TICKET_TTL_SECONDS;
    const claims = parseClaims({ ...c, exp, v: TICKET_VERSION });
    if (claims === null) throw new Error("embed ticket claims are invalid");
    const payload = Buffer.from(JSON.stringify({ v: TICKET_VERSION, ...claims }), "utf8").toString(
      "base64url",
    );
    const token = `${EMBED_TICKET_PREFIX}${payload}.${mac(this.current, payload).toString("base64url")}`;
    return { token, claims, expiresAt: new Date(exp * 1000) };
  }

  /** Verifies a ticket and requires it to be signed for `plugin`; null when it is not valid. */
  verify(ticket: unknown, plugin: string): EmbedClaims | null {
    if (typeof ticket !== "string" || ticket.length > TOKEN_MAX) return null;
    if (!ticket.startsWith(EMBED_TICKET_PREFIX)) return null;
    const token = ticket.slice(EMBED_TICKET_PREFIX.length);
    const dot = token.indexOf(".");
    if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
    const payload = token.slice(0, dot);
    const sig = decodeStrict(token.slice(dot + 1));
    const body = decodeStrict(payload);
    if (sig === null || body === null || sig.length !== MAC_LEN) return null;
    // every candidate key is computed and compared in constant time (no early return on a match)
    let ok = false;
    for (const key of this.keys) ok = timingSafeEqual(mac(key, payload), sig) || ok;
    if (!ok) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return null;
    }
    const claims = parseClaims(parsed);
    if (claims === null || claims.plugin !== plugin) return null;
    const nowSec = this.now() / 1000;
    if (claims.exp + EMBED_TICKET_SKEW_SECONDS <= nowSec) return null;
    if (claims.exp > nowSec + EMBED_TICKET_TTL_SECONDS + EMBED_TICKET_SKEW_SECONDS) return null;
    return claims;
  }
}

function mac(key: Buffer, payload: string): Buffer {
  return createHmac("sha256", key).update(`${EMBED_TICKET_KEY_INFO}.${payload}`).digest();
}

/** {@link EmbedTickets} on its own: the extension host (`ctx`) and the UI routes import it. */
@Module({ providers: [EmbedTickets], exports: [EmbedTickets] })
export class EmbedTicketsModule {}
