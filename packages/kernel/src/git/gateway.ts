import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { appendMissingGrant } from "../automations/unattended.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { ConnectorEgress, withConnectorEgress } from "../tools/connector-egress.js";
import { type ConnectorAuth, Credentials } from "../tools/credentials.js";
import { gitNotConnectedNote, recordGitAsk } from "../tools/git-asks.js";
import { decideGitPush, type GitPushDecision } from "../tools/git-push-policy.js";
import { isEmbedTicket } from "../ui/embed-tickets.js";
import {
  BYTES_EXCEEDED,
  BYTES_FLUSH,
  BYTES_TTL_SECONDS,
  buildUpstreamRequest,
  CONCURRENCY_TTL_SECONDS,
  contentTypeOf,
  GIT_UPSTREAM_ORIGIN,
  GitBytesExceeded,
  type GitGatewayTarget,
  type GitUpstreamOrigin,
  gitBytesKey,
  gitConcurrencyKey,
  gitSays,
  type LogFields,
  meterStream,
  NOT_AN_ENDPOINT,
  notConnected,
  type PushAudit,
  parseGitGatewayPath,
  refusalNote,
  refusalOutcome,
  repoAllowed,
  repoRefused,
  TICKET_REFUSED,
  TOO_MANY,
  Transfer,
  upstreamFailed,
} from "./gateway-protocol.js";
import {
  handleUpstreamRelayError,
  type PreparedReceivePack,
  parseReceivePackPostBody,
  pipeUpstreamRelayResponse,
  type RelayContext,
} from "./gateway-relay.js";
import { gitNetPolicy } from "./identity.js";
import { advertisementError } from "./pkt-line.js";
import { recordGitFetch } from "./run-end.js";
import { type GitSourceFor, GitSources } from "./sources.js";
import { type GitTicketBinding, GitTickets, hashGitTicket } from "./tickets.js";

export {
  GIT_GATEWAY_PREFIX,
  GIT_UPSTREAM_ORIGIN,
  type GitGatewayTarget,
  type GitService,
  type GitUpstreamOrigin,
  gitBytesKey,
  gitConcurrencyKey,
  gitSays,
  parseGitGatewayPath,
  repoAllowed,
} from "./gateway-protocol.js";

/**
 * The git gateway (sandbox git credentials spec §5): relays git smart-HTTP from a sandbox to a git
 * host, authenticated by a run ticket, adding the actor's credential on the way out. Stateless
 * across replicas: the ticket, the source, the push policy, the byte and concurrency counters are
 * read from Redis / PG on every request; only the request's own idle timer lives in the process.
 *
 * The route (`/git/v1/<host>/<owner>/<repo>[.git]/<endpoint>`, `GIT_GATEWAY_PREFIX`) is a raw
 * Fastify route (`gateway.route.ts`), like the channel webhook: git sends no CSRF header and the
 * ticket is not an API credential, so neither the `AuthGuard` nor the API's error envelope apply.
 * Everything git shows is plain text or pkt-lines in English.
 */

/** The bytes of one request, added to the run's Redis counter in batches. */
class ByteMeter {
  private pending = 0;
  private total: number;
  /** Bytes this request moved (both ways). */
  moved = 0;
  /** The run went over its cap during this request. */
  exceeded = false;
  constructor(
    private readonly redis: Redis,
    private readonly key: string,
    private readonly cap: number,
    start: number,
    /** The org's concurrency key: every flush refreshes its TTL, so a long transfer stays counted. */
    private readonly slotKey: string,
  ) {
    this.total = start;
  }

  /** Counts `n` bytes; rejects once the run is over its cap. */
  async add(n: number): Promise<void> {
    this.pending += n;
    this.moved += n;
    if (this.pending >= BYTES_FLUSH) await this.flush();
    else if (this.total + this.pending > this.cap) await this.flush();
  }

  /** Adds the pending bytes to the counter; rejects when the run is over its cap. */
  async flush(): Promise<void> {
    if (this.pending === 0) return;
    const n = this.pending;
    this.pending = 0;
    const res = await this.redis
      .multi()
      .incrby(this.key, n)
      .expire(this.key, BYTES_TTL_SECONDS)
      .expire(this.slotKey, CONCURRENCY_TTL_SECONDS)
      .exec();
    const v = res?.[0]?.[1];
    this.total = typeof v === "number" ? v : this.total + n;
    if (this.total > this.cap) {
      this.exceeded = true;
      throw new GitBytesExceeded();
    }
  }
}

