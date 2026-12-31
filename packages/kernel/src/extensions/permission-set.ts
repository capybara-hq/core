import { readdir, readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { IdentityPolicy } from "@capybara-hq/plugin-sdk";
import {
  type CredentialPlacementDeclaration,
  permissionKeys as catalogPermissionKeys,
  type ExtensionManifest,
  type ExtensionPermissions,
  type HttpAccess,
  type HttpPermission,
  type PeopleField,
  type PermissionPurpose,
  type SecretRawReadDeclaration,
  type SecretReferenceDeclaration,
  secretReferenceKey,
  staticManifestOf,
  staticPermissionDeclarations,
} from "@capybara-hq/plugin-sdk";
import type { core } from "zod";
import { configFields } from "../config/fields.js";
import { MIGRATION_FILE_RE } from "../db/migrator.js";
import { pluginSchemaName } from "../db/plugin-schema-name.js";

export {
  AGENTS_KEY,
  CLIENT_KEY,
  CONVERSATIONS_KEY,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
  DIAL_IN_KEY_PREFIX,
  INBOX_KEY,
  PEOPLE_FIELD_KEY_PREFIX,
  PEOPLE_KEY,
  PERSONAL_CREDENTIALS_KEY,
  POLICY_HOOK_KEY_PREFIX,
  RAW_EGRESS_PERMISSION_KEY,
  TRIGGERS_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  WARNINGS_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";

/** 一个配置字段：点路径（根即叶子时为空串）与是否密钥。 */
export interface PermissionConfigField {
  path: string;
  secret: boolean;
}

/**
 * The normalized permissions an extension declares. Every list is sorted and deduplicated; comparisons
 * use stable string keys ({@link permissionKeys}).
 */
/** What a review shows of a route beyond its permission key (none of it changes the key). */
export interface RouteFacts {
  surfaces?: string[];
  response?: "stream" | "websocket";
  headers?: string[];
  limits?: NonNullable<HttpPermission["limits"]>;
}

/** The facts of a declared route a review shows (absent ones omitted, lists sorted). */
export function routeFacts(r: HttpPermission): RouteFacts {
  return {
    ...(r.surfaces?.length && { surfaces: [...r.surfaces].sort() }),
    ...((r.response === "stream" || r.response === "websocket") && { response: r.response }),
    ...(r.headers?.length && { headers: [...r.headers].sort() }),
    ...(r.limits && Object.keys(r.limits).length > 0 && { limits: { ...r.limits } }),
  };
}

export interface PermissionSet {
  provides: string[];
  requires: string[];
  optional: string[];
  config: { deployment: PermissionConfigField[] };
  /** 插件迁移里 `CREATE TABLE` 的表名（插件自己 schema 下的不带前缀）。 */
  tables: string[];
  purposes?: Record<string, PermissionPurpose>;
  permissions: {
    secrets: boolean;
    identityPolicy?: IdentityPolicy;
    channelCredentials?: NonNullable<ExtensionPermissions["channelCredentials"]>;
    secretReferences?: SecretReferenceDeclaration[];
    pushDelivery?: NonNullable<ExtensionPermissions["pushDelivery"]>;
    arkDiscovery?: NonNullable<ExtensionPermissions["arkDiscovery"]>;
    credentialPlacements?: CredentialPlacementDeclaration[];
    secretsRawRead?: SecretRawReadDeclaration[];
    storage: boolean;
    kv?: true;
    lock?: true;
    bus?: true;
    queue?: true;
    outbox?: true;
    /**
     * The declared routes. The permission keys (and so approvals) come from method, path and access
     * only; the other facts (plan task 3.2c) are bound to the revision, enforced by the kernel and
     * shown in the review, but never require an approval of their own.
     */
    http: ({ method: string; path: string; access: HttpAccess } & RouteFacts)[];
    tools: string[];
    /** Tools with a separate permission for invocation without asking. */
    silentTools?: string[];
    hooks: string[];
    /**
     * Mount points with `policy` hooks (`permissions.policyHooks`, M-1). Deployment state reads it from
     * the revision grant to fail calls closed where the plugin is not loaded. Absent when none are
     * declared.
     */
    policyHooks?: string[];
    /** 模型用途（label 只是展示文案，不参与比较）。 */
    models: { purpose: string; kind: string }[];
    network: string[];
    /**
     * Client code (`permissions.client`, client extensions spec §5.4): the plugin ships a browser
     * bundle that runs with full access in members' browsers.
     */
    client: boolean;
    /**
     * UI contributions (`permissions.ui`): `views` are recorded at review; `embeds` and
     * `components` require explicit permission.
     */
    ui: {
      views: string[];
      embeds: string[];
      components: string[];
      queries?: string[];
      actions?: string[];
    };
    /**
     * Setup check ids (`permissions.setupChecks`, setup guides v2 §10.2): recorded and shown at
     * review but never blocking loading, like `ui.views` (a check gets only data the extension
     * already gets for the same target). Absent when none are declared.
     */
    setupChecks?: string[];
    /**
     * The dial-in protocol of a device provider whose machines connect to the deployment
     * (`permissions.dialIn`, device provider spec §5): blocking like any other permission. Absent
     * when not declared.
     */
    dialIn?: { protocol: string };
    /**
     * The device services the extension runs in conversations' devices
     * (`permissions.deviceAccess`, browser use spec §7): one blocking key per service. Absent when
     * not declared. `loopbackPorts` (browser loopback port grants design):
     * its services may be granted local ports of the device, one blocking key; present only when
     * declared true.
     */
    deviceAccess?: {
      services: string[];
      loopbackPorts?: true;
      siteAccess?: true;
      /** Services that may run on the owner's machine outside the sandbox: one blocking key each. */
      hostServices?: string[];
    };
    /**
     * The event types the extension may emit (`permissions.triggers.emit`, collaboration spec
     * §4.2): one blocking key per type, so an upgrade adding a type waits for approval. Absent
     * when not declared.
     */
    triggers?: { emit: string[] };
    /**
     * Personal inbox items (`permissions.inbox`, collaboration spec §4.9): one blocking key. Absent
     * when not declared.
     */
    inbox?: true;
    /**
     * Read-only org facts (`permissions.agents`, `permissions.conversations`,
     * `permissions.people`): one blocking key each. Absent when not declared.
     */
    agents?: { read: true };
    conversations?: { subjects: true };
    people?: { read: true; fields?: PeopleField[] };
    personalCredentials?: true;
    /**
     * Raw network egress outside `ctx.net` (`permissions.fullAccess.rawEgress`: node:http2,
     * WebSocket long connections, a Docker Engine over node:http until brokered access arrives,
     * plan 3.1c), with the declared purpose. One sensitive, blocking key; the execution decision
     * forces the server realm into full access for it. Absent when not declared.
     */
    fullAccess?: { rawEgress: { purpose: PermissionPurpose } };
    /**
     * The `net.privateEndpoints` aliases the extension may be granted
     * (`permissions.net.privateEndpoints`), sorted by alias, with their declared purposes. One
     * sensitive, blocking key per alias. Absent when not declared.
     */
    net?: {
      privateEndpoints?: { alias: string; purpose: PermissionPurpose }[];
    };
  };
  /**
   * 安装记录包迁移警告的摘要（`warningsDigest`，Ruling P4）；没有警告或不是安装记录时省略。
   * 记入快照：权限不变、警告变了同样要重新批准；没有摘要的旧快照遇到有警告的包同样要重新批准。
   */
  warningsDigest?: string;
}

const cmp = (a: string, b: string) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};
const sortedUnique = <T extends string>(xs: readonly T[] | undefined) =>
  [...new Set(xs ?? [])].sort(cmp);

const IDENT = '(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
const CREATE_TABLE_RE = new RegExp(
  String.raw`\bcreate\s+(?:(?:global|local)\s+)?(?:(?:temp|temporary|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?(${IDENT}(?:\s*\.\s*${IDENT})?)`,
  "gi",
);

/** 标识符规范化：带引号的去引号（`""` 还原为 `"`），不带引号的转小写（同 PG 规则）。 */
const normIdent = (s: string) =>
  s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase();

/**
 * SQL without its `--` and closed block comments (comment marks inside string literals are not
 * told apart: good enough here). Block comments are cut in one pass: `/*` repeated without an end
 * takes quadratic time as one expression. An unclosed one stays, so nothing after it is hidden.
 */
function stripComments(sql: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = sql.indexOf("/*", from);
    const close = open < 0 ? -1 : sql.indexOf("*/", open + 2);
    if (close < 0) break;
    out += `${sql.slice(from, open)} `;
    from = close + 2;
  }
  return (out + sql.slice(from)).replace(/--[^\n]*/g, " ");
}

