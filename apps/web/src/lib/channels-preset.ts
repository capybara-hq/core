import { safeReturnTo } from "./auth-sources";

/** An extension name as `?platform=` may carry it (the catalog's name rule). */
const PLATFORM_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * What the channel form is opened with: from an agent page `?agentId=<id>` presets the agent and
 * `?returnTo=<path>` is where saving or cancelling goes back to; from an extension's channel section
 * `?platform=<name>` presets the channel extension. `returnTo` is kept only when it is a
 * same-origin relative path (a single leading `/`, see {@link safeReturnTo}), `platform` only when
 * it is an extension name; anything else is dropped. Read from the page's `searchParams` on the
 * server.
 */
export function channelFormPreset(query: {
  agentId?: string | string[];
  returnTo?: string | string[];
  platform?: string | string[];
}): { agentId: string; returnTo: string | undefined; platform: string | undefined } {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const raw = one(query.returnTo);
  const returnTo = raw !== undefined && safeReturnTo(raw) === raw ? raw : undefined;
  const p = one(query.platform);
  const platform = p !== undefined && PLATFORM_RE.test(p) ? p : undefined;
  return { agentId: one(query.agentId) ?? "", returnTo, platform };
}

/** The channel form link with one channel extension preselected (an extension's channel section). */
export function newChannelForPlatformHref(platform: string): string {
  return `/channels/new?platform=${encodeURIComponent(platform)}`;
}

/** The channel form link from an agent page. */
export function newChannelHref(agentId: string): string {
  const id = encodeURIComponent(agentId);
  return `/channels/new?agentId=${id}&returnTo=${encodeURIComponent(`/agents/${agentId}`)}`;
}
