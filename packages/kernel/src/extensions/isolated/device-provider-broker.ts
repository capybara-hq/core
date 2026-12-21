import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  DEVICE_SERVICE_MAX_MESSAGE,
  DeviceRequestNotSentError,
  type DeviceStream,
  FileSystemGoneError,
  isDeviceRequestNotSent,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  StaleFenceError,
} from "@capybara-hq/plugin-sdk";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import { isNetworkRepublishRequired } from "../../sandbox/network-republish.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import {
  type ExecCredentials,
  pinCredentials,
  resolveEnv,
} from "../../sandbox/provider-transports/credentials.js";
import {
  checkedDockerInput,
  dockerServiceMethods,
  dockerTransport,
  isDockerFrameRefusal,
} from "../../sandbox/provider-transports/docker.js";
import { e2bTransport } from "../../sandbox/provider-transports/e2b.js";
import { prepareLocal } from "../../sandbox/provider-transports/local.js";
import { untilAborted } from "../../until-aborted.js";
import { deviceControlFor } from "./child-protocol.js";
import { DeviceControls, deviceJson } from "./codecs/device-controls.js";
import {
  type DeviceCall,
  type DeviceEvidence,
  type DeviceOutcome,
  deviceProviderCodec,
  parseDeviceCall,
  parseDeviceOutcome,
} from "./codecs/device-provider.js";
import { decodeDeviceError, encodeDeviceBrokerError } from "./codecs/device-provider-errors.js";
import { CODEC_CONTROL_BYTES, checkControlReply } from "./codecs/framing.js";
import type { CodecInvocation, CodecScope, CodecSinkBudget } from "./codecs/index.js";
import { dockerOutcome } from "./device-docker-host.js";
import {
  type CloudEngine,
  type DeviceCredentialStore,
  resolveCloudCredentials,
} from "./device-provider-credentials.js";
import type { DeviceStreamHold } from "./device-provider-stream.js";
import { bounded, HTTP_EXCHANGE_WAIT_MS } from "./http-exchange.js";
import type { Invocation, IsolatedLanes } from "./lanes.js";
import { IsolatedRpcError } from "./rpc-frame.js";

type Codec = CodecInvocation<unknown, unknown>;
type Local = Parameters<typeof prepareLocal>[1];
export type DeviceEngine = Engine;
type Engine =
  | {
      kind: "device-e2b" | "device-docker";
      call: DeviceCall;
      budget?: CodecSinkBudget;
      dispatch: (
        bound: BoundDeviceCall,
        attempt: () => void,
        credentials: ExecCredentials,
      ) => Promise<unknown>;
    }
  | CloudEngine
  | ({ kind: "device-local"; budget: CodecSinkBudget } & Omit<Local, "controls" | "secretEnv">);
type Options = {
  codec: Codec;
  lanes: Pick<IsolatedLanes, "invoke">;
  store?: DeviceCredentialStore;
  /** These are host-approved command inputs, never allocation or registry credentials. */
  execInputs?: (bound: BoundDeviceCall) => ExecCredentials;
  /** Resolve the reviewed route and admitted inputs under this org's effective config.
   * No provider config field has been approved for disclosure to the child. */
  effective: (call: BoundDeviceCall) => Promise<{ engine: Engine; plaintextRequired?: boolean }>;
  /** Ordinary exec cancellation is distinct from loss of the underlying authority.
   * The kernel cancellation owner independently owes the tagged kill. */
  cancel?: AbortSignal;
  /** An openStream call: the host keeps the invocation, its tickets and the binding open. */
  hold?: DeviceStreamHold;
};
function requireBound(ok: unknown): asserts ok {
  if (!ok) throw new IsolatedRpcError("refused");
}

// An exception can itself have malformed SDK details. Never let a projection
// failure, including a hostile getter, replace the public error with a raw throw.
function publicFailure(error: unknown) {
  try {
    return encodeDeviceBrokerError(error);
  } catch {
    return encodeDeviceBrokerError(undefined);
  }
}

type Step = { step: string; localIds: readonly string[] };
type Prepared = { step: Step; dispatch: (bound: BoundDeviceCall) => Promise<unknown> };

/** Mark the attempt before anything leaves: any send may have an effect. A definite
 * "not sent" is reported back; only the first send of a call can undo the attempt. */
function attempting<A extends unknown[], R>(
  send: (...args: A) => Promise<R>,
  attempt: (sent: boolean) => void,
): (...args: A) => Promise<R> {
  return async (...args) => {
    attempt(true);
    try {
      return await send(...args);
    } catch (error) {
      if (isDeviceRequestNotSent(error)) attempt(false);
      throw error;
    }
  };
}

