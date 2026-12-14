import { describe, expect, it } from "vitest";
import {
  EXTENSION_POINT_CARDINALITY,
  EXTENSION_POINTS,
  ExtensionPermissionError,
  ExtensionPointUnavailableError,
  permissionKeys,
  validatePermissions,
} from "../src/index.js";

describe("EXTENSION_POINTS", () => {
  it("marks org-scoped points", () => {
    expect(EXTENSION_POINTS.channel?.orgScoped).toBe(true);
    expect(EXTENSION_POINTS.directory?.orgScoped).toBe(true);
    expect(EXTENSION_POINTS["identity-source"]?.orgScoped).toBe(false);
    expect(EXTENSION_POINTS["object-store"]?.cardinality).toBe("single");
  });
  it("derives EXTENSION_POINT_CARDINALITY", () => {
    expect(EXTENSION_POINT_CARDINALITY["device-provider"]).toBe("multi");
    expect(EXTENSION_POINT_CARDINALITY.channel).toBe("multi");
  });
});

describe("errors", () => {
  it("names plugin and manifest item", () => {
    const e = new ExtensionPermissionError("slack", "permissions.secrets");
    expect(e.message).toMatch(/slack/);
    expect(e.message).toMatch(/permissions\.secrets/);
    expect(e.name).toBe("ExtensionPermissionError");
    expect(new ExtensionPointUnavailableError("x").name).toBe("ExtensionPointUnavailableError");
  });
});

