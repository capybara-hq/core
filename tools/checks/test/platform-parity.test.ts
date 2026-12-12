import { fileURLToPath } from "node:url";
import {
  checkInputParity,
  inputParity,
  PLATFORM_OPERATION_PROVIDERS,
  PlatformOperations,
  ROUTE_SCHEMAS,
} from "@capybara-hq/kernel";
import { UI_SINGLE_SLOTS } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  clean,
  clean2,
  createRoute,
  flattenedLooser,
  looserBound,
  nestedLooser,
  orphan,
  patternDeclared,
  patternLoosened,
  renameMismatch,
  requiredLoosened,
  route,
  route2,
  route3,
  secretClean,
  secretNoPersonFields,
  secretParam,
  secretWithout,
  secretWithoutBlank,
  secretWithoutParam,
  staleLoosens,
  staleWithoutSecrets,
  twoRoutes,
  twoRoutesMismatch,
  twoRoutesMissing,
  typeMismatch,
  undeclaredExtra,
  undeclaredOmission,
  uploadRoute,
} from "../fixtures/platform-parity/cases.js";
import { checkPlatformOps, kernelRoutes } from "../src/platform-ops.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/platform-parity/${name}`, import.meta.url));

/**
 * Every registered operation without a Nest app: each provider gets a fresh registry as its first
 * constructor argument and `undefined` for every service. This assumes `onModuleInit` only
 * registers (handlers reach services when run, and nothing here runs one); a provider whose
 * `onModuleInit` touches a service fails here with its name.
 */
function registeredOperations() {
  const registry = new PlatformOperations();
  for (const Provider of PLATFORM_OPERATION_PROVIDERS) {
    const ctor = Provider as unknown as new (r: PlatformOperations) => { onModuleInit(): void };
    try {
      new ctor(registry).onModuleInit();
    } catch (e) {
      throw new Error(
        `${Provider.name}.onModuleInit must only register operations (it ran without services here): ${String(e)}`,
      );
    }
  }
  return registry.all();
}

const brief = (fs: readonly { op: string; field?: string; message: string }[]) =>
  fs.map((f) => ({ op: f.op, field: f.field }));

