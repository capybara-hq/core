import { createHash } from "node:crypto";
import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { z } from "zod";
import { extensionFilePaths } from "../../config/env.js";
import { resolvedExtensionFiles } from "../../config/extension-files.js";
import type { KernelConfig } from "../../config/schema.js";
import type { Keyring } from "../../ctx/secrets.js";
import {
  mergeDeploymentConfig,
  readStoredDeploymentConfig,
} from "../../extensions/deployment-config-store.js";
import { assertE2bFileFields, deployedE2bGrant } from "../../extensions/e2b-endpoint-host.js";
import { e2bEndpointConfig } from "../../extensions/isolated/e2b-config.js";
import { leaseAllows, leaseStateOf } from "../../extensions/revocation-leases.js";
import { audit } from "../../identity/audit.js";
import type { KernelLogger } from "../../log.js";
import {
  E2B_PLUGIN,
  E2B_PRIVATE_ENDPOINT_ALIAS,
  E2bEndpoint,
  type E2bReply,
  e2bEndpointDigest,
  e2bEndpointNet,
  isE2bError,
} from "../../sandbox/provider-transports/e2b-endpoint.js";
import { KernelConfigService } from "../config/kernel-config.service.js";
import { KernelDb } from "../database/kernel-db.js";
import { asPlatform } from "../database/org-scope.js";
import { KEYRING } from "../tokens.js";
import { openKernelCli } from "./kernel-cli.module.js";