describe("validatePermissions", () => {
  it("accepts undefined and a full valid manifest", () => {
    expect(validatePermissions("slack", undefined)).toEqual([]);
    expect(
      validatePermissions("slack", {
        secrets: true,
        http: [
          { method: "POST", path: "/events", access: "public" },
          { method: "GET", path: "/events", access: "member" },
        ],
        tools: ["a"],
        hooks: ["session.start", "tool.preExecute"],
        models: [{ purpose: "slack.summary", kind: "chat", label: { zh: "摘要", en: "Summary" } }],
        storage: true,
        network: ["slack.com", "api.slack.com"],
      }),
    ).toEqual([]);
  });
  it("rejects unknown keys", () => {
    expect(validatePermissions("slack", { bogus: true }).join()).toMatch(/bogus/);
  });
  it("rejects non-object", () => {
    expect(validatePermissions("slack", 3)).not.toEqual([]);
  });
  it("rejects bad model purpose prefix and kind", () => {
    const errs = validatePermissions("slack", {
      models: [{ purpose: "other.x", kind: "chat", label: { zh: "a", en: "b" } }],
    });
    expect(errs.join()).toMatch(/slack\./);
    expect(
      validatePermissions("slack", {
        models: [{ purpose: "slack.x", kind: "image", label: { zh: "a", en: "b" } }],
      }),
    ).not.toEqual([]);
    expect(
      validatePermissions("slack", {
        models: [{ purpose: "slack.x", kind: "chat", label: { zh: "", en: "b" } }],
      }),
    ).not.toEqual([]);
  });
  it("accepts an optional bilingual purpose description", () => {
    const purpose = { purpose: "slack.x", kind: "chat", label: { zh: "摘要", en: "Summary" } };
    expect(validatePermissions("slack", { models: [purpose] })).toEqual([]);
    expect(
      validatePermissions("slack", {
        models: [{ ...purpose, description: { zh: "概括消息。", en: "Summarize messages." } }],
      }),
    ).toEqual([]);
  });

  it.each([null, { zh: "中文" }, { zh: 3, en: "Description" }, { zh: " ", en: "Description" }])(
    "rejects a malformed purpose description: %j",
    (description) => {
      expect(
        validatePermissions("slack", {
          models: [
            { purpose: "slack.x", kind: "chat", label: { zh: "摘要", en: "Summary" }, description },
          ],
        }).join(),
      ).toContain("description");
    },
  );

  it("rejects duplicate purposes", () => {
    const m = { purpose: "slack.x", kind: "chat", label: { zh: "a", en: "b" } };
    expect(validatePermissions("slack", { models: [m, m] }).join()).toMatch(/duplicate/);
  });
  it("rejects bad and duplicate routes", () => {
    expect(
      validatePermissions("p", { http: [{ method: "GET", path: "x", access: "public" }] }),
    ).not.toEqual([]);
    expect(
      validatePermissions("p", { http: [{ method: "PATCH", path: "/x", access: "public" }] }),
    ).not.toEqual([]);
    expect(
      validatePermissions("p", {
        http: [
          { method: "GET", path: "/x", access: "public" },
          { method: "GET", path: "/x", access: "member" },
        ],
      }).join(),
    ).toMatch(/duplicate/);
  });
  it("rejects invalid domains", () => {
    for (const d of ["http://a.com", "a.com/path", "nodot", "a b.com", ""]) {
      expect(validatePermissions("p", { network: [d] })).not.toEqual([]);
    }
  });
  it("rejects wrong types and duplicate tools", () => {
    expect(validatePermissions("p", { secrets: "yes" })).not.toEqual([]);
    expect(validatePermissions("p", { storage: 1 })).not.toEqual([]);
    expect(validatePermissions("p", { tools: ["a", "a"] }).join()).toMatch(/duplicate/);
    expect(validatePermissions("p", { tools: [1] })).not.toEqual([]);
  });
  it("accepts only the closed list of hook mount points", () => {
    const all = [
      "session.start",
      "session.end",
      "agent.preStep",
      "model.request",
      "model.response",
      "tool.preExecute",
      "tool.postExecute",
      "usage.report",
    ];
    expect(validatePermissions("p", { hooks: all })).toEqual([]);
    expect(validatePermissions("p", { hooks: ["x"] }).join()).toMatch(/hook "x"/);
    expect(validatePermissions("p", { hooks: ["session.Start"] })).not.toEqual([]);
  });
  describe("permissions.http access", () => {
    const BAD =
      "permissions.http entries need method GET/POST/PUT/DELETE, a path starting with /, and access public/embed/member/admin";
    const errs = (h: unknown) => validatePermissions("p", { http: [h] });
    it("requires a valid access", () => {
      expect(errs({ method: "GET", path: "/x" })).toContain(BAD);
      expect(errs({ method: "GET", path: "/x", access: "org-admin" })).toContain(BAD);
      expect(errs({ method: "POST", path: "/x", public: true })).toContain(BAD);
    });
    it("puts embed routes under /ui/", () => {
      expect(errs({ method: "GET", path: "/data", access: "embed" })).toContain(
        'permissions.http embed route "GET /data" must be under /ui/',
      );
      expect(errs({ method: "GET", path: "/ui/data", access: "embed", surfaces: ["s"] })).toEqual(
        [],
      );
    });
    it("requires surfaces on an embed route and refuses them elsewhere (plan task 3.2c)", () => {
      const need = /is an embed route and must list the embed contributions/;
      expect(errs({ method: "GET", path: "/ui/data", access: "embed" }).join()).toMatch(need);
      expect(
        errs({ method: "GET", path: "/ui/data", access: "embed", surfaces: [] }).join(),
      ).toMatch(need);
      expect(
        errs({ method: "GET", path: "/ui/data", access: "embed", surfaces: ["a", "a"] }).join(),
      ).toMatch(need);
      expect(
        errs({
          method: "GET",
          path: "/ui/data",
          access: "embed",
          surfaces: Array.from({ length: 17 }, (_, i) => `s${i}`),
        }).join(),
      ).toMatch(need);
      expect(
        errs({ method: "GET", path: "/ui/data", access: "embed", surfaces: [1] }).join(),
      ).toMatch(need);
      expect(errs({ method: "GET", path: "/x", access: "public", surfaces: ["s"] }).join()).toMatch(
        /declares surfaces, which only an embed route may/,
      );
      expect(errs({ method: "GET", path: "/x", access: "member", surfaces: ["s"] }).join()).toMatch(
        /declares surfaces/,
      );
    });
    it("keeps :orgId out of member and admin paths", () => {
      expect(errs({ method: "GET", path: "/orgs/:orgId/x", access: "member" })).toContain(
        'permissions.http route "GET /orgs/:orgId/x" must not contain :orgId (the org comes from the mount)',
      );
      expect(errs({ method: "GET", path: "/a/:orgId", access: "admin" })).toHaveLength(1);
      // anywhere in the path: find-my-way lets a later duplicate `:orgId` (`/x-:orgId`) win
      for (const path of [
        "/x/:orgId.json",
        "/:orgId-:y",
        "/x/:orgId(\\d+)",
        "/x-:orgId",
        "/a.:orgId",
      ]) {
        expect(errs({ method: "GET", path, access: "member" })).toHaveLength(1);
      }
      expect(errs({ method: "GET", path: "/x/:orgIdent", access: "member" })).toEqual([]);
    });
    it("reserves /orgs/", () => {
      const m =
        'permissions.http route "POST /orgs/hook" must not start with /orgs/ (reserved for org routes)';
      expect(errs({ method: "POST", path: "/orgs/hook", access: "public" })).toContain(m);
      expect(
        validatePermissions("p", { http: [{ method: "POST", path: "/orgs", access: "public" }] }),
      ).toHaveLength(1);
    });
    it("keys duplicates by method and path regardless of access", () => {
      expect(
        validatePermissions("p", {
          http: [
            { method: "GET", path: "/x", access: "public" },
            { method: "GET", path: "/x", access: "admin" },
          ],
        }).join(),
      ).toMatch(/duplicate route "GET \/x"/);
    });
    it("accepts all four levels", () => {
      expect(
        validatePermissions("p", {
          http: [
            { method: "GET", path: "/a", access: "public" },
            { method: "GET", path: "/ui/b", access: "embed", surfaces: ["s"] },
            { method: "GET", path: "/c", access: "member" },
            { method: "POST", path: "/c", access: "admin" },
          ],
        }),
      ).toEqual([]);
    });
  });
  it("rejects a model purpose with an empty suffix", () => {
    expect(
      validatePermissions("slack", {
        models: [{ purpose: "slack.", kind: "chat", label: { zh: "a", en: "b" } }],
      }).join(),
    ).toMatch(/slack\./);
  });
});

