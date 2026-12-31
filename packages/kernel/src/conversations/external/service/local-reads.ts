import { isDeepStrictEqual } from "node:util";
import { isPromise } from "node:util/types";
import {
  type ConversationTarget,
  type LocalCommandCatalogObservation,
  type LocalGoalObservation,
  type LocalTargetReadCall,
  parseLocalCommandCatalogObservation,
  parseLocalGoalObservation,
} from "@capybara-hq/plugin-sdk";
import { validLocalReadGate } from "../../../ctx/create-ctx/provider-gate.js";
import {
  issueLocalReadPerson,
  type LocalReadMethod,
  type LocalReadScope,
  localReadOf,
  revokeLocalReadPerson,
} from "../../../device-access/local-read-person.js";
import type { LocalSessionGrant } from "../../../extensions/approved-host-service.js";
import { deepFreeze } from "../../../extensions/deep-freeze.js";
import type { PointProvider } from "../../../extensions/point-defaults.js";
import type { ExtensionPointServing } from "../../../extensions/point-serving.js";
import { currentScope } from "../../../infra/database/org-scope.js";
import { linkSignals } from "../../../linked-signal.js";
import { untilAborted } from "../../../until-aborted.js";
import { withoutMirrorWrites } from "../mirror-scope.js";

type Observation = LocalCommandCatalogObservation | LocalGoalObservation;

type ReadInput = {
  [M in LocalReadMethod]: Pick<LocalTargetReadCall<M>, "method" | "observation">;
}[LocalReadMethod];

function parseObservation(method: LocalReadMethod, raw: unknown): ReadInput {
  if (method === "readLocalGoal") {
    const observation = parseLocalGoalObservation(raw);
    if (observation) return { method, observation };
  } else if (method === "readLocalCommands") {
    // The SDK bounds catalogs to 32 KiB but also recognizes controls for future writes.
    const observation = parseLocalCommandCatalogObservation(raw);
    if (
      observation &&
      !(
        observation.state === "reported" &&
        observation.source === "codex" &&
        observation.controls.some((control) => control !== "goal.read")
      )
    )
      return { method, observation };
  }
  throw new TypeError("Invalid local read observation");
}

function readDescriptor(impl: ConversationTarget, method: LocalReadMethod) {
  if (method !== "readLocalCommands" && method !== "readLocalGoal") return;
  const descriptor = Object.getOwnPropertyDescriptor(impl, method);
  if (typeof descriptor?.value !== "function") return;
  const support = Object.getOwnPropertyDescriptor(impl, "localReadInputV1");
  const gated = validLocalReadGate(descriptor.value, support?.get, method);
  if (gated !== undefined) return gated ? descriptor : undefined;
  const flags: unknown = support?.value;
  if (
    typeof flags === "object" &&
    flags !== null &&
    Object.getOwnPropertyDescriptor(flags, method)?.value === true
  )
    return descriptor;
}

declare const preparedMethod: unique symbol;
export type PreparedLocalRead<M extends LocalReadMethod> = { readonly [preparedMethod]: M };

type Serving = Pick<LocalReadScope, "orgId" | "signal" | "check" | "confirm">;

interface Pin {
  readonly serving?: Serving;
  readonly method: LocalReadMethod;
  readonly extension: string;
  readonly impl: ConversationTarget;
  readonly config: unknown;
  readonly read: NonNullable<ConversationTarget[LocalReadMethod]>;
  readonly current: () => boolean;
}

// A process-local capability for this invocation only, consumed before the first await.
const pins = new WeakMap<object, Pin>();

/** Pin the reviewed implementation before device I/O. Never invoke the raw descriptor:
 * the registry may wrap it in a fresh serving gate on every lookup. */
export function prepareLocalRead<M extends LocalReadMethod>(
  provider: PointProvider<ConversationTarget>,
  method: M,
): PreparedLocalRead<M> | undefined {
  return withoutMirrorWrites(() => {
    try {
      const { extension, impl, config } = provider;
      const descriptor = readDescriptor(impl, method);
      if (!descriptor) return;
      const read = impl[method];
      if (typeof read !== "function") return;
      const current = () =>
        provider.extension === extension &&
        provider.impl === impl &&
        provider.config === config &&
        isDeepStrictEqual(readDescriptor(impl, method), descriptor);
      if (!current()) return;
      const ticket = Object.freeze({}) as PreparedLocalRead<M>;
      pins.set(ticket, { method, extension, impl, config, read, current });
      return ticket;
    } catch {
      return;
    }
  });
}

/** Capture the method before config or lease waits. Only the finished ticket escapes. */
export async function prepareServingLocalRead<M extends LocalReadMethod>(
  points: Pick<ExtensionPointServing, "pinLocalRead">,
  orgId: string,
  grant: LocalSessionGrant,
  method: M,
  signal: AbortSignal,
): Promise<PreparedLocalRead<M> | undefined> {
  return withoutMirrorWrites(async () => {
    try {
      const target = points.pinLocalRead(orgId, grant, signal);
      if (!target) return;
      const ticket = prepareLocalRead(
        { extension: "local-agents", impl: target.impl, config: undefined },
        method,
      );
      if (!ticket) return;
      const pin = pins.get(ticket);
      if (!pin) return;
      const effective = await untilAborted(target.refresh(signal), signal);
      if (!effective) return;
      const snapshot = deepFreeze(structuredClone(effective));
      if (!pin.current() || !target.check()) return;
      const serving = {
        orgId,
        signal,
        check: target.check,
        async confirm(request: AbortSignal) {
          const fresh = await target.refresh(request);
          return isDeepStrictEqual(fresh, snapshot) && pin.current() && target.check();
        },
      };
      pins.set(ticket, { ...pin, config: snapshot.config, serving });
      return ticket;
    } catch {
      // Provider and effective config diagnostics may contain private data.
      return;
    }
  });
}

