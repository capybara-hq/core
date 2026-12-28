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
import type { PointProvider } from "../../../extensions/point-defaults.js";
import { linkSignals } from "../../../linked-signal.js";
import { untilAborted } from "../../../until-aborted.js";
import { withoutMirrorWrites } from "../mirror-scope.js";

type Observation = LocalCommandCatalogObservation | LocalGoalObservation;

/** The caller must already have authorized this owner and resolved the org's effective provider. */
export function callLocalReadProvider<M extends LocalReadMethod>(
  provider: PointProvider<ConversationTarget>,
  scope: LocalReadScope & { readonly method: M },
  timeoutMs: number,
): ReturnType<NonNullable<ConversationTarget[M]>>;
export async function callLocalReadProvider(
  provider: PointProvider<ConversationTarget>,
  scope: LocalReadScope,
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
        orgId,
        accountId,
        deviceId,
        conversationId,
        signal,
        person,
        config,
      };
      const pending = Promise.resolve().then<unknown>(() => {
        assertLive();
        const read: ((a: LocalTargetReadCall) => Promise<Observation>) | undefined = impl[method];
        assertLive();
        if (read === undefined) return { state: "unavailable", reason: "unsupported" } as const;
        if (typeof read !== "function") throw new TypeError("Invalid local read callback");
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
      const observation =
        method === "readLocalGoal"
          ? parseLocalGoalObservation(raw)
          : parseLocalCommandCatalogObservation(raw);
      if (!observation) throw new TypeError("Invalid local read observation");
      assertLive();
      return observation;
    } finally {
      revokeLocalReadPerson(person);
      bounded.dispose();
    }
  });
}
