import { readdir, readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { ExtensionManifest, ExtensionPermissions, HttpAccess } from "@capybara-hq/plugin-sdk";
import type { core } from "zod";
import { configFields } from "../config/fields.js";
import { pluginSchemaName } from "../ctx/create-ctx.js";
import { MIGRATION_FILE_RE } from "../db/migrator.js";

/** 一个配置字段：点路径（根即叶子时为空串）与是否密钥。 */
export interface PermissionConfigField {
  path: string;
  secret: boolean;
}

/**
 * Everything an extension uses (extension model 7.2), normalized and stored as the approved snapshot
 * (`extension_permission_snapshots.permissions`). Every list is sorted and deduplicated; comparisons
 * use stable string keys ({@link permissionKeys}).
 */
export interface PermissionSet {
  provides: string[];
  requires: string[];
  optional: string[];
  config: { deployment: PermissionConfigField[] };
  /** 插件迁移里 `CREATE TABLE` 的表名（插件自己 schema 下的不带前缀）。 */
  tables: string[];
  permissions: {
    secrets: boolean;
    storage: boolean;
    http: { method: string; path: string; access: HttpAccess }[];
    tools: string[];
    hooks: string[];
    /**
     * Mount points with `policy` hooks (`permissions.policyHooks`, M-1). Deployment state reads it from
     * the approved snapshot to fail calls closed where the plugin is not loaded. Absent when none are
     * declared (and in older snapshots).
     */
    policyHooks?: string[];
    /** 模型用途（label 只是展示文案，不参与比较）。 */
    models: { purpose: string; kind: string }[];
    network: string[];
    /**
     * Client code (`permissions.client`, client extensions spec §5.4): the plugin ships a browser
     * bundle that runs with full trust in members' browsers. Sensitive and blocking. Older snapshots
     * lack it (read as false).
     */
    client: boolean;
    /**
     * UI contributions (`permissions.ui`): `views` are recorded in the snapshot without blocking the
     * load (added to the snapshot automatically on upgrade); `embeds` and `components` block the
     * load like any other permission. Older snapshots lack `ui` or `components` (read as empty).
     */
    ui: { views: string[]; embeds: string[]; components: string[] };
    /**
     * Setup check ids (`permissions.setupChecks`, setup guides v2 §10.2): recorded and shown at
     * review but never blocking loading, like `ui.views` (a check gets only data the extension
     * already gets for the same target). Absent when none are declared (and in older snapshots).
     */
    setupChecks?: string[];
    /**
     * The dial-in protocol of a device provider whose machines connect to the deployment
     * (`permissions.dialIn`, device provider spec §5): blocking like any other permission. Absent
     * when not declared (and in older snapshots).
     */
    dialIn?: { protocol: string };
    /**
     * The device services the extension runs in conversations' devices
     * (`permissions.deviceAccess`, browser use spec §7): one blocking key per service. Absent when
     * not declared (and in older snapshots). `loopbackPorts` (browser loopback port grants design):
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
    people?: { read: true };
  };
  /**
   * 安装记录包迁移警告的摘要（`warningsDigest`，Ruling P4）；没有警告或不是安装记录时省略。
   * 记入快照：权限不变、警告变了同样要重新批准；没有摘要的旧快照遇到有警告的包同样要重新批准。
   */
  warningsDigest?: string;
}

/** 迁移警告摘要的权限键前缀（`migration.warnings:<摘要>`）。 */
export const WARNINGS_KEY_PREFIX = "migration.warnings:";

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (xs: readonly string[] | undefined) => [...new Set(xs ?? [])].sort(cmp);

const IDENT = '(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
const CREATE_TABLE_RE = new RegExp(
  String.raw`\bcreate\s+(?:(?:global|local)\s+)?(?:(?:temp|temporary|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?(${IDENT}(?:\s*\.\s*${IDENT})?)`,
  "gi",
);

/** 标识符规范化：带引号的去引号（`""` 还原为 `"`），不带引号的转小写（同 PG 规则）。 */
const normIdent = (s: string) =>
  s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase();

/** 把一段 SQL 的 `--` 行注释与 `/* *\/` 块注释去掉（不处理字符串字面量里的注释符：够用即可）。 */
const stripComments = (sql: string) =>
  sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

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
  });
}

/**
 * 由已提取的各项拼出规范化的权限集合（排序去重）：{@link computePermissionSet}（真实模块）与
 * 插件包的 `permissionSetOfPackage`（静态 manifest + 迁移 SQL）共用，保证两边同形。
 */
