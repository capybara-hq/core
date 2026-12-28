import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import { NetDeniedError } from "../net/public-address.js";
import type { ConnectorFetch } from "../tools/connector-egress.js";
import { type ConnectorAuth, CredentialMissing, type Credentials } from "../tools/credentials.js";
import type { GitPushDecision } from "../tools/git-push-policy.js";
import {
  BAD_PUSH,
  BYTES_EXCEEDED,
  FORWARD_RESPONSE,
  GitBytesExceeded,
  type GitGatewayTarget,
  type LogFields,
  meterStream,
  orgUnconfigured,
  type PushAudit,
  reconnect,
  refusalNote,
  type Transfer,
  type TransferMeter,
  upstreamFailed,
} from "./gateway-protocol.js";
import {
  ReceivePackParseError,
  type RefCommand,
  readReceivePackCommands,
  receivePackRefusal,
} from "./pkt-line.js";
import type { GitSourceFor } from "./sources.js";
import type { GitTicketBinding } from "./tickets.js";

export interface RelayContext<M extends TransferMeter = TransferMeter> {
  target: GitGatewayTarget;
  binding: GitTicketBinding;
  source: GitSourceFor;
  /** The request body, already counted and under the idle timer (POST only). */
  body: Readable | undefined;
  fields: LogFields;
  text: (status: number, message: string) => FastifyReply;
  /** A message git prints, with the platform name before it. */
  said: (message: string) => string;
  transfer: Transfer<M>;
  push: PushAudit;
  fetch: ConnectorFetch;
}

export type PreparedReceivePack =
  | { handled: true }
  | {
      handled: false;
      upstreamBody: Readable | undefined;
      refusePush: ((decision: GitPushDecision) => Promise<void>) | undefined;
    };

