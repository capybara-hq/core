import {
  DeviceOfflineError,
  type DeviceStream,
  DialInStreamElsewhereError,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope, withOrgScope } from "../infra/database/org-scope.js";
import { DialInRelay, type DialInRequestOptions } from "./relay.js";

/** Only the gateway can choose a connection. A caller may restrict a match. */
export function expectedConnection(id: unknown): string | undefined {
  if (id === undefined) return undefined;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
    throw new TypeError("Invalid dial-in connection ID");
  return id;
}

/** What opens streams on the machine sockets this process holds (`DialInGateway`). */
export interface DialInStreamOpener {
  openStream(
    deviceId: string,
    body: unknown,
    signal: AbortSignal,
    expectedConnectionId?: string,
  ): Promise<DeviceStream>;
}

/**
 * What `ctx.dialIn` is built from (`ctx/create-ctx.ts`): the relay, and the check that a device is
 * served by the calling extension. Kept below the extension host (its module imports nothing but
 * the global infrastructure), so the host can build every extension's `ctx` from it.
 */
@Injectable()
export class DialInAccess {
  /**
   * The gateway of this process, when it runs the gateway role: it registers itself at
   * construction (`DialInGateway` sits above this module, so it cannot be injected here).
   */
  private streams: DialInStreamOpener | undefined;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(DialInRelay)
    private readonly relay: Pick<DialInRelay, "request" | "online" | "capacity" | "stop">,
  ) {}

  /**
   * The org of a live device served by this provider, if the provider is enabled there.
   * An org-bound call can only find a device of its own org. Deployment callbacks resolve the
   * owner from the registered device before entering its org. The full availability check
   * (valid org and effective config) runs at the machine's hello.
   */
  async servedOrg(plugin: string, deviceId: string): Promise<string | undefined> {
    const scope = currentScope();
    const find = () =>
      this.kdb.db
        .selectFrom("devices as d")
        .innerJoin("orgs as o", "o.id", "d.org_id")
        .select("d.org_id")
        .where("d.id", "=", deviceId)
        .where("d.provider", "=", plugin)
        .where("d.deleted_at", "is", null)
        .where("o.deleted_at", "is", null);
    const device =
      scope?.kind === "org"
        ? await find().where("d.org_id", "=", scope.orgId).executeTakeFirst()
        : await asPlatform("resolve the device served by a dial-in provider", () =>
            find().executeTakeFirst(),
          );
    if (device === undefined) return undefined;
    const orgId = device.org_id;
    const enabled = await withOrgScope(orgId, () => isExtensionEnabled(this.kdb.db, orgId, plugin));
    return enabled ? orgId : undefined;
  }

  /** {@link DialInRelay.request} with only the options an extension may pass. */
  request(
    deviceId: string,
    body: unknown,
    opts: Pick<DialInRequestOptions, "timeoutMs" | "signal" | "expectedConnectionId">,
  ): Promise<unknown> {
    const expectedConnectionId = expectedConnection(opts.expectedConnectionId);
    return this.relay.request(deviceId, body, {
      timeoutMs: opts.timeoutMs,
      ...(expectedConnectionId !== undefined && { expectedConnectionId }),
      ...(opts.signal !== undefined && { signal: opts.signal }),
    });
  }

  online(deviceId: string): Promise<boolean> {
    return this.relay.online(deviceId);
  }

  capacity(deviceId: string): Promise<{ maxFrameBytes: number } | null> {
    return this.relay.capacity(deviceId);
  }

  stop(deviceId: string, reason: "drain" | "stop"): Promise<void> {
    return this.relay.stop(deviceId, reason);
  }

  /** @internal the gateway of this process serves the streams of the sockets it holds. */
  serveStreams(opener: DialInStreamOpener): void {
    this.streams = opener;
  }

  /**
   * Opens a stream on the machine's socket, which only the gateway replica holding it can do
   * (`DialInGateway.openStream`). A process without the gateway role throws
   * `DialInStreamElsewhereError` when some replica holds the machine, `DeviceOfflineError` when
   * none does.
   */
  async openStream(
    deviceId: string,
    body: unknown,
    signal: AbortSignal,
    expectedConnectionId?: string,
  ): Promise<DeviceStream> {
    expectedConnection(expectedConnectionId);
    if (this.streams) return this.streams.openStream(deviceId, body, signal, expectedConnectionId);
    if (await this.relay.online(deviceId)) throw new DialInStreamElsewhereError(deviceId);
    throw new DeviceOfflineError(deviceId);
  }
}