/**
 * 解析 SQL 中 `CREATE [TEMP|UNLOGGED] TABLE [IF NOT EXISTS] [schema.]name` 的表名（按出现顺序，不去重）；
 * 其他语句忽略。schema 等于 `ownSchema` 时去掉前缀（与不带前缀等价），其他 schema 保留 `schema.name`。
 *
 * 已知局限（够用即可，不是 SQL 解析器）：
 * - 只看 `CREATE TABLE`：`ALTER TABLE ... RENAME TO` 改名后的新表名不会出现；视图 / 物化视图、
 *   序列、函数等其他建对象语句不计入；
 * - 不带引号的标识符只识别 ASCII（字母、数字、`_`、`$`），不带引号的非 ASCII 表名会被截断或漏掉；
 * - 去注释不理会字符串字面量与 `$$` 块：字符串里的 `--` / `/*` 会被当作注释，字符串里的
 *   `CREATE TABLE x` 文本会被误计。
 */
export function parseCreatedTables(sql: string, ownSchema: string): string[] {
  const out: string[] = [];
  for (const m of stripComments(sql).matchAll(CREATE_TABLE_RE)) {
    const parts = (m[1] as string).match(new RegExp(IDENT, "g")) ?? [];
    const names = parts.map(normIdent);
    if (names.length === 2 && names[0] === ownSchema) out.push(names[1] as string);
    else out.push(names.join("."));
  }
  return out;
}

