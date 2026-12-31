import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import {
  DEVICE_STREAM_HOP_ROUTE,
  DEVICE_STREAM_ROUTE,
  type DeviceStreamRoutesOptions,
  registerDeviceStreamRoutes,
} from "../device-access/viewer-routes.js";
import { ApiError, errorBody } from "../errors.js";
import { UpgradeServer, upgradeHandler } from "../http/upgrades.js";
import { isEmbedTicket } from "../ui/embed-tickets.js";
import type { DialInAdmission } from "./gateway.js";
import { READ_PATH, type ReadEndpoint, registerReadRoute } from "./session-read-route.js";

/** The device connection route (environments spec §13.4). */
export const DEVICE_CONNECT_ROUTE = "/device/connect";
/** The header carrying the dial-in protocol the program speaks (`<name>/<major>`). */
export const DEVICE_PROTOCOL_HEADER = "x-capybara-device-protocol";

/** What the route needs from the gateway (`DialInGateway`). */
export interface DeviceRoutesGateway {
  allowConnect(deviceId: string): Promise<boolean>;
  /** Who the credential stands for and the provider serving its device; null when unknown. */
  admit(credential: string): Promise<DialInAdmission>;
  /** Serves the upgraded socket (re-checks the credential with the socket paused). */
  accept(
    socket: WebSocket,
    credential: string,
    protocol: string,
    localPort?: number,
  ): Promise<void>;
}

export interface DeviceRoutesOptions {
  gateway: DeviceRoutesGateway;
  throttler: NonNullable<DeviceStreamRoutesOptions["throttler"]>;
  /** `devices.dialIn.maxFrameBytes`: a larger incoming frame closes the socket (1009). */
  maxFrameBytes: number;
  /**
   * The device stream viewer routes (`GET /device/stream`, the hop route), registered in the same
   * WebSocket scope when given (`@fastify/websocket` serves one upgrade listener per server).
   */
  streams?: DeviceStreamRoutesOptions;
  reads?: ReadEndpoint;
}

/** The routes of the gateway role that accept a WebSocket upgrade. */
export const DEVICE_UPGRADE_ROUTES: ReadonlySet<string> = new Set([
  READ_PATH,
  DEVICE_CONNECT_ROUTE,
  DEVICE_STREAM_ROUTE,
  DEVICE_STREAM_HOP_ROUTE,
]);

/** The `Bearer` credential of the request, or "". */
function bearer(req: FastifyRequest): string {
  const h = req.headers.authorization;
  const m = typeof h === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return m?.[1] ?? "";
}

/** A `<name>/<major>` protocol split in two; null for anything else. */
function protocolParts(v: string): { name: string; major: number } | null {
  const m = /^([a-z][a-z0-9-]{0,40})\/([1-9][0-9]{0,3})$/.exec(v);
  return m ? { name: m[1] as string, major: Number(m[2]) } : null;
}

/**
 * The text of a 426: the device's provider speaks `expected`, the program `spoken`. A program of
 * the same protocol family with a newer major is told the deployment is the one to upgrade; an
 * older one (or another protocol) to update the program. The program's protocol is named only
 * when it is a well-formed `<name>/<major>` (header input).
 */
export function protocolMismatchMessage(plugin: string, expected: string, spoken: unknown): string {
  const theirs = typeof spoken === "string" ? protocolParts(spoken) : null;
  const ours = protocolParts(expected);
  const said = theirs
    ? `this program speaks ${theirs.name}/${theirs.major}`
    : "this program speaks another protocol";
  const fix =
    theirs && ours && theirs.name === ours.name && theirs.major > ours.major
      ? "This deployment is older than the program; ask the platform's super admin to upgrade it, or install the program release that matches this deployment."
      : "Update the program on the machine to the release that speaks this protocol (for capybara-device: npm install -g @capybara-hq/device), then start it again.";
  return `This device is served by ${plugin}, which speaks ${expected}; ${said}. ${fix}`;
}

