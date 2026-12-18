import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";

// Browser tests have no kernel dependency and use the repository's Nest decorator settings.
register({ tsconfig: fileURLToPath(new URL("../../../tsconfig.base.json", import.meta.url)) });
const {
  KERNEL_FIXTURE_TRUST,
  configSourceKind,
  createConfiguredLogger,
  createDb,
  declaredExtensionNames,
  extensionConfigSources,
  migrateAll,
  onProcessFault,
  readBootstrapManifest,
  resolveConfig,
  selectConfigSource,
  startKernelApp,
} = await import("../../../packages/kernel/src/index.ts");
const { webExtensionFixtures } = await import("./fixture-extensions.ts");

const [action, digestFile] = process.argv.slice(2);
if (action !== "migrate" && action !== "start") throw new Error("Unknown fixture kernel action");

const source = selectConfigSource(process.env);
const raw = await source.load();
const config = resolveConfig(raw, process.env);
const expected = await Promise.all(webExtensionFixtures.map((file) => realpath(file)));
const actual = await Promise.all(config.extensions.map((file) => realpath(file)));
if (actual.length !== expected.length || expected.some((path, index) => actual[index] !== path)) {
  throw new Error("The fixture kernel only accepts the configured browser-test extensions");
}

if (action === "migrate") {
  await migrateAll(config, { [KERNEL_FIXTURE_TRUST]: true });
  // Each fixture extension's login is desired active, as its approval would record; the reconcile
  // global setup runs before the start makes them ready.
  const names = await declaredExtensionNames(config.extensions, undefined, {
    [KERNEL_FIXTURE_TRUST]: true,
  });
  const db = createDb(config.db.url, 1);
  try {
    await db
      .withSchema("capybara")
      .insertInto("extension_db_logins")
      .values([...names].map((name) => ({ name, desired: "active" })))
      .onConflict((oc) => oc.column("name").doNothing())
      .execute();
  } finally {
    await db.destroy();
  }
} else {
  const installDigests = JSON.parse(await readFile(digestFile, "utf8"));
  if (
    !Array.isArray(installDigests) ||
    installDigests.length !== 4 ||
    new Set(installDigests).size !== installDigests.length ||
    !installDigests.every((digest) => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest))
  ) {
    throw new Error("Invalid browser-test extension digests");
  }
  await startKernelApp(
    config,
    {
      [KERNEL_FIXTURE_TRUST]: { config: true, installDigests },
      source,
      env: process.env,
      logger: createConfiguredLogger(config),
      bootstrap: {
        dir: config.bootstrap.dir,
        ...(config.bootstrap.extraManifest && { extraManifest: config.bootstrap.extraManifest }),
      },
      // the manifest the global setup wrote: bootstrap.json less the pins this kernel cannot run
      ...(process.env.E2E_BOOTSTRAP_MANIFEST && {
        bootstrapManifest: await readBootstrapManifest(process.env.E2E_BOOTSTRAP_MANIFEST),
      }),
      extensionConfigSources: extensionConfigSources(
        raw,
        process.env,
        configSourceKind(process.env),
      ),
    },
    { faults: onProcessFault },
  );
}