/** Verify the gateway replica independently. Consume the ticket here so
 * this side of the hop never exposes a callable provider or its config. */
export async function prepareGatewayReadGuard(
  points: Pick<ExtensionPointServing, "pinLocalRead">,
  orgId: string,
  grant: LocalSessionGrant,
  method: LocalReadMethod,
  signal: AbortSignal,
) {
  const ticket = await prepareServingLocalRead(points, orgId, grant, method, signal);
  if (!ticket) return;
  const pin = pins.get(ticket);
  pins.delete(ticket);
  if (!pin?.serving) return;
  const { serving, current } = pin;
  const check = () =>
    withoutMirrorWrites(
      () =>
        !signal.aborted &&
        matchesOrg(orgId) &&
        current() &&
        serving.check() === true &&
        !signal.aborted,
    );
  return Object.freeze({
    check,
    confirm(request: AbortSignal) {
      return withoutMirrorWrites(
        async () =>
          !request.aborted &&
          check() &&
          (await serving.confirm(request)) === true &&
          !request.aborted &&
          check(),
      );
    },
  });
}

function matchesOrg(orgId: string) {
  const scope = currentScope();
  return scope?.kind === "org" && scope.orgId === orgId;
}

function combinedConfirm(
  serving: Serving,
  caller: LocalReadScope["confirm"],
  person: () => ReturnType<typeof issueLocalReadPerson>,
): LocalReadScope["confirm"] {
  return async (signal) => {
    let valid = false;
    const live = () => !signal.aborted && localReadOf(person()) !== null;
    try {
      if (!live() || !(await serving.confirm(signal)) || !live()) return false;
      const result = caller(signal);
      valid = isPromise(result) && (await result) === true && live();
      return valid;
    } finally {
      if (!valid) revokeLocalReadPerson(person());
    }
  };
}

/** The caller must already have authorized this owner and resolved the org's effective provider. */
export function callLocalReadProvider<M extends LocalReadMethod>(
  ticket: PreparedLocalRead<M>,
  scope: LocalReadScope & ReadInput & { readonly method: NoInfer<M> },
  timeoutMs: number,
): ReturnType<NonNullable<ConversationTarget[M]>>;
export async function callLocalReadProvider(
  ticket: PreparedLocalRead<LocalReadMethod>,
  scope: LocalReadScope & ReadInput,
  timeoutMs: number,
): Promise<Observation> {
  return withoutMirrorWrites(async () => {
    const pin = pins.get(ticket);
    pins.delete(ticket);
    if (!pin) throw new TypeError("Invalid local read binding");
    const { extension, impl, config, read, current, serving } = pin;
    const {
      method,
      orgId,
      accountId,
      deviceId,
      conversationId,
      signal: outer,
      check,
      confirm: callerConfirm,
    } = scope;
    if (
      method !== pin.method ||
      extension !== scope.extension ||
      (serving && (orgId !== serving.orgId || outer !== serving.signal || !matchesOrg(orgId))) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0
    )
      throw new TypeError("Invalid local read binding");
    outer.throwIfAborted();
    const budget = Math.min(timeoutMs, 30_000);
    const deadline = performance.now() + budget;
    const checkDeadline = () => {
      if (performance.now() >= deadline)
        throw new DOMException("Local read expired", "TimeoutError");
    };
    // Keep the parsed value private even if the caller mutates its input during dispatch.
    const original = parseObservation(method, scope.observation);
    const controller = new AbortController();
    const { signal } = controller;
    const confirm: LocalReadScope["confirm"] = serving
      ? combinedConfirm(serving, callerConfirm, () => person)
      : callerConfirm;
    const person = issueLocalReadPerson({
      method,
      extension,
      orgId,
      accountId,
      deviceId,
      conversationId,
      signal,
      confirm,
      check() {
        outer.throwIfAborted();
        const allowed = check();
        if (allowed !== true) return allowed;
        const valid = current() && (!serving || serving.check());
        checkDeadline();
        return valid;
      },
    });
    // Abort listeners run in the aborting caller's context, which may allow writes.
    const bounded = linkSignals([outer]);
    const cancel = () => withoutMirrorWrites(() => controller.abort(bounded.signal.reason));
    bounded.signal.addEventListener("abort", cancel, { once: true });
    bounded.deadline(budget);
    const assertLive = () => {
      signal.throwIfAborted();
      checkDeadline();
      if (!localReadOf(person)) throw new Error("Local read authority expired");
    };
    try {
      assertLive();
      const args: LocalTargetReadCall = {
        ...deepFreeze(structuredClone(original)),
        orgId,
        accountId,
        deviceId,
        conversationId,
        signal,
        person,
        config,
      };
      const pending = Promise.resolve().then<unknown>(async () => {
        assertLive();
        const grant = confirm(signal);
        if (!isPromise(grant) || (await grant) !== true)
          throw new Error("Local read authority expired");
        assertLive();
        return Reflect.apply(read, impl, [args]);
      });
      let raw: unknown;
      try {
        raw = await untilAborted(pending, bounded.signal);
      } catch {
        signal.throwIfAborted();
        throw new Error("Local read failed");
      }
      assertLive();
      const reply = parseObservation(method, raw);
      if (!isDeepStrictEqual(reply.observation, original.observation))
        throw new TypeError("Invalid local read observation");
      assertLive();
      return original.observation;
    } finally {
      revokeLocalReadPerson(person);
      bounded.dispose();
    }
  });
}