// The child never gets a general engine client. A cloud acceptance is not a terminal result.
function prepare(
  engine: Engine,
  bound: BoundDeviceCall,
  codec: Codec,
  credentials: ExecCredentials,
  store: DeviceCredentialStore | undefined,
  observe: (e: DeviceEvidence) => void,
  /** Called before each send that may reach the device or the engine, and again with false
   * when the transport answers that this send was definitely not sent. */
  attempt: (sent: boolean) => void,
  opened: (tickets: unknown, controls: DeviceControls) => void,
  held: BoundDeviceCall,
): Prepared {
  requireBound(
    bound.provider === engine.kind &&
      (!Object.keys(credentials).length ||
        bound.method === "exec" ||
        bound.method === "startBackground"),
  );
  if ("dispatch" in engine) {
    const { call, dispatch } = engine;
    requireBound(engine.kind !== "device-docker" || dockerServiceMethods.has(call.method));
    requireBound(call.method === bound.method && !bound.connection);
    return {
      step: {
        step: call.method,
        localIds:
          call.method === "createFileSystem" || call.method === "create" ? [] : [randomUUID()],
      },
      async dispatch(active) {
        let outcome: unknown;
        try {
          let value = await dispatch(
            call.method === "openStream" ? held : active,
            () => attempt(true),
            credentials,
          );
          if (call.method === "openStream") {
            const stream = value as DeviceStream;
            try {
              requireBound(engine.budget && held.stream);
              const controls = new DeviceControls(codec, {
                provider: held.provider,
                deviceId: held.deviceId,
                generation: held.generation,
                maxFrameBytes: Math.ceil(DEVICE_SERVICE_MAX_MESSAGE / 3) * 4 + 2,
                budget: engine.budget,
                check: async () => {
                  await held.check();
                  return true;
                },
              });
              opened(controls.holdStream(stream, held.signal), controls);
              value = { ready: true };
            } catch (error) {
              stream.close("failed");
              throw error;
            }
          }
          outcome = { method: call.method, ok: true, value };
        } catch (error) {
          if (
            !(
              error instanceof StaleFenceError ||
              error instanceof SandboxGoneError ||
              error instanceof FileSystemGoneError
            )
          )
            throw error;
          outcome = { method: call.method, ok: false, error: publicFailure(error) };
        }
        observe({ call, outcome: structuredClone(outcome) });
        return outcome;
      },
    };
  }
  if (engine.kind === "device-local") {
    requireBound(!credentials.secureInput && bound.connection);
    const call = parseDeviceCall({ method: bound.method, args: engine.args }, engine);
    const gateway = { ...engine.gateway };
    const connection = bound.connection;
    const options = {
      ...engine,
      ...(engine.ceiling && { ceiling: structuredClone(engine.ceiling) }),
    };
    const { ceiling } = options;
    return {
      step: { step: bound.method, localIds: bound.method === "create" ? [] : [randomUUID()] },
      async dispatch(active) {
        const controls = new DeviceControls(codec, {
          provider: bound.provider,
          deviceId: bound.deviceId,
          generation: bound.generation,
          connection,
          maxFrameBytes: gateway.maxFrameBytes,
          budget: options.budget,
          check: async () => {
            await active.check();
            return true;
          },
        });
        const transport = prepareLocal(active, {
          ...options,
          gateway: {
            ...gateway,
            send: async (wire, signal) => {
              await active.check();
              signal.throwIfAborted();
              return attempting(gateway.send, attempt)(wire, signal);
            },
          },
          args: call.args,
          controls,
          ...(credentials.secretEnv && { secretEnv: () => resolveEnv(credentials.secretEnv) }),
        });
        const result = await transport.dispatch(active, transport.step);
        // The stream's tickets stay host-side. They count only once the receipt settles.
        if (result.ok && bound.method === "openStream") opened(transport.takeStream(), controls);
        const outcome = result.ok
          ? result
          : {
              ...result,
              error: encodeDeviceBrokerError(
                decodeDeviceError(result.error, {
                  deviceId: bound.deviceId,
                  timeoutMs: options.timeoutMs,
                }),
              ),
            };
        observe({ call, outcome: structuredClone(outcome), ...(ceiling && { ceiling }) });
        return outcome;
      },
    };
  }
  requireBound(
    (engine.kind === "device-kubernetes" || store) &&
      !bound.connection &&
      engine.work.method === bound.method &&
      !("secretEnv" in engine.work) &&
      !("secureInput" in engine.work) &&
      !("skillsSync" in engine.work),
  );
  const id = randomUUID();
  const localIds = bound.method === "create" || bound.method === "createFileSystem" ? [] : [id];
  if (engine.kind === "device-kubernetes") {
    const work = { ...engine.work, ...credentials };
    const step = { step: work.method, localIds };
    return {
      step,
      async dispatch(active) {
        const owner = { ...active, method: work.method };
        const { kubernetesRoute, kubernetesTransport } = await engine.load();
        const auth = await resolveCloudCredentials(owner, engine);
        requireBound(auth.kind === engine.kind && engine.call.method === work.method);
        const route = await kubernetesRoute(
          engine.host,
          engine.profile,
          engine.bind,
          engine.verifiedIncarnation,
        );
        try {
          await owner.check();
          requireBound(
            route.engineId === engine.profile.identity.engineId &&
              route.deploymentId === engine.host.deploymentId &&
              route.origin === `kubernetes:${engine.host.config.namespace}`,
          );
          const guarded = {
            ...route,
            // The transport attests before its first request. From that point a
            // missing receipt cannot distinguish an unsent operation from a lost reply.
            async attest(signal: AbortSignal) {
              const proof = await route.attest(signal);
              attempt(true);
              return proof;
            },
          };
          const result = await kubernetesTransport(
            guarded,
            engine.profile,
            owner,
            work,
            id,
            engine.skillsSync,
          ).dispatch(owner, step);
          observe({ call: engine.call, outcome: dockerOutcome(engine.call, result.value) });
          return { accepted: true } as const;
        } catch (error) {
          // Preserve the host's exclusive-lease upgrade before generic not-sent handling.
          if (republishRefusal(error)) throw error;
          if (
            !(
              error instanceof StaleFenceError ||
              error instanceof SandboxGoneError ||
              error instanceof FileSystemGoneError ||
              isDeviceRequestNotSent(error)
            )
          )
            throw error;
          observe({
            call: engine.call,
            outcome: { method: engine.call.method, ok: false, error: publicFailure(error) },
          });
          return { accepted: true } as const;
        } finally {
          await route.close();
        }
      },
    };
  }
  requireBound(store);
  if (engine.kind === "device-docker") {
    const route = {
      ...engine.route,
      send: attempting(engine.route.send, attempt),
      attach: attempting(engine.route.attach, attempt),
    };
    const profile = structuredClone(engine.profile);
    const work = { ...engine.work, ...credentials };
    const step = { step: work.method, localIds };
    return {
      step,
      async dispatch(active) {
        const owner = { ...active, method: work.method };
        const auth = await resolveCloudCredentials(
          owner,
          { kind: "device-docker", route, profile, work },
          store,
        );
        requireBound(auth.kind === "device-docker");
        const result = await dockerTransport(
          { ...route, secret: auth.secret },
          profile,
          owner,
          work,
          id,
          engine.skillsSync,
        ).dispatch(owner, step);
        // Only a host-parsed call can settle. A raw capture fixture has no call.
        if (engine.call) {
          requireBound(engine.call.method === work.method);
          observe({ call: engine.call, outcome: dockerOutcome(engine.call, result.value) });
        }
        return { accepted: true } as const;
      },
    };
  }
  requireBound(engine.kind === "device-e2b");
  const host = {
    ...engine.host,
    route: { ...engine.host.route, send: attempting(engine.host.route.send, attempt) },
    profile: { ...engine.host.profile },
  };
  const generation = engine.generation;
  const work = { ...engine.work, ...credentials };
  const step = { step: work.method, localIds };
  return {
    step,
    async dispatch(active) {
      const owner = { ...active, method: work.method };
      const auth = await resolveCloudCredentials(
        owner,
        { kind: "device-e2b", host, generation, work },
        store,
      );
      requireBound(auth.kind === "device-e2b");
      const route = { ...host.route, apiKey: auth.apiKey, userAuth: auth.userAuth };
      return e2bTransport({ ...host, db: store.db, route }, owner, work, generation, id).dispatch(
        owner,
        step,
      );
    },
  };
}