export function buildPermissionSet(input: {
  provides: readonly string[];
  requires?: readonly string[] | undefined;
  optional?: readonly string[] | undefined;
  config: { deployment: PermissionConfigField[] };
  tables: readonly string[];
  permissions?: ExtensionPermissions | undefined;
  warningsDigest?: string | undefined;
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
    permissions: {
      secrets: p.secrets === true,
      storage: p.storage === true,
      http: (p.http ?? [])
        .map((r) => ({ method: r.method, path: r.path, access: r.access }))
        .sort((a, b) => cmp(`${a.method} ${a.path}`, `${b.method} ${b.path}`)),
      tools: sortedUnique(p.tools),
      hooks: sortedUnique(p.hooks),
      // only when declared: sets (and snapshots) of plugins without policy hooks stay as they were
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
      },
      // only when declared: sets (and snapshots) of plugins without setup checks stay as they were
      ...(p.setupChecks && p.setupChecks.length > 0
        ? { setupChecks: sortedUnique(p.setupChecks) }
        : {}),
      // only when declared: sets (and snapshots) of plugins without a dial-in channel stay as they were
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
      ...(p.people?.read === true ? { people: { read: true as const } } : {}),
    },
    ...(input.warningsDigest ? { warningsDigest: input.warningsDigest } : {}),
  };
}

/**
 * The stable string keys of a permission set (sorted), such as `provides:channel@1`,
 * `config.deployment.secret:apiKey`, `table:todos`, `permissions.tools:write`,
 * `permissions.http.<access>:<METHOD> <path>` (`permissions.http.public:POST /events`),
 * `ui.view:tasks`, `ui.embed:board`, `permissions.client`, `ui.component:hud`,
 * `permissions.dialin:capybara-device/6`, `permissions.deviceaccess:browser`,
 * `permissions.deviceaccess.loopbackports`,
 * `permissions.triggers:item.created`, `permissions.inbox`.
 * Tolerates old snapshots missing fields (read as empty), so format changes never throw.
 */
export function permissionKeys(set: PermissionSet): string[] {
  const s = (set ?? {}) as Partial<PermissionSet>;
  const p = (s.permissions ?? {}) as Partial<PermissionSet["permissions"]>;
  const keys: string[] = [];
  for (const r of s.provides ?? []) keys.push(`provides:${r}`);
  for (const r of s.requires ?? []) keys.push(`requires:${r}`);
  for (const r of s.optional ?? []) keys.push(`optional:${r}`);
  for (const f of s.config?.deployment ?? []) {
    keys.push(`config.deployment${f.secret ? ".secret" : ""}:${f.path || "<root>"}`);
  }
  for (const t of s.tables ?? []) keys.push(`table:${t}`);
  if (p.secrets) keys.push("permissions.secrets");
  if (p.storage) keys.push("permissions.storage");
  for (const r of p.http ?? []) {
    // a snapshot from before route access has no `access`: its key matches no current key, so the
    // extension waits for re-approval
    keys.push(`permissions.http${r.access ? `.${r.access}` : ""}:${r.method} ${r.path}`);
  }
  for (const t of p.tools ?? []) keys.push(`permissions.tools:${t}`);
  for (const h of p.hooks ?? []) keys.push(`permissions.hooks:${h}`);
  for (const h of p.policyHooks ?? []) keys.push(`${POLICY_HOOK_KEY_PREFIX}${h}`);
  for (const m of p.models ?? []) keys.push(`permissions.models:${m.purpose} (${m.kind})`);
  for (const d of p.network ?? []) keys.push(`permissions.network:${d}`);
  if (p.client) keys.push(CLIENT_KEY);
  for (const v of p.ui?.views ?? []) keys.push(`${UI_VIEW_KEY_PREFIX}${v}`);
  for (const e of p.ui?.embeds ?? []) keys.push(`ui.embed:${e}`);
  for (const c of p.ui?.components ?? []) keys.push(`${UI_COMPONENT_KEY_PREFIX}${c}`);
  for (const c of p.setupChecks ?? []) keys.push(`${SETUP_CHECK_KEY_PREFIX}${c}`);
  if (p.dialIn?.protocol) keys.push(`${DIAL_IN_KEY_PREFIX}${p.dialIn.protocol}`);
  for (const svc of p.deviceAccess?.services ?? []) keys.push(`${DEVICE_ACCESS_KEY_PREFIX}${svc}`);
  if (p.deviceAccess?.loopbackPorts === true) keys.push(DEVICE_LOOPBACK_PORTS_KEY);
  if (p.deviceAccess?.siteAccess === true) keys.push(DEVICE_SITE_ACCESS_KEY);
  for (const svc of p.deviceAccess?.hostServices ?? [])
    keys.push(`${DEVICE_HOST_KEY_PREFIX}${svc}`);
  for (const t of p.triggers?.emit ?? []) keys.push(`${TRIGGERS_KEY_PREFIX}${t}`);
  if (p.inbox === true) keys.push(INBOX_KEY);
  if (p.agents?.read === true) keys.push(AGENTS_KEY);
  if (p.conversations?.subjects === true) keys.push(CONVERSATIONS_KEY);
  if (p.people?.read === true) keys.push(PEOPLE_KEY);
  if (s.warningsDigest) keys.push(`${WARNINGS_KEY_PREFIX}${s.warningsDigest}`);
  return sortedUnique(keys);
}

