import { Inject, Injectable, Optional } from "@nestjs/common";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import {
  type DockerProfile,
  type DockerRoute,
  dockerNames,
  stopDockerLaunches,
} from "../provider-transports/docker.js";
import type { AttestAnswer, EngineRuntime } from "./attest-answer.js";
import { GuardConnection } from "./connection.js";
import { DeviceEnginePairings } from "./pairings.js";
import { refuseRoute } from "./refusal.js";
import {
  configuredEngineSettings,
  type DockerRouteOptions,
  type EnginePlacement,
  type PinnedImages,
  Route,
  requirementOf,
} from "./route-session.js";
import {
  DIGEST_REF,
  MAX_AGENT_STDIN,
  MAX_AGENT_STDOUT,
  MAX_PULL_LINE,
  UUID,
} from "./route-wire.js";

export type { DockerRouteOptions, EnginePlacement, PinnedImages };
export { MAX_AGENT_STDIN, MAX_AGENT_STDOUT, MAX_PULL_LINE };

/**
 * Kernel test seam (`KernelAppOptions.overrides` only, never config): returns true to accept a
 * guard that runs with DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS. Absent, as in every
 * production kernel, such a guard is refused `test_source_flag`.
 */
export const DEVICE_ENGINE_TEST_SOURCE = Symbol("DEVICE_ENGINE_TEST_SOURCE");

/** What C5 hands `dockerTransport`: the route and the runtime its profile must use. */
export interface OpenedDockerRoute {
  route: DockerRoute;
  runtime: EngineRuntime;
  /** Ends the route's connection; idempotent. */
  close: () => void;
  /** Whether the route's one connection can still carry requests (false before the first dial). */
  isOpen: () => boolean;
}

/**
 * Builds the production {@link DockerRoute} per dispatch (spec §5: no state outlives it). The
 * placement policy and the configuration are checked before any dial. C5 wires it into the
 * isolated broker's `effective` resolver and the in-process dispatch.
 */
@Injectable()
export class DeviceEngineRoutes {
  constructor(
    @Inject(DeviceEnginePairings) private readonly pairings: DeviceEnginePairings,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Optional()
    @Inject(DEVICE_ENGINE_TEST_SOURCE)
    private readonly acceptTestSource?: () => boolean,
  ) {}

  async open(options: DockerRouteOptions): Promise<OpenedDockerRoute> {
    options.signal.throwIfAborted();
    const required = await requirementOf(options.placement);
    if (!required) refuseRoute("placement_refused");
    const settings = configuredEngineSettings(this.config);
    if (!settings) refuseRoute("route_unconfigured");
    if (
      !DIGEST_REF.test(options.images.sandbox) ||
      !DIGEST_REF.test(options.images.egress) ||
      !UUID.test(options.deviceId) ||
      !/^cap-[a-z0-9][a-z0-9_.-]{0,62}$/.test(options.egressNetwork) ||
      options.egressNetwork.startsWith("cap-device-")
    )
      refuseRoute("request_refused");
    const route = new Route(
      this.pairings,
      this.config,
      { ...options, images: { ...options.images } },
      settings.origin,
      settings.deploymentId,
      required.runtime,
      this.acceptTestSource,
    );
    const row = await this.pairings.read();
    if (row) route.engineId = row.engine_id;
    // No record yet: this route's first attest is the automatic first enrollment (or refuses).
    else await route.attest(options.signal);
    const docker: DockerRoute = {
      origin: route.origin,
      engineId: route.engineId,
      deploymentId: route.deploymentId,
      attest: (signal) => route.attest(signal),
      send: (wire, signal) => route.send(wire, signal),
      attach: (wire, stdin, signal) => route.attach(wire, stdin, signal),
      bind: options.bind,
      secret: options.secret,
    };
    return {
      route: docker,
      runtime: required.runtime,
      close: () => route.close(),
      isOpen: () => route.open,
    };
  }

  /** Never return this route to a caller. It cannot enroll, publish or unpause. */
  async stopLaunches(
    profile: DockerProfile,
    tags: readonly string[],
    signal: AbortSignal,
    check: () => Promise<void>,
  ) {
    await check();
    const settings = configuredEngineSettings(this.config);
    const pair = await this.pairings.read();
    const i = profile.identity;
    if (
      !settings ||
      !pair ||
      pair.engine_id !== i.engineId ||
      pair.deployment_id !== i.deploymentId ||
      settings.deploymentId !== i.deploymentId
    )
      refuseRoute("engine_changed");
    const deny = (): never => refuseRoute("request_refused");
    const route = new Route(
      this.pairings,
      this.config,
      {
        placement: null,
        images: { sandbox: profile.image, egress: profile.egressImage },
        deviceId: i.deviceId,
        egressNetwork: profile.egress.network,
        bind: deny,
        secret: deny,
        signal,
      },
      settings.origin,
      settings.deploymentId,
      profile.runtime,
      this.acceptTestSource,
      {
        required: { mode: pair.mode, runtime: profile.runtime },
        name: dockerNames(i.deviceId, i.generation).container,
        tags,
      },
    );
    route.engineId = i.engineId;
    try {
      await stopDockerLaunches(
        {
          engineId: i.engineId,
          deploymentId: i.deploymentId,
          origin: settings.origin,
          attest: (s) => route.attest(s),
          send: (wire, s) => route.send(wire, s),
          attach: (wire, stdin, s) => route.attach(wire, stdin, s),
          bind: deny,
          secret: deny,
        },
        profile,
        tags,
        check,
        signal,
      );
    } finally {
      route.close();
    }
  }

  /**
   * One measurement for `capybara device-engine enroll`: a fresh connection, the attest, closed
   * again. No placement policy and no record comparison: the operator decides from what it shows.
   */
  async measure(signal: AbortSignal): Promise<AttestAnswer> {
    const settings = configuredEngineSettings(this.config);
    if (!settings) refuseRoute("route_unconfigured");
    const connection = await GuardConnection.open(settings.origin, signal);
    try {
      return await connection.attest(settings.secret, signal);
    } finally {
      connection.close();
    }
  }
}
