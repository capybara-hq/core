import {
  DeviceAccessError,
  type DeviceStream,
  deviceServiceId,
  isDeviceOfflineError,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import WebSocket from "ws";
import type { Keyring } from "../ctx/secrets.js";
import { DialInGateway } from "../dial-in/gateway.js";
import { DialInHandlers } from "../dial-in/handlers.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER, KEYRING } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { DeviceServices } from "../sandbox/device-services.js";
import { SandboxService, type StreamBinder, type StreamHold } from "../sandbox/sandbox.service.js";
import {
  BOUND_STREAM_MARKER_MARGIN_MS,
  BOUND_STREAM_PREFIX,
  DEVICE_STREAM_BOUND_MAX_BYTES,
  DEVICE_STREAM_BOUND_MAX_LIFETIME_MS,
  mintStreamBinding,
  type StreamBinding,
  ticketHash,
} from "../sandbox/stream-binding.js";
import { DeviceAccessService, type DeviceStreamTicket } from "./device-access.service.js";
import { viewerActivity } from "./viewer-activity.js";
import { bindViewerStream } from "./viewer-handshake.js";
import {
  HOP_CONNECT_MS,
  HOP_FIRST_MESSAGE_MS,
  HOP_MAX_AGE_MS,
  HOP_SEEN_PREFIX,
  hopHeaders,
  openHopRecord,
  parseTicketRecord,
  signHop,
  TICKET_ID_RE,
  verifyHopHeaders,
} from "./viewer-hop.js";
import {
  abortedOf,
  closeReason,
  errMsg,
  isElsewhere,
  isTooBig,
  pump,
  VIEWER_BOUND_RECHECK_MS,
  VIEWER_CLOSE,
  VIEWER_MAX_MESSAGE_BYTES,
  VIEWER_PAUSED_LIMIT_MS,
  VIEWER_PING_INTERVAL_MS,
  VIEWER_RECHECK_MS,
  WsEnd,
  type WsEndOptions,
} from "./viewer-ws.js";

export {
  HOP_AT_HEADER,
  HOP_FIRST_MESSAGE_MS,
  HOP_HEADER,
  HOP_MAX_AGE_MS,
  hopHeaders,
  parseTicketRecord,
  signHop,
  TICKET_ID_RE,
  verifyHopHeaders,
  verifyHopMac,
} from "./viewer-hop.js";
export {
  RECEIVE_HIGH_WATER_BYTES,
  VIEWER_BOUND_RECHECK_MS,
  VIEWER_CLOSE,
  VIEWER_MAX_MESSAGE_BYTES,
  VIEWER_PAUSED_LIMIT_MS,
  VIEWER_PING_INTERVAL_MS,
  VIEWER_RECHECK_MS,
  WsEnd,
  type WsEndOptions,
} from "./viewer-ws.js";

/** A mint refused: the ticket was already bound, or the machine is no longer served here. */
class StreamBindRefused extends Error {
  constructor(readonly code: number) {
    super("device stream binding refused");
  }
}

/** One open viewer on this replica: its socket, and the promise that settles once all is done. */
interface OpenViewer {
  end: WsEnd;
  done: Promise<void>;
}

type ViewerLapse = { why: { code: number; reason: string } | null };

type SettledViewer =
  | { side: "viewer" }
  | { side: "stream"; reason: string }
  | { side: "hold" }
  | { side: "lapsed" }
  | { side: "send"; failed: unknown };

const FORWARDED_HOP_CLOSE_CODES: ReadonlySet<number> = new Set([
  VIEWER_CLOSE.normal,
  VIEWER_CLOSE.shutdown,
  VIEWER_CLOSE.tooBig,
  VIEWER_CLOSE.stalled,
  VIEWER_CLOSE.restart,
  VIEWER_CLOSE.badTicket,
  VIEWER_CLOSE.gone,
  VIEWER_CLOSE.offline,
]);

/**
 * The viewer endpoint (browser use spec §6.2, served on the gateway role by `viewer-routes.ts`):
 * `GET /device/stream?ticket=` takes the single-use viewer ticket
 * (`DeviceAccessService.takeTicket`) and pipes the device service's stream to the browser, bytes
 * unchanged both ways, after one message of its own: the first stream message the service gets is
 * the viewer context (`encodeViewerContext`: the record's conversation and its root, from the
 * ticket record only), written where the stream opens and before any of the browser's messages
 * (queued by its {@link WsEnd} meanwhile). Where the stream opens:
 *
 * - A device whose provider declares `permissions.dialIn` (a local device) streams only from the
 *   gateway replica holding its machine's socket. Any other replica hops once: a `ws` connection
 *   to `<holderAddress>/internal/device-stream/<ticketId>` carrying `X-Capybara-Hop` (hex
 *   HMAC-SHA256 under the key derived from the master key for `device-stream-hop`, over the
 *   ticket id and the issue time `X-Capybara-Hop-At`). The ticket is consumed here; the hop's
 *   first message is the record, MACed with the same key. The holder checks the MAC
 *   (constant time) and the issue time (at most {@link HOP_MAX_AGE_MS} away) before anything
 *   else, accepts each ticket's hop once (`capk:device-stream-hop:<ticketId>`), never takes a
 *   ticket, and opens locally.
 * - Every other device opens on the replica the viewer reached (the provider's `openStream`).
 *
 * A local open checks the record again ({@link DeviceAccessService.ticketCheck}: 4401, or 4404
 * when the device's provider is off in the org) and keeps checking it every
 * {@link VIEWER_RECHECK_MS} while the viewer lives (a lapsed access closes it the same way), holds
 * the device for the viewer's life ({@link SandboxService.holdForStream}: an open viewer counts as
 * device use) and audits `browser.view` / `browser.view_closed`; frames are never audited and
 * never pass through Redis or PG. Close codes: {@link VIEWER_CLOSE}. Everything settles when any
 * side closes: the browser socket, the hop, the provider stream, the hold (a lifecycle change)
 * or this replica's shutdown ({@link stop}: 1001). The sockets live in this process only (they
 * cannot live anywhere else); what other replicas need is in Redis.
 *
 * Backpressure pauses, never drops, in both directions: service to browser, the next message
 * waits while the browser socket has over 1 MiB queued (the provider stream's credit then holds
 * the service back); browser to service, each message waits for `DeviceStream.send` (the
 * service's credit), and a socket with 2 MiB received and not yet forwarded is paused until half
 * is. A socket paused for 30 s is closed (1013), a socket that misses two pings is terminated, a
 * viewer message over 256 KiB closes it (1009), and a send the stream refuses ends the whole pipe
 * (1009 when the stream lives on: the message did not fit its frames; else 4404 / 4409). Every end
 * releases the hold and audits the close.
 */
@Injectable()
export class DeviceStreamViewers {
  private readonly open = new Set<OpenViewer>();
  private stopping = false;
  /** How long the holder waits for a hop's first message (a test seam). */
  firstMessageMs = HOP_FIRST_MESSAGE_MS;
  /** {@link VIEWER_PING_INTERVAL_MS} (a test seam). */
  pingIntervalMs = VIEWER_PING_INTERVAL_MS;
  /** {@link VIEWER_PAUSED_LIMIT_MS} (a test seam). */
  pausedLimitMs = VIEWER_PAUSED_LIMIT_MS;
  /** {@link VIEWER_RECHECK_MS} (a test seam). */
  recheckMs = VIEWER_RECHECK_MS;
  /** {@link VIEWER_BOUND_RECHECK_MS} (a test seam). */
  boundRecheckMs = VIEWER_BOUND_RECHECK_MS;
  /** {@link DEVICE_STREAM_BOUND_MAX_LIFETIME_MS} (a test seam). */
  boundLifetimeMs = DEVICE_STREAM_BOUND_MAX_LIFETIME_MS;
  /** {@link DEVICE_STREAM_BOUND_MAX_BYTES} (a test seam). */
  boundMaxBytes = DEVICE_STREAM_BOUND_MAX_BYTES;

  constructor(
    @Inject(DeviceAccessService)
    private readonly access: Pick<DeviceAccessService, "takeTicket" | "ticketCheck">,
    @Inject(SandboxService) private readonly sandbox: Pick<SandboxService, "holdForStream">,
    @Inject(DeviceServices) private readonly services: Pick<DeviceServices, "withConfirmedReach">,
    @Inject(DialInGateway)
    private readonly gateway: Pick<
      DialInGateway,
      "holdsLocally" | "holderAddress" | "servingConnectionId"
    >,
    @Inject(DialInHandlers) private readonly handlers: Pick<DialInHandlers, "forDevice">,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(LockService) private readonly locks: Pick<LockService, "lease">,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "debug" | "warn">,
  ) {}

  /** {@link verifyHopHeaders} under this kernel's keys, now. */
  verifyHop(ticketId: string, mac: unknown, at: unknown): boolean {
    return verifyHopHeaders(this.keyring, ticketId, mac, at, Date.now());
  }

  /** How a viewer or hop socket is watched (`maxMessageBytes` for sockets carrying input). */
  private socketOptions(maxMessageBytes?: number): WsEndOptions {
    return {
      pingIntervalMs: this.pingIntervalMs,
      pausedLimitMs: this.pausedLimitMs,
      ...(maxMessageBytes !== undefined && { maxMessageBytes }),
    };
  }

  /** Accepts the hop of `ticketId` once (a replay of a captured hop is refused). */
  async claimHop(ticketId: string): Promise<boolean> {
    // a marker that is never released: it outlives the hop's age limit, then expires
    return this.locks.lease(`${HOP_SEEN_PREFIX}${ticketId}`, "1", HOP_MAX_AGE_MS * 2);
  }

  /**
   * Serves a browser's viewer socket for the ticket `ticketId` until everything settled.
   * `onTaken` runs once a valid ticket was taken (the route gives the attempt back to its
   * per-address limit).
   */
  serve(
    socket: WebSocket,
    ticketId: string,
    proof: string,
    onTaken?: () => Promise<void>,
  ): Promise<void> {
    return this.track(socket, (end) => this.serveViewer(end, ticketId, proof, onTaken));
  }

  /** Serves a hop from another gateway replica (its headers were verified and claimed). */
  serveHop(socket: WebSocket, ticketId: string, at: string): Promise<void> {
    return this.track(socket, (end) => this.serveHopped(end, ticketId, at));
  }

  /** Closes every open viewer (1001: the panel reconnects elsewhere) and waits until settled. */
  async stop(): Promise<void> {
    this.stopping = true;
    const all = [...this.open];
    for (const v of all) v.end.close(VIEWER_CLOSE.shutdown, "shutting down");
    await Promise.allSettled(all.map((v) => v.done));
  }

  /** How many viewers this replica serves (a test seam). */
  count(): number {
    return this.open.size;
  }

  private track(socket: WebSocket, fn: (end: WsEnd) => Promise<void>): Promise<void> {
    // both carry the browser's messages towards the service (a hop's first message is small)
    const end = new WsEnd(socket, this.socketOptions(VIEWER_MAX_MESSAGE_BYTES));
    if (this.stopping) {
      end.close(VIEWER_CLOSE.shutdown, "shutting down");
      return Promise.resolve();
    }
    const entry: OpenViewer = { end, done: Promise.resolve() };
    entry.done = (async () => {
      try {
        await fn(end);
      } catch (err) {
        this.log.warn("device stream viewer failed", { error: errMsg(err) });
        end.close(VIEWER_CLOSE.internal, "internal error");
      } finally {
        this.open.delete(entry);
      }
    })();
    this.open.add(entry);
    return entry.done;
  }

  private async serveViewer(
    end: WsEnd,
    ticketId: string,
    proof: string,
    onTaken?: () => Promise<void>,
  ): Promise<void> {
    if (!TICKET_ID_RE.test(ticketId)) {
      end.close(VIEWER_CLOSE.badTicket, "invalid ticket");
      return;
    }
    const record = parseTicketRecord(
      await this.access.takeTicket(ticketId, proof).catch(() => null),
    );
    if (record === null) {
      end.close(VIEWER_CLOSE.badTicket, "invalid ticket");
      return;
    }
    await onTaken?.().catch((err: unknown) =>
      this.log.warn("cannot refund a device stream viewer attempt", { error: errMsg(err) }),
    );
    if (!end.isOpen) return;
    // a long-lived socket outside any request's org guard: the record's org scopes every query
    // of this viewer (Postgres RLS)
    await withOrgScope(record.orgId, async () => {
      const serving = await this.handlers.forDevice(record.deviceId);
      if ("plugin" in serving && !this.gateway.holdsLocally(record.deviceId)) {
        await this.hop(end, ticketId, record);
        return;
      }
      await this.openLocal(end, record, ticketId, ticketId);
    });
  }

  private async serveHopped(end: WsEnd, ticketId: string, at: string): Promise<void> {
    // the first message is the record the first replica took with the ticket
    let timer: NodeJS.Timeout | undefined;
    const first = await Promise.race([
      end.next(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.firstMessageMs);
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));
    const record =
      first === null || first.done ? null : openHopRecord(this.keyring, first.value, ticketId, at);
    if (record === null) {
      end.close(VIEWER_CLOSE.badTicket, "invalid hop");
      return;
    }
    await withOrgScope(record.orgId, () => this.openLocal(end, record, null, ticketId));
  }

  /**
   * Hops to the gateway replica holding the device's machine and pipes the browser to it. The
   * holder's close code reaches the browser (an unexpected one, or a hop that failed, is 1011);
   * no holder is 4409.
   */
  private async hop(end: WsEnd, ticketId: string, record: DeviceStreamTicket): Promise<void> {
    const address = await this.gateway.holderAddress(record.deviceId);
    if (address === null) {
      end.close(VIEWER_CLOSE.offline, "device-offline");
      return;
    }
    if (!end.isOpen) return;
    const at = Date.now();
    const url = `${address.replace(/^http/, "ws")}/internal/device-stream/${ticketId}`;
    // the holder's messages are the service's: bounded by the dial-in frame limit
    const up = new WsEnd(
      new WebSocket(url, {
        headers: hopHeaders(this.keyring, ticketId, at),
        handshakeTimeout: HOP_CONNECT_MS,
        maxPayload: this.config.get().devices.dialIn.maxFrameBytes,
      }),
      this.socketOptions(),
    );
    const recordJson = JSON.stringify(record);
    const opened = new Promise<boolean>((resolve) => {
      up.ws.once("open", () => {
        up.ws.send(
          JSON.stringify({
            record: recordJson,
            mac: signHop(this.keyring, ["record", ticketId, String(at), recordJson]),
          }),
        );
        resolve(true);
      });
      void up.closed.then(() => resolve(false));
    });
    const first = await Promise.race([
      opened.then((ok) => (ok ? ("open" as const) : ("up" as const))),
      end.closed.then(() => "viewer" as const),
    ]);
    if (first === "open") {
      // both directions only once the holder has the record
      void pump(end.messages, up);
      void pump(up.messages, end);
    }
    const settled = await Promise.race([
      up.closed.then((c) => ({ side: "up" as const, code: c.code, reason: c.reason })),
      end.closed.then(() => ({ side: "viewer" as const, code: 0, reason: "" })),
    ]);
    if (settled.side === "viewer") {
      up.close(VIEWER_CLOSE.normal, "viewer closed");
      await up.closed;
      return;
    }
    // a holder message over this socket's maxPayload (ws closes it 1009, or 1006 when it drops)
    if (up.tooBig) end.close(VIEWER_CLOSE.tooBig, "message too big");
    else if (FORWARDED_HOP_CLOSE_CODES.has(settled.code)) end.close(settled.code, settled.reason);
    else {
      this.log.warn("device stream hop ended unexpectedly", {
        deviceId: record.deviceId,
        code: settled.code,
      });
      end.close(VIEWER_CLOSE.internal, "hop failed");
    }
  }

  private async acquireHold(
    end: WsEnd,
    record: DeviceStreamTicket,
    boundTicketId: string,
    service: string,
    life: AbortController,
  ): Promise<{ hold: StreamHold; binding: StreamBinding | undefined } | null> {
    let binding: StreamBinding | undefined;
    // Cloud providers use the stream hold and allocation fence instead of a dial-in connection.
    const bind: StreamBinder = async (held) => {
      const cloud = record.providerName === "device-docker" || record.providerName === "device-e2b";
      const connectionId = cloud ? held.token : this.gateway.servingConnectionId(record.deviceId);
      if (connectionId === undefined) throw new StreamBindRefused(VIEWER_CLOSE.offline);
      const hash = ticketHash(boundTicketId);
      // intent first: the marker is written before the open is sent and never cleared, so one
      // ticket opens at most one stream on any replica (a failed open needs a new ticket)
      const marked = await this.locks.lease(
        `${BOUND_STREAM_PREFIX}${hash}`,
        "1",
        this.boundLifetimeMs + BOUND_STREAM_MARKER_MARGIN_MS,
      );
      if (!marked) throw new StreamBindRefused(VIEWER_CLOSE.badTicket);
      const deviceId = record.deviceId;
      binding = mintStreamBinding({
        ticketHash: hash,
        orgId: record.orgId,
        accountId: record.accountId,
        conversationId: record.conversationId,
        rootConversationId: record.rootConversationId,
        deviceId,
        provider: record.providerName,
        service,
        holdToken: held.token,
        connectionId,
        expiresAt: performance.now() + this.boundLifetimeMs,
        maxBytes: this.boundMaxBytes,
        holdLive: held.live,
        connectionLive: () =>
          cloud
            ? !life.signal.aborted
            : this.gateway.servingConnectionId(deviceId) === connectionId,
      });
      return binding;
    };
    try {
      const hold = await this.sandbox.holdForStream(
        record.deviceId,
        record.orgId,
        life.signal,
        bind,
      );
      return { hold, binding };
    } catch (err) {
      if (life.signal.aborted) return null;
      if (err instanceof StreamBindRefused) {
        end.close(
          err.code,
          err.code === VIEWER_CLOSE.offline ? "device-offline" : "invalid ticket",
        );
        return null;
      }
      if (err instanceof DeviceAccessError) {
        end.close(VIEWER_CLOSE.gone, closeReason(err.message));
        return null;
      }
      throw err;
    }
  }

  private async openDeviceStream(
    end: WsEnd,
    record: DeviceStreamTicket,
    ticketId: string | null,
    service: string,
    hold: StreamHold,
    binding: StreamBinding | undefined,
    life: AbortController,
  ): Promise<DeviceStream | null> {
    try {
      return await this.services.withConfirmedReach(
        record.orgId,
        record.deviceId,
        service,
        hold.h,
        hold.p,
        hold.signal,
        () => hold.p.openStream(hold.h, { service }, hold.signal),
      );
    } catch (err) {
      await hold.release();
      if (life.signal.aborted) return null;
      // a minted binding wrote its ticket's marker: the ticket cannot open again on any replica,
      // so a machine that moved meanwhile is a 4409 and the panel reconnects with a new ticket
      if (isElsewhere(err) && ticketId !== null && binding === undefined) {
        await this.hop(end, ticketId, record);
        return null;
      }
      if (isDeviceOfflineError(err) || isElsewhere(err)) {
        end.close(VIEWER_CLOSE.offline, "device-offline");
        return null;
      }
      this.log.debug("device stream did not open", {
        deviceId: record.deviceId,
        service: record.service,
        error: errMsg(err),
      });
      end.close(VIEWER_CLOSE.gone, "service unavailable");
      return null;
    }
  }

  private startAccessWatchers(
    record: DeviceStreamTicket,
    binding: StreamBinding | undefined,
    lapsed: AbortController,
    lapse: ViewerLapse,
  ): { recheck: NodeJS.Timeout; capTimer: NodeJS.Timeout | undefined } {
    let checking = false;
    const recheck = setInterval(
      () => {
        if (checking || lapsed.signal.aborted) return;
        checking = true;
        void this.access
          .ticketCheck(record)
          .then(
            (r) => {
              if (r === "stands") return;
              lapse.why =
                r === "provider_off"
                  ? { code: VIEWER_CLOSE.gone, reason: "provider unavailable" }
                  : { code: VIEWER_CLOSE.badTicket, reason: "access revoked" };
              lapsed.abort();
            },
            (err: unknown) => {
              // fail closed: access that cannot be checked is not kept
              this.log.warn("cannot check a device stream viewer's access again", {
                deviceId: record.deviceId,
                error: errMsg(err),
              });
              lapse.why = { code: VIEWER_CLOSE.internal, reason: "internal error" };
              lapsed.abort();
            },
          )
          .finally(() => {
            checking = false;
          });
      },
      binding ? this.boundRecheckMs : this.recheckMs,
    );
    recheck.unref();
    // a bound stream's lifetime cap: the view ends with 1012 and the panel reconnects with a new
    // ticket, so the next stream is a fresh binding after a fresh access check
    const capTimer = binding
      ? setTimeout(
          () => {
            if (lapsed.signal.aborted) return;
            lapse.why = { code: VIEWER_CLOSE.restart, reason: "stream cap" };
            lapsed.abort();
          },
          Math.max(0, binding.expiresAt - performance.now()),
        )
      : undefined;
    capTimer?.unref();
    return { recheck, capTimer };
  }

  private async settleSendFailure(
    end: WsEnd,
    stream: DeviceStream,
    failed: unknown,
    binding: StreamBinding | undefined,
  ): Promise<number> {
    // any refused send ends the whole pipe: a message too big for the stream's frames is
    // 1009; otherwise the stream's own close decides (closing it again keeps its reason)
    if (isTooBig(failed)) {
      stream.close("message too big");
      end.close(VIEWER_CLOSE.tooBig, "message too big for the device stream");
      return VIEWER_CLOSE.tooBig;
    }
    stream.close("send failed");
    const { reason } = await stream.closed;
    if (reason === "cap" && binding) {
      // the send that reached a bound stream's byte cap: reconnect with a new ticket
      end.close(VIEWER_CLOSE.restart, "stream cap");
      return VIEWER_CLOSE.restart;
    }
    const closeCode = reason === "device-offline" ? VIEWER_CLOSE.offline : VIEWER_CLOSE.gone;
    end.close(closeCode, reason === "device-offline" ? "device-offline" : "stream closed");
    return closeCode;
  }

  private async settleViewerClose(
    end: WsEnd,
    stream: DeviceStream,
    record: DeviceStreamTicket,
    settled: SettledViewer,
    binding: StreamBinding | undefined,
    life: AbortController,
    lapse: ViewerLapse,
  ): Promise<number> {
    if (settled.side === "send" && settled.failed !== undefined && !life.signal.aborted) {
      return this.settleSendFailure(end, stream, settled.failed, binding);
    }
    if (settled.side === "viewer" || settled.side === "send" || life.signal.aborted) {
      stream.close("viewer closed");
      return (await end.closed).code;
    }
    if (settled.side === "lapsed") {
      const why = lapse.why ?? { code: VIEWER_CLOSE.badTicket, reason: "access revoked" };
      stream.close("viewer access revoked");
      end.close(why.code, why.reason);
      return why.code;
    }
    if (settled.side === "stream" && settled.reason === "cap" && binding) {
      // a bound stream past its byte cap: reconnect with a new ticket
      end.close(VIEWER_CLOSE.restart, "stream cap");
      return VIEWER_CLOSE.restart;
    }
    if (settled.side === "stream") {
      const closeCode =
        settled.reason === "device-offline" ? VIEWER_CLOSE.offline : VIEWER_CLOSE.gone;
      end.close(
        closeCode,
        settled.reason === "device-offline" ? "device-offline" : "stream closed",
      );
      return closeCode;
    }
    // the hold yielded to a lifecycle change: gone with the instance, else reconnect
    stream.close("device lifecycle change");
    const closeCode = (await this.instanceRunning(record.deviceId, record.orgId))
      ? VIEWER_CLOSE.restart
      : VIEWER_CLOSE.gone;
    end.close(closeCode, "device lifecycle change");
    return closeCode;
  }

  /**
   * Opens the service's stream on this replica and pipes it to `end` until any side closes.
   * `ticketId` is set for a viewer that reached this replica directly (a machine that moved
   * meanwhile is hopped to); null for a hop, which never hops again.
   */
  private async openLocal(
    end: WsEnd,
    record: DeviceStreamTicket,
    ticketId: string | null,
    boundTicketId: string,
  ): Promise<void> {
    const first = await this.access.ticketCheck(record);
    if (first !== "stands") {
      if (first === "provider_off") end.close(VIEWER_CLOSE.gone, "provider unavailable");
      else end.close(VIEWER_CLOSE.badTicket, "invalid ticket");
      return;
    }
    const life = new AbortController();
    void end.closed.then(() => life.abort());
    // the provider knows the service by its id: the ticket's extension and service name
    const service = deviceServiceId(record.extension, record.service);
    const held = await this.acquireHold(end, record, boundTicketId, service, life);
    if (held === null) return;
    const { hold, binding } = held;
    const stream = await this.openDeviceStream(end, record, ticketId, service, hold, binding, life);
    if (stream === null) return;

    const started = Date.now();
    let viewed = false;
    let closeCode: number = VIEWER_CLOSE.normal;
    // the record is checked again while the viewer lives: a lapsed access ends the view
    const lapsed = new AbortController();
    const lapse: ViewerLapse = { why: null };
    const { recheck, capTimer } = this.startAccessWatchers(record, binding, lapsed, lapse);
    try {
      if (!end.isOpen) {
        stream.close("viewer closed");
        return;
      }
      await audit(this.kdb.db, {
        actorAccountId: record.accountId,
        orgId: record.orgId,
        action: "browser.view",
        target: record.deviceId,
        detail: {
          deviceId: record.deviceId,
          service: record.service,
          extension: record.extension,
          conversationId: record.conversationId,
        },
      });
      viewed = true;
      const inbound = bindViewerStream(
        record,
        async () => (await this.access.ticketCheck(record)) === "stands",
        (m) => stream.send(m),
      ).then(
        () => {
          if (!end.isOpen || life.signal.aborted || hold.signal.aborted || lapsed.signal.aborted)
            return { failed: undefined };
          void pump(stream.messages, end);
          return pump(
            end.messages,
            stream,
            record.browserScopeId
              ? async (m) => {
                  if (
                    viewerActivity(m) &&
                    (await this.access.ticketCheck(record, true)) !== "stands"
                  )
                    throw new Error("Viewer authority expired");
                }
              : undefined,
          );
        },
        (failed: unknown) => ({ failed: failed ?? new Error("send failed") }),
      );
      const settled = await Promise.race<SettledViewer>([
        end.closed.then(() => ({ side: "viewer" as const })),
        stream.closed.then((c) => ({ side: "stream" as const, reason: c.reason })),
        abortedOf(hold.signal).then(() => ({ side: "hold" as const })),
        abortedOf(lapsed.signal).then(() => ({ side: "lapsed" as const })),
        // the browser's messages end only with the socket: a failed send is the one news here
        inbound.then((r) => ({ side: "send" as const, failed: r.failed })),
      ]);
      closeCode = await this.settleViewerClose(end, stream, record, settled, binding, life, lapse);
    } finally {
      clearInterval(recheck);
      clearTimeout(capTimer);
      stream.close("viewer closed");
      await hold.release();
      if (viewed) {
        await audit(this.kdb.db, {
          actorAccountId: record.accountId,
          orgId: record.orgId,
          action: "browser.view_closed",
          target: record.deviceId,
          detail: {
            deviceId: record.deviceId,
            service: record.service,
            durationMs: Date.now() - started,
            code: closeCode,
          },
        }).catch((err: unknown) =>
          this.log.warn("cannot audit a closed device stream viewer", {
            deviceId: record.deviceId,
            error: errMsg(err),
          }),
        );
      }
    }
  }

  private async instanceRunning(deviceId: string, orgId: string): Promise<boolean> {
    const row = await this.kdb.db
      .selectFrom("device_instances")
      .select("status")
      .where("device_id", "=", deviceId)
      .where("org_id", "=", orgId)
      .executeTakeFirst()
      .catch(() => undefined);
    return row?.status === "running";
  }
}