describe("inputParity", () => {
  it("passes an operation with equal types, bounds no looser and declared omits / extras", () => {
    expect(inputParity(clean, route)).toEqual([]);
  });

  it("(a) reports a field whose type differs from the route's", () => {
    const got = inputParity(typeMismatch, route);
    expect(brief(got)).toEqual([{ op: "things.type", field: "name" }]);
    expect(got[0]?.message).toContain("type");
  });

  it("(b) reports a route field the operation leaves out without listing it in omits", () => {
    const got = inputParity(undeclaredOmission, route);
    expect(brief(got)).toEqual([{ op: "things.omission", field: "visibility" }]);
    expect(got[0]?.message).toContain("omits");
  });

  it("(c) reports an operation field the route lacks without listing it in extras", () => {
    const got = inputParity(undeclaredExtra, route);
    expect(brief(got)).toEqual([{ op: "things.extra", field: "cursor" }]);
    expect(got[0]?.message).toContain("extras");
  });

  it("reports a bound looser than the route's", () => {
    const got = inputParity(looserBound, route);
    expect(brief(got)).toEqual([{ op: "things.bound", field: "name" }]);
    expect(got[0]?.message).toContain("maxLength");
  });

  it("reports stale omits and extras", () => {
    const got = inputParity(
      { ...clean, omits: ["note", "gone"], extras: ["cursor", "name"] },
      route,
    );
    expect(brief(got)).toEqual([
      { op: "things.create", field: "name" },
      { op: "things.create", field: "gone" },
    ]);
  });

  it("compares renamed and flattened fields at their route path, nested objects recursively", () => {
    expect(inputParity(clean2, route2)).toEqual([]);
  });

  it("(e) reports a field the route requires and the operation makes optional", () => {
    const got = inputParity(requiredLoosened, route2);
    expect(brief(got)).toEqual([{ op: "things.required", field: "code" }]);
    expect(got[0]?.message).toContain("required");
  });

  it("(f) reports a lost pattern; `loosens` with a reason excuses it; a needless entry is stale", () => {
    const got = inputParity(patternLoosened, route2);
    expect(brief(got)).toEqual([{ op: "things.pattern", field: "code" }]);
    expect(got[0]?.message).toContain("pattern");
    expect(inputParity(patternDeclared, route2)).toEqual([]);
    const stale = inputParity(staleLoosens, route2);
    expect(brief(stale)).toEqual([{ op: "things.stale", field: "code" }]);
    expect(stale[0]?.message).toContain("no looser");
  });

  it("(g) reports a renamed field whose type differs from its route field", () => {
    const got = inputParity(renameMismatch, route2);
    expect(brief(got)).toEqual([{ op: "things.rename", field: "thingId" }]);
    expect(got[0]?.message).toContain("`thingId` (`id`): type number");
  });

  it("(h) reports a looser nested field and a looser flattened field", () => {
    const nested = inputParity(nestedLooser, route2);
    expect(brief(nested)).toEqual([{ op: "things.nested", field: "spec" }]);
    expect(nested[0]?.message).toContain("spec.title"); // the path inside the field
    expect(nested[0]?.message).toContain("maxLength 20");
    const flat = inputParity(flattenedLooser, route2);
    expect(brief(flat)).toEqual([{ op: "things.flat", field: "title" }]);
    expect(flat[0]?.message).toContain("`title` (`spec.title`): maxLength unbounded");
  });

  it("platform-op-secret-param: a route field with secret() meta is a person field, never a param", () => {
    expect(inputParity(secretClean, route3)).toEqual([]);
    const param = inputParity(secretParam, route3);
    expect(param.map((f) => ({ op: f.op, field: f.field, rule: f.rule }))).toEqual([
      { op: "things.secret-param", field: "secretEntries", rule: "platform-op-secret-param" },
    ]);
    expect(param[0]?.message).toContain("platform-op-secret-param");
    expect(param[0]?.message).toContain("omits");
    const unasked = inputParity(secretNoPersonFields, route3);
    expect(unasked.map((f) => ({ op: f.op, field: f.field, rule: f.rule }))).toEqual([
      { op: "things.secret-unasked", field: "secretEntries", rule: "platform-op-secret-param" },
    ]);
    expect(unasked[0]?.message).toContain("personFields");
  });

  it("platform-op-secret-param: a withoutSecrets on an op whose route carries no secret is stale", () => {
    expect(
      checkInputParity([staleWithoutSecrets], [route]).map((f) => ({
        op: f.op,
        field: f.field,
        rule: f.rule,
      })),
    ).toEqual([
      { op: "things.stale-without", field: "withoutSecrets", rule: "platform-op-secret-param" },
    ]);
    // with a secret route it is not stale
    expect(checkInputParity([secretWithout], [route3])).toEqual([]);
  });

  it("platform-op-secret-param: withoutSecrets with a reason exempts an op that takes no secret, never one that does", () => {
    expect(inputParity(secretWithout, route3)).toEqual([]);
    for (const [op, id] of [
      [secretWithoutBlank, "things.preview-blank"],
      [secretWithoutParam, "things.preview-param"],
    ] as const) {
      expect(
        inputParity(op, route3).map((f) => ({ op: f.op, field: f.field, rule: f.rule })),
      ).toEqual([{ op: id, field: "secretEntries", rule: "platform-op-secret-param" }]);
    }
  });

  it("compares an operation mirroring two routes with the fields of both", () => {
    expect(checkInputParity([twoRoutes], [uploadRoute, createRoute])).toEqual([]);
    expect(brief(checkInputParity([twoRoutesMissing], [uploadRoute, createRoute]))).toEqual([
      { op: "things.missing", field: "uploadId" },
    ]);
    const mismatch = checkInputParity([twoRoutesMismatch], [uploadRoute, createRoute]);
    expect(brief(mismatch)).toEqual([{ op: "things.mismatch", field: "shareable" }]);
    expect(mismatch[0]?.route).toBe(createRoute.route);
  });

  it("(d) a mirror of a removed route: not registered here, an orphan for check:platform-ops", () => {
    expect(brief(checkInputParity([orphan], [route]))).toEqual([
      { op: "things.ghost", field: undefined },
    ]);
    const found = checkPlatformOps(fixture("orphan")).map((f) => [f.rule, f.message]);
    expect(found).toEqual([
      [
        "platform-op-orphan",
        "exclusion names a route that does not exist: `DELETE /api/v1/orgs/:orgId/ghosts/:id`",
      ],
      [
        "platform-op-orphan",
        "things.ghost: operation mirrors a route that does not exist: `GET /api/v1/orgs/:orgId/ghosts`",
      ],
    ]);
  });
});

