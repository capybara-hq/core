import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { serviceRequestTimeout } from "../../../sandbox/service-request-budget.js";
import {
  BLOCKED_HOST_LIMITS,
  DEVICE_TRANSFER_CHUNK,
  type DeviceAccessReply,
  parseBlockedHostsReport,
  parseEnsureService,
  parseLoopbackPortsToolRequest,
  parseServiceRequest,
  parseServiceStatus,
  parseSiteAccessRequest,
  parseSiteGrantsRequest,
  parseSiteGrantsResult,
} from "../codecs/device-access.js";
import type { Invocation } from "../lanes.js";
import type { Transfer } from "../service-upload.js";
import { answer, type Dispatch, liveCall, refuse, remainingMs } from "./common.js";
import { readListing } from "./listing.js";
import { bytesReply, roomBesides, type TransferBudget, takeUpload } from "./transfers.js";

/** Per invocation: the `reportBlockedHosts` frames and hosts taken so far. */
const reported = new WeakMap<Invocation, { frames: number; hosts: number }>();

export function toolMethods(
  ctx: KernelExtensionContext,
  api: () => NonNullable<KernelExtensionContext["deviceAccess"]>,
  budget: TransferBudget,
): Record<string, Dispatch> {
  return {
    "deviceAccess.request": async (args, org, scope, signal) => {
      if (args.length < 1 || args.length > 2) return refuse();
      const frame = parseServiceRequest(args[0]);
      const { call, identity } = liveCall(scope, org, frame.call, "accept", ctx.log);
      // A watcher only reads a running service (the backend runs its requests so too).
      if (identity.watch && frame.ifRunning !== true) return refuse();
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
      // Room for the answer is checked before dispatch. Past dispatch, `overloaded` (the
      // replica's budget cannot hold the answer) does not mean the request was not sent.
      if (!roomBesides(scope, upload)) {
        upload?.release();
        return refuse();
      }
      try {
        const reply = await answer(
          scope,
          signal,
          () =>
            api().request(call, {
              service: frame.service,
              body,
              // never past the invocation's own deadline
              timeoutMs: serviceRequestTimeout(frame.timeoutMs, remainingMs(scope, ctx.log)),
              ...(frame.ifRunning !== undefined && { ifRunning: frame.ifRunning }),
            }),
          undefined,
          ctx.log,
        );
        // the backend settled: its body is no longer held
        // frees the transfer's sink budget before the answer reserves its own (idempotent; the
        // finally below covers the throwing paths)
        upload?.release();
        if (!reply.ok) return reply;
        return bytesReply(scope, reply.value, budget);
      } finally {
        upload?.release();
      }
    },
    "deviceAccess.ensureService": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const frame = parseEnsureService(args[0]);
      const { call, identity } = liveCall(scope, org, frame.call, "refuse", ctx.log);
      // a watcher never starts a service (a second line: its scope carries no tool call)
      if (identity.watch) return refuse();
      const total = frame.spec.files.reduce((sum, [, size]) => sum + size, 0);
      if ((total === 0) !== (frame.upload === undefined)) return refuse();
      const upload =
        frame.upload === undefined ? undefined : takeUpload(scope, frame.upload, total);
      try {
        const files: Record<string, Uint8Array> = Object.create(null);
        let offset = 0;
        for (const [path, size] of frame.spec.files) {
          // views of the reserved upload: nothing writes to it once it is taken
          files[path] = (upload?.data ?? new Uint8Array(0)).subarray(offset, offset + size);
          offset += size;
        }
        const reply = await answer(
          scope,
          signal,
          () => api().ensureService(call, { ...frame.spec, files }),
          undefined,
          ctx.log,
        );
        if (!reply.ok) return reply;
        return { ok: true, value: parseServiceStatus(reply.value) } satisfies DeviceAccessReply;
      } finally {
        upload?.release();
      }
    },
    "deviceAccess.reportBlockedHosts": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const report = parseBlockedHostsReport(args[0]);
      const { call, identity } = liveCall(scope, org, report.call);
      const taken = reported.get(scope) ?? { frames: 0, hosts: 0 };
      reported.set(scope, taken);
      taken.frames += 1;
      // A frame past a limit is dropped: a report is an observation, never a result or a grant.
      if (
        taken.frames > BLOCKED_HOST_LIMITS.frames ||
        taken.hosts + report.hosts.length > BLOCKED_HOST_LIMITS.hosts
      )
        return { ok: true } satisfies DeviceAccessReply;
      taken.hosts += report.hosts.length;
      // A watcher's reports reach no call result, as in process.
      if (identity.watch) return { ok: true } satisfies DeviceAccessReply;
      return answer(
        scope,
        signal,
        () => api().reportBlockedHosts(call, report.hosts, report.opts),
        undefined,
        ctx.log,
      );
    },
    "deviceAccess.requestSiteAccess": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseSiteAccessRequest(args[0]);
      const { call, identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      return answer(
        scope,
        signal,
        () => api().requestSiteAccess(call, request.ask),
        undefined,
        ctx.log,
      );
    },
    "deviceAccess.siteGrants": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseSiteGrantsRequest(args[0]);
      const { identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      // The acting account and the exact conversation of the live call, never the scheduling
      // owner and never a field the child sent.
      const reply = await answer(
        scope,
        signal,
        () =>
          api().siteGrants({
            orgId: identity.orgId,
            accountId: identity.accountId,
            conversationId: identity.conversationId,
            service: request.service,
          }),
        undefined,
        ctx.log,
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseSiteGrantsResult(reply.value ?? null) };
    },
    // Through the invocation's LoopbackListing: bound once to the live call (its own object), the
    // owner's conversation, root and bound device, then every read compared, rechecked and
    // published only while all of it still holds (isolated browser device listing design).
    "deviceAccess.loopbackPorts": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseLoopbackPortsToolRequest(args[0]);
      const { call, identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      return readListing(ctx, scope, signal, request.service, {
        entry: "tool",
        origin: call,
        orgId: identity.orgId,
        accountId: identity.accountId,
        conversationId: identity.conversationId,
        source: () => ({
          kind: "tool",
          origin: call,
          toolCall: {
            orgId: identity.orgId,
            accountId: identity.accountId,
            conversationId: identity.conversationId,
            rootConversationId: identity.rootConversationId,
          },
        }),
        root: identity.rootConversationId,
      });
    },
  };
}
