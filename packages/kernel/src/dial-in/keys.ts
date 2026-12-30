/**
 * Redis keys and bus topics of the connected-machine relay (environments spec §6, §13). Every key
 * is per device (or per request); writers set a TTL on each.
 */

/** The lease of the replica holding the machine's connection: `capk:device-lease:<deviceId>`. */
export const deviceLeaseKey = (deviceId: string): string => `capk:device-lease:${deviceId}`;

/**
 * The internal address (`gateway.internalUrl`, or `http://<http.host or hostname>:<port>`) of the gateway
 * replica holding the machine's connection, as `{ token, address }` with the holder's lease token:
 * `capk:device-holder-addr:<deviceId>`. Written by the holder next to its lease, with a TTL, and
 * read only while the lease still has that token; another replica hops a device stream there.
 */
export const deviceHolderAddrKey = (deviceId: string): string =>
  `capk:device-holder-addr:${deviceId}`;

/** The list of requests waiting for the machine: `capk:device-req:<deviceId>`. */
export const deviceReqKey = (deviceId: string): string => `capk:device-req:${deviceId}`;

/** The result of one request: `capk:device-res:<requestId>`. */
export const deviceResKey = (requestId: string): string => `capk:device-res:${requestId}`;

/** The prefix of {@link deviceTakenKey} (the holder's Lua script builds the key from it). */
export const DEVICE_TAKEN_PREFIX = "capk:device-taken:";

/**
 * A request the holder forwarded to a machine: `capk:device-taken:<requestId>` → the device
 * id. Only a result for a taken request of the socket's own device is accepted.
 */
export const deviceTakenKey = (requestId: string): string => `${DEVICE_TAKEN_PREFIX}${requestId}`;

/** A new request for the machine of the device. */
export const deviceReqTopic = (deviceId: string): string => `device.req.${deviceId}`;

/** The result of one request is ready. */
export const deviceResTopic = (requestId: string): string => `device.res.${requestId}`;

/** Another replica took the machine's connection over. */
export const deviceTakeoverTopic = (deviceId: string): string => `device.takeover.${deviceId}`;

/** The machine's credential was revoked: its connection is closed. */
export const deviceRevokedTopic = (deviceId: string): string => `device.revoked.${deviceId}`;

/**
 * Negotiated transport (`{ connectionId, maxFrameBytes }`) of the connection holding one lease
 * token; expires with the connection.
 */
export const deviceTransportKey = (deviceId: string, connectionId: string): string =>
  `capk:device-transport:${deviceId}:${connectionId}`;

/** Private restart negotiation, valid only alongside this lease's ordinary transport. */
export const deviceRestartKey = (deviceId: string, token: string): string =>
  `capk:device-restart-transport:${deviceId}:${token}`;

/** Best-effort nudge only. Stream delivery always rereads the durable authority epoch. */
export const deviceStreamCheckTopic = (deviceId: string): string =>
  `device.stream-check.${deviceId}`;
