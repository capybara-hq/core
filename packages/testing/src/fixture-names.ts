import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";

/**
 * In-process registry of fixture extension names whose split database logins prepared test
 * databases provision. Lives in a tiny subpath (`@capybara-hq/testing/fixture-names`) so package
 * builders such as `pluginTgz` record names without dynamically importing the full
 * `@capybara-hq/testing` barrel (which pulls in NestJS, testcontainers and the whole kernel inside
 * unit-test bodies).
 */

export interface FixtureDatabase {
  isDisposable(): boolean;
  provision(names: Iterable<string>): Promise<void>;
}

interface FixtureNameRegistry {
  names: Set<string>;
  databases: Map<string, FixtureDatabase>;
}

const REGISTRY_KEY = Symbol.for("@capybara-hq/testing.fixture-names");

function registry(): FixtureNameRegistry {
  const host = globalThis as unknown as { [REGISTRY_KEY]?: FixtureNameRegistry };
  let state = host[REGISTRY_KEY];
  if (state === undefined) {
    state = { names: new Set(), databases: new Map() };
    host[REGISTRY_KEY] = state;
  }
  return state;
}

/** Register a fixture login and handoff for disposable databases prepared with RLS. */
export async function registerTestExtensionNames(names: Iterable<string>): Promise<void> {
  const state = registry();
  const registered = [...names].filter((name) => EXTENSION_NAME_RE.test(name));
  for (const name of registered) state.names.add(name);
  const active: Promise<void>[] = [];
  for (const [url, db] of state.databases) {
    if (db.isDisposable()) active.push(db.provision(registered));
    else state.databases.delete(url);
  }
  await Promise.all(active);
}

/** Names registered so far in this process (for a database being prepared now). */
export function registeredTestExtensionNames(): ReadonlySet<string> {
  return registry().names;
}

/** Attach a prepared disposable database so later registrations provision logins on it too. */
export function attachFixtureDatabase(url: string, db: FixtureDatabase): void {
  registry().databases.set(url, db);
}

/** Detach a prepared database from the registry (for unit tests of the registry). */
export function detachFixtureDatabase(url: string): void {
  registry().databases.delete(url);
}