/** Parses a POST `git-receive-pack` request body, evaluates push policy, and reconstructs the stream. */
export async function parseReceivePackPostBody(
  req: FastifyRequest,
  reply: FastifyReply,
  c: RelayContext,
  deps: {
    decide: (
      binding: GitTicketBinding,
      source: GitSourceFor,
      target: GitGatewayTarget,
    ) => Promise<GitPushDecision>;
    recordRefusal: (
      binding: GitTicketBinding,
      source: GitSourceFor,
      target: GitGatewayTarget,
      refs: string[],
      decision: GitPushDecision,
    ) => Promise<void>;
  },
): Promise<PreparedReceivePack> {
  const { target, binding, source, fields, text, said, push } = c;
  if (c.body === undefined) {
    text(400, BAD_PUSH("no request body"));
    return { handled: true };
  }
  const encoding = String(req.headers["content-encoding"] ?? "identity").toLowerCase();
  if (encoding !== "identity") {
    // the gateway must read the ref updates before it decides
    text(415, BAD_PUSH("compressed push requests are not supported"));
    return { handled: true };
  }
  const iterator = c.body[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let parsed: Awaited<ReturnType<typeof readReceivePackCommands>>;
  try {
    parsed = await readReceivePackCommands(iterator);
  } catch (e) {
    if (e instanceof ReceivePackParseError) {
      text(400, BAD_PUSH(e.message));
      return { handled: true };
    }
    // the cap or the idle timer cut the body: handled by the caller
    throw e;
  }
  const refs = parsed.commands.map((cmd: RefCommand) => cmd.ref);
  push.refs = refs;
  // a flush-only request updates nothing: not an attempt, not an error
  push.result = refs.length === 0 ? "empty" : "error";
  let refusePush: ((decision: GitPushDecision) => Promise<void>) | undefined;
  if (refs.length > 0) {
    refusePush = async (decision) => {
      fields.push = decision.reason;
      await deps.recordRefusal(binding, source, target, refs, decision);
      push.result = `refused:${decision.reason}`;
      const note = refusalNote(target.repo, refs, decision);
      fields.status = 200;
      // the refused pack is read and dropped before the answer (counted, capped, under the
      // idle timer, the slot held): Node stops reading a request once its response has
      // ended, and git reads the answer only after it has sent the body. A cap or idle
      // error here cuts the connection (handled by the caller).
      for (;;) if ((await iterator.next()).done) break;
      reply
        .code(200)
        .header("content-type", "application/x-git-receive-pack-result")
        .header("cache-control", "no-cache")
        .send(
          receivePackRefusal(
            parsed.capabilities,
            refs,
            said(note),
            decision.decision === "ask" ? "needs approval" : "not allowed",
          ),
        );
    };
    const decision = await deps.decide(binding, source, target);
    fields.push = decision.reason;
    if (decision.decision !== "allow") {
      await refusePush(decision);
      return { handled: true };
    }
  }
  // the bytes already read go first, then the rest of the body as it arrives
  const upstreamBody = Readable.from(
    (async function* () {
      yield parsed.prefix;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    })(),
    { objectMode: false },
  );
  return { handled: false, upstreamBody, refusePush };
}

/** Handles known errors thrown while authorizing or sending an upstream git request. */
export function handleUpstreamRelayError(
  e: unknown,
  c: RelayContext,
  pushResult: (r: string) => void,
): boolean {
  const { target, fields, text, transfer } = c;
  if (e instanceof CredentialMissing) {
    pushResult("refused:credential");
    text(403, e.ownership === "org" ? orgUnconfigured(target.host) : reconnect(target.host));
    return true;
  }
  if (e instanceof NetDeniedError) {
    fields.net = e.code;
    text(
      502,
      upstreamFailed(
        target.host,
        e.code === "net.redirect"
          ? "it answered with a redirect, which is not followed"
          : "refused by the network rules",
      ),
    );
    return true;
  }
  if (e instanceof GitBytesExceeded || transfer.meter.exceeded) {
    pushResult("refused:byte_cap");
    text(403, BYTES_EXCEEDED);
    return true;
  }
  if (transfer.ac.signal.aborted) {
    text(504, upstreamFailed(target.host, "no data within the idle timeout"));
    return true;
  }
  return false;
}

/** Relays an upstream smart-HTTP response (status, headers, and metered body) back to git. */
export async function pipeUpstreamRelayResponse(
  req: FastifyRequest,
  reply: FastifyReply,
  c: RelayContext,
  credentials: Pick<Credentials, "gitUnauthorized">,
  auth: ConnectorAuth,
  res: Response,
  value: string,
  pushResult: (r: string) => void,
): Promise<void> {
  const { target, binding, source, fields, text, transfer, push } = c;
  fields.upstream = res.status;
  if (res.status !== 200) pushResult(`upstream:${res.status}`);
  if (res.status === 401) {
    await res.body?.cancel().catch(() => {});
    if (req.method === "POST") {
      // a refused POST credential is refreshed for the next command (no retry here)
      await credentials
        .gitUnauthorized(binding.orgId, source.connectorId, auth, binding.accountId, value, {
          host: target.host,
          username: source.username,
        })
        .catch(() => {});
    }
    text(403, reconnect(target.host));
    return;
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 404 || res.status === 403) {
      text(res.status, `${target.host} answered ${res.status} for ${target.repo}.`);
    } else {
      text(502, upstreamFailed(target.host, `status ${res.status}`));
    }
    return;
  }

  reply.code(200);
  for (const name of FORWARD_RESPONSE) {
    const v = res.headers.get(name);
    if (v !== null) reply.header(name, v);
  }
  fields.status = 200;
  if (res.body === null) {
    reply.send();
    return;
  }
  const down = meterStream(transfer.meter, transfer.touch);
  const source$ = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  const done = pipeline(source$, down).catch((e: unknown) => {
    fields.broken = e instanceof Error ? e.name : "unknown";
  });
  reply.send(down);
  await done;
  // `ok`: the host took the pack (its per-ref report is not parsed); a cut stream is an error
  if (fields.broken === undefined && push.result !== "empty") pushResult("ok");
}
