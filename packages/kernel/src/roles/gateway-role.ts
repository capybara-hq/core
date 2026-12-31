import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { CHANNEL_CHANGED_TOPIC } from "../channels/connections.service.js";
import { ChannelSupervisor } from "../channels/supervisor.js";
import { ChannelWebhooks } from "../channels/webhook.js";
import {
  DEVICE_PROVIDER_OFF_TOPIC,
  type DeviceProviderOffNotice,
} from "../device-access/host-service-stop.js";
import { DeviceStreamViewers } from "../device-access/viewer.js";
import { viewerThrottleOn } from "../device-access/viewer-routes.js";
import { DialInGateway } from "../dial-in/gateway.js";
import { SessionReadServer } from "../dial-in/session-read-server.js";
import { ExtensionHost } from "../extensions/host.js";
import type { GatewayRoutes } from "../http/gateway-routes.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { CredentialThrottler } from "../infra/throttler/credential-throttler.js";
import { KERNEL_BUS } from "../infra/tokens.js";

/**
 * The gateway role's parts, driven by `KernelLifecycle` at fixed points of its start order and
 * stop phases: the channel long-connection supervisor (leader election and share) and the webhook
 * inbound (its raw Fastify route, {@link routes}, and its runtime cache's invalidation), and the
 * device connections ({@link DialInGateway}, `GET /device/connect`) and the device stream viewers
 * ({@link DeviceStreamViewers}, `GET /device/stream`). Provided
 * only by `GatewayModule`, so a process without the gateway role has none of them.
 */
@Injectable()
export class GatewayRole {
  /** The supervisor's subscription to extension instance changes. */
  private unwatchPlugins: (() => void) | undefined;
  private unwatchWebhooks: (() => void) | undefined;
  /** The webhook cache's `channel.changed` subscription (a field: a test replaces it). */
  private unsubscribeWebhooks: (() => Promise<void>) | undefined;
  /** Device restart wakeups and provider switch-off notices. */
  private unsubscribeRestart: (() => Promise<void>) | undefined;
  private unsubscribeProviderOff: (() => Promise<void>) | undefined;
  /** The supervisor was started: the runs phase stops it. */
  private supervisorStarted = false;

  constructor(
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ExtensionHost) private readonly host: ExtensionHost,
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "subscribe">,
    @Inject(ChannelSupervisor) private readonly supervisor: ChannelSupervisor,
    @Inject(ChannelWebhooks) private readonly webhooks: ChannelWebhooks,
    @Inject(SessionReadServer) private readonly reads: SessionReadServer,
    @Inject(DialInGateway) private readonly devices: DialInGateway,
    @Inject(DeviceStreamViewers) private readonly viewers: DeviceStreamViewers,
    @Inject(CredentialThrottler) private readonly throttler: CredentialThrottler,
  ) {}

  /**
   * The gateway role's HTTP routes (the channel webhook, the device connection, the device stream
   * viewer), registered when the app is built.
   */
  routes(): GatewayRoutes {
    const config = this.config.get();
    return {
      webhooks: this.webhooks,
      webhookMaxBodyBytes: config.channels.webhookMaxBodyBytes,
      devices: {
        gateway: this.devices,
        reads: this.reads,
        throttler: this.throttler,
        maxFrameBytes: config.devices.dialIn.maxFrameBytes,
        streams: {
          viewers: this.viewers,
          // per-client limit only when the client address is known (ruling R23)
          ...(viewerThrottleOn(config.http.trustProxy) && { throttler: this.throttler }),
        },
      },
    };
  }

  /**
   * Starts the supervisor and the webhook cache invalidation (after the extension load).
   * `checkpoint` throws when a stop began meanwhile.
   */
  async start(checkpoint: () => void): Promise<void> {
    const supervisor = this.supervisor;
    this.supervisorStarted = true;
    await supervisor.start();
    // An extension instance revoked or replaced: hand back the long connections it holds and
    // elect again on the new instance (C17)
    this.unwatchPlugins = this.host.onChange((plugin) => supervisor.pluginChanged(plugin));
    checkpoint();
    // The webhook runtime cache is read-through only: drop entries on every connection change and
    // whenever a plugin instance changes
    const webhooks = this.webhooks;
    this.unsubscribeWebhooks = await this.bus.subscribe(CHANNEL_CHANGED_TOPIC, (payload) => {
      const id = (payload as { connectionId?: unknown } | null)?.connectionId;
      if (typeof id === "string") webhooks.invalidate(id);
    });
    this.unwatchWebhooks = this.host.onChange(() => webhooks.invalidateAll());
    checkpoint();
    // A device provider switched off: the machines this replica holds of its devices are closed
    // (4004); each connection's own checks cover a notice missed here
    const devices = this.devices;
    this.unsubscribeProviderOff = await this.bus.subscribe(DEVICE_PROVIDER_OFF_TOPIC, (payload) => {
      const n = payload as Partial<DeviceProviderOffNotice> | null;
      if (typeof n?.provider !== "string") return;
      void devices.providerOff({
        provider: n.provider,
        orgId: typeof n.orgId === "string" ? n.orgId : null,
      });
    });
    checkpoint();
    this.unsubscribeRestart = await this.bus.subscribe("device.restart-wakeup", (payload) => {
      devices.restartWakeup(payload);
    });
    checkpoint();
  }

  /** The channel long connections this process holds (replica presence). */
  channelsHeld(): number {
    return this.supervisor.heldCount();
  }

  /** The device sockets open on this process (replica presence). */
  devicesConnected(): number {
    return this.devices.connectionCount();
  }

  /** Stops watching extension instance changes (the stop's first step). */
  unwatch(): void {
    this.unwatchPlugins?.();
    this.unwatchWebhooks?.();
  }

  /** Stop the webhook and device bus subscriptions before closing sockets. */
  async unsubscribe(): Promise<void> {
    await Promise.all([
      this.unsubscribeWebhooks?.() ?? Promise.resolve(),
      this.unsubscribeRestart?.() ?? Promise.resolve(),
      this.unsubscribeProviderOff?.() ?? Promise.resolve(),
    ]);
  }

  /**
   * Closes the device stream viewers (1001: the panels reconnect with a new ticket), then the
   * device connections (1001) and hands their leases back, before the HTTP server closes (the
   * machines reconnect to another gateway replica). Viewers first, so a viewer of a local device
   * learns of the shutdown rather than of its machine going offline.
   */
  async stopDevices(): Promise<void> {
    this.reads.stop();
    await this.viewers.stop();
    await this.devices.stop();
  }

  /**
   * The runs phase: the supervisor aborts its connects and hands back its leases (undefined: never
   * started).
   */
  stopSupervisor(): Promise<void> | undefined {
    return this.supervisorStarted ? this.supervisor.stop() : undefined;
  }
}
