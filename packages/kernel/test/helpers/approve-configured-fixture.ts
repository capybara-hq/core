// biome-ignore-all lint/suspicious/noExplicitAny: test handles over an untyped Kysely
import { createHash } from "node:crypto";
import { type PluginExtensionSection, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { Redis } from "ioredis";
import type { Kysely } from "kysely";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { executionDecision, type HostIsolation } from "../../src/extensions/execution-realm.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import {
  deploymentConfigIsolatable,
  unbrokeredSecretFields,
} from "../../src/extensions/isolated/admission.js";
import { PLUGINS_CHANGED_TOPIC } from "../../src/extensions/lifecycle-topics.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { permissionKeys } from "../../src/extensions/permission-set.js";
import { grantPurposeRows } from "../../src/extensions/review-hash.js";
import type { RevisionFacts } from "../../src/extensions/revision-approvals.js";
import {
  ExtensionRevisionGrants,
  type GrantSource,
  type RevisionGrant,
} from "../../src/extensions/revision-grants.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { NO_OUTBOX } from "./database.js";
import { handlesFor } from "./identity.js";

/**
 * Records an operator grant for a config-declared revision as `capybara bootstrap approve` would
 * (its facts from `ExtensionHost.inspect`: a fixture's identity under `KERNEL_FIXTURE_TRUST`), with
 * the realms its execution decision needs on `host` (default: no isolation configured, as test
 * kernels run). The review hash is a test marker: admission reads only the live grant.
 */
export async function grantDeclaredRevision(
  db: Kysely<any> | KernelSchemaDb,
  facts: RevisionFacts,
  opts: { host?: HostIsolation; source?: Exclude<GrantSource, "continuity"> } = {},
): Promise<RevisionGrant> {
  const h = handlesFor(db as Kysely<any>);
  const decision = executionDecision({
    keys: permissionKeys(facts.set),
    server: true,
    client: facts.section.client !== undefined ? {} : undefined,
    host: opts.host ?? "not_configured",
    configSchemaIsolatable: deploymentConfigIsolatable(facts.section as never),
    unbrokeredSecrets: unbrokeredSecretFields((facts.section as PluginExtensionSection).manifest),
  });
  const { rows, missing } = grantPurposeRows(facts.set, decision);
  if (missing.length > 0) {
    throw new Error(
      `grantDeclaredRevision: ${facts.revision.plugin} lacks purposes for ${missing.join(", ")}`,
    );
  }
  return asPlatform("test fixture grants a config-declared revision", () =>
    h.txHost.run(() =>
      new ExtensionRevisionGrants(h.db, h.txHost, NO_OUTBOX).record({
        revision: { ...facts.revision, sha512: facts.revision.sha512 as string },
        purposes: rows,
        realms: decision.fullAccess,
        reviewHash: `test:${facts.revision.plugin}@${facts.revision.version}`,
        approvalScope: { mode: "all" },
        source: opts.source ?? "operator_cli",
        publisher: { evidence: "none" },
        approvedBy: null,
      }),
    ),
  );
}

/** The revision facts of a config-declared fixture, as the kernel keys its grant. */
export async function declaredFixtureFacts(specifier: string): Promise<RevisionFacts> {
  const [declared] = await ExtensionHost.inspect([specifier], { [KERNEL_FIXTURE_TRUST]: true });
  if (!declared) throw new Error(`The fixture ${specifier} is missing`);
  return declared.facts;
}

/** Grants a config-declared source fixture's revision and notifies the real kernel replicas. */
export async function approveConfiguredFixture(
  db: Kysely<any> | KernelSchemaDb,
  redisUrl: string,
  specifier: string,
): Promise<void> {
  const facts = await declaredFixtureFacts(specifier);
  await grantDeclaredRevision(db, facts);
  const redis = new Redis(redisUrl);
  try {
    await redis.publish(
      `cap:kernel:${PLUGINS_CHANGED_TOPIC}`,
      JSON.stringify({ plugin: facts.revision.plugin }),
    );
  } finally {
    await redis.quit();
  }
}

/**
 * Records an operator grant for an installed package's revision (`tgz`), as a reviewed approval
 * would: the purposes and realms its review shows on `host` (default: no isolation configured).
 * `@capybara-hq/testing`'s `grantPackageRevision` does the same against a running kernel.
 */
export async function grantInstalledRevision(
  db: Kysely<any> | KernelSchemaDb,
  tgz: Uint8Array,
  opts: { host?: HostIsolation } = {},
): Promise<RevisionGrant> {
  const pkg = await readExtensionPackage(tgz, {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  return grantDeclaredRevision(
    db,
    {
      revision: {
        plugin: pkg.section.name,
        version: pkg.section.version,
        sha512: createHash("sha512").update(tgz).digest("hex"),
      },
      set: permissionSetOfPackage(pkg),
      section: pkg.section,
      required: false,
    },
    opts,
  );
}