// real work, not a wait: these parse every kernel controller and compare every route's schemas,
// which took 5.1 to 5.6 s under a loaded full run (over vitest's 5 s default)
describe("the real kernel tree", { timeout: 30_000 }, () => {
  const ops = registeredOperations();

  it("builds every registered operation", () => {
    expect(ops.length).toBeGreaterThan(30);
  });

  it("gives every operation that mirrors a route zero parity findings", () => {
    expect(checkInputParity(ops, ROUTE_SCHEMAS)).toEqual([]);
  });

  it("registers each route once, and only routes the controllers declare", () => {
    const keys = ROUTE_SCHEMAS.map((r) => r.route);
    expect(new Set(keys).size).toBe(keys.length);
    const routes = kernelRoutes(repoRoot);
    expect(keys.filter((k) => !routes.has(k))).toEqual([]);
  });

  it("declares each route's path params (but :orgId, the conversation's org) as its params", () => {
    const wrong = ROUTE_SCHEMAS.flatMap((r) => {
      const want = [...r.route.matchAll(/:([A-Za-z]+)/g)]
        .map((m) => m[1] as string)
        .filter((p) => p !== "orgId")
        .sort();
      const shape = r.params instanceof z.ZodObject ? Object.keys(r.params.shape).sort() : [];
      return JSON.stringify(want) === JSON.stringify(shape) ? [] : [{ route: r.route, shape }];
    });
    expect(wrong).toEqual([]);
  });

  // A connector's endpoint decides where it sends requests (#1519): the Platform tool may only
  // narrow, so no operation creates a custom connector (the route is a human-only exclusion, which
  // check:platform-ops requires of a route no operation mirrors), and every operation that takes
  // an endpoint either writes nothing (the preview) or refuses a move before the card.
  it("leaves where connectors send requests to a person (#1519)", () => {
    const create = "POST /api/v1/orgs/:orgId/connectors";
    expect(kernelRoutes(repoRoot).has(create)).toBe(true);
    expect(ops.filter((o) => o.mirrors.includes(create)).map((o) => o.id)).toEqual([]);
    const takingEndpoint = ops.filter(
      (o) => o.input instanceof z.ZodObject && "endpoint" in o.input.shape,
    );
    expect(takingEndpoint.map((o) => o.id).sort()).toEqual([
      "connectors.add-from-template",
      "connectors.preview",
      "connectors.update",
    ]);
    for (const op of takingEndpoint) {
      if (op.confirm === "read") continue;
      expect(op.precheck, op.id).toBeTypeOf("function");
      expect(
        op.errors?.map((e) => e.code),
        op.id,
      ).toContain("connector.destination_widening_not_allowed");
    }
  });

  it("goes red when a mirrored route gains a required field the operation lacks", () => {
    const op = ops.find((o) => o.id === "requests.create-import");
    const r = ROUTE_SCHEMAS.find((x) => x.route === op?.mirrors[0]);
    if (!op || !(r?.body instanceof z.ZodObject)) throw new Error("fixture route missing");
    const narrowed = { ...r, body: r.body.extend({ team: z.string().min(1).max(40) }) };
    expect(brief(inputParity(op, narrowed))).toEqual([
      { op: "requests.create-import", field: "team" },
    ]);
  });
});

describe("operation descriptions", () => {
  // the check wants literal descriptions, so the single slots they name are compared here
  it("a description naming a single slot lists every single slot of the SDK catalog", () => {
    const naming = registeredOperations().filter((op) =>
      UI_SINGLE_SLOTS.some((slot) => op.description.includes(slot)),
    );
    expect(naming.map((op) => op.id).sort()).toEqual([
      "org-settings.update",
      "plugins.apply-appearance",
      "plugins.platform-apply-appearance",
    ]);
    for (const op of naming) expect(op.description, op.id).toContain(UI_SINGLE_SLOTS.join(", "));
  });
});