/**
 * Key prefix of a policy hook mount (manifest `permissions.policyHooks`): needs approval like any hook.
 * Lower-case letters and dots only, as catalog permission keys require (`PERMISSION_KEY_RE`).
 */
export const POLICY_HOOK_KEY_PREFIX = "permissions.hooks.policy:";

/**
 * Permission key of client code (`permissions.client`): sensitive and blocking. The key, not the
 * bundle's bytes, is reviewed: an upgrade that only changes the bundle adds no key.
 */
export const CLIENT_KEY = "permissions.client";

/**
 * Key prefix of a dial-in protocol (`permissions.dialIn`): blocking. Lower-case letters and dots
 * before the colon, as catalog permission keys require (`PERMISSION_KEY_RE`).
 */
export const DIAL_IN_KEY_PREFIX = "permissions.dialin:";

/**
 * Key prefix of a device service (`permissions.deviceAccess.services`): sensitive and blocking, so
 * an upgrade adding a service waits for approval. Lower-case letters and dots before the colon, as
 * catalog permission keys require (`PERMISSION_KEY_RE`).
 */
export const DEVICE_ACCESS_KEY_PREFIX = "permissions.deviceaccess:";

/**
 * Permission key of loopback port grants (`permissions.deviceAccess.loopbackPorts: true`, browser
 * loopback port grants design): sensitive and blocking, so an approved extension never gains it on
 * upgrade without approval again. Recorded only when declared.
 */
export const DEVICE_LOOPBACK_PORTS_KEY = "permissions.deviceaccess.loopbackports";

/**
 * Key prefix of a host service (`permissions.deviceAccess.hostServices`): the service runs on the
 * owner's machine outside the sandbox; sensitive and blocking like any device service key.
 */
export const DEVICE_HOST_KEY_PREFIX = "permissions.deviceaccess.host:";

/** Blocking permission for profile decisions on non-loopback site actions. */
export const DEVICE_SITE_ACCESS_KEY = "permissions.deviceaccess.siteaccess";

/**
 * Key prefix of an event type the extension emits (`permissions.triggers.emit`): blocking, not
 * sensitive (an event only reaches automations an org built on it, collaboration spec §4.2).
 * Lower-case letters and dots before the colon, as catalog permission keys require
 * (`PERMISSION_KEY_RE`).
 */
export const TRIGGERS_KEY_PREFIX = "permissions.triggers:";

/**
 * Permission key of personal inbox items (`permissions.inbox`): blocking, not sensitive (an item
 * reaches only members of orgs that enabled the extension, links only to its own pages, and its
 * buttons call its UI actions as the person who clicks).
 */
export const INBOX_KEY = "permissions.inbox";

/**
 * Permission keys of the read-only org facts: blocking, not sensitive (`ctx.agents` lists the
 * agents a member may use, `ctx.conversations` the metadata of the extension's own subjects'
 * conversations, `ctx.people` the members' names and avatars: no content, no email).
 */
export const AGENTS_KEY = "permissions.agents";
export const CONVERSATIONS_KEY = "permissions.conversations";
export const PEOPLE_KEY = "permissions.people";

/** Key prefix of a client component (`ui.component:<id>`): sensitive and blocking. */
export const UI_COMPONENT_KEY_PREFIX = "ui.component:";

/** 渲染 schema 视图的权限键前缀：记入快照但不卡加载（见 {@link blockingKeys}）。 */
export const UI_VIEW_KEY_PREFIX = "ui.view:";

/**
 * Key prefix of a setup check id (`permissions.setupChecks`): recorded but never blocking
 * ({@link blockingKeys}). Lower-case letters and dots before the colon, as catalog permission keys
 * require (`PERMISSION_KEY_RE` of the marketplace format).
 */
export const SETUP_CHECK_KEY_PREFIX = "setup.check:";

/**
 * 新增项里需要批准（卡加载）的部分：除 `ui.view:*` 与 `setup.check:*` 之外的全部。视图只是把插件已有的数据交给
 * 内核组件来画，不给插件新能力（spec §4.1）；setup checks get only data the extension already gets
 * for the same target (setup guides v2 §10.2). An upgrade adding either loads as usual and the
 * snapshot takes them.
 */
export function blockingKeys(added: readonly string[]): string[] {
  return added.filter(
    (k) => !k.startsWith(UI_VIEW_KEY_PREFIX) && !k.startsWith(SETUP_CHECK_KEY_PREFIX),
  );
}

/** 两份权限集合的差异（按 {@link permissionKeys}）；`prev` 为空（无快照）时全部算新增。 */
export function diffPermissions(
  prev: PermissionSet | undefined,
  next: PermissionSet,
): { added: string[]; removed: string[] } {
  const a = new Set(prev ? permissionKeys(prev) : []);
  const b = new Set(permissionKeys(next));
  return {
    added: [...b].filter((k) => !a.has(k)),
    removed: [...a].filter((k) => !b.has(k)),
  };
}
