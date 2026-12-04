import { Controller, Get, Inject, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ApiTokenService } from "../identity/api-tokens.js";
import { credentialCheck } from "../identity/credential-check.js";
import { CurrentPrincipal, type Principal, requireUser } from "../identity/principal.js";
import { SessionService } from "../identity/sessions.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { BEARER_RE } from "../ui/views.controller.js";
import { MeStreams } from "./me-stream.js";

/**
 * The account invalidation stream (account invalidation stream spec §5):
 * - `GET /api/v1/orgs/:orgId/me/stream`: SSE of content-free hints (`event: hint`,
 *   `data: {"kind"}` with kind `inbox` | `requests` | `capabilities` | `platform-inbox`) addressed
 *   to the caller in this org; any member, a guest included (a guest gets only its account's
 *   hints); user principals only (session cookie or personal token). Heartbeat and recheck follow
 *   `runtime.sseHeartbeatMs` / `runtime.sseRecheckMs`; a lost membership, a disabled account or a
 *   revoked credential ends it with `event: error` (`data: {"code"}`); over
 *   `runtime.meStreamMaxPerAccount` on one replica the account's oldest stream ends with
 *   `event: closed` (`data: {"reason":"superseded"}`). No replay (`Last-Event-ID` is ignored).
 *   A client treats any `event: error` as terminal, whatever its code. A removed or downgraded
 *   member may still get kind-only org-topic hints until the next recheck (accepted: hints carry
 *   nothing but their kind).
 *
 * The stream's topics come only from the principal, the org guard's verified membership and the
 * recheck's PG read: no query, header or body value is read here.
 */
@Controller("api/v1/orgs/:orgId/me")
export class MeStreamController {
  constructor(
    @Inject(MeStreams) private readonly streams: MeStreams,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(ApiTokenService) private readonly tokens: ApiTokenService,
  ) {}

  @Get("stream")
  // the person's own hints: any member, a guest included; requireUser refuses service tokens
  @OrgAction("org.read")
  async stream(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const p = requireUser(principal);
    const res = reply.raw;
    const handle = await this.streams.open(
      {
        orgId: org.orgId,
        accountId: p.account.id,
        // the bearer re-authenticates the same token the auth guard accepted (never a topic input)
        credential: credentialCheck(p, BEARER_RE.exec(req.headers.authorization ?? "")?.[1], {
          sessions: this.sessions,
          tokens: this.tokens,
        }),
      },
      {
        write: (chunk) => {
          res.write(chunk);
        },
        backlog: () => res.writableLength,
        end: () => {
          res.end();
        },
        abort: () => {
          res.destroy();
        },
      },
    );
    reply.hijack();
    res.on("close", () => handle.close());
    if (res.destroyed || !res.socket || res.socket.destroyed) {
      handle.close();
      res.destroy();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    });
    res.flushHeaders();
    handle.begin();
  }
}