describe("validatePermissions setupChecks", () => {
  it("accepts setupChecks ids", () => {
    expect(validatePermissions("slack", { setupChecks: ["bot-token", "app-token", "0x"] })).toEqual(
      [],
    );
    expect(validatePermissions("slack", { setupChecks: [] })).toEqual([]);
  });
  it("rejects bad ids", () => {
    for (const id of ["Bot", "-a", "a_b", "capybara:public-url", "a.b", "", "a".repeat(49), " a"]) {
      expect(validatePermissions("p", { setupChecks: [id] }), id).not.toEqual([]);
    }
    expect(validatePermissions("p", { setupChecks: ["a".repeat(48)] })).toEqual([]);
    expect(validatePermissions("p", { setupChecks: [1] })).not.toEqual([]);
    expect(validatePermissions("p", { setupChecks: "bot-token" }).join()).toMatch(/array/);
  });
  it("rejects duplicates", () => {
    expect(validatePermissions("p", { setupChecks: ["a", "a"] }).join()).toMatch(/duplicate/);
  });
  it("rejects more than 32 ids", () => {
    const ids = Array.from({ length: 33 }, (_, i) => `c${i}`);
    expect(validatePermissions("p", { setupChecks: ids.slice(0, 32) })).toEqual([]);
    expect(validatePermissions("p", { setupChecks: ids }).join()).toMatch(/32/);
  });
});

describe("permissions.dialIn", () => {
  const provides = ["device-provider@2"];
  it("accepts permissions.dialIn with a protocol", () => {
    expect(
      validatePermissions("p", { dialIn: { protocol: "capybara-device/6" } }, provides),
    ).toEqual([]);
  });
  it("rejects dialIn without provides device-provider@2", () => {
    for (const other of [undefined, [], ["channel@1"], ["device-provider@1"]]) {
      expect(
        validatePermissions("p", { dialIn: { protocol: "capybara-device/6" } }, other).join(),
      ).toMatch(/device-provider@2/);
    }
  });
  it("rejects a malformed dialIn protocol", () => {
    for (const dialIn of [
      { protocol: "x" },
      { protocol: "Capybara/5" },
      { protocol: 5 },
      {},
      { protocol: "capybara-device/6", extra: true },
      "capybara-device/6",
      null,
    ]) {
      expect(validatePermissions("p", { dialIn }, provides), JSON.stringify(dialIn)).not.toEqual(
        [],
      );
    }
  });
});