@Injectable()
export class GitGateway {
  constructor(
    @Inject(GitTickets) private readonly tickets: Pick<GitTickets, "resolve">,
    @Inject(GitSources) private readonly sources: Pick<GitSources, "sourcesFor">,
    @Inject(Credentials)
    private readonly credentials: Pick<Credentials, "gitAuthorization" | "gitUnauthorized">,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(REDIS) private readonly redis: Redis,
    /** Read per request: `tools.git.*` is read live. */
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "info" | "warn" | "debug">,
    @Inject(ConnectorEgress) private readonly egress: ConnectorEgress,
    @Optional() @Inject(GIT_UPSTREAM_ORIGIN) private readonly upstreamOrigin?: GitUpstreamOrigin,
  ) {}

  /** `message` as git prints it from this gateway: with the platform name before it. */
  says(message: string): string {
    return gitSays(this.config.get())(message);
  }

  /** Handles one gateway request (the raw route's handler). */
  async handle(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const started = performance.now();
    const fields: LogFields = {};
    const body = req.body instanceof Readable ? req.body : undefined;
    // a refusal closes the connection and stops reading the body: nothing unauthenticated or
    // refused is read further, and nothing it sends is left unbounded
    const said = gitSays(this.config.get());
    const text = (status: number, message: string) => {
      fields.status = status;
      if (body !== undefined) reply.raw.once("finish", () => body.destroy());
      return reply
        .code(status)
        .header("content-type", "text/plain; charset=utf-8")
        .header("cache-control", "no-cache")
        .header("connection", "close")
        .send(`${said(message)}\n`);
    };

    const target = parseGitGatewayPath(req.method, req.url);
    const wrongBody =
      req.method === "POST"
        ? contentTypeOf(req) !== `application/x-${target?.service}-request`
        : body !== undefined;
    if (target === null || wrongBody) {
      return text(404, NOT_AN_ENDPOINT);
    }
    fields.host = target.host;
    fields.repo = target.repo;
    fields.service = target.service;

    const raw = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
    if (raw !== undefined) fields.ticket = hashGitTicket(raw).slice(0, 8);
    // an embed ticket is refused by its type before any lookup (plan task 3.2c)
    const binding =
      raw === undefined || isEmbedTicket(raw) ? null : await this.tickets.resolve(raw);
    // 403, not 401: on a 401 git asks for a username and never prints the message
    if (binding === null) return this.done(text(403, TICKET_REFUSED), fields, started);
    if (!binding.hosts.map((h) => h.toLowerCase()).includes(target.host)) {
      return this.done(text(404, NOT_AN_ENDPOINT), fields, started);
    }
    if (!repoAllowed(binding.repos, target.repo)) {
      return this.done(text(403, repoRefused(target.repo)), fields, started);
    }
    return withOrgScope(binding.orgId, () =>
      this.handleBound(req, reply, binding, target, { started, fields, body, text, said }),
    );
  }