function fieldsOf(schema: core.$ZodType | undefined): PermissionConfigField[] {
  if (!schema) return [];
  return configFields(schema)
    .map((f) => ({ path: f.path, secret: f.meta?.secret === true }))
    .sort((a, b) => cmp(a.path, b.path));
}

/**
 * 计算插件的权限集合：provides / requires / optional、两级配置字段（路径与是否密钥，经 `configFields` 遍历 zod schema）、
 * 迁移 SQL 中创建的表、清单 `permissions` 各项；全部规范化排序。
 * @param pluginDir 插件模块所在目录（`manifest.migrations` 相对它解析）。
 */
export async function computePermissionSet(
  manifest: ExtensionManifest,
  pluginDir: string,
): Promise<PermissionSet> {
  const tables: string[] = [];
  if (manifest.migrations) {
    const dir = resolvePath(pluginDir, manifest.migrations);
    const schema = pluginSchemaName(manifest.name);
    try {
      const names = (await readdir(dir)).filter((f) => MIGRATION_FILE_RE.test(f)).sort();
      for (const n of names) {
        tables.push(...parseCreatedTables(await readFile(resolvePath(dir, n), "utf8"), schema));
      }
    } catch (e) {
      throw new Error(
        `plugin ${manifest.name}: cannot read migrations at "${dir}": ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
  }
  return buildPermissionSet({
    provides: manifest.provides,
    requires: manifest.requires,
    optional: manifest.optional,
    config: {
      deployment: fieldsOf(manifest.config?.deployment),
    },
    tables,
    permissions: manifest.permissions,
    purposes: staticPermissionDeclarations(staticManifestOf(manifest)).purposes,
  });
}

/**
 * 由已提取的各项拼出规范化的权限集合（排序去重）：{@link computePermissionSet}（真实模块）与
 * 插件包的 `permissionSetOfPackage`（静态 manifest + 迁移 SQL）共用，保证两边同形。
 */
function buildCredentialAndStoragePermissions(p: ExtensionPermissions) {
  return {
    secrets: p.secrets === true,
    ...(p.pushDelivery?.length && {
      pushDelivery: [...p.pushDelivery].sort((a, b) => cmp(a.id, b.id)),
    }),
    ...(p.arkDiscovery && { arkDiscovery: p.arkDiscovery }),
    ...(p.credentialPlacements?.length && {
      credentialPlacements: [...p.credentialPlacements].sort((a, b) => cmp(a.id, b.id)),
    }),
    ...(p.channelCredentials?.length && {
      channelCredentials: [...p.channelCredentials].sort(
        (a, b) => cmp(a.scheme, b.scheme) || cmp(a.operation, b.operation),
      ),
    }),
    ...(p.identityPolicy !== undefined && { identityPolicy: p.identityPolicy }),
    ...(p.secretReferences?.length && {
      secretReferences: [...p.secretReferences].sort((a, b) =>
        cmp(secretReferenceKey(a.name, a), secretReferenceKey(b.name, b)),
      ),
    }),
    ...(p.secretsRawRead?.length && {
      secretsRawRead: [...p.secretsRawRead].sort((a, b) => cmp(a.name, b.name)),
    }),
    storage: p.storage === true,
    ...(p.kv && { kv: true as const }),
    ...(p.lock && { lock: true as const }),
    ...(p.bus && { bus: true as const }),
    ...(p.queue && { queue: true as const }),
    ...(p.outbox && { outbox: true as const }),
  };
}

function buildCapabilityPermissions(p: ExtensionPermissions) {
  return {
    http: (p.http ?? [])
      .map((r) => ({ method: r.method, path: r.path, access: r.access, ...routeFacts(r) }))
      .sort((a, b) => cmp(`${a.method} ${a.path}`, `${b.method} ${b.path}`)),
    tools: sortedUnique(p.tools),
    ...(p.silentTools?.length && { silentTools: sortedUnique(p.silentTools) }),
    hooks: sortedUnique(p.hooks),
    // only when declared: sets of plugins without policy hooks stay as they were
    ...(p.policyHooks && p.policyHooks.length > 0
      ? { policyHooks: sortedUnique(p.policyHooks) }
      : {}),
    models: (p.models ?? [])
      .map((m) => ({ purpose: m.purpose, kind: m.kind }))
      .sort((a, b) => cmp(a.purpose, b.purpose)),
    network: sortedUnique(p.network),
    client: p.client === true,
    ui: {
      views: sortedUnique(p.ui?.views),
      embeds: sortedUnique(p.ui?.embeds),
      components: sortedUnique(p.ui?.components),
      ...(p.ui?.queries?.length && { queries: sortedUnique(p.ui.queries) }),
      ...(p.ui?.actions?.length && { actions: sortedUnique(p.ui.actions) }),
    },
    // only when declared: sets of plugins without setup checks stay as they were
    ...(p.setupChecks && p.setupChecks.length > 0
      ? { setupChecks: sortedUnique(p.setupChecks) }
      : {}),
  };
}

function buildDomainAndNetworkPermissions(p: ExtensionPermissions) {
  return {
    // only when declared: sets of plugins without a dial-in channel stay as they were
    ...(p.dialIn ? { dialIn: { protocol: p.dialIn.protocol } } : {}),
    // only when declared, likewise
    ...(p.deviceAccess
      ? {
          deviceAccess: {
            services: sortedUnique(p.deviceAccess.services),
            ...(p.deviceAccess.loopbackPorts === true && { loopbackPorts: true as const }),
            ...(p.deviceAccess.siteAccess === true && { siteAccess: true as const }),
            ...(p.deviceAccess.hostServices && p.deviceAccess.hostServices.length > 0
              ? { hostServices: sortedUnique(p.deviceAccess.hostServices) }
              : {}),
          },
        }
      : {}),
    // only when declared, likewise
    ...(p.triggers ? { triggers: { emit: sortedUnique(p.triggers.emit) } } : {}),
    // only when declared, likewise
    ...(p.inbox === true ? { inbox: true as const } : {}),
    ...(p.agents?.read === true ? { agents: { read: true as const } } : {}),
    ...(p.conversations?.subjects === true ? { conversations: { subjects: true as const } } : {}),
    ...(p.people?.read === true && {
      people: {
        read: true as const,
        ...(p.people.fields?.length && { fields: sortedUnique(p.people.fields) }),
      },
    }),
    ...(p.personalCredentials === true && { personalCredentials: true as const }),
    // only when declared: raw egress (its purpose kept for the review); one blocking key
    ...(p.fullAccess?.rawEgress
      ? { fullAccess: { rawEgress: { purpose: p.fullAccess.rawEgress.purpose } } }
      : {}),
    // only when declared: private endpoints (purposes kept for the review)
    ...(p.net?.privateEndpoints?.length
      ? {
          net: {
            privateEndpoints: p.net.privateEndpoints
              .map((e) => ({ alias: e.alias, purpose: { zh: e.purpose.zh, en: e.purpose.en } }))
              .sort((a, b) => cmp(a.alias, b.alias)),
          },
        }
      : {}),
  };
}

export function buildPermissionSet(input: {
  provides: readonly string[];
  requires?: readonly string[] | undefined;
  optional?: readonly string[] | undefined;
  config: { deployment: PermissionConfigField[] };
  tables: readonly string[];
  permissions?: ExtensionPermissions | undefined;
  warningsDigest?: string | undefined;
  purposes?: ReadonlyMap<string, PermissionPurpose>;
}): PermissionSet {
  const p = input.permissions ?? {};
  const byPath = (a: PermissionConfigField, b: PermissionConfigField) => cmp(a.path, b.path);
  return {
    provides: sortedUnique(input.provides),
    requires: sortedUnique(input.requires),
    optional: sortedUnique(input.optional),
    config: {
      deployment: [...input.config.deployment].sort(byPath),
    },
    tables: sortedUnique(input.tables),
    ...(input.purposes?.size && { purposes: Object.fromEntries(input.purposes) }),
    permissions: {
      ...buildCredentialAndStoragePermissions(p),
      ...buildCapabilityPermissions(p),
      ...buildDomainAndNetworkPermissions(p),
    },
    ...(input.warningsDigest ? { warningsDigest: input.warningsDigest } : {}),
  };
}

/** Expand the normalized declarations using the SDK's canonical catalog. */
export function permissionKeys(set: PermissionSet): string[] {
  return catalogPermissionKeys(set);
}

export { blockingKeys, diffPermissions } from "./permission-diff.js";