type Callback = (
  step: unknown,
  signal: AbortSignal,
  current: () => boolean,
  authoritySignal?: AbortSignal,
) => Promise<{ projection: unknown; accept: () => void }>;
class Ticket {
  constructor(
    readonly bound: BoundDeviceCall,
    readonly run: Callback,
  ) {}
}
// A closed device invocation cannot fall through to generic broker services, even on a late call.
const deviceCalls = new WeakSet<Codec>();
export function deviceCallback(method: string, scope: Invocation) {
  return (
    method.startsWith("broker.device.") ||
    scope.deviceWork !== undefined ||
    (!!scope.codec && deviceCalls.has(scope.codec))
  );
}

export async function dispatchDeviceStep(
  method: string,
  args: unknown[],
  scope: Invocation,
  signal: AbortSignal,
  requester: CodecScope | undefined,
  host: { plugin: string; revision?: string; current: () => boolean },
) {
  try {
    const { codec, orgId, role } = scope;
    requireBound(
      codec &&
        requester &&
        deviceCalls.has(codec) &&
        scope.mode === "org" &&
        orgId &&
        role === requester.role &&
        requester.orgId === orgId &&
        requester.revision === host.revision &&
        codec.accepts(requester) &&
        args.length === 2 &&
        typeof args[0] === "string",
    );
    const ticket = codec.resolveHandle(args[0], requester);
    requireBound(
      ticket instanceof Ticket &&
        ticket.bound.orgId === orgId &&
        ticket.bound.provider === host.plugin,
    );
    const control = deviceControlFor(`device-provider.${ticket.bound.method}`);
    requireBound(
      scope.deviceWork === (ticket.bound.method === "exec" ? "exec" : control) &&
        method === (control ? "broker.device.control" : "broker.device.step") &&
        codec.releaseHandle(args[0], requester),
    );
    const linked = linkSignals([
      signal,
      scope.signal,
      scope.authoritySignal,
      codec.signal,
      ticket.bound.signal,
    ]);
    let handedOff = false;
    try {
      const pending = withOrgScope(orgId, () =>
        untilAborted(
          ticket.run(args[1], linked.signal, () => host.current(), scope.authoritySignal),
          linked.signal,
        ),
      );
      // A launch or command can outlive a unary child callback. Give the child
      // a one-use wait handle for the same result, never another dispatch.
      const result =
        host.plugin === "device-kubernetes" && scope.lease
          ? await bounded(pending, linked.signal, HTTP_EXCHANGE_WAIT_MS)
          : await pending;
      requireBound(!linked.signal.aborted && host.current());
      if ("waiting" in result) {
        const wait = new Ticket(ticket.bound, async (step) => {
          requireBound(step === null);
          return pending;
        });
        const waiting = codec.issueHandle(wait);
        handedOff = true;
        void pending.then(linked.dispose, linked.dispose);
        return checkControlReply({ waiting });
      }
      const reply = checkControlReply({ ok: true, value: result.projection });
      result.accept();
      return reply;
    } finally {
      if (!handedOff) linked.dispose();
    }
  } catch (error) {
    return { ok: false, error: publicFailure(error) };
  }
}

