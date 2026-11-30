/** The catalog's job names and ids (a leaf module: type imports only). */

/**
 * Periodic marketplace refresh (C26), every `marketplaces.refreshIntervalMinutes` (a
 * `@LockedInterval`, once per tick across replicas): refreshes each enabled marketplace in turn.
 */
export const MARKETPLACES_REFRESH_JOB = "catalogs-refresh";

/**
 * Hourly cleanup of plugin import staging (T25, F-AE; a `@LockedCron`): deletes expired (24-hour)
 * staging rows and their object storage prefixes (`PluginImport.cleanupExpired`).
 */
export const PLUGIN_STAGING_CLEANUP_JOB = "app-staging-cleanup";

/**
 * The backstop sweep of template connectors (ruling R30; a `@LockedInterval`, once per tick across
 * replicas, every {@link TEMPLATE_CONNECTORS_SWEEP_PERIOD_MS}): orgs with a template connector they
 * never had whose connector kind is available now get the ensure (`TemplateConnectorEnsurer.sweep`).
 */
export const TEMPLATE_CONNECTORS_SWEEP_JOB = "template-connectors-sweep";

/**
 * Five minutes: the queued ensure retries for about ten minutes after an install or a switch-on,
 * so the sweep only catches what outlives that (a kind loaded later, an always-on extension); a
 * connector that waited that long can wait one more period, and the candidates query runs only
 * twelve times an hour.
 */
export const TEMPLATE_CONNECTORS_SWEEP_PERIOD_MS = 5 * 60_000;

/** Orgs one sweep tick ensures at most (the rest follow on the next ticks). */
export const TEMPLATE_CONNECTORS_SWEEP_BATCH = 50;

/**
 * The `deployment_settings` key holding the last org a sweep tick ensured: the next tick starts
 * after it and wraps to the first candidate, so orgs where the ensure keeps creating nothing never
 * starve the later ones (missing: it starts at the first org).
 */
export const TEMPLATE_CONNECTORS_SWEEP_CURSOR_KEY = "templateConnectorsSweepCursor";

/**
 * The lease key prefix marking a refusal already warned about (`<prefix><orgId>-<templateId>`,
 * `LockService.lease`): a refusal repeated by later ensures (each sweep tick) is logged at debug,
 * the first at warn.
 */
export const TEMPLATE_CONNECTOR_REFUSAL_WARNED_PREFIX = "cap:kernel:template-connector-warned:";

/** How long a refusal stays warned about: a day, then it is warned about once more. */
export const TEMPLATE_CONNECTOR_REFUSAL_WARNED_TTL_MS = 86_400_000;
