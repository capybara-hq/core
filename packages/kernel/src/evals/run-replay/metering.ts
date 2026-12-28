import { ModelError, type ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { estimateTokens } from "../../runtime/context/tokens.js";
import { deltaChars, type MediaSourceDeps } from "../../runtime/model-call.js";
import {
  type BoundProvider,
  mapProviderStream,
  type ProviderRegistry,
} from "../../runtime/providers.js";
import { consumeTokens, usageTokens } from "../budget.js";
import { stopReason } from "./helpers.js";
import type { RunReplayDeps, StopDetail } from "./types.js";

export interface ReplayGuards {
  stopper: AbortController;
  loopSignal: AbortSignal;
  allowed: () => Promise<boolean>;
  meter: (provider: BoundProvider) => BoundProvider;
  settleCharges: () => Promise<void>;
  getCrash: () => unknown;
  getStopped: () => StopDetail | undefined;
  setStopped: (detail: StopDetail) => void;
}

/**
 * Creates the stop-check, crash-capture, and token-metering guards shared across all model calls
 * and tool steps in a full-run replay.
 */
export function createReplayGuards(
  d: Pick<RunReplayDeps, "db" | "stillClaimed" | "hooks">,
  evalRunId: string,
  signal: AbortSignal,
): ReplayGuards {
  // Stop on cancellation, budget cap, too many errors, lost claim, or deadline
  const stopper = new AbortController();
  // abort-any(rare): once per eval run
  const loopSignal = AbortSignal.any([signal, stopper.signal]);
  // Reason for stopping (written to `run_aborted.detail` for trajectory display)
  let stopped: StopDetail | undefined;
  // Unexpected errors during status checks or charging (e.g. transient PG errors): record and
  // abort the loop so they rethrow as a crash (BullMQ retry) instead of triggering model fallback
  let crash: unknown;
  const crashed = (err: unknown) => {
    crash ??= err;
    stopper.abort();
  };

  // Whether another request is allowed. Cancellation takes effect between requests (matching step replay).
  const allowed = async (): Promise<boolean> => {
    if (loopSignal.aborted) return false;
    await d.hooks?.beforeCheck?.(evalRunId);
    const why = await stopReason(d.db, evalRunId, d.stillClaimed);
    if (why === null) return true;
    stopped ??= why;
    return false;
  };
  const allowedSafe = async (): Promise<boolean> => {
    try {
      return await allowed();
    } catch (err) {
      crashed(err);
      return false;
    }
  };

  // Track in-flight charges so they settle before replayRun returns
  const charges = new Set<Promise<unknown>>();
  const charge = (n: number): Promise<void> => {
    // Treat charging failures as crashes so requests cannot continue outside budget
    const p = (async () => {
      await d.hooks?.beforeCharge?.(evalRunId);
      await consumeTokens(d.db, evalRunId, n);
    })().then(() => {}, crashed);
    charges.add(p);
    void p.finally(() => charges.delete(p));
    return p;
  };

  const meter = (provider: BoundProvider): BoundProvider =>
    mapProviderStream(provider, async function* (req, stream): AsyncGenerator<ModelStreamEvent> {
      if (!(await allowedSafe())) {
        stopper.abort();
        throw new ModelError("aborted", "The eval run stopped before this request");
      }
      let chars = 0;
      let charged = false;
      try {
        for await (const ev of stream()) {
          if (ev.type === "message_complete") {
            charged = true;
            await charge(usageTokens(ev.usage));
          } else {
            chars += deltaChars(ev);
          }
          yield ev;
        }
      } finally {
        // Charge the estimated usage for an incomplete request before the loop can retry it.
        // The request already contains resolved media. estimateTokens applies the same media
        // accounting used to construct the request.
        if (!charged) {
          await charge(estimateTokens(req.messages, req.system, req.tools) + Math.ceil(chars / 4));
        }
      }
    });

  return {
    stopper,
    loopSignal,
    allowed,
    meter,
    settleCharges: async () => {
      await Promise.allSettled([...charges]);
    },
    getCrash: () => crash,
    getStopped: () => stopped,
    setStopped: (detail: StopDetail) => {
      stopped = detail;
    },
  };
}

/** Wraps the provider registry so every resolve uses the case's org and meters streams. */
export function wrapReplayRegistry(
  registry: Pick<ProviderRegistry, "resolve">,
  orgId: string,
  meter: (provider: BoundProvider) => BoundProvider,
): Pick<ProviderRegistry, "resolve"> {
  return {
    // Use the case's org (its effective provider config and disabled lists, spec B §5.3)
    resolve: async (_orgId, ref, opts) => {
      const r = await registry.resolve(orgId, ref, opts);
      return { ...r, provider: meter(r.provider) };
    },
  };
}

/** Wraps media source lookups to always read from the snapshot's original org and conversation (C3). */
export function wrapReplayMedia(
  media: MediaSourceDeps | undefined,
  orgId: string,
  conversationId: string,
): MediaSourceDeps | undefined {
  if (!media) return undefined;
  return {
    info: (_org, _conv, ids) => media.info(orgId, conversationId, ids),
    fetch: (_org, _conv, ids, caps) => media.fetch(orgId, conversationId, ids, caps),
  };
}