/** The transport refusals {@link invokeBound} raised itself: the only ones passed on as they are. */
const refusals = new WeakSet<object>();
/** A host transport's refusal; a hostile value (a throwing prototype) is none. */
function republishRefusal(e: unknown): e is Error {
  try {
    return isNetworkRepublishRequired(e);
  } catch {
    return false;
  }
}

/** The host owns the codec and the binding through the final callback. Fixture-only. */
export async function runDeviceBroker(
  bound: BoundDeviceCall,
  options: Options,
): Promise<DeviceOutcome> {
  try {
    try {
      return await invokeBound(bound, options);
    } finally {
      if (options.hold) options.hold.release(() => bound.dispose());
      else bound.dispose();
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && refusals.has(error)) throw error;
    throw decodeDeviceError(publicFailure(error), { deviceId: bound.deviceId, timeoutMs: 0 });
  }
}

async function invokeBound(
  bound: BoundDeviceCall,
  { codec, lanes, effective, cancel, store, execInputs, hold }: Options,
): Promise<DeviceOutcome> {
  const lifetime = linkSignals([bound.signal, codec.signal]);
  let cancelExec: (() => void) | undefined;
  let observed: DeviceEvidence | undefined;
  let attempted = false;
  let notSent = false;
  let sends = 0;
  let refused: Error | undefined;
  try {
    const { role, revision, orgId, mode } = codec.scope;
    const org = currentScope();
    requireBound(
      org?.kind === "org" &&
        org.orgId === orgId &&
        !cancel?.aborted &&
        (!cancel || bound.method === "exec") &&
        (bound.method === "openStream") === !!hold &&
        !hold?.attached,
    );
    requireBound(
      mode === "org" &&
        orgId &&
        orgId === bound.orgId &&
        revision === bound.revision &&
        bound.point === DEVICE_PROVIDER_EXTENSION_POINT &&
        bound.holder &&
        bound.generation &&
        bound.deviceId &&
        bound.instanceId &&
        !deviceCalls.has(codec),
    );
    deviceCalls.add(codec);
    const check = async () => {
      lifetime.signal.throwIfAborted();
      codec.remainingMs();
      await untilAborted(bound.check(), lifetime.signal);
      lifetime.signal.throwIfAborted();
      codec.remainingMs();
      requireBound(performance.now() < bound.parentDeadline);
    };
    await check();
    const effectiveConfig = await untilAborted(effective(bound), lifetime.signal);
    requireBound(!effectiveConfig.plaintextRequired && !("credentials" in effectiveConfig));
    const protectedValues = new Set<string>();
    const inputs = execInputs?.(bound) ?? {};
    const stdin = inputs.secureInput;
    // Give malformed Docker stdin its fixed host diagnostic before generic pin validation.
    const credentials = pinCredentials(
      (effectiveConfig.engine.kind === "device-docker" ||
        effectiveConfig.engine.kind === "device-kubernetes") &&
        stdin
        ? { ...inputs, secureInput: () => checkedDockerInput(stdin()) }
        : inputs,
      (v) => protectedValues.add(v),
      bound.provider === "device-e2b",
    );
    let evidence: DeviceEvidence | undefined;
    let expected: unknown;
    let live: (() => boolean) | undefined;
    let stream: { tickets: unknown; controls: DeviceControls } | undefined;
    let heldCurrent: (() => boolean) | undefined;
    const prepared = prepare(
      effectiveConfig.engine,
      bound,
      codec,
      credentials,
      store,
      (e) => {
        observed = e;
      },
      (sent) => {
        // Docker and E2B send several times per call (inspect, create, poll). Once any send
        // may have reached the engine, a later "not sent" cannot make the call unsent.
        if (sent) {
          sends++;
          attempted = true;
        } else if (sends === 1) {
          attempted = false;
          notSent = true;
        }
      },
      (tickets, controls) => {
        stream = { tickets, controls };
      },
      {
        ...bound,
        async check() {
          requireBound(heldCurrent?.());
          await check();
          requireBound(heldCurrent?.());
        },
        signal: lifetime.signal,
      },
    );
    await check();
    const callback = `device-provider.${bound.method}`;
    const deviceWork = bound.method === "exec" ? "exec" : deviceControlFor(callback);
    const limits =
      deviceProviderCodec.methods[
        bound.provider === "device-kubernetes" && bound.method === "create"
          ? "create.leased"
          : bound.method
      ];
    const scope: Invocation = {
      mode,
      orgId,
      role,
      codec,
      config: {},
      signal: lifetime.signal,
      deadline: bound.parentDeadline,
      ...(deviceWork && { deviceWork }),
      ...("lease" in limits && {
        work: "stream",
        // Before laneReady, codec.remainingMs() covers only lane startup. The lane
        // still enforces the codec deadline after switching to the method budget.
        lease: {
          hardMs: Math.min(
            limits.maxTimeoutMs,
            bound.provider === "device-kubernetes"
              ? bound.parentDeadline - performance.now()
              : codec.remainingMs(),
          ),
        },
      }),
    };
    const ticket = new Ticket(bound, async (step, signal, current, authoritySignal) => {
      if (hold) {
        heldCurrent = current;
        lifetime.follow(authoritySignal);
      }
      requireBound(
        !cancel?.aborted && step && typeof step === "object" && Reflect.ownKeys(step).length === 2,
      );
      const refs = Object.getOwnPropertyDescriptor(step, "localIds")?.value;
      requireBound(
        Object.getOwnPropertyDescriptor(step, "step")?.value === prepared.step.step &&
          Array.isArray(refs) &&
          Reflect.ownKeys(refs).length === prepared.step.localIds.length + 1 &&
          (refs.length === 0 ||
            Object.getOwnPropertyDescriptor(refs, "0")?.value === prepared.step.localIds[0]) &&
          isDeepStrictEqual(step, prepared.step),
      );
      const active = {
        ...bound,
        signal,
        check: async () => {
          requireBound(!signal.aborted && current());
          await check();
          requireBound(!signal.aborted && current());
        },
      };

      await active.check();
      let outcome: unknown;
      try {
        outcome = await prepared.dispatch(active);
      } catch (error) {
        // Kept host-side: the child sees only a public failure, and its reply cannot make one.
        if (
          republishRefusal(error) ||
          ((bound.method === "exec" || bound.method === "startBackground") &&
            isDockerFrameRefusal(error))
        )
          refused = error;
        throw error;
      }
      await active.check();
      const secret = Object.keys(credentials).length > 0;
      if (secret) {
        const wire = deviceJson(outcome, CODEC_CONTROL_BYTES);
        // Scan the complete logical response, including echoes split between output fields.
        const parts: string[] = [];
        JSON.parse(wire, (_k, v: unknown) => {
          if (typeof v === "string") parts.push(v);
          return v;
        });
        const joined = parts.join("");
        deviceJson(joined, CODEC_CONTROL_BYTES);
        for (const value of protectedValues) requireBound(!joined.includes(value));
      }
      // The child relays work it never performs, so it never needs the result: file bytes,
      // command output and receipts stay on the host. Only an exact echo of this one-use
      // receipt settles the independently held outcome. A reduction alone returns the
      // outcome, because the provider checks its own acknowledgement against it.
      const projection = !observed
        ? outcome
        : secret
          ? { method: bound.method, receipt: randomUUID() }
          : bound.method === "lowerCeiling"
            ? outcome
            : { method: bound.method, receipt: randomUUID() };
      // An aborted, oversized or rejected callback never becomes settlement evidence.
      return {
        projection,
        accept() {
          expected = structuredClone(projection);
          evidence = observed;
          live = current;
        },
      };
    });
    let settled: DeviceOutcome | undefined;
    const verify = async (reply: unknown) => {
      await check();
      requireBound(evidence && live?.() && isDeepStrictEqual(expected, reply));
      return parseDeviceOutcome(evidence.call, evidence.outcome, evidence);
    };
    if (deviceWork === "exec") {
      scope.onExecBound = (pin) => {
        requireBound(pin.invocation === codec.scope.invocation);
        cancelExec = () => {
          // Never await a cancelled child's cooperation or let it confirm a kill.
          void lanes
            .invoke("device-provider.cancel", [pin.invocation], {
              mode,
              orgId,
              role,
              execPin: pin,
              deviceWork: "cancel",
              deadline: bound.parentDeadline,
              signal: lifetime.signal,
            })
            .catch((error) => lifetime.abort(publicFailure(error)));
        };
        cancel?.addEventListener("abort", cancelExec, { once: true });
        if (cancel?.aborted) cancelExec();
      };
      scope.settleExec = async (reply) => {
        settled = await verify(reply);
      };
    }
    const result = await untilAborted(
      lanes.invoke(
        callback,
        () => {
          codec.laneScope();
          cancel?.throwIfAborted();
          lifetime.signal.throwIfAborted();
          return [codec.issueHandle(ticket), structuredClone(prepared.step)];
        },
        scope,
      ),
      lifetime.signal,
    );
    const outcome = settled ?? (await verify(result));
    // Only an open settled by the exact receipt hands its tickets to the host stream. A
    // failed open returns its typed failure; it opened nothing to hold.
    if (hold && outcome.ok) {
      requireBound(stream);
      hold.attach(stream.tickets, stream.controls, lifetime.signal);
    }
    return outcome;
  } catch (error) {
    // A republish refusal triggers a lease upgrade. An oversized command failed serialization
    // before exec creation. Both are host diagnostics, even if an inspect has already run.
    if (refused) {
      refusals.add(refused);
      throw refused;
    }
    // Once a frame may have reached the machine, a lost, withheld or tampered answer leaves
    // the effect unknown. Only an observed definite "not sent" stays a definite failure.
    const seen = observed?.outcome as { ok?: unknown; error?: { kind?: unknown } } | undefined;
    if (seen && seen.ok === false && seen.error?.kind === "notSent")
      throw decodeDeviceError(seen.error, { deviceId: bound.deviceId, timeoutMs: 0 });
    if (observed || attempted)
      throw new SandboxOperationOutcomeUnknownError("The device operation outcome is unknown");
    // The transport said the request never left; a later authority loss does not change that.
    if (notSent) throw new DeviceRequestNotSentError("The device request was not sent");
    throw error;
  } finally {
    if (cancelExec) cancel?.removeEventListener("abort", cancelExec);
    const end = () => {
      lifetime.abort();
      codec.close();
    };
    if (hold) hold.release(end);
    else end();
  }
}
