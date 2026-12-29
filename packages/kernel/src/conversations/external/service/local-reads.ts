import { isDeepStrictEqual } from "node:util";
import {
  type ConversationTarget,
  type LocalCommandCatalogObservation,
  type LocalGoalObservation,
  type LocalTargetReadCall,
  parseLocalCommandCatalogObservation,
  parseLocalGoalObservation,
} from "@capybara-hq/plugin-sdk";
import {
  issueLocalReadPerson,
  type LocalReadMethod,
  type LocalReadScope,
  localReadOf,
  revokeLocalReadPerson,
} from "../../../device-access/local-read-person.js";
import { deepFreeze } from "../../../extensions/deep-freeze.js";
import type { PointProvider } from "../../../extensions/point-defaults.js";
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

function readCallback(impl: ConversationTarget, method: LocalReadMethod) {
  if (method !== "readLocalCommands" && method !== "readLocalGoal") return;
  const flags: unknown = Object.getOwnPropertyDescriptor(impl, "localReadInputV1")?.value;
  if (
    typeof flags !== "object" ||
    flags === null ||
    Object.getOwnPropertyDescriptor(flags, method)?.value !== true
  )
    return;
  const read = impl[method];
  if (typeof read === "function") return read;
}

/** Probe the reviewed implementation before device I/O. Dispatch checks it again. */
export function supportsLocalRead(impl: ConversationTarget, method: LocalReadMethod): boolean {
  return withoutMirrorWrites(() => {
    try {
      return readCallback(impl, method) !== undefined;
    } catch {
      return false;
    }
  });
}

/** The caller must already have authorized this owner and resolved the org's effective provider. */
export function callLocalReadProvider<M extends LocalReadMethod>(
  provider: PointProvider<ConversationTarget>,
  scope: LocalReadScope & ReadInput & { readonly method: M },
  timeoutMs: number,
): ReturnType<NonNullable<ConversationTarget[M]>>;
export async function callLocalReadProvider(
  provider: PointProvider<ConversationTarget>,
  scope: LocalReadScope & ReadInput,
  timeoutMs: number,
): Promise<Observation> {
  return withoutMirrorWrites(async () => {
    const { extension, impl, config } = provider;
    const { method, orgId, accountId, deviceId, conversationId, signal: outer, check } = scope;
    if (extension !== scope.extension || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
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
    const person = issueLocalReadPerson({
      method,
      extension,
      orgId,
      accountId,
      deviceId,
      conversationId,
      signal,
      check() {
        outer.throwIfAborted();
        const allowed = check();
        if (allowed === true) checkDeadline();
        return allowed;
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
      const unsupported = Symbol("unsupported");
      const pending = Promise.resolve().then<unknown>(() => {
        assertLive();
        const read = readCallback(impl, method);
        assertLive();
        if (!read) return unsupported;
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
      if (raw === unsupported) return { state: "unavailable", reason: "unsupported" };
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
