import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { serviceRequestTimeout } from "../../../sandbox/service-request-budget.js";
import {
  DEVICE_TRANSFER_CHUNK,
  type DeviceAccessReply,
  parseHostEnsure,
  parseHostRequest,
  parsePersonalDevices,
  parsePersonalDevicesRequest,
  parseServiceStatus,
} from "../codecs/device-access.js";
import type { Transfer } from "../service-upload.js";
import {
  answer,
  type BrokerRefusalLogger,
  type Dispatch,
  personOwner,
  personUse,
  refuse,
  remainingMs,
} from "./common.js";
import { bytesReply, roomBesides, type TransferBudget, takeUpload } from "./transfers.js";

/**
 * The host service methods of a person invocation (5.1e PR 4p): each runs the revision's own
 * `ctx.deviceAccess` with the kernel's person handle in place of the child's reference
 * ({@link personUse}); the backend runs its full host admission (declared host service, enabled
 * extension, live personal device, consent, the revision's grant). A call that outlives its
 * invocation is refused with it: nothing here is detached.
 */
export function personMethods(
  api: () => NonNullable<KernelExtensionContext["deviceAccess"]>,
  budget: TransferBudget,
  log?: BrokerRefusalLogger,
): Record<string, Dispatch> {
  return {
    "deviceAccess.personalDevices": async (args, org, scope, signal, requester) => {
      if (args.length !== 1) return refuse();
      const sent = parsePersonalDevicesRequest(args[0]);
      const owner = personOwner(scope, org, requester, log);
      // only the invocation's own person (wiring design, "Methods and scopes")
      if (sent.orgId !== owner.orgId || sent.accountId !== owner.accountId) return refuse();
      const reply = await answer(scope, signal, () => api().personalDevices(owner), undefined, log);
      if (!reply.ok) return reply;
      return { ok: true, value: parsePersonalDevices(reply.value) } satisfies DeviceAccessReply;
    },
    "deviceAccess.ensureHostService": async (args, org, scope, signal, requester) => {
      if (args.length !== 1) return refuse();
      const frame = parseHostEnsure(args[0]);
      const at = personUse(scope, org, requester, frame.at, log);
      const total = frame.spec.files.reduce((sum, [, size]) => sum + size, 0);
      if ((total === 0) !== (frame.upload === undefined)) return refuse();
      const upload =
        frame.upload === undefined ? undefined : takeUpload(scope, frame.upload, total);
      try {
        const files: Record<string, Uint8Array> = Object.create(null);
        let offset = 0;
        for (const [path, size] of frame.spec.files) {
          files[path] = (upload?.data ?? new Uint8Array(0)).subarray(offset, offset + size);
          offset += size;
        }
        const reply = await answer(
          scope,
          signal,
          () => api().ensureHostService(at, { ...frame.spec, files }),
          "ensureHostService",
          log,
        );
        if (!reply.ok) return reply;
        return { ok: true, value: parseServiceStatus(reply.value) } satisfies DeviceAccessReply;
      } finally {
        upload?.release();
      }
    },
    "deviceAccess.hostRequest": async (args, org, scope, signal, requester) => {
      if (args.length < 1 || args.length > 2) return refuse();
      const frame = parseHostRequest(args[0]);
      const at = personUse(scope, org, requester, frame.at, log);
      let body: Uint8Array = new Uint8Array(0);
      let upload: Transfer | undefined;
      if (frame.upload !== undefined) {
        if (args.length !== 1) return refuse();
        upload = takeUpload(scope, frame.upload);
        body = upload.data;
      } else if (args.length === 2) {
        const inline = args[1];
        if (
          !(inline instanceof Uint8Array) ||
          inline.byteLength === 0 ||
          inline.byteLength > DEVICE_TRANSFER_CHUNK
        )
          return refuse();
        body = Uint8Array.from(inline);
      }
      if (!roomBesides(scope, upload)) {
        upload?.release();
        return refuse();
      }
      try {
        const reply = await answer(
          scope,
          signal,
          () =>
            api().hostRequest(at, {
              service: frame.service,
              body,
              timeoutMs: serviceRequestTimeout(frame.timeoutMs, remainingMs(scope, log)),
              ...(frame.ifRunning !== undefined && { ifRunning: frame.ifRunning }),
            }),
          undefined,
          log,
        );
        upload?.release();
        if (!reply.ok) return reply;
        return bytesReply(scope, reply.value, budget);
      } finally {
        upload?.release();
      }
    },
  };
}
