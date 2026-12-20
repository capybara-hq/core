import {
  type CredentialPlacementDeclaration,
  channelCredentialKey,
  credentialPlacementKey,
  identityPolicySchema,
  SLACK_SOCKET_PROFILE,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import type { PermissionSet } from "../../src/extensions/permission-set.js";
import {
  deriveExtensionStatus,
  extensionNeedsAction,
  isSensitivePermissionKey,
  migrationWarnings,
  permissionGroups,
  permissionKeyItems,
  reviewHash,
  reviewPermissionRows,
  SENSITIVE_EXTENSION_POINTS,
  type StatusInput,
  warningsDigest,
} from "../../src/extensions/permission-view.js";
import { purposeRowsOf } from "../../src/extensions/revision-approvals.js";

const base: PermissionSet = {
  provides: [],
  requires: [],
  optional: [],
  config: { deployment: [] },
  tables: [],
  permissions: {
    secrets: false,
    storage: false,
    http: [],
    tools: [],
    hooks: [],
    models: [],
    network: [],
    client: false,
    ui: { views: [], embeds: [], components: [] },
  },
};

describe("permissionGroups", () => {
  it("空集合没有分组", () => {
    expect(permissionGroups(base)).toEqual([]);
  });

  it("a host service is a sensitive host_service entry in the deviceAccess group", () => {
    const groups = permissionGroups({
      ...base,
      permissions: {
        ...base.permissions,
        deviceAccess: { services: ["agents"], hostServices: ["agents"] },
      },
    });
    expect(groups.find((g) => g.category === "deviceAccess")).toMatchObject({
      sensitive: true,
      entries: [
        { value: "agents", sensitive: true, reason: "device_access" },
        { value: "host:agents", sensitive: true, reason: "device_host_service" },
      ],
    });
    expect(permissionKeyItems(["permissions.deviceaccess.host:agents"])).toEqual([
      {
        value: "permissions.deviceaccess.host:agents",
        sensitive: true,
        reason: "device_host_service",
      },
    ]);
    expect(isSensitivePermissionKey("permissions.deviceaccess.host:agents")).toBe(true);
  });

  it("event types (permissions.triggers) form the last group, not sensitive", () => {
    const groups = permissionGroups({
      ...base,
      permissions: {
        ...base.permissions,
        tools: ["emit"],
        triggers: { emit: ["item.created", "item.updated"] },
      },
    });
    expect(groups.map((g) => g.category)).toEqual(["tools", "triggers"]);
    expect(groups[1]).toEqual({
      category: "triggers",
      sensitive: false,
      items: ["item.created", "item.updated"],
      entries: [
        { value: "item.created", sensitive: false },
        { value: "item.updated", sensitive: false },
      ],
    });
    expect(isSensitivePermissionKey("permissions.triggers:item.created")).toBe(false);
  });

  it("personal inbox items (permissions.inbox) form the last group, not sensitive", () => {
    const groups = permissionGroups({
      ...base,
      permissions: {
        ...base.permissions,
        triggers: { emit: ["item.created"] },
        inbox: true,
      },
    });
    expect(groups.map((g) => g.category)).toEqual(["triggers", "inbox"]);
    expect(groups[1]).toEqual({
      category: "inbox",
      sensitive: false,
      items: ["personal inbox items"],
      entries: [{ value: "personal inbox items", sensitive: false }],
    });
  });

  it("the read-only org facts form groups after the inbox, not sensitive", () => {
    const groups = permissionGroups({
      ...base,
      permissions: {
        ...base.permissions,
        inbox: true,
        agents: { read: true },
        conversations: { subjects: true },
        people: { read: true },
      },
    });
    expect(groups.map((g) => g.category)).toEqual(["inbox", "agents", "conversations", "people"]);
    expect(groups.slice(1).every((g) => !g.sensitive)).toBe(true);
    expect(groups[3]?.items).toEqual(["opaque member IDs"]);
  });

  it("a secret field is prefixed like the config group", () => {
    const groups = permissionGroups({
      ...base,
      config: { deployment: [{ path: "appSecret", secret: true }] },
    });
    const secrets = groups.find((g) => g.category === "secrets");
    expect(secrets?.items).toEqual(["deployment:appSecret"]);
  });

  it("按类别分组，敏感项为密钥、公开路由、工具、hook（及下面的敏感能力）；公开路由与普通路由分开", () => {
    const groups = permissionGroups({
      ...base,
      provides: ["channel@1"],
      config: {
        deployment: [
          { path: "token", secret: true },
          { path: "id", secret: false },
        ],
      },
      tables: ["t"],
      permissions: {
        secrets: true,
        storage: true,
        http: [
          { method: "GET", path: "/a", access: "member" },
          { method: "PUT", path: "/s", access: "admin" },
          { method: "POST", path: "/events", access: "public" },
          { method: "GET", path: "/ui/data", access: "embed" },
        ],
        tools: ["write"],
        hooks: ["run.completed"],
        models: [{ purpose: "chat", kind: "llm" }],
        network: ["a.example.com"],
        client: false,
        ui: { views: [], embeds: [], components: [] },
      },
    });
    const by = Object.fromEntries(groups.map((g) => [g.category, g]));
    expect(by.provides).toEqual({
      category: "provides",
      sensitive: true,
      items: ["channel@1"],
      entries: [{ value: "channel@1", sensitive: true, reason: "channel" }],
    });
    expect(by.config?.items).toEqual(["deployment:token", "deployment:id"]);
    expect(by.secrets).toEqual({
      category: "secrets",
      sensitive: true,
      items: ["secret store", "deployment:token"],
      entries: [
        { value: "secret store", sensitive: true, reason: "secrets" },
        { value: "deployment:token", sensitive: true, reason: "secrets" },
      ],
    });
    expect(by.http).toEqual({
      category: "http",
      sensitive: false,
      items: ["GET /a (member)", "PUT /s (admin)"],
      entries: [
        { value: "GET /a (member)", sensitive: false, route: { access: "member" } },
        { value: "PUT /s (admin)", sensitive: false, route: { access: "admin" } },
      ],
    });
    // public routes take no sign-in, embed routes need an embed token: separate sensitive groups
    expect(by.publicRoutes).toEqual({
      category: "publicRoutes",
      sensitive: true,
      items: ["POST /events (public)"],
      entries: [
        {
          value: "POST /events (public)",
          sensitive: true,
          reason: "public_routes",
          route: { access: "public" },
        },
      ],
    });
    expect(by.embedRoutes).toEqual({
      category: "embedRoutes",
      sensitive: true,
      items: ["GET /ui/data (embed)"],
      entries: [
        {
          value: "GET /ui/data (embed)",
          sensitive: true,
          reason: "embed_routes",
          route: { access: "embed" },
        },
      ],
    });
    expect(by.tools?.sensitive).toBe(true);
    expect(by.hooks?.sensitive).toBe(true);
    expect(by.models?.items).toEqual(["chat (llm)"]);
    expect(by.network?.sensitive).toBe(false);
    expect(by.storage?.sensitive).toBe(false);
  });

  it("提供 channel@1、directory@1 或 identity-source@1 时「提供」一组标为敏感（收到组织对话 / 能加人进组织 / 能登录成别人）", () => {
    for (const cap of ["channel@1", "directory@1", "identity-source@1"]) {
      const [g] = permissionGroups({ ...base, provides: ["counter@1", cap] });
      expect(g, cap).toEqual({
        category: "provides",
        sensitive: true,
        items: ["counter@1", cap],
        entries: [
          { value: "counter@1", sensitive: false },
          { value: cap, sensitive: true, reason: cap.split("@")[0]?.replaceAll("-", "_") },
        ],
      });
    }
    const [plain] = permissionGroups({ ...base, provides: ["counter@1", "model-provider@2"] });
    expect(plain?.sensitive).toBe(false);
  });

  it("D10 + planned extensions: providing device-provider@2 or object-store@1 makes the provides group sensitive, the CLI marks each item", () => {
    expect([...SENSITIVE_EXTENSION_POINTS].sort()).toEqual(
      [
        "channel@1",
        "context@1",
        "conversation-target@1",
        "directory@1",
        "identity-source@1",
        "object-store@1",
        "push-provider@1",
        "device-provider@2",
      ].sort(),
    );
    for (const cap of ["device-provider@2", "object-store@1", "push-provider@1"]) {
      const [g] = permissionGroups({ ...base, provides: [cap] });
      expect(g, cap).toEqual({
        category: "provides",
        sensitive: true,
        items: [cap],
        entries: [{ value: cap, sensitive: true, reason: cap.split("@")[0]?.replaceAll("-", "_") }],
      });
      expect(isSensitivePermissionKey(`provides:${cap}`), cap).toBe(true);
      // display only: requiring it is not sensitive
      expect(isSensitivePermissionKey(`requires:${cap}`), cap).toBe(false);
    }
  });

  it("route keys: public and embed are sensitive, member and admin are not", () => {
    expect(isSensitivePermissionKey("permissions.http.public:POST /hook")).toBe(true);
    expect(isSensitivePermissionKey("permissions.http.embed:GET /ui/data")).toBe(true);
    expect(isSensitivePermissionKey("permissions.http.member:GET /items")).toBe(false);
    expect(isSensitivePermissionKey("permissions.http.admin:PUT /settings")).toBe(false);
    expect(permissionKeyItems(["permissions.http.embed:GET /ui/data"])).toEqual([
      { value: "permissions.http.embed:GET /ui/data", sensitive: true, reason: "embed_routes" },
    ]);
  });
});

describe("deriveExtensionStatus", () => {
  const SHA = "a".repeat(64);
  const OLD = "b".repeat(64);
  const loaded = { state: "loaded", reason: null, sha256: SHA };
  const install = (over: Partial<StatusInput> = {}): StatusInput => ({
    source: "install",
    desired: { sha256: SHA, state: "enabled" },
    pendingApproval: false,
    configValid: true,
    migratedSha: SHA,
    replicas: [loaded, loaded],
    ...over,
  });

  it("安装记录：全部副本加载了目标包 → enabled；停用且没有副本还加载着 → disabled", () => {
    expect(deriveExtensionStatus(install())).toBe("enabled");
    expect(
      deriveExtensionStatus(
        install({
          desired: { sha256: SHA, state: "disabled" },
          replicas: [{ state: "unloaded", reason: null, sha256: SHA }],
        }),
      ),
    ).toBe("disabled");
  });

  it("converging：有副本还没换到目标包、还没有副本、或停用后仍有副本加载着", () => {
    expect(deriveExtensionStatus(install({ replicas: [loaded, { ...loaded, sha256: OLD }] }))).toBe(
      "converging",
    );
    expect(deriveExtensionStatus(install({ replicas: [] }))).toBe("converging");
    expect(deriveExtensionStatus(install({ desired: { sha256: SHA, state: "disabled" } }))).toBe(
      "converging",
    );
  });

  it("priority: failed > dependency > conflict > bootstrap_pin_moved > pending_approval > pending_config > pending_migration > converging", () => {
    const failed = { state: "failed", reason: "setup", sha256: SHA };
    const dep = { state: "pending", reason: "dependency", sha256: SHA };
    const all = {
      pendingApproval: true,
      configValid: false,
      migratedSha: null,
      replicas: [failed, dep],
    };
    expect(deriveExtensionStatus(install(all))).toBe("failed");
    expect(deriveExtensionStatus(install({ ...all, replicas: [dep] }))).toBe("dependency");
    const conflict = { state: "pending", reason: "conflict", sha256: SHA };
    expect(deriveExtensionStatus(install({ ...all, replicas: [conflict] }))).toBe("conflict");
    expect(deriveExtensionStatus(install({ ...all, replicas: [dep, conflict] }))).toBe(
      "dependency",
    );
    // a bootstrap install off every trusted pin waits for an update, never reads as failed
    const moved = { state: "pending", reason: "bootstrap_pin_moved", sha256: SHA };
    expect(deriveExtensionStatus(install({ ...all, replicas: [moved] }))).toBe(
      "bootstrap_pin_moved",
    );
    expect(deriveExtensionStatus(install({ ...all, replicas: [conflict, moved] }))).toBe(
      "conflict",
    );
    expect(deriveExtensionStatus(install({ ...all, replicas: [] }))).toBe("pending_approval");
    expect(deriveExtensionStatus(install({ ...all, pendingApproval: false, replicas: [] }))).toBe(
      "pending_config",
    );
    expect(
      deriveExtensionStatus(
        install({ ...all, pendingApproval: false, configValid: true, replicas: [] }),
      ),
    ).toBe("pending_migration");
  });

  it("旧包的 failed 行不算 failed（期望已换新包，该副本仍在收敛）；随提供方卸下（unloaded / dependency）算 dependency", () => {
    expect(
      deriveExtensionStatus(
        install({ replicas: [loaded, { state: "failed", reason: "sync", sha256: OLD }] }),
      ),
    ).toBe("converging");
    expect(
      deriveExtensionStatus(
        install({ replicas: [{ state: "unloaded", reason: "dependency", sha256: SHA }] }),
      ),
    ).toBe("dependency");
  });

  it("待批准与期望状态无关（F-N）：停用的安装记录同样 pending_approval；停用时不看迁移", () => {
    expect(
      deriveExtensionStatus(
        install({
          desired: { sha256: SHA, state: "disabled" },
          pendingApproval: true,
          replicas: [],
        }),
      ),
    ).toBe("pending_approval");
    expect(
      deriveExtensionStatus(
        install({ desired: { sha256: SHA, state: "disabled" }, migratedSha: null, replicas: [] }),
      ),
    ).toBe("disabled");
  });

  it("配置声明：始终期望启用，不看 sha 与迁移记录", () => {
    const declared: StatusInput = {
      source: "config",
      desired: null,
      pendingApproval: false,
      configValid: true,
      migratedSha: null,
      replicas: [{ state: "loaded", reason: null, sha256: null }],
    };
    expect(deriveExtensionStatus(declared)).toBe("enabled");
    expect(deriveExtensionStatus({ ...declared, configValid: false, replicas: [] })).toBe(
      "pending_config",
    );
    expect(deriveExtensionStatus({ ...declared, replicas: [] })).toBe("converging");
  });
});

describe('extensionNeedsAction ("extensions to act on" in the admin overview)', () => {
  it("待批准、待配置、失败、依赖缺失与副本不一致（收敛中 / 待迁移）算；启用与停用不算", () => {
    expect(
      (
        [
          "enabled",
          "disabled",
          "pending_approval",
          "pending_config",
          "pending_migration",
          "converging",
          "failed",
          "dependency",
          "conflict",
        ] as const
      ).filter(extensionNeedsAction),
    ).toEqual([
      "pending_approval",
      "pending_config",
      "pending_migration",
      "converging",
      "failed",
      "dependency",
      "conflict",
    ]);
  });
});

describe("migrationWarnings：越出插件 schema 的语句（foreign_schema）", () => {
  it("内核表、GRANT / REVOKE、角色、函数 / 触发器、事务控制标 foreign_schema；自己 schema 里的普通语句不标", () => {
    const sql = [
      "CREATE TABLE IF NOT EXISTS notes (id int)",
      "INSERT INTO notes SELECT 1",
      "UPDATE capybara.accounts SET is_super_admin = true",
      'INSERT INTO notes SELECT count(*) FROM "capybara".sessions',
      "GRANT ALL ON notes TO public",
      "REVOKE SELECT ON notes FROM public",
      "ALTER ROLE app SUPERUSER",
      "CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql",
      "CREATE TRIGGER t AFTER INSERT ON notes FOR EACH ROW EXECUTE FUNCTION f()",
      "COMMIT",
      "SELECT 'capybara.accounts'",
    ].join(";\n");
    const kinds = migrationWarnings([{ file: "0001_x.sql", sql }], "notes-plugin").map((w) => [
      w.line,
      w.kind,
    ]);
    expect(kinds).toEqual([
      [3, "foreign_schema"],
      [4, "foreign_schema"],
      [5, "foreign_schema"],
      [6, "foreign_schema"],
      [7, "foreign_schema"],
      [8, "foreign_schema"],
      [9, "foreign_schema"],
      [10, "foreign_schema"],
    ]);
  });

  it("exempts only the exact extension RLS helper and still reviews adjoining statements", () => {
    const helper = `CREATE OR REPLACE FUNCTION rls_admits(row_org text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform'
      OR row_org = pg_catalog.current_setting('capybara.org_id', true)
$$;`;
    const warnings = (sql: string) =>
      migrationWarnings([{ file: "0001_x.sql", sql }], "notes-plugin");

    expect(
      warnings(`-- Install the local policy predicate.
${helper}`),
    ).toEqual([]);
    const adjacent = warnings(`${helper}
GRANT ALL ON notes TO public;`);
    expect(adjacent).toMatchObject([
      { kind: "foreign_schema", statement: "GRANT ALL ON notes TO public" },
    ]);

    for (const variant of [
      helper.replace("row_org =", "row_org <>"),
      helper.replace("LANGUAGE sql", "LANGUAGE  sql"),
      helper.replace("STABLE", "/* review */ STABLE"),
      helper.replace("rls_admits", "public.rls_admits"),
      helper.replaceAll("$$", () => "$policy$"),
      helper.slice(0, -1),
    ]) {
      expect(warnings(variant).map((warning) => warning.kind)).toEqual(["foreign_schema"]);
    }
  });

  it("reviewHash 并入警告：权限相同、警告不同 → 摘要不同；没有警告时与只看权限的摘要相同", () => {
    const w = migrationWarnings(
      [{ file: "0001_x.sql", sql: "GRANT ALL ON notes TO public;" }],
      "notes-plugin",
    );
    expect(w).toHaveLength(1);
    expect(reviewHash(base, [])).toBe(reviewHash(base));
    expect(reviewHash(base, w)).not.toBe(reviewHash(base));
    const w2 = migrationWarnings([{ file: "0002_y.sql", sql: "COMMIT;" }], "notes-plugin");
    expect(reviewHash(base, w2)).not.toBe(reviewHash(base, w));
  });
});

describe("foreign_schema：别的 schema、search_path、建 schema / 扩展、OWNER TO、COPY PROGRAM（Ruling P4 跟进）", () => {
  it("逐条标出；写自己 schema（plugin_notes_plugin.x）或不带 schema 的不标", () => {
    const sql = [
      "CREATE TABLE IF NOT EXISTS plugin_notes_plugin.items (id int)",
      "INSERT INTO items VALUES (1)",
      "CREATE INDEX IF NOT EXISTS items_idx ON plugin_notes_plugin.items (id)",
      "SET search_path TO public",
      "INSERT INTO public.audit VALUES (1)",
      "CREATE TABLE IF NOT EXISTS plugin_other.stolen (id int)",
      'UPDATE "plugin_other".t SET x = 1',
      "CREATE INDEX IF NOT EXISTS i ON public.t (id)",
      "CREATE SCHEMA IF NOT EXISTS extra",
      "CREATE EXTENSION IF NOT EXISTS pgcrypto",
      "ALTER TABLE items OWNER TO postgres",
      "COPY items FROM PROGRAM 'curl x'",
      "DROP TABLE IF EXISTS other_schema.t",
    ].join(";\n");
    const flagged = migrationWarnings([{ file: "0001_x.sql", sql }], "notes-plugin")
      .filter((w) => w.kind === "foreign_schema")
      .map((w) => w.line);
    expect(flagged).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it("warningsDigest：无警告为空串；不含行号（只挪行不变），语句变了就变；摘要键标敏感", () => {
    const a = migrationWarnings([{ file: "0001_x.sql", sql: "GRANT ALL ON t TO public;" }], "p");
    const moved = migrationWarnings(
      [{ file: "0001_x.sql", sql: "\n\nGRANT ALL ON t TO public;" }],
      "p",
    );
    const b = migrationWarnings([{ file: "0001_x.sql", sql: "GRANT SELECT ON t TO public;" }], "p");
    expect(warningsDigest([])).toBe("");
    expect(warningsDigest(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(warningsDigest(moved)).toBe(warningsDigest(a));
    expect(warningsDigest(b)).not.toBe(warningsDigest(a));
    expect(permissionKeyItems([`migration.warnings:${warningsDigest(a)}`])).toEqual([
      {
        value: `migration.warnings:${warningsDigest(a)}`,
        sensitive: true,
        reason: "migration_warnings",
      },
    ]);
  });
});

it("reviews scoped secret requests with the exact destination and the raw-read purpose", () => {
  const referencePurpose = { en: "Authenticate vendor requests.", zh: "验证供应商请求的身份。" };
  const rawPurpose = { en: "Read the credential.", zh: "读取凭据。" };
  const key = "permissions.secrets.reference:api-key:bearer:https://vendor.example";
  const groups = permissionGroups(
    {
      ...base,
      permissions: {
        ...base.permissions,
        secretReferences: [
          {
            name: "api-key",
            origin: "https://vendor.example",
            use: "bearer",
            purpose: referencePurpose,
          },
        ],
        secretsRawRead: [{ name: "api-key", scope: "org", purpose: rawPurpose }],
      },
    },
    new Set([key]),
  );
  expect(groups.find((group) => group.category === "secrets")).toMatchObject({
    sensitive: true,
    entries: expect.arrayContaining([
      {
        value: "reference:api-key:bearer:https://vendor.example",
        purpose: referencePurpose,
        sensitive: true,
        reason: "secrets",
        granted: true,
      },
      {
        value: "raw-read:api-key",
        purpose: rawPurpose,
        sensitive: true,
        reason: "secrets",
        granted: false,
      },
    ]),
  });
});

it("shows both exchange destinations and treats the exact operation key as sensitive", () => {
  const placement: CredentialPlacementDeclaration = {
    id: "tenant",
    scheme: "credential-exchange",
    operation: "directory.listMembers",
    destination: { kind: "origin", origin: "https://directory.example" },
    pathPrefix: "/members",
    method: "GET",
    placement: { kind: "bearer" },
    purpose: { en: "Read directory members", zh: "Read directory members" },
    exchange: {
      destination: { kind: "origin", origin: "https://auth.example" },
      path: "/token",
      fields: [{ name: "app_secret", configField: "secret" }],
      tokenPath: ["token"],
      expiresInPath: ["expires"],
    },
  };
  const key = credentialPlacementKey(placement);
  expect(key).toMatch(
    /^permissions\.net\.credential-exchange:body-field:directory:tenant:bearer:[0-9a-f]{64}$/,
  );
  expect(isSensitivePermissionKey(key)).toBe(true);
  expect(
    permissionGroups(
      {
        ...base,
        permissions: { ...base.permissions, credentialPlacements: [placement] },
      },
      new Set([key]),
    ),
  ).toMatchObject([
    {
      category: "secrets",
      entries: [
        {
          value:
            "placement:tenant (bearer): GET https://directory.example/members/** (any subpath or query) via POST https://auth.example/token",
          sensitive: true,
          granted: true,
        },
      ],
    },
  ]);
  expect(
    credentialPlacementKey({
      ...placement,
      exchange: {
        ...placement.exchange,
        path: "/other",
      },
    }),
  ).not.toBe(key);
});

it("shows every origin a vendor-region placement can reach, verbatim", () => {
  const placement: CredentialPlacementDeclaration = {
    id: "chat",
    scheme: "bearer",
    field: "apiKey",
    operation: "model-provider.stream",
    destination: { kind: "vendor-region", profile: "bailian-v1" },
    pathPrefix: "/services/aigc/text-generation/generation",
    method: "POST",
    placement: { kind: "bearer" },
    purpose: { en: "Chat", zh: "对话" },
  };
  expect(
    permissionGroups({
      ...base,
      permissions: { ...base.permissions, credentialPlacements: [placement] },
    }),
  ).toMatchObject([
    {
      category: "secrets",
      entries: [
        {
          value:
            "placement:chat (bearer): POST vendor-region:bailian-v1 {https://dashscope-us.aliyuncs.com | https://dashscope.aliyuncs.com | https://{workspaceId}.cn-beijing.maas.aliyuncs.com | https://{workspaceId}.ap-southeast-1.maas.aliyuncs.com | https://{workspaceId}.cn-hongkong.maas.aliyuncs.com | https://{workspaceId}.ap-northeast-1.maas.aliyuncs.com | https://{workspaceId}.eu-central-1.maas.aliyuncs.com}/api/v1/services/aigc/text-generation/generation [X-DashScope-SSE: enable] from config:apiKey",
        },
      ],
    },
  ]);
});

it("shows the reviewed emailVerified rule on the identity exchange entry", () => {
  const purpose = { en: "Sign in with Example.", zh: "使用示例登录。" };
  const policy = identityPolicySchema.parse({
    label: purpose,
    authorizeUrl: "https://identity.example/authorize",
    tokenUrl: "https://identity.example/token",
    body: "form",
    clientIdField: "clientId",
    clientSecretField: "clientSecret",
    publicFields: [],
    pkce: true,
    purpose,
    verification: {
      kind: "oidc",
      issuers: ["https://identity.example"],
      jwksUrl: "https://identity.example/jwks",
      algorithms: ["RS256"],
      requiredClaims: [],
    },
    mapping: {
      subject: "sub",
      tenant: { kind: "claim", field: "hd", fallback: "consumer" },
      email: "email",
      emailVerified: "email_verified",
    },
  });
  const rule = [{ claimPresent: "hd" }, { emailDomain: ["gmail.com"] }];
  const entry = (identityPolicy: typeof policy) =>
    permissionGroups({ ...base, permissions: { ...base.permissions, identityPolicy } }).find(
      (g) => g.category === "secrets",
    )?.entries[0];
  expect(
    entry(
      identityPolicySchema.parse({
        ...policy,
        mapping: { ...policy.mapping, emailVerifiedRequireAny: rule },
      }),
    ),
  ).toEqual({
    value: "credential-exchange:https://identity.example/token",
    sensitive: true,
    reason: "secrets",
    purpose,
    emailVerifiedRequireAny: rule,
  });
  expect(entry(policy)).not.toHaveProperty("emailVerifiedRequireAny");
});

it("reviews a channel credential separately from the declared destinations", () => {
  const item = {
    scheme: "slack-socket",
    profile: SLACK_SOCKET_PROFILE,
    operation: "channel.connect",
    purpose: { zh: "接收消息", en: "Receive events" },
  } as const;
  const set = {
    ...base,
    permissions: {
      ...base.permissions,
      channelCredentials: [item],
      network: ["slack.com", "wss-primary.slack.com"],
    },
  };
  const key = channelCredentialKey(item);
  const groups = permissionGroups(set, new Set([key]));
  const row = reviewPermissionRows(set).rows.find((row) => row.key === key);
  const label = groups.find((group) => group.category === "secrets")?.entries[0]?.value;
  for (const text of [row?.reason, label]) {
    expect(text).toContain("POST https://slack.com/api/apps.connections.open");
    expect(text).toContain("url");
    expect(text).toContain("wss-");
    expect(text).toContain("5000");
    expect(text).toContain("30000");
  }
  const signed = purposeRowsOf(set).rows.find((entry) => entry.key === key);
  for (const text of [signed?.en, signed?.zh]) {
    expect(text).toContain("apps.connections.open");
    expect(text).toContain("wss-");
  }
  // Simulate a revision with a different native heartbeat policy.
  const changed = structuredClone(item);
  Reflect.set(changed.profile, "pingIntervalMs", 1000);
  expect(
    reviewHash({ ...set, permissions: { ...set.permissions, channelCredentials: [changed] } }),
  ).not.toBe(reviewHash(set));
  expect(groups.find((g) => g.category === "secrets")?.entries).toMatchObject([
    { granted: true, sensitive: true, purpose: item.purpose },
  ]);
  expect(groups.find((g) => g.category === "network")?.items).toEqual([
    "slack.com",
    "wss-primary.slack.com",
  ]);
});

it("discloses model and task segments and the closed catalog query in review", () => {
  const model = {
    id: "model",
    operation: "model-provider.stream",
    method: "GET",
    scheme: "bearer",
    destination: { kind: "config-url", field: "baseUrl" },
    field: "apiKey",
    pathPrefix: "/v1/models",
    placement: { kind: "named-header", name: "x-api-key" },
    purpose: { en: "Models", zh: "模型" },
  } as const;
  const lookup = {
    ...model,
    id: "lookup",
    destination: { kind: "vendor-region", profile: "bailian-v1" },
    pathPrefix: "/models",
    placement: { kind: "bearer" },
  } as const;
  const task = {
    ...lookup,
    id: "task",
    operation: "model-provider.generateImage",
    pathPrefix: "/tasks",
  } as const;
  const review = JSON.stringify(
    permissionGroups({
      ...base,
      permissions: {
        ...base.permissions,
        credentialPlacements: [
          model,
          lookup,
          task,
          {
            ...model,
            id: "subtree",
            method: "POST",
            pathPrefix: "/v1",
            placement: { kind: "bearer" },
          },
          {
            ...task,
            id: "async",
            method: "POST",
            pathPrefix: "/services/aigc/text2image/image-synthesis",
          },
        ],
      },
    }),
  );
  expect(review).toContain("/v1/** (any subpath or query)");
  expect(review).toContain("/image-synthesis [X-DashScope-Async: enable]");
  expect(review).toContain("/v1/models/{id}");
  expect(review).toContain("/api/v1/tasks/{id}");
  expect(review).toContain(
    "/api/v1/models?page_no=1..1000&page_size=200&supports=inference&language={zh-CN|en-US}&model={id}",
  );
});

it("shows the Ark signing scheme, origins, body bounds and management fields", () => {
  const groups = permissionGroups({
    ...base,
    permissions: {
      ...base.permissions,
      arkDiscovery: {
        profile: "ark-v1",
        action: "ListEndpoints",
        accessKeyId: "management.accessKeyId",
        secretAccessKey: "management.secretAccessKey",
        purpose: { en: "List", zh: "列表" },
      },
    },
  });
  expect(groups).toMatchObject([
    {
      category: "secrets",
      entries: [
        {
          sensitive: true,
          value:
            "Ark POST {https://ark.cn-beijing.volcengineapi.com | https://ark.cn-shanghai.volcengineapi.com}/?Action=ListEndpoints&Version=2024-01-01 {PageNumber 1–100, PageSize 1–100} (Volcengine V4 HMAC-SHA256, service ark, management.accessKeyId, management.secretAccessKey)",
        },
      ],
    },
  ]);
});