/**
 * Registers `GET /device/connect` (the gateway role only), and with `opts.streams` the device
 * stream viewer routes (`device-access/viewer-routes.ts`), in `scope`, outside the extension
 * routes' WebSocket scope: they upgrade on a `ws` server of their own whose `maxPayload` is
 * `opts.maxFrameBytes` (a larger frame closes the socket with 1009 before it is buffered), and
 * the root hooks of `http/upgrades.ts` refuse upgrades to any route outside
 * {@link DEVICE_UPGRADE_ROUTES} and the extension routes. Raw Fastify routes outside Nest, so
 * neither the API's `AuthGuard` nor its CSRF check applies. Before the upgrade the route checks
 * the machine credential (401 `device.credential_invalid`), then the device's provider: switched
 * off (in the org or on the deployment) is upgraded and closed at once with 4004
 * (`DEVICE_CLOSE.providerOff`), not loaded or not a dial-in provider is 403
 * `device.provider_unavailable`; then the protocol header, which must equal the provider's
 * `permissions.dialIn.protocol` (426 `device.program_outdated`, naming the provider's protocol).
 * The gateway also bounds each frame by the negotiated capacity itself.
 */
export async function registerDeviceConnectRoute(
  scope: FastifyInstance,
  opts: DeviceRoutesOptions,
): Promise<void> {
  const admitted = new WeakMap<FastifyRequest, { credential: string; protocol: string }>();
  const server = new UpgradeServer(scope, opts.maxFrameBytes);
  scope.get(
    DEVICE_CONNECT_ROUTE,
    {
      preValidation: async (req, reply) => {
        const limits = ["device-connect-ip"];
        try {
          await opts.throttler.reserve(limits, req, reply);
        } catch (e) {
          if (e instanceof ApiError && e.code === "rate_limited")
            return reply.code(429).send(errorBody(e.code, e.message));
          throw e;
        }
        const cred = bearer(req);
        // an embed ticket is refused by its type before any lookup (plan task 3.2c)
        const admission =
          cred === "" || isEmbedTicket(cred) ? null : await opts.gateway.admit(cred);
        if (admission === null) {
          return reply
            .code(401)
            .send(
              errorBody(
                "device.credential_invalid",
                "The machine credential is unknown or revoked. Run capybara-device logout, then capybara-device login.",
              ),
            );
        }
        await opts.throttler.succeeded(limits, req);
        if (!(await opts.gateway.allowConnect(admission.identity.deviceId))) {
          return reply
            .code(429)
            .send(
              errorBody("rate_limited", "Too many connections for this device. Try again later."),
            );
        }
        // switched off (in the org or on the deployment): the upgrade goes ahead and the
        // gateway closes the socket with the terminal 4004 (DialInGateway.accept), so the
        // program stops its host services instead of retrying as after a network drop
        if ("unavailable" in admission && admission.unavailable === "off") {
          const spoken = req.headers[DEVICE_PROTOCOL_HEADER];
          admitted.set(req, {
            credential: cred,
            protocol: typeof spoken === "string" ? spoken : "",
          });
          return;
        }
        if ("unavailable" in admission) {
          return reply
            .code(403)
            .send(
              errorBody(
                "device.provider_unavailable",
                "The provider serving this device cannot accept machine connections now; ask the platform's super admin to check it.",
              ),
            );
        }
        const { serving } = admission;
        const spoken = req.headers[DEVICE_PROTOCOL_HEADER];
        if (spoken !== serving.protocol) {
          return reply
            .code(426)
            .send(
              errorBody(
                "device.program_outdated",
                protocolMismatchMessage(serving.plugin, serving.protocol, spoken),
              ),
            );
        }
        admitted.set(req, { credential: cred, protocol: serving.protocol });
      },
    },
    upgradeHandler(server, (socket, req) => {
      const a = admitted.get(req);
      if (a === undefined) {
        socket.close(4400, "not authenticated");
        return;
      }
      void opts.gateway.accept(socket, a.credential, a.protocol, req.socket.localPort);
    }),
  );
  if (opts.reads) registerReadRoute(scope, opts.reads);
  if (opts.streams) await registerDeviceStreamRoutes(scope, opts.streams, server);
}
