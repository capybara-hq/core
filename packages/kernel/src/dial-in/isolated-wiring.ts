import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { installBootDeviceCalls } from "../sandbox/isolated-device-calls.js";
import { SandboxLeases } from "../sandbox/leases.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { DialInAccess } from "./access.js";
import { DialInRelay } from "./relay.js";

/**
 * The isolated device-local path as every replica runs it (5.3a, M1: the seam made production
 * wiring). At boot the relay's isolated capture, the bound host entry (`installBootDeviceCalls`,
 * with this replica's gateway streams and `SandboxService.deviceLimits` for the create check) and
 * the providers' isolated wrap are installed; a gateway replica installs its isolated serving
 * itself (`DialInGateway.onApplicationBootstrap`).
 *
 * Nothing reaches it until an execution decision places a device-local revision isolated: before
 * the 5.3a marking, the provider's forcing key holds every released revision in process, and the
 * admission refuses an isolated `device-provider@2` whose transports are not all marked.
 */
@Injectable()
export class IsolatedDeviceWiring implements OnApplicationBootstrap, OnApplicationShutdown {
  private relayInstallation: ReturnType<DialInRelay["installIsolated"]> | undefined;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(DialInRelay) private readonly relay: DialInRelay,
    @Inject(SandboxLeases) private readonly leases: SandboxLeases,
    @Inject(DialInAccess) private readonly access: DialInAccess,
    @Inject(SandboxService) private readonly sandbox: SandboxService,
    @Inject(DeviceProviders) private readonly providers: DeviceProviders,
  ) {}

  onApplicationBootstrap(): void {
    const relay = this.relay.installIsolated(this.kdb);
    this.relayInstallation = relay;
    this.providers.installIsolated(
      installBootDeviceCalls(
        this.kdb,
        relay,
        this.leases,
        (id, body, signal, expected) => this.access.openStream(id, body, signal, expected),
        (device) => this.sandbox.deviceLimits(device),
      ),
    );
  }

  /** The relay's boot installation ends with the process: its controller aborts every capture. */
  onApplicationShutdown(): void {
    this.relayInstallation?.dispose();
    this.relayInstallation = undefined;
  }
}
