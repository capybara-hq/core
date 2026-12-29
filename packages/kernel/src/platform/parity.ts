import { z } from "zod";
import type { PlatformOperation } from "./operation.js";
import type { RouteSchemas } from "./route-schemas.js";

/** One difference between an operation's input and its mirrored route (spec §14.5 item 3). */
export interface ParityFinding {
  op: string;
  route: string;
  /** The operation field (or declaration entry) it is about; absent when about the whole route. */
  field?: string;
  /** The named rule of a finding that has one (`platform-op-secret-param`). */
  rule?: "platform-op-secret-param";
  message: string;
}

/** What {@link inputParity} reads of an operation. */
export type ParityOperation = Pick<PlatformOperation, "id" | "input" | "mirrors"> &
  Partial<
    Pick<
      PlatformOperation,
      "omits" | "extras" | "renames" | "loosens" | "personFields" | "withoutSecrets"
    >
  >;

type Json = Record<string, unknown>;

interface Field {
  schema: Json;
  required: boolean;
}

/** `:orgId` is the conversation's org: never an operation field, so never compared. */
const IMPLICIT = new Set(["orgId"]);
/** Bounds an operation may tighten but never loosen: the upper ones, then the lower ones. */
const UPPER = ["maxLength", "maximum", "exclusiveMaximum", "maxItems", "maxProperties"] as const;
const LOWER = ["minLength", "minimum", "exclusiveMinimum", "minItems", "minProperties"] as const;

const toJson = (s: z.ZodType): Json =>
  z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Json;

/** Keywords whose value is data, never a schema: a `secret` key inside them is no marker. */
const DATA_KEYWORDS = new Set(["const", "enum", "default", "examples"]);

/**
 * Whether a JSON Schema holds the SDK's `secret()` meta anywhere (`z.toJSONSchema` copies the meta
 * `{ secret: true }` onto the node), nested objects, items, unions and `$defs` included.
 */
function holdsSecret(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(holdsSecret);
  if (typeof node !== "object" || node === null) return false;
  const o = node as Json;
  if (o.secret === true) return true;
  return Object.entries(o).some(([k, v]) => !DATA_KEYWORDS.has(k) && holdsSecret(v));
}

/** A schema's alternatives: the branches of `anyOf` / `oneOf` (flattened), else itself. */
function alternatives(s: Json): Json[] {
  const branches = (s.anyOf ?? s.oneOf) as Json[] | undefined;
  return branches ? branches.flatMap(alternatives) : [s];
}

const propsOf = (s: Json): Record<string, Json> | undefined =>
  s.properties as Record<string, Json> | undefined;
const requiredOf = (s: Json): Set<string> => new Set((s.required ?? []) as string[]);

/**
 * The top-level fields of an object schema; of a union, each branch's fields (a field that
 * differs between branches is the `anyOf` of its branch schemas, required only when every
 * branch requires it).
 */
function fieldsOf(s: Json): Map<string, Field> {
  const branches = alternatives(s);
  const out = new Map<string, { schemas: Json[]; requiredIn: number }>();
  for (const branch of branches) {
    const req = requiredOf(branch);
    for (const [k, v] of Object.entries(propsOf(branch) ?? {})) {
      const f = out.get(k) ?? { schemas: [], requiredIn: 0 };
      f.schemas.push(v);
      if (req.has(k)) f.requiredIn += 1;
      out.set(k, f);
    }
  }
  return new Map(
    [...out].map(([k, f]) => {
      const distinct = [...new Map(f.schemas.map((v) => [JSON.stringify(v), v])).values()];
      const schema = distinct.length === 1 ? (distinct[0] as Json) : { anyOf: distinct };
      return [k, { schema, required: f.requiredIn === branches.length }];
    }),
  );
}

/** The route field at a dotted path (`definition.name`): required only when every step is. */
function fieldAt(fields: Map<string, Field>, path: string): Field | undefined {
  const [head, ...rest] = path.split(".");
  let f = fields.get(head as string);
  for (const seg of rest) {
    if (f === undefined) return undefined;
    const holder = alternatives(f.schema).find((a) => propsOf(a)?.[seg] !== undefined);
    const next = holder && propsOf(holder)?.[seg];
    if (!holder || !next) return undefined;
    f = { schema: next, required: f.required && requiredOf(holder).has(seg) };
  }
  return f;
}

function jsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** The JSON types a schema accepts; `undefined` when it accepts anything. */
function typesOf(s: Json): Set<string> | undefined {
  if (s.type !== undefined) return new Set(Array.isArray(s.type) ? s.type : [s.type as string]);
  if ("const" in s) return new Set([jsonType(s.const)]);
  if (Array.isArray(s.enum)) return new Set(s.enum.map(jsonType));
  return undefined;
}

/** `integer` is a `number`; every other type only itself. */
const typeFits = (t: string, allowed: Set<string>): boolean =>
  allowed.has(t) || (t === "integer" && allowed.has("number"));

const describeTypes = (t: Set<string> | undefined): string =>
  t === undefined ? "any" : [...t].sort().join(" | ");

function valuesOf(s: Json): unknown[] | undefined {
  if ("const" in s) return [s.const];
  return Array.isArray(s.enum) ? s.enum : undefined;
}

function atPath(path: string, top: string, why: string): string {
  return path === top ? why : `${path}: ${why}`;
}

function typeAndValuesMisfit(op: Json, route: Json, path: string, top: string): string | null {
  const want = typesOf(route);
  const got = typesOf(op);
  if (want !== undefined && (got === undefined || [...got].some((t) => !typeFits(t, want)))) {
    return atPath(
      path,
      top,
      `type ${describeTypes(got)} in the operation, ${describeTypes(want)} in the route`,
    );
  }
  const allowed = valuesOf(route);
  if (allowed !== undefined) {
    const vs = valuesOf(op);
    const keys = new Set(allowed.map((v) => JSON.stringify(v)));
    if (vs === undefined || vs.some((v) => !keys.has(JSON.stringify(v)))) {
      return atPath(
        path,
        top,
        `values ${vs === undefined ? "any" : JSON.stringify(vs)} are looser than the route's ${JSON.stringify(allowed)}`,
      );
    }
  }
  return null;
}

function boundsAndPatternMisfit(op: Json, route: Json, path: string, top: string): string | null {
  for (const k of UPPER) {
    const r = route[k] as number | undefined;
    const o = op[k] as number | undefined;
    if (r !== undefined && (o === undefined || o > r)) {
      return atPath(path, top, `${k} ${o ?? "unbounded"} is looser than the route's ${r}`);
    }
  }
  for (const k of LOWER) {
    const r = route[k] as number | undefined;
    const o = op[k] as number | undefined;
    if (r !== undefined && (o === undefined || o < r)) {
      return atPath(path, top, `${k} ${o ?? "unbounded"} is looser than the route's ${r}`);
    }
  }
  for (const k of ["pattern", "format"] as const) {
    if (route[k] !== undefined && op[k] !== route[k]) {
      return atPath(
        path,
        top,
        `${k} ${op[k] === undefined ? "none" : JSON.stringify(op[k])} differs from the route's ${JSON.stringify(route[k])}`,
      );
    }
  }
  return null;
}

function objectPropsMisfit(op: Json, route: Json, path: string, top: string): string | null {
  const rp = propsOf(route);
  if (rp === undefined) return null;
  const sub = (k: string) => `${path}.${k}`;
  const opProps = propsOf(op) ?? {};
  const opReq = requiredOf(op);
  for (const k of requiredOf(route)) {
    if (!opReq.has(k))
      return atPath(sub(k), top, "required by the route, optional or missing here");
  }
  for (const [k, v] of Object.entries(opProps)) {
    const r = rp[k];
    if (r === undefined) return atPath(sub(k), top, "no field of the route");
    const why = fieldMismatch(v, r, sub(k), top);
    if (why !== null) return why;
  }
  return null;
}