  private async handleBound(
    req: FastifyRequest,
    reply: FastifyReply,
    binding: GitTicketBinding,
    target: GitGatewayTarget,
    request: {
      started: number;
      fields: LogFields;
      body: Readable | undefined;
      text: (status: number, message: string) => FastifyReply;
      said: (message: string) => string;
    },
  ): Promise<void> {
    const { started, fields, body, text, said } = request;
    // the source is looked up on every request (the ticket's hosts are only an upper bound)
    const source = (await this.sources.sourcesFor(binding.orgId, binding.accountId)).find(
      (s) => s.host === target.host,
    );
    if (source === undefined) {
      const message =
        target.service === "git-receive-pack"
          ? gitNotConnectedNote(target.host)
          : notConnected(target.host);
      return this.done(text(403, message), fields, started);
    }
    fields.connectorId = source.connectorId;

    const cfg = this.config.get().tools.git;
    const used = Number((await this.redis.get(gitBytesKey(binding.runId))) ?? 0);
    if (used >= cfg.maxBytesPerRun) return this.done(text(403, BYTES_EXCEEDED), fields, started);

    const { key: slotKey, inUse, release } = await this.acquireOrgSlot(binding.orgId);
    if (inUse > cfg.maxConcurrentPerOrg) {
      release();
      return this.done(text(429, TOO_MANY), fields, started);
    }
    // from here the slot is held: every byte of the body is counted and capped, and the idle
    // timer runs, before anything else reads it (the push command parse included)
    const transfer = new Transfer(
      new ByteMeter(this.redis, gitBytesKey(binding.runId), cfg.maxBytesPerRun, used, slotKey),
      cfg.idleTimeoutMs,
      release,
    );
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) transfer.ac.abort(new Error("client closed"));
      transfer.drop();
    });
    transfer.ac.signal.addEventListener("abort", () => body?.destroy(), { once: true });
    transfer.touch();
    let metered: Readable | undefined;
    if (body !== undefined) {
      const t = meterStream(transfer.meter, transfer.touch);
      // a cap or idle error destroys the request too
      pipeline(body, t).catch(() => {});
      metered = t;
    }
    const push: PushAudit = { refs: [] };
    try {
      await withConnectorEgress(
        this.egress,
        "git-gateway",
        { orgId: binding.orgId, connectorId: source.connectorId, accountId: binding.accountId },
        (fetch) =>
          this.relay(req, reply, {
            target,
            binding,
            source,
            body: metered,
            fields,
            text,
            said,
            transfer,
            push,
            fetch,
          }),
      );
    } catch (e) {
      // anything unexpected before the answer started is a 502 git prints; after, the
      // connection is cut (git reports the transfer broke)
      this.log.warn("git gateway: the relay failed", {
        ...fields,
        error: e instanceof Error ? e.name : "unknown",
      });
      if (!reply.sent && !reply.raw.headersSent) {
        if (transfer.meter.exceeded) text(403, BYTES_EXCEEDED);
        else if (transfer.ac.signal.aborted) {
          text(504, upstreamFailed(target.host, "no data within the idle timeout"));
        } else text(502, upstreamFailed(target.host, "gateway error"));
      } else reply.raw.destroy();
    } finally {
      fields.bytes = transfer.meter.moved;
      // best effort: an aborted request's bytes are counted too
      await transfer.meter.flush().catch(() => {});
      this.done(undefined, fields, started);
      // audit and counters never block or fail the transfer: written after the response is over
      void this.afterRequest(binding, source, target, push, transfer.meter.moved);
    }
  }

  /** The `git.push` audit row of a receive-pack and the run's fetch counters (best effort). */
  private async afterRequest(
    binding: GitTicketBinding,
    source: GitSourceFor,
    target: GitGatewayTarget,
    push: PushAudit,
    bytes: number,
  ): Promise<void> {
    try {
      if (target.service === "git-upload-pack") {
        await recordGitFetch(
          this.redis,
          binding.runId,
          target.host,
          target.repo,
          bytes,
          target.endpoint === "git-upload-pack",
        );
      }
      if (push.result === undefined) return;
      const run = await this.db.db
        .selectFrom("runs")
        .select("conversation_id")
        .where("id", "=", binding.runId)
        .executeTakeFirst();
      await audit(this.db.db, {
        actorAccountId: binding.accountId,
        orgId: binding.orgId,
        action: "git.push",
        target: `${target.host}/${target.repo}`,
        // never a token or a ticket
        detail: {
          runId: binding.runId,
          ...(run !== undefined && { conversationId: run.conversation_id }),
          connectorId: source.connectorId,
          host: target.host,
          repo: target.repo,
          refs: push.refs,
          result: push.result,
          bot: source.bot,
        },
      });
    } catch (e) {
      this.log.warn("git gateway: the audit write failed", {
        host: target.host,
        repo: target.repo,
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

  /**
   * Takes one of the org's gateway slots (Redis `git-conc:<orgId>`, TTL refreshed by every
   * request and every byte meter flush) and returns how many are in use now with the slot's
   * release (idempotent; a counter that went below zero after an expiry is reset).
   */
  private async acquireOrgSlot(
    orgId: string,
  ): Promise<{ key: string; inUse: number; release: () => void }> {
    const key = gitConcurrencyKey(orgId);
    const res = await this.redis.multi().incr(key).expire(key, CONCURRENCY_TTL_SECONDS).exec();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void this.redis
        .decr(key)
        .then((n) => (n < 0 ? this.redis.del(key) : 0))
        .catch(() => {});
    };
    const n = res?.[0]?.[1];
    // a failed count is taken as full: refuse rather than run unbounded
    return { key, inUse: typeof n === "number" ? n : Number.POSITIVE_INFINITY, release };
  }

  private done<T>(result: T, fields: LogFields, started: number): T {
    if (fields.logged !== true) {
      fields.logged = true;
      const { logged: _l, ...rest } = fields;
      this.log.info("git gateway request", {
        ...rest,
        ms: Math.round(performance.now() - started),
      });
    }
    return result;
  }

  private async relay(
    req: FastifyRequest,
    reply: FastifyReply,
    c: RelayContext<ByteMeter>,
  ): Promise<void> {
    const { target, binding, source, text, push } = c;
    /** Sets the audit result of a push that was read (a no-op for any other request). */
    const pushResult = (r: string) => {
      if (push.result !== undefined) push.result = r;
    };

    const prepared = await this.prepareReceivePack(req, reply, c);
    if (prepared.handled) return;

    const auth = await this.connectorAuth(binding.orgId, source.connectorId);
    if (auth === null) {
      pushResult("refused:not_connected");
      text(403, notConnected(target.host));
      return;
    }

    const sent = await this.sendUpstreamWithAuth(req, c, auth, prepared, pushResult);
    if (sent === null) return;

    await pipeUpstreamRelayResponse(
      req,
      reply,
      c,
      this.credentials,
      auth,
      sent.res,
      sent.value,
      pushResult,
    );
  }

  /** Evaluates push policy and parses receive-pack ref commands before any byte reaches the host. */
  private async prepareReceivePack(
    req: FastifyRequest,
    reply: FastifyReply,
    c: RelayContext<ByteMeter>,
  ): Promise<PreparedReceivePack> {
    const { target, binding, source, fields, said, push } = c;
    if (target.service !== "git-receive-pack") {
      return { handled: false, upstreamBody: c.body, refusePush: undefined };
    }
    if (target.endpoint === "info/refs") {
      const decision = await this.decide(binding, source, target);
      if (decision.decision !== "deny") {
        return { handled: false, upstreamBody: c.body, refusePush: undefined };
      }
      await this.recordRefusal(binding, source, target, [], decision);
      push.result = `refused:${decision.reason}`;
      fields.status = 200;
      fields.push = decision.reason;
      reply
        .code(200)
        .header("content-type", "application/x-git-receive-pack-advertisement")
        .header("cache-control", "no-cache")
        .send(advertisementError(said(refusalNote(target.repo, [], decision))));
      return { handled: true };
    }
    return parseReceivePackPostBody(req, reply, c, {
      decide: (b, s, t) => this.decide(b, s, t),
      recordRefusal: (b, s, t, refs, d) => this.recordRefusal(b, s, t, refs, d),
    });
  }

  private async sendUpstreamWithAuth(
    req: FastifyRequest,
    c: RelayContext<ByteMeter>,
    auth: ConnectorAuth,
    prepared: Extract<PreparedReceivePack, { handled: false }>,
    pushResult: (r: string) => void,
  ): Promise<{ res: Response; value: string } | null> {
    const { target, binding, source, fields, transfer, push } = c;
    const { url, headers } = buildUpstreamRequest(req, target, this.upstreamOrigin);
    const authorization = () =>
      this.credentials.gitAuthorization(
        binding.orgId,
        source.connectorId,
        auth,
        binding.accountId,
        source.username,
        target.host,
      );
    // a body is sent once (POST); a GET has none, so the 401 retry below never re-reads one
    let unsent = prepared.upstreamBody;
    const send = async (value: string) => {
      headers.set("authorization", value);
      const body = unsent === undefined ? undefined : (Readable.toWeb(unsent) as ReadableStream);
      unsent = undefined;
      return c.fetch(
        url,
        {
          method: req.method,
          headers,
          ...(body !== undefined && { body, duplex: "half" }),
          signal: transfer.ac.signal,
        } as RequestInit & { signal: AbortSignal },
        // the same rules as the commit identity lookup: the deployment's egress proxy and its
        // private host allowance (`net.allowPrivateHosts`, e.g. an internal GitHub
        // Enterprise host), never a redirect
        gitNetPolicy(this.config.get()),
      );
    };

    try {
      let value = await authorization();
      if (prepared.refusePush !== undefined) {
        const decision = await this.admitPush(
          binding,
          source,
          target,
          push.refs,
          transfer.ac.signal,
        );
        fields.push = decision.reason;
        if (decision.decision !== "allow") {
          await prepared.refusePush(decision);
          return null;
        }
      }
      let res = await send(value);
      if (res.status === 401 && req.method === "GET") {
        // one forced refresh and one retry; a POST body is not replayable
        await res.body?.cancel().catch(() => {});
        await this.credentials.gitUnauthorized(
          binding.orgId,
          source.connectorId,
          auth,
          binding.accountId,
          value,
          { host: target.host, username: source.username },
        );
        value = await authorization();
        res = await send(value);
        fields.refreshed = true;
      }
      return { res, value };
    } catch (e) {
      if (handleUpstreamRelayError(e, c, pushResult)) return null;
      throw e;
    }
  }

  /** Commit the push intent under the same authority lock as an org security edit. */
  @Transactional()
  private async admitPush(
    binding: GitTicketBinding,
    source: GitSourceFor,
    target: GitGatewayTarget,
    refs: string[],
    signal: AbortSignal,
  ): Promise<GitPushDecision> {
    const org = await this.db.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", binding.orgId)
      .where("deleted_at", "is", null)
      .forKeyShare()
      .executeTakeFirst();
    if (org === undefined) return { decision: "deny", reason: "unavailable", repo: target.repo };
    await this.authority.acquire({ orgId: binding.orgId }, { kind: "admit" });
    signal.throwIfAborted();
    const decision = await this.decide(binding, source, target);
    if (decision.decision === "allow") {
      signal.throwIfAborted();
      await audit(this.db.db, {
        actorAccountId: binding.accountId,
        orgId: binding.orgId,
        action: "git.push_admitted",
        target: `${target.host}/${target.repo}`,
        detail: {
          runId: binding.runId,
          connectorId: source.connectorId,
          refs,
          reason: decision.reason,
        },
      });
    }
    return decision;
  }

  /** The push decision for this target (spec §7). */
  private decide(
    binding: GitTicketBinding,
    source: GitSourceFor,
    target: GitGatewayTarget,
  ): Promise<GitPushDecision> {
    return decideGitPush(this.db.db, this.config, {
      orgId: binding.orgId,
      accountId: binding.accountId,
      runId: binding.runId,
      connectorId: source.connectorId,
      host: target.host,
      repo: target.repo,
    });
  }

  /**
   * Records a refused push for the exec (`git-ask:<execId>`, read by the Bash pipeline after the
   * command) and, for an unattended run without a task grant, the missing grant on the task run.
   */
  private async recordRefusal(
    binding: GitTicketBinding,
    source: GitSourceFor,
    target: GitGatewayTarget,
    refs: string[],
    decision: GitPushDecision,
  ): Promise<void> {
    const outcome = refusalOutcome(decision);
    await recordGitAsk(this.redis, binding.execId, {
      host: target.host,
      repo: target.repo,
      refs,
      connectorId: source.connectorId,
      ...(outcome !== "ask" && { outcome }),
    });
    if (decision.missingGrant !== undefined) {
      await this.recordMissingGrant(decision.missingGrant.taskRunId, decision.missingGrant.key);
    }
  }

  @Transactional()
  private async recordMissingGrant(taskRunId: string, key: string): Promise<void> {
    await appendMissingGrant(this.db.db, taskRunId, key);
  }

  /** The connector's auth (it may have changed since the source was chosen); null when gone. */
  private async connectorAuth(orgId: string, connectorId: string): Promise<ConnectorAuth | null> {
    const row = await this.db.db
      .selectFrom("connectors")
      .select("auth")
      .where("id", "=", connectorId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .where("status", "=", "active")
      .executeTakeFirst();
    return row === undefined ? null : (row.auth as unknown as ConnectorAuth);
  }
}
