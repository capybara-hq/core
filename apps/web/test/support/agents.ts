/** Shared helpers for the agent page tests: the form's server reads, `/agents/new` and `/agents/<id>`. */
import { json, lastStubRoutes } from "./api";
import { renderRouteWithCache } from "./query";
import type { Routes } from "./server";

const ORG = "/api/v1/orgs/o1";

/**
 * What the agent form reads on the server besides the models (and, editing, the agent), answered
 * empty: tests override what they are about.
 */
export function agentFormDefaults(agentId = "ag1"): Routes {
  const ok = (body: unknown) => () => json(200, body);
  return {
    [`GET ${ORG}/connectors`]: ok({ connectors: [] }),
    [`GET ${ORG}/skills`]: ok({ skills: [] }),
    [`GET ${ORG}/agent-templates`]: ok({ templates: [] }),
    [`GET ${ORG}/agents`]: ok({ agents: [] }),
    [`GET ${ORG}/members/directory`]: ok({ members: [] }),
    // the platform components offered to the org (the editor's unavailable ids)
    [`GET ${ORG}/components`]: ok({ components: [] }),
    [`GET ${ORG}/agents/${agentId}/skills`]: ok({ skills: [] }),
    [`GET ${ORG}/channels`]: ok({ channels: [] }),
    // the attribution section's help text (the platform's effective defaults)
    [`GET ${ORG}/settings`]: ok({
      settings: { toolSearch: "on", locale: "en" },
      deployment: {
        outsideSandbox: { permission: "allowed", source: "default" },
        deviceNetwork: {
          default: "open",
          ceiling: "open",
          sources: { default: "default", ceiling: "default" },
          allowHosts: [],
          orgHosts: "extend",
          off: false,
        },
        attribution: {
          commit: "Co-Authored-By: Capybara <noreply@capybarahq.com>",
          pr: "🤖 Generated with [Capybara](https://github.com/capybara-hq/core)",
          sessionUrl: false,
        },
      },
      sandboxLimits: { cpu: 1, memoryMb: 1024, source: "deployment" },
      effectiveNetwork: { mode: "open", hosts: [] },
    }),
    [`GET ${ORG}/ui/contributions`]: ok({ items: [] }),
    [`GET ${ORG}/extension-points/available`]: ok({ points: [] }),
    [`GET ${ORG}/model-purposes/available`]: ok({ purposes: [] }),
    [`GET ${ORG}/tools/extensions`]: ok({ extensions: [] }),
    // the avatar picker's choices (the org's default theme hides and adds none)
    [`GET ${ORG}/themes`]: ok(orgThemesBody()),
    [`GET ${ORG}/files/limits`]: ok({
      types: ["image/png"],
      maxBytes: 1,
      imageMaxBytes: 1,
      extensions: [],
      maxPerMessage: 1,
      requestMediaBytes: 1,
      available: true,
    }),
  };
}

/** A theme avatar preset of the org's default theme, as `GET …/themes` lists it. */
export const themePreset = (preset: string, en: string, zh?: string) => ({
  key: `theme-brand/brand/${preset}`,
  name: { en, ...(zh === undefined ? {} : { zh }) },
  url: `/api/v1/themes/th1/1.0.0/assets/avatars%2F${preset}.png`,
});

/** `GET …/themes` with the avatar choices of the org's default theme (none hidden or added). */
export const orgThemesBody = (
  avatars: { hidden?: string[]; presets?: ReturnType<typeof themePreset>[] } = {},
) => ({
  themes: [],
  resolved: null,
  org: { id: null, personal: "allowed" },
  avatars: { hidden: avatars.hidden ?? [], presets: avatars.presets ?? [] },
});

type Opts = Parameters<typeof renderRouteWithCache>[2] & { routes?: Routes };

/**
 * `/agents/new` as a first load renders it: the layout prefetches from the routes of the latest
 * `stubApi` call (the browser's) over {@link agentFormDefaults}, and the page reads the cache.
 */
export function renderNewAgent(opts: Opts = {}) {
  const { routes = lastStubRoutes(), ...rest } = opts;
  return renderRouteWithCache("/agents/new", { ...agentFormDefaults(), ...routes }, rest);
}

/**
 * `/agents/<id>` (or one of its sections, `?s=<section>`) as a first load renders it (routes as in
 * {@link renderNewAgent}).
 */
export function renderEditAgent(opts: Opts & { id?: string; section?: string } = {}) {
  const { id = "ag1", section, routes = lastStubRoutes(), ...rest } = opts;
  return renderRouteWithCache(
    `/agents/${encodeURIComponent(id)}${section === undefined ? "" : `?s=${section}`}`,
    { ...agentFormDefaults(id), ...routes },
    rest,
  );
}