describe("scoped secrets", () => {
  const purpose = { en: "Authenticate vendor requests.", zh: "验证供应商请求的身份。" };
  const reference = {
    name: "api-key",
    origin: "https://vendor.example",
    use: "bearer",
    purpose,
  } as const;
  const raw = { name: "api-key", scope: "org", purpose } as const;

  it("keeps the reference, raw read, and legacy permissions distinct", () => {
    const permissions = { secrets: true, secretReferences: [reference], secretsRawRead: [raw] };
    expect(validatePermissions("vendor", permissions)).toEqual([]);
    expect(permissionKeys({ permissions })).toEqual(
      expect.arrayContaining([
        "permissions.secrets",
        "permissions.secrets.rawread:api-key",
        "permissions.secrets.reference:api-key:bearer:https://vendor.example",
      ]),
    );
    expect(
      permissionKeys({
        permissions: {
          secretReferences: [{ ...reference, origin: "https://vendor.example:8443" }],
        },
      }),
    ).toEqual(["permissions.secrets.reference:api-key:bearer:https://vendor.example:8443"]);
  });

  it.each([
    "http://vendor.example",
    "https://vendor.example:443",
    "https://vendor.example/v1",
    "https://vendor.example/",
    "https://vendor.example#fragment",
    "https://*.example",
    "https://name:password@vendor.example",
  ])("rejects a noncanonical or broad origin: %s", (origin) => {
    expect(
      validatePermissions("vendor", { secretReferences: [{ ...reference, origin }] }),
    ).not.toEqual([]);
  });

  it("rejects wildcard names, unrecognized uses, duplicate rows, and missing purposes", () => {
    for (const permissions of [
      { secretReferences: [{ ...reference, use: "sign" }] },
      { secretReferences: [reference, reference] },
      { secretsRawRead: [{ ...raw, name: "*" }] },
      { secretsRawRead: [{ ...raw, purpose: { en: purpose.en } }] },
    ]) {
      expect(validatePermissions("vendor", permissions)).not.toEqual([]);
    }
  });
});

describe("model provider credential placements", () => {
  const placement = {
    id: "model",
    scheme: "bearer",
    operation: "model-provider.stream",
    field: "apiKey",
    destination: { kind: "config-url", field: "baseUrl" },
    method: "POST",
    pathPrefix: "/chat/completions",
    placement: { kind: "bearer" },
    purpose: { en: "Call the model", zh: "调用模型" },
  };
  const validate = (row: unknown, point = "model-provider@2") =>
    validatePermissions("test", { credentialPlacements: [row] }, [point]);

  it.each(["listModels", "stream", "embed", "generateImage"])(
    "binds %s to the provider's exact major",
    (method) => {
      const row = { ...placement, operation: `model-provider.${method}` };
      expect(validate(row)).toEqual([]);
      expect(validate(row, "model-provider@1")).not.toEqual([]);
      expect(validate(row, "web-fetch@1")).not.toEqual([]);
    },
  );

  it("limits endpoint-key selection to a model call with a kernel-selected endpoint", () => {
    const row = {
      ...placement,
      field: "apiKeys",
      destination: { kind: "model-endpoint", field: "endpoints" },
    };
    expect(validate(row)).toEqual([]);
    expect(validate({ ...row, operation: "model-provider.listModels" })).not.toEqual([]);
    expect(validate({ ...row, operation: "web-fetch.fetch" }, "web-fetch@1")).not.toEqual([]);
    expect(validate({ ...row, destination: { ...row.destination, name: "chosen" } })).not.toEqual(
      [],
    );
    expect(validate({ ...row, placement: { kind: "body-field", path: ["key"] } })).not.toEqual([]);
  });
});
