import { otherNameOwner } from "../../catalog/ownership.js";
import {
  enabledExtensionsForScan,
  PrivateEndpointMissingError,
  platformUrlGaps,
  privateEndpointGaps,
  storedDeploymentConfig,
} from "../../net/private-endpoint-preflight.js";
import type { MergedBootstrapEntry, MergedBootstrapManifest } from "../bootstrap-extra.js";
import type { BootstrapContext } from "./context.js";
import { PLATFORM_URL_CHECK_MS } from "./types.js";

/**
 * The generic platform URL check (`platformUrlGaps`): one warning per URL field of an enabled
 * extension that `ctx.net` would refuse without an org, with the alias to add. Bounded by
 * {@link PLATFORM_URL_CHECK_MS} (DNS may hang); a failure or timeout only warns.
 */
export async function warnBootstrapPlatformUrls(ctx: BootstrapContext): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const gaps = await Promise.race([
      (async () =>
        platformUrlGaps({
          config: ctx.config(),
          extensions: await enabledExtensionsForScan(ctx.db),
        }))(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer within ${PLATFORM_URL_CHECK_MS} ms`)),
          PLATFORM_URL_CHECK_MS,
        );
        timer.unref?.();
      }),
    ]);
    for (const g of gaps) {
      ctx.log.warn(
        "a plugin's platform URL would be refused by ctx.net without a net.privateEndpoints alias",
        { plugin: g.plugin, field: g.field, origin: g.origin, kind: g.kind, hint: g.message },
      );
    }
  } catch (err) {
    ctx.log.warn("platform URL check skipped", { err });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The private endpoint preflight (`net/private-endpoint-preflight.ts`): a pin moving to its
 * `ctx.net` build while its private platform endpoint has no `net.privateEndpoints` alias throws
 * {@link PrivateEndpointMissingError} before anything is written; a pin that is not yet that
 * build only warns, naming the alias to add.
 */
export async function preflightBootstrapPrivateEndpoints(
  ctx: BootstrapContext,
  manifest: MergedBootstrapManifest,
): Promise<void> {
  const gaps = await privateEndpointGaps({
    config: ctx.config(),
    pins: manifest.plugins.map((e) => ({ name: e.name, version: e.version })),
    storedConfig: (plugin) => storedDeploymentConfig(ctx.db, plugin),
    brokered: ctx.brokeredPins,
  });
  for (const g of gaps) {
    if (g.blocking) continue;
    ctx.log.warn(
      "bootstrap: a plugin's private platform endpoint has no net.privateEndpoints alias",
      {
        plugin: g.plugin,
        origin: g.origin,
        alias: g.alias,
        hint: g.message,
      },
    );
  }
  const blocking = gaps.filter((g) => g.blocking);
  if (blocking.length > 0) throw new PrivateEndpointMissingError(blocking);
}

/**
 * A pin whose plugin name an org holds (a live org-owned catalog item): the bootstrap takes no
 * name over (ruling P3-28), so the entry fails; this warning tells the super admin why and
 * which org holds it (final review M4).
 */
export async function warnIfPluginNameHeld(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
): Promise<void> {
  const holder = await otherNameOwner(ctx.db, e.name, null);
  if (holder?.kind !== "org") return;
  ctx.log.warn(
    "bootstrap: the plugin name is held by an organization; the entry cannot take it over until the organization renames or deletes its plugin",
    {
      plugin: e.name,
      version: e.version,
      required: e.required,
      ownerOrgId: holder.orgId,
      ownerOrg: holder.name,
    },
  );
}