type Options = { logger: KernelLogger; confirm: string | undefined; print: (line: string) => void };
const vm = z.object({
  sandboxID: z.string().regex(/^[a-z0-9]{1,56}$/),
  state: z.string(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
});
const page = z.array(vm).max(100);
function legacyName(row: z.infer<typeof vm>) {
  const m = row.metadata;
  if (
    !m ||
    Object.hasOwn(m, "capybara-deployment") ||
    (row.state !== "running" && row.state !== "paused")
  )
    return;
  const name = m["capybara-sandbox-name"];
  if (typeof name === "string" && /^cap-device-[A-Za-z0-9_-]{1,128}$/.test(name)) return name;
}
function absent(reply: E2bReply) {
  return reply.status === 404 && isE2bError(reply);
}
function refuse(): never {
  throw new Error("E2B legacy cleanup incomplete");
}

type LegacySend = (
  method: "GET" | "DELETE",
  path: string,
  query?: Record<string, string>,
) => Promise<{ status: number; body: unknown; nextToken?: string }>;

function parseLegacyPage(
  body: unknown,
  seen: Set<string>,
): { id: string; state: string; name: string }[] {
  const matches: { id: string; state: string; name: string }[] = [];
  for (const row of page.parse(body)) {
    if (seen.has(row.sandboxID)) refuse();
    seen.add(row.sandboxID);
    const name = legacyName(row);
    if (name) matches.push({ id: row.sandboxID, state: row.state, name });
  }
  return matches;
}

async function scanLegacySandboxes(
  send: LegacySend,
  ownedNames: (names: string[]) => Promise<Set<string>>,
  opts: Options,
  setStage: (stage: string) => void,
): Promise<Map<string, string>> {
  const candidates = new Map<string, string>();
  const tokens = new Set<string>();
  let nextToken: string | undefined;
  // Complete the scan before changing its pagination. A loop, duplicate id
  // or oversized response leaves every sandbox untouched.
  const seen = new Set<string>();
  do {
    setStage("list");
    if (tokens.size >= 1000) refuse();
    const result = await send("GET", "/v2/sandboxes", {
      state: "running,paused",
      limit: "100",
      ...(nextToken && { nextToken }),
    });
    if (result.status !== 200) refuse();
    const matches = parseLegacyPage(result.body, seen);
    const owned = await ownedNames(matches.map((row) => row.name));
    for (const { id, state, name } of matches) {
      const attributed = owned.has(name);
      if (attributed) candidates.set(id, name);
      opts.print([id, state, name, attributed ? "deletable" : "unattributed"].join(" "));
    }
    setStage("list");
    nextToken = result.nextToken;
    if (nextToken) {
      if (tokens.has(nextToken)) refuse();
      tokens.add(nextToken);
    }
  } while (nextToken);
  return candidates;
}

async function deleteLegacySandboxes(
  db: KernelDb["db"],
  send: LegacySend,
  ownedNames: (names: string[]) => Promise<Set<string>>,
  candidates: Map<string, string>,
  opts: Options,
  setStage: (stage: string) => void,
): Promise<void> {
  for (const [id, name] of candidates) {
    setStage("inspect");
    const path = `/sandboxes/${id}`;
    const checked = await send("GET", path);
    if (absent(checked)) continue;
    if (checked.status !== 200) refuse();
    const current = vm.parse(checked.body);
    if (current.sandboxID !== id || legacyName(current) !== name) refuse();
    if (!(await ownedNames([name])).has(name)) refuse();
    setStage("audit-requested");
    // Record intent before the irreversible call. A lost reply must never
    // turn into a success event merely because the next list omits this id.
    const event = { target: id, detail: { provider: E2B_PLUGIN, source: "cleanup-legacy" } };
    await audit(db, { ...event, action: "device.cloud_legacy_delete_requested" });
    setStage("delete");
    const removed = await send("DELETE", path);
    if (absent(removed)) continue;
    if (removed.status !== 204) refuse();
    setStage("audit-deleted");
    await audit(db, { ...event, action: "device.cloud_legacy_deleted" });
    opts.print(`Deleted ${id}`);
  }
}

/** Operator-only team scan. No extension code runs and no legacy table has to survive the upgrade. */
export async function cleanupLegacyE2b(config: KernelConfig, opts: Options): Promise<void> {
  // Only path-based errors are safe to report outside the generic cleanup failure.
  assertE2bFileFields(
    resolvedExtensionFiles(config.extensionConfig) ?? extensionFilePaths(process.env),
  );
  let stage = "startup";
  const setStage = (next: string) => {
    stage = next;
  };
  try {
    const app = await openKernelCli(config, { logger: opts.logger, modules: [], redis: false });
    const shutdown = new AbortController();
    try {
      await asPlatform("operator cleanup of legacy E2B sandboxes", async () => {
        stage = "configuration";
        const db = app.get(KernelDb).db;
        const keyring = app.get<Keyring>(KEYRING);
        const read = async (secret: boolean) =>
          mergeDeploymentConfig(
            await readStoredDeploymentConfig(db, keyring, E2B_PLUGIN, {
              secretPaths: secret ? ["apiKey"] : [],
            }),
            config.extensionConfig[E2B_PLUGIN],
          );
        const settings = await read(true);
        const route = e2bEndpointConfig(settings) ?? refuse();
        const { apiKey } = z.object({ apiKey: z.string().min(1) }).parse(settings);
        opts.logger.addSecrets([apiKey]);
        const pin = e2bEndpointDigest(route.apiOrigin, route.domain);
        const endpoint = new E2bEndpoint({
          config: () => read(false),
          net: e2bEndpointNet(
            {
              config: app.get(KernelConfigService),
              log: opts.logger,
              allowances: {
                policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }),
              },
            },
            async (alias) => {
              // The one-shot CLI has no serving revision. Read the enabled grant directly
              // on each private request, without a cache or a saved allocation decision.
              const grant = await deployedE2bGrant(db);
              return alias === E2B_PRIVATE_ENDPOINT_ALIAS &&
                grant &&
                leaseAllows(leaseStateOf(grant), PRIVATE_ENDPOINT_KEY_PREFIX + alias, false)
                ? { allowed: true }
                : { allowed: false, reason: "ungranted" };
            },
            shutdown.signal,
          ),
        });
        const send: LegacySend = (method, path, query = {}) =>
          endpoint.requestFor(
            pin,
            ({ apiOrigin }) =>
              JSON.stringify({
                origin: apiOrigin,
                method,
                path,
                headers: { "X-API-Key": apiKey },
                query,
              }),
            AbortSignal.timeout(15000),
          );
        // A name is only a hint. Match it to a device in this deployment,
        // including on the final inspection in case ownership changed mid-scan.
        const ownedNames = async (names: string[]) => {
          stage = "attribution";
          if (!names.length) return new Set<string>();
          const ids = names.map((name) => name.slice("cap-device-".length));
          // org-filter: deployment-wide operator lookup across every org sharing the team.
          const rows = await db
            .selectFrom("devices")
            .select("id")
            .where("provider", "=", E2B_PLUGIN)
            .where(sql<boolean>`id::text = ANY(${ids}::text[])`)
            .execute();
          return new Set(rows.map((row) => `cap-device-${row.id}`));
        };
        const candidates = await scanLegacySandboxes(send, ownedNames, opts, setStage);
        stage = "confirmation";
        const digest = createHash("sha256")
          .update(JSON.stringify([...candidates.keys()].sort()))
          .digest("hex");
        opts.print(`${candidates.size} deletable legacy sandbox(es) in this deployment.`);
        if (opts.confirm === undefined) {
          opts.print(
            `Dry run. Review deletable sandboxes before rerunning with --confirm ${digest}`,
          );
          return;
        }
        if (opts.confirm !== digest) refuse();
        await deleteLegacySandboxes(db, send, ownedNames, candidates, opts, setStage);
      });
      stage = "shutdown";
    } finally {
      shutdown.abort();
      await app.close();
    }
  } catch {
    opts.logger.error("E2B legacy cleanup failed", { stage });
    refuse();
  }
}