function containerMisfit(op: Json, route: Json, path: string, top: string): string | null {
  const propsWhy = objectPropsMisfit(op, route, path, top);
  if (propsWhy !== null) return propsWhy;
  const sub = (k: string) => `${path}.${k}`;
  if (route.additionalProperties === false && op.additionalProperties !== false) {
    return atPath(path, top, "accepts unknown keys, the route does not");
  }
  // a record's values: an operation closed to unknown keys accepts none, else its values must fit
  if (typeof route.additionalProperties === "object" && op.additionalProperties !== false) {
    const why = fieldMismatch(
      (op.additionalProperties ?? {}) as Json,
      route.additionalProperties as Json,
      sub("*"),
      top,
    );
    if (why !== null) return why;
  }
  if (typeof route.propertyNames === "object") {
    const why = fieldMismatch(
      (op.propertyNames ?? {}) as Json,
      route.propertyNames as Json,
      sub("<key>"),
      top,
    );
    if (why !== null) return why;
  }
  if (typeof route.items === "object" && route.items !== null) {
    return fieldMismatch((op.items ?? {}) as Json, route.items as Json, sub("[]"), top);
  }
  return null;
}

/**
 * Why one operation alternative accepts more than one route alternative, or null when it accepts
 * no more (spec §14.5 item 3). Objects, arrays and records are compared recursively: every
 * operation property is a route property, every property the route requires the operation
 * requires, a closed route object is closed in the operation, items and values fit.
 */
function misfit(op: Json, route: Json, path: string, top: string): string | null {
  return (
    typeAndValuesMisfit(op, route, path, top) ??
    boundsAndPatternMisfit(op, route, path, top) ??
    containerMisfit(op, route, path, top)
  );
}

/** Why the operation's schema accepts more than the route's, or null: each op alternative fits one. */
function fieldMismatch(op: Json, route: Json, path: string, top: string): string | null {
  const routeAlts = alternatives(route);
  for (const a of alternatives(op)) {
    const reasons = routeAlts.map((b) => misfit(a, b, path, top));
    if (!reasons.includes(null)) return reasons[0] as string;
  }
  return null;
}

/**
 * Compares an operation's input with its mirrored routes' body + query + path params (spec
 * §14.5 item 3), on their input JSON Schemas. An operation mirroring several routes (an upload
 * and the write that takes its id) is compared with the fields of all of them: a field is
 * compared with each route that has it, and `omits` / `extras` are read against the union.
 * - each input field is compared with the route field of the same name, or the route path its
 *   `renames` entry names (`skillId` → `id`, `name` → `definition.name`): the same type (an
 *   operation `integer` fits a route `number`), enum values a subset, bounds no looser
 *   (`maxLength` / `maximum` / `maxItems` at most the route's, the lower bounds at least), the
 *   same `pattern` and `format`, and required where the route requires it; nested objects,
 *   arrays and records recursively (a nested optional route field the operation leaves out is
 *   allowed, a required one is not);
 * - a `loosens` entry names an input field allowed to accept more than the route (with the
 *   reason); it is still compared by type, and an entry that loosens nothing is stale;
 * - a top-level route field the input neither has nor renames into is listed in `omits`, an input
 *   field with no route counterpart in `extras`; stale entries of either are findings;
 * - rule `platform-op-secret-param`: a route field holding the SDK's `secret()` meta anywhere is
 *   never an input field (it is in `omits`), and the operation defines `personFields`, or says in
 *   `withoutSecrets` why it takes none of them and asks for none (a preview without the credential).
 */
type RouteFieldEntry = { route: string; r: string; fields: Map<string, Field> };
type RouteFieldHolder = RouteFieldEntry & { routeField: Field };
type AddFinding = (field: string, message: string, route?: string) => void;

function checkLoosenedField(
  k: string,
  target: string,
  name: string,
  reason: string,
  opField: Field,
  holders: readonly RouteFieldHolder[],
  all: string,
  add: AddFinding,
): void {
  if (reason.trim() === "") add(k, `\`loosens\` names \`${k}\` without a reason`);
  let looser = false;
  for (const { route, r, routeField } of holders) {
    const want = typesOf(routeField.schema);
    const got = typesOf(opField.schema);
    if (want !== undefined && (got === undefined || [...got].some((t) => !typeFits(t, want)))) {
      add(
        k,
        `${name}: type ${describeTypes(got)} in the operation, ${describeTypes(want)} in the route (${r}; \`loosens\` excuses bounds, never the type)`,
        route,
      );
    }
    looser ||=
      (routeField.required && !opField.required) ||
      fieldMismatch(opField.schema, routeField.schema, target, target) !== null;
  }
  if (!looser) add(k, `\`loosens\` names ${name}, which is no looser than ${all}`);
}

