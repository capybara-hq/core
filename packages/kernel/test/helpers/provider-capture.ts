import type { ModelCallOptions, ModelProvider, ModelRequest } from "@capybara-hq/plugin-sdk";
import { TITLE_PROMPT } from "../../src/conversations/titles.js";
import {
  type BoundProvider,
  type ProviderHost,
  ProviderRegistry,
} from "../../src/runtime/providers.js";
import { REVIEW_SYSTEM_PROMPT } from "../../src/sandbox/review/classifier.js";
import { WEB_FETCH_SYSTEM_PROMPT } from "../../src/tools/builtins/web/extract.js";

/**
 * Captures every request a model provider actually receives, by wrapping
 * `ProviderRegistry.prototype.resolve` (process-wide: `install()` in `beforeAll` before the kernel
 * starts, `restore()` in `afterAll`). Zero-drift tests compare `reconstructRequest` with these.
 */
export interface ProviderCapture {
  /**
   * Requests in the order they were sent, compaction, title, prompt suggestion, WebFetch extraction
   * and command review requests left out (deep copies).
   */
  readonly sent: ModelRequest[];
  /** Compaction requests (their system carries the compaction marker). */
  readonly compactions: ModelRequest[];
  /** Conversation title requests (UI refresh B; their system is the title prompt). */
  readonly titles: ModelRequest[];
  /**
   * Prompt suggestion side requests (`purpose: "suggestion"`): sent after a completed web run,
   * not a step of it, so `sent` and the zero-drift comparisons leave them out.
   */
  readonly loopChecks: ModelRequest[];
  readonly suggestions: ModelRequest[];
  /** `WebFetch` extraction requests (their system is the extraction prompt). */
  readonly webFetches: ModelRequest[];
  /**
   * Command review classifier requests (their system is the review prompt). Not a conversation
   * model call: the review runs outside the run's steps (auto mode spec §5.3), so `sent` and the
   * zero-drift replay comparisons leave it out.
   */
  readonly reviews: ModelRequest[];
  /** Empties every list. */
  reset(): void;
  /** Wraps `resolve`; from now on every provider request is recorded. */
  install(): void;
  /** Puts the original `resolve` back. */
  restore(): void;
}

export function captureProviderRequests(): ProviderCapture {
  const sent: ModelRequest[] = [];
  const compactions: ModelRequest[] = [];
  const titles: ModelRequest[] = [];
  const loopChecks: ModelRequest[] = [];
  const suggestions: ModelRequest[] = [];
  const webFetches: ModelRequest[] = [];
  const reviews: ModelRequest[] = [];
  const originalResolve = ProviderRegistry.prototype.resolve;
  return {
    sent,
    compactions,
    titles,
    loopChecks,
    suggestions,
    webFetches,
    reviews,
    reset() {
      sent.length = 0;
      compactions.length = 0;
      titles.length = 0;
      loopChecks.length = 0;
      suggestions.length = 0;
      webFetches.length = 0;
      reviews.length = 0;
    },
    install() {
      ProviderRegistry.prototype.resolve = async function (
        this: ProviderRegistry,
        orgId,
        ref,
        opts,
      ) {
        // the expected kind passes through (an image model resolves as `callable`)
        const r = await originalResolve.call(this, orgId, ref, opts);
        const inner = r.provider;
        const provider: BoundProvider = {
          ...(inner.embed && { embed: inner.embed }),
          ...(inner.generateImage && { generateImage: inner.generateImage }),
          stream(req, opts) {
            const copy = structuredClone(req);
            if (req.purpose === "compaction") compactions.push(copy);
            else if (req.purpose === "loop_check") loopChecks.push(copy);
            else if (req.purpose === "suggestion") suggestions.push(copy);
            else if (req.system.some((s) => s.text === TITLE_PROMPT)) titles.push(copy);
            else if (req.system.some((s) => s.text.startsWith(WEB_FETCH_SYSTEM_PROMPT))) {
              webFetches.push(copy);
            } else if (req.system.some((s) => s.text.startsWith(REVIEW_SYSTEM_PROMPT))) {
              reviews.push(copy);
            } else sent.push(copy);
            return inner.stream(req, opts);
          },
        };
        return { ...r, provider };
      };
    },
    restore() {
      ProviderRegistry.prototype.resolve = originalResolve;
    },
  };
}

/** One model provider call as the extension received it (`listModels`, `stream` or `embed`). */
export interface ProviderCall {
  site: "listModels" | "stream" | "embed";
  plugin: string;
  /** The per-call options the extension received (`orgId`, `config`). */
  opts: ModelCallOptions;
}

/**
 * Wraps `host` so every call reaching a model provider extension is recorded in `calls` with the
 * options it received (spec B §5.5: the org id and the effective config). Pass the result to
 * `providerRegistryFor` with a real `EffectiveConfigs`.
 */
export function recordingProviderHost(host: ProviderHost, calls: ProviderCall[]): ProviderHost {
  const wrap = (plugin: string, impl: ModelProvider): ModelProvider => {
    const optsOf = (o: unknown): ModelCallOptions => {
      const { orgId, config } = (o ?? {}) as ModelCallOptions;
      return { ...(orgId !== undefined && { orgId }), config };
    };
    const out: ModelProvider = {
      listModels: (opts) => {
        calls.push({ site: "listModels", plugin, opts: optsOf(opts) });
        return impl.listModels(opts);
      },
      stream: (req, opts) => {
        calls.push({ site: "stream", plugin, opts: optsOf(opts) });
        return impl.stream(req, opts);
      },
    };
    if (impl.embed) {
      const embed = impl.embed.bind(impl);
      out.embed = (req, opts) => {
        calls.push({ site: "embed", plugin, opts: optsOf(opts) });
        return embed(req, opts);
      };
    }
    return out;
  };
  return {
    list: (name) =>
      host
        .list(name)
        .map((e) =>
          name === "model-provider" && e.capability === "model-provider@2"
            ? { ...e, impl: wrap(e.plugin, e.impl as ModelProvider) }
            : e,
        ),
    ...(host.current && { current: host.current.bind(host) }),
  };
}
