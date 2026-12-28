import type { Node } from "../source.js";
import { enclosingNames, unwrap } from "./ast.js";
import type { Resolver } from "./resolver.js";
import type { FileInfo, Hit } from "./types.js";

interface ProviderListing {
  rel: string;
  line: number;
  module: Node;
}

type UnconfirmableReporter = (f: FileInfo, node: Node, within: string[], what: string) => void;

function collectProviderListings(
  r: Resolver,
  unconfirmable: UnconfirmableReporter,
): Map<string, ProviderListing[]> {
  const listings = new Map<string, ProviderListing[]>();
  for (const def of r.defs) {
    if (def.f.k === undefined) continue;
    const within = enclosingNames(def.anc);
    for (const e of r.providerEntries(def)) {
      if (e.kind === "unknown") {
        unconfirmable(e.f, e.node, within, e.what);
        continue;
      }
      for (const cls of e.names) {
        const at = { rel: e.f.rel, line: e.f.parsed.lineOf(e.node.start), module: def.object };
        listings.set(cls, [...(listings.get(cls) ?? []), at]);
      }
    }
  }
  return listings;
}

function checkModuleSubclasses(r: Resolver, hits: Hit[]): void {
  for (const c of r.classList) {
    if (c.f.k === undefined || !c.cls.superClass) continue;
    const sup = unwrap(c.cls.superClass as Node);
    const base =
      sup.type === "Identifier"
        ? r.canon(c.f, sup.name as string).find((n) => r.modules.has(n))
        : undefined;
    if (!base) continue;
    hits.push({
      rule: "kc-wiring",
      rel: c.f.rel,
      line: c.f.parsed.lineOf(sup.start),
      message: `${c.name} extends the module ${base} and inherits its metadata, so every provider of ${base} gets a second instance: import ${base} instead`,
      within: enclosingNames([...c.anc, c.cls]),
    });
  }
}

/**
 * kc-wiring, duplicate instances: each class is provided by one module (others import it), so a
 * class in the `providers` of two modules (`@Module({ providers })` or a dynamic module object
 * `{ module, providers }`; a bare class, `useClass` or `configuredProcessor(X, ...)`) is reported at
 * every listing. Classes are resolved by name (aliased imports, re-exports, namespace members), and
 * lists are followed: a const array in any scanned file (`providers: LIST`, `[...LIST]`), a
 * conditional or `??` / `||` / `&&` of lists, and a parameter of a same-file, unexported function
 * that is only ever called (to the arguments of its calls). Reported as "cannot be confirmed
 * statically": any other list or element (a call, a member of a value, a conditional element, a
 * parameter of an exported function), `@Module(...)` metadata that is not an object visible
 * statically, and a subclass of a module (it inherits the module's metadata, so a second instance
 * of every provider).
 */
export function checkDuplicateProviders(r: Resolver, hits: Hit[]): void {
  const unconfirmable: UnconfirmableReporter = (f, node, within, what) =>
    hits.push({
      rule: "kc-wiring",
      rel: f.rel,
      line: f.parsed.lineOf(node.start),
      message: `${what}: which classes it provides cannot be confirmed statically, so kc-wiring cannot rule out a second instance; list the provider classes by name (or in a const array)`,
      within,
    });

  const listings = collectProviderListings(r, unconfirmable);
  for (const o of r.opaque) {
    if (o.f.k === undefined) continue;
    unconfirmable(o.f, o.node, enclosingNames(o.anc), `the @Module metadata of ${o.name}`);
  }
  checkModuleSubclasses(r, hits);

  for (const [cls, at] of listings) {
    if (new Set(at.map((a) => a.module)).size < 2) continue;
    for (const a of at) {
      hits.push({
        rule: "kc-wiring",
        rel: a.rel,
        line: a.line,
        message: `${cls} is provided by ${at.length} modules, so it has as many instances: provide it in its own module and import that module`,
        within: [],
      });
    }
  }
}