function checkSecretRouteFields(
  op: ParityOperation,
  perRoute: readonly RouteFieldEntry[],
  covered: ReadonlySet<string>,
  out: ParityFinding[],
): void {
  // rule `platform-op-secret-param` (platform web parity spec §9): a route field carrying a
  // `secret()` value is entered by the person on the card, never passed by the model
  for (const { route, r, fields } of perRoute) {
    for (const [k, f] of fields) {
      if (!holdsSecret(f.schema)) continue;
      const secretRule = (message: string) =>
        out.push({
          op: op.id,
          route,
          field: k,
          rule: "platform-op-secret-param",
          message: `${op.id}: platform-op-secret-param: ${message}`,
        });
      if (covered.has(k)) {
        secretRule(
          `\`${k}\` of ${r} carries a secret (\`secret()\` meta): leave it out of the input, list it in \`omits\`, and have the person enter it on the card (\`personFields\`)`,
        );
      } else if (op.personFields === undefined && !op.withoutSecrets?.trim()) {
        secretRule(
          `\`${k}\` of ${r} carries a secret (\`secret()\` meta): the operation must define \`personFields\`, so the person enters secrets on the card, or say in \`withoutSecrets\` why it takes none`,
        );
      }
    }
  }
}

function checkMissingAndStale(
  perRoute: readonly RouteFieldEntry[],
  opFields: ReadonlyMap<string, Field>,
  routeKeys: ReadonlySet<string>,
  covered: ReadonlySet<string>,
  omits: ReadonlySet<string>,
  extras: ReadonlySet<string>,
  renames: ReadonlyMap<string, string>,
  loosens: ReadonlyMap<string, string>,
  all: string,
  add: AddFinding,
): void {
  const reported = new Set<string>();
  for (const { route, r, fields } of perRoute) {
    for (const k of fields.keys()) {
      if (!covered.has(k) && !omits.has(k) && !reported.has(k)) {
        reported.add(k);
        add(k, `\`${k}\` of ${r} is missing from the input and not in \`omits\``, route);
      }
    }
  }
  for (const k of omits) {
    if (!routeKeys.has(k)) add(k, `\`omits\` names \`${k}\`, no field of ${all}`);
    else if (covered.has(k)) add(k, `\`omits\` names \`${k}\`, but the input has it`);
  }
  for (const k of extras) {
    if (!opFields.has(k)) add(k, `\`extras\` names \`${k}\`, which the input lacks`);
  }
  for (const k of renames.keys()) {
    if (!opFields.has(k)) add(k, `\`renames\` names \`${k}\`, which the input lacks`);
  }
  for (const k of loosens.keys()) {
    if (!opFields.has(k)) add(k, `\`loosens\` names \`${k}\`, which the input lacks`);
  }
}

function checkOperationInputField(
  k: string,
  opField: Field,
  perRoute: readonly RouteFieldEntry[],
  renames: ReadonlyMap<string, string>,
  extras: ReadonlySet<string>,
  loosens: ReadonlyMap<string, string>,
  covered: Set<string>,
  all: string,
  add: AddFinding,
): void {
  const target = renames.get(k) ?? k;
  const holders: RouteFieldHolder[] = perRoute.flatMap((p) => {
    const f = fieldAt(p.fields, target);
    return f === undefined ? [] : [{ ...p, routeField: f }];
  });
  if (holders.length === 0) {
    if (renames.has(k)) add(k, `\`renames\` maps \`${k}\` to \`${target}\`, no field of ${all}`);
    else if (!extras.has(k)) add(k, `\`${k}\` is no field of ${all} and not in \`extras\``);
    return;
  }
  covered.add(target.split(".")[0] as string);
  const name = target === k ? `\`${k}\`` : `\`${k}\` (\`${target}\`)`;
  if (extras.has(k)) {
    const first = holders[0] as RouteFieldHolder;
    add(k, `\`extras\` names \`${k}\`, which ${first.r} has as \`${target}\``, first.route);
  }
  const reason = loosens.get(k);
  if (reason !== undefined) {
    checkLoosenedField(k, target, name, reason, opField, holders, all, add);
    return;
  }
  for (const { route, r, routeField } of holders) {
    if (routeField.required && !opField.required) {
      add(
        k,
        `${name} is required by ${r} but optional here (declare it in \`loosens\` if meant)`,
        route,
      );
    }
    const why = fieldMismatch(opField.schema, routeField.schema, target, target);
    if (why !== null) add(k, `${name}: ${why} (${r})`, route);
  }
}

export function inputParity(
  op: ParityOperation,
  routes: RouteSchemas | readonly RouteSchemas[],
): ParityFinding[] {
  const list: readonly RouteSchemas[] = Array.isArray(routes) ? routes : [routes as RouteSchemas];
  const out: ParityFinding[] = [];
  const allRoutes = list.map((x) => x.route).join(", ");
  const add: AddFinding = (field, message, route = allRoutes) =>
    out.push({ op: op.id, route, field, message: `${op.id}: ${message}` });
  const opFields = fieldsOf(toJson(op.input));
  /** Each route's top-level fields (but the implicit ones). */
  const perRoute: RouteFieldEntry[] = list.map((x) => {
    const fields = new Map<string, Field>();
    for (const part of [x.params, x.query, x.body]) {
      if (part === undefined) continue;
      for (const [k, v] of fieldsOf(toJson(part))) if (!IMPLICIT.has(k)) fields.set(k, v);
    }
    return { route: x.route, r: `\`${x.route}\``, fields };
  });
  const routeKeys = new Set(perRoute.flatMap((p) => [...p.fields.keys()]));
  const all = list.map((x) => `\`${x.route}\``).join(", ");
  const omits = new Set(op.omits ?? []);
  const extras = new Set(op.extras ?? []);
  const renames = new Map(Object.entries(op.renames ?? {}));
  const loosens = new Map(Object.entries(op.loosens ?? {}));
  /** Top-level route fields an input field covers (by name or by a rename into it). */
  const covered = new Set<string>();

  for (const [k, opField] of opFields) {
    checkOperationInputField(k, opField, perRoute, renames, extras, loosens, covered, all, add);
  }
  checkSecretRouteFields(op, perRoute, covered, out);
  checkMissingAndStale(
    perRoute,
    opFields,
    routeKeys,
    covered,
    omits,
    extras,
    renames,
    loosens,
    all,
    add,
  );
  return out;
}

/**
 * {@link inputParity} of every operation against the routes it mirrors; a mirrored route whose
 * schemas are not registered is a finding too (a removed route is `check:platform-ops`'s orphan).
 */
export function checkInputParity(
  ops: readonly ParityOperation[],
  routes: readonly RouteSchemas[],
): ParityFinding[] {
  const byRoute = new Map(routes.map((r) => [r.route, r]));
  return ops.flatMap((op) => {
    const registered = op.mirrors.flatMap((m) => byRoute.get(m) ?? []);
    return [
      ...staleWithoutSecrets(op, byRoute),
      ...op.mirrors
        .filter((m) => !byRoute.has(m))
        .map((m) => ({
          op: op.id,
          route: m,
          message: `${op.id} mirrors \`${m}\`, whose schemas are not in ROUTE_SCHEMAS: export them from the controller's <domain>.schemas.ts and list them there`,
        })),
      // the registered mirrors together: an upload route and the write taking its id are one op
      ...(registered.length > 0 ? inputParity(op, registered) : []),
    ];
  });
}

/**
 * Rule `platform-op-secret-param`: a `withoutSecrets` reason on an operation none of whose
 * registered mirrored routes carries a secret field is stale (it would hide a later secret).
 */
function staleWithoutSecrets(
  op: ParityOperation,
  byRoute: ReadonlyMap<string, RouteSchemas>,
): ParityFinding[] {
  if (op.withoutSecrets === undefined) return [];
  const routes = op.mirrors.flatMap((m) => byRoute.get(m) ?? []);
  const secret = routes.some((r) =>
    [r.params, r.query, r.body].some((part) => part !== undefined && holdsSecret(toJson(part))),
  );
  if (secret || routes.length === 0) return [];
  return [
    {
      op: op.id,
      route: op.mirrors.join(", "),
      field: "withoutSecrets",
      rule: "platform-op-secret-param",
      message: `${op.id}: platform-op-secret-param: \`withoutSecrets\` is stale: no mirrored route carries a secret field; remove it`,
    },
  ];
}
