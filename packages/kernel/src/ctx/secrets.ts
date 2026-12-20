import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import {
  type CredentialPlacementDeclaration,
  credentialPlacementKey,
  type ExtensionContext,
  SECRET_RAW_READ_KEY_PREFIX,
  type SecretReferenceUse,
  secretReferenceKey,
} from "@capybara-hq/plugin-sdk";
import { type Kysely, sql } from "kysely";
import { extensionLoginName } from "../db/extension-login-name.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import type { TransactionHost } from "../infra/database/transaction-host.js";
import { assertNamespace } from "./namespace.js";

const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

/** 主密钥环：current 用于新包装，previous 仅用于解包。原始密钥只存在于闭包内。 */
export interface Keyring {
  readonly currentId: string;
  /** 用当前主密钥包装（返回密文与所用主密钥 id）。 */
  wrap(plain: Buffer, aad: string): { data: Buffer; masterKeyId: string };
  /** 用指定 id 的主密钥解包；keyring 中没有该 id 时抛错（仅含 id，不含密钥）。 */
  unwrap(masterKeyId: string, data: Buffer, aad: string): Buffer;
  has(masterKeyId: string): boolean;
  /**
   * 为某一用途（`info`）从每把主密钥派生 32 字节子密钥（HKDF-SHA256，info = `capybara:<info>`）。
   * 子密钥 id 与其主密钥 id 相同；原始主密钥不离开闭包。
   */
  deriveKey(info: string): DerivedKeys;
  toJSON(): { currentId: string; previousIds: string[] };
}

/** 某一用途的派生子密钥集合：current 用于签发，byId 用于按 id（= 主密钥 id）校验。 */
export interface DerivedKeys {
  currentId: string;
  current: Buffer;
  byId(id: string): Buffer | undefined;
}

/** Derives a 32-byte key in the Capybara namespace for one kernel purpose. */
export function deriveKeyForPurpose(key: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `capybara:${info}`, KEY_LEN));
}

const keyId = (key: Buffer) =>
  createHash("sha256").update(key).digest().subarray(0, 8).toString("hex");

function seal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function open(key: Buffer, blob: Buffer, aad: string): Buffer {
  if (blob.length < IV_LEN + TAG_LEN) throw new Error("secrets: ciphertext too short");
  const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, IV_LEN));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(blob.subarray(IV_LEN, IV_LEN + TAG_LEN));
  try {
    return Buffer.concat([decipher.update(blob.subarray(IV_LEN + TAG_LEN)), decipher.final()]);
  } catch {
    throw new Error("secrets: decryption failed (ciphertext corrupted, moved, or wrong key)");
  }
}

/** 创建主密钥环；每把密钥必须恰为 32 字节。 */
export function createKeyring(current: Buffer, previous: Buffer[]): Keyring {
  for (const k of [current, ...previous]) {
    if (!Buffer.isBuffer(k) || k.length !== KEY_LEN) {
      throw new TypeError(`master key must be a ${KEY_LEN}-byte Buffer`);
    }
  }
  const keys = new Map<string, Buffer>();
  for (const k of [...previous, current]) keys.set(keyId(k), Buffer.from(k));
  const currentId = keyId(current);
  const currentKey = Buffer.from(current);
  const ring = {
    wrap: (plain: Buffer, aad: string) => ({
      data: seal(currentKey, plain, aad),
      masterKeyId: currentId,
    }),
    unwrap(masterKeyId: string, data: Buffer, aad: string) {
      const key = keys.get(masterKeyId);
      if (!key) throw new Error(`secrets: master key ${masterKeyId} not found in keyring`);
      return open(key, data, aad);
    },
    has: (id: string) => keys.has(id),
    deriveKey(info: string): DerivedKeys {
      const derived = new Map<string, Buffer>();
      for (const [id, k] of keys) derived.set(id, deriveKeyForPurpose(k, info));
      const current = derived.get(currentId) as Buffer;
      return {
        currentId,
        current: Buffer.from(current),
        byId: (id: string) => {
          const d = derived.get(id);
          return d && Buffer.from(d);
        },
      };
    },
    toJSON: () => ({ currentId, previousIds: [...keys.keys()].filter((id) => id !== currentId) }),
  };
  Object.defineProperty(ring, "currentId", { value: currentId, enumerable: true });
  return ring as Keyring;
}

const dekAad = (orgId: string) => `org_data_key\0${orgId}`;
const valueAad = (ns: string, orgId: string, key: string) => `${ns}\0${orgId}\0${key}`;

// biome-ignore lint/suspicious/noExplicitAny: 内核不持有表结构类型
type AnyDb = Kysely<any>;

async function loadDek(db: AnyDb, keyring: Keyring, orgId: string, create: boolean) {
  const select = () =>
    db
      .withSchema("capybara")
      .selectFrom("org_data_keys")
      .select(["wrapped_key", "master_key_id"])
      .where("org_id", "=", orgId)
      .executeTakeFirst();
  let row = await select();
  if (!row && create) {
    const wrapped = keyring.wrap(randomBytes(KEY_LEN), dekAad(orgId));
    // 多副本并发：先到先得，输家丢弃自己生成的密钥，重新读取赢家的
    await db
      .withSchema("capybara")
      .insertInto("org_data_keys")
      .values({ org_id: orgId, wrapped_key: wrapped.data, master_key_id: wrapped.masterKeyId })
      .onConflict((oc) => oc.column("org_id").doNothing())
      .execute();
    row = await select();
  }
  if (!row) return null;
  return keyring.unwrap(row.master_key_id, Buffer.from(row.wrapped_key), dekAad(orgId));
}

/** Lengths are UTF-8 byte counts. Keep the four escrow fields in protocol order. */
export function cleanupFields(...fields: string[]): string {
  return fields.map((field) => `${Buffer.byteLength(field)}:${field}`).join("");
}

export function cleanupResourceAad(row: {
  provider: string;
  engine_id: string;
  deployment_id: string;
  engine_resource_id: string;
}): string {
  return cleanupFields(row.provider, row.engine_id, row.deployment_id, row.engine_resource_id);
}

export const cleanupDigestAad = (version: string) => `device_cleanup_digest_keys\0${version}`;
export const cleanupPlatformAad = (route: string, version: string) =>
  `device_cleanup_credentials\0${cleanupFields(route, version)}`;

/** A retained org snapshot never resolves through mutable extension secret names. */
export async function orgCleanupCipher(
  db: AnyDb,
  ring: Keyring,
  pin: { org_id: string; allocation_id: string; route_version: string; org_version: string | null },
  mode: "seal" | "open",
  data: Buffer,
): Promise<Buffer> {
  if (!pin.org_version) throw new Error("Missing cleanup credential version");
  const aad = `device_create_intents\0${cleanupFields(pin.org_id, pin.allocation_id, pin.route_version, pin.org_version)}`;
  const dek = await loadDek(db, ring, pin.org_id, mode === "seal");
  if (!dek) throw new Error("Missing cleanup data key");
  try {
    return mode === "seal" ? seal(dek, data, aad) : open(dek, data, aad);
  } finally {
    dek.fill(0);
  }
}

/** 内核视角的 secrets：在 `ctx.secrets` 之上多一个 `delete`（插件契约不暴露）。 */
export type KernelSecrets = Pick<ExtensionContext["secrets"], "get" | "set"> & {
  /** Atomically seed an absent value without replacing a concurrent writer. */
  insertIfAbsent(orgId: string, key: string, value: string): Promise<boolean>;
  /** 删除一个值；不存在时无操作。 */
  delete(orgId: string, key: string): Promise<void>;
};

/**
 * 实现 ctx.secrets：每组织一把数据密钥（信封加密），值密文绑定 namespace/org/key 位置。
 * `db` 可以是 Kysely 事务：此时读写（含首次创建组织数据密钥）都在该事务内。
 */
export function createSecrets(db: AnyDb, keyring: Keyring, namespace: string): KernelSecrets {
  assertNamespace(namespace);
  const encrypted = async (orgId: string, key: string, value: string) => {
    const dek = await loadDek(db, keyring, orgId, true);
    if (!dek) throw new Error(`secrets: data key unavailable for org ${orgId}`);
    return seal(dek, Buffer.from(value, "utf8"), valueAad(namespace, orgId, key));
  };
  return {
    async get(orgId, key) {
      const row = await db
        .withSchema("capybara")
        .selectFrom("secrets")
        .select("ciphertext")
        .where("namespace", "=", namespace)
        .where("org_id", "=", orgId)
        .where("key", "=", key)
        .executeTakeFirst();
      if (!row) return null;
      const dek = await loadDek(db, keyring, orgId, false);
      if (!dek) throw new Error(`secrets: data key missing for org ${orgId}`);
      return open(dek, Buffer.from(row.ciphertext), valueAad(namespace, orgId, key)).toString(
        "utf8",
      );
    },
    async set(orgId, key, value) {
      const ciphertext = await encrypted(orgId, key, value);
      await db
        .withSchema("capybara")
        .insertInto("secrets")
        .values({ namespace, org_id: orgId, key, ciphertext })
        .onConflict((oc) =>
          oc.columns(["namespace", "org_id", "key"]).doUpdateSet({
            ciphertext,
            updated_at: new Date(),
          }),
        )
        .execute();
    },
    async insertIfAbsent(orgId, key, value) {
      const ciphertext = await encrypted(orgId, key, value);
      const row = await db
        .withSchema("capybara")
        .insertInto("secrets")
        .values({ namespace, org_id: orgId, key, ciphertext })
        .onConflict((oc) => oc.columns(["namespace", "org_id", "key"]).doNothing())
        .returning("key")
        .executeTakeFirst();
      return row !== undefined;
    },
    async delete(orgId, key) {
      await db
        .withSchema("capybara")
        .deleteFrom("secrets")
        .where("namespace", "=", namespace)
        .where("org_id", "=", orgId)
        .where("key", "=", key)
        .execute();
    },
  };
}

/** Only the host holds this adapter. The encrypted store itself has no enumeration API. */
export function createScopedSecrets(options: {
  namespace: string;
  store: Pick<KernelSecrets, "get" | "set">;
  keys: ReadonlySet<string>;
  authorize(key: string): Promise<AbortSignal>;
  generation?(): number | undefined;
  refuse(key: string): never;
}) {
  const check = async (orgId: string, key: string) => {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== orgId || !options.keys.has(key)) {
      return options.refuse(key);
    }
    const signal = await options.authorize(key);
    signal.throwIfAborted();
    return signal;
  };
  return {
    namespace: options.namespace,
    /** Only the host may authorize discovery on the deployment lane. No org store is consulted. */
    async checkPlatformListing(declaration: CredentialPlacementDeclaration) {
      const key = credentialPlacementKey(declaration);
      if (
        currentScope()?.kind !== "platform" ||
        declaration.operation !== "model-provider.listModels" ||
        declaration.scheme !== "bearer" ||
        !options.keys.has(key)
      )
        return options.refuse(key);
      const signal = await options.authorize(key);
      signal.throwIfAborted();
      const generation = options.generation?.();
      if (generation === undefined) return options.refuse(key);
      return { signal, generation };
    },
    async checkConfigReference(orgId: string, key: string) {
      const signal = await check(orgId, key);
      const generation = options.generation?.();
      if (generation === undefined) return options.refuse(key);
      return { signal, generation };
    },
    checkReference(orgId: string, name: string, use: SecretReferenceUse) {
      return check(orgId, secretReferenceKey(name, use));
    },
    async readReference(orgId: string, name: string, use: SecretReferenceUse) {
      await check(orgId, secretReferenceKey(name, use));
      return options.store.get(orgId, name);
    },
    async write(orgId: string, name: string, value: string) {
      await check(orgId, "permissions.secrets");
      return options.store.set(orgId, name, value);
    },
    async readRaw(orgId: string, name: string) {
      const key = `${SECRET_RAW_READ_KEY_PREFIX}${name}`;
      const signal = await check(orgId, key);
      const value = await options.store.get(orgId, name);
      signal.throwIfAborted();
      await check(orgId, key);
      return value;
    },
  };
}

export type ScopedSecrets = ReturnType<typeof createScopedSecrets>;

/** What {@link rewrapToCurrentMasterKey} rewrapped. */
export interface RewrapResult {
  /** Org data keys (`org_data_keys`) now wrapped with the current master key. */
  dataKeys: number;
  /** Unexpired one-time initial passwords (`account_initial_passwords`) now sealed with it. */
  initialPasswords: number;
  /** Unexpired sealed Platform reveals (`platform_sealed_reveals`, invitation links) now sealed with it. */
  sealedReveals: number;
  /** Unexpired sealed approval card values (`platform_sealed_inputs`) now sealed with it. */
  sealedInputs: number;
  /** Mobile app push tokens (`push_registrations`) now sealed with it. */
  pushTokens: number;
  /** Extension database passwords (`extension_db_logins`, current and pending) now sealed with it. */
  extensionDbPasswords: number;
}

/** Rows rewrapped per transaction by default. */
export const REWRAP_BATCH_SIZE = 500;

/** The AAD binding a sealed initial password to its account (a row moved to another one fails). */
export const initialPasswordAad = (accountId: string) => `capybara:initial-password:${accountId}`;

/**
 * The AAD binding a person's sealed card values to their approval and field paths (sorted, joined
 * by ","): a row moved to another approval, or whose paths are altered, fails to unwrap.
 */
export const platformSealedInputAad = (approvalId: string, paths: readonly string[]) =>
  `capybara:platform-sealed-input:${approvalId}:${[...paths].sort().join(",")}`;

/**
 * The AAD binding a sealed Platform reveal (an invitation link) to its subject: a row moved to
 * another subject fails to unwrap.
 */
export const platformSealedRevealAad = (id: string) => `capybara:platform-sealed-reveal:${id}`;
/** The AAD binding a sealed push token to its registration (a row moved to another one fails). */
export const pushTokenAad = (registrationId: string) => `capybara:push-token:${registrationId}`;
/**
 * The AAD binding a sealed extension database password to its extension, its derived login and
 * its revision: a row moved to another extension, database or revision fails to unwrap.
 */
export const extensionDbLoginAad = (name: string, login: string, revision: number) =>
  `capybara:extension-db-login:${name}:${login}:${revision}`;

/** A kernel-generated extension database password: 32 random bytes, base64url. */
export function generateExtensionDbPassword(): string {
  return randomBytes(32).toString("base64url");
}

/** Where a sealed extension database password belongs; the login is derived from both names. */
export interface ExtensionDbPasswordSlot {
  /** `current_database()` of the Capybara database. */
  database: string;
  /** The canonical extension name. */
  name: string;
  /** The password revision (`password_revision` or `pending_revision`), 1 or more. */
  revision: number;
}

/** A sealed password and the id of the master key it is sealed with, as the row stores them. */
export interface SealedExtensionDbPassword {
  sealed: Buffer;
  masterKeyId: string;
}

function slotAad(slot: ExtensionDbPasswordSlot): string {
  if (!Number.isSafeInteger(slot.revision) || slot.revision < 1) {
    throw new RangeError("An extension database password revision must be a positive integer");
  }
  return extensionDbLoginAad(
    slot.name,
    extensionLoginName(slot.database, slot.name),
    slot.revision,
  );
}

/**
 * Seals an extension database password with the current master key under
 * {@link extensionDbLoginAad}, bound to the extension, its derived login and the revision.
 */
export function sealExtensionDbPassword(
  keyring: Keyring,
  slot: ExtensionDbPasswordSlot,
  password: string,
): SealedExtensionDbPassword {
  const plain = Buffer.from(password, "utf8");
  try {
    const { data, masterKeyId } = keyring.wrap(plain, slotAad(slot));
    return { sealed: data, masterKeyId };
  } finally {
    plain.fill(0);
  }
}

/**
 * Unseals a password sealed by {@link sealExtensionDbPassword}. A row moved to another extension,
 * database or revision, or sealed with a key the keyring lacks, fails without naming the value.
 */
export function unsealExtensionDbPassword(
  keyring: Keyring,
  slot: ExtensionDbPasswordSlot,
  sealed: { sealed: Uint8Array; masterKeyId: string },
): string {
  const plain = keyring.unwrap(sealed.masterKeyId, Buffer.from(sealed.sealed), slotAad(slot));
  try {
    return plain.toString("utf8");
  } finally {
    plain.fill(0);
  }
}

type RewrapHandles = { db: Pick<KernelDb, "db">; txHost: Pick<TransactionHost, "run"> };

/** What the AAD of a rewrapped row may depend on besides the row itself. */
interface RewrapContext {
  /** `current_database()`, from which extension logins are derived. */
  database: string;
}

/** One sealed column of a table whose rows are sealed directly with a master key. */
interface MasterKeyedTable {
  table:
    | "device_cleanup_digest_keys"
    | "device_cleanup_credentials"
    | "device_cleanup_recovery"
    | "org_data_keys"
    | "account_initial_passwords"
    | "platform_sealed_reveals"
    | "platform_sealed_inputs"
    | "push_registrations"
    | "extension_db_logins";
  /** First key column. Cleanup recovery also requires the digest. */
  idColumn: "version_id" | "key_version" | "org_id" | "account_id" | "approval_id" | "id" | "name";
  dataColumn:
    | "wrapped_key"
    | "ciphertext"
    | "token_ciphertext"
    | "password_sealed"
    | "pending_password_sealed";
  /** The column holding the id of the master key `dataColumn` is sealed with. */
  keyColumn: "master_key_id" | "password_master_key_id" | "pending_master_key_id";
  /** Columns besides the id that the AAD binds, read with each row and passed to `aad`. */
  aadColumns?: readonly (
    | "route_version"
    | "digest"
    | "paths"
    | "password_revision"
    | "pending_revision"
  )[];
  aad(id: string, row: Readonly<Record<string, unknown>>, context: RewrapContext): string;
  /**
   * The table has `expires_at`: expired rows are never read again, so they are left to their
   * cleanup job instead of being rewrapped.
   */
  hasExpiresAt: boolean;
}

const MASTER_KEYED: MasterKeyedTable[] = [
  {
    table: "device_cleanup_digest_keys",
    idColumn: "version_id",
    dataColumn: "ciphertext",
    keyColumn: "master_key_id",
    aad: cleanupDigestAad,
    hasExpiresAt: false,
  },
  {
    table: "device_cleanup_credentials",
    idColumn: "version_id",
    dataColumn: "ciphertext",
    keyColumn: "master_key_id",
    aadColumns: ["route_version"],
    aad: (id, row) => cleanupPlatformAad(row.route_version as string, id),
    hasExpiresAt: false,
  },
  {
    table: "device_cleanup_recovery",
    idColumn: "key_version",
    dataColumn: "ciphertext",
    keyColumn: "master_key_id",
    aadColumns: ["digest"],
    aad: (_, row) => cleanupResourceAad(row.resource as Parameters<typeof cleanupResourceAad>[0]),
    hasExpiresAt: false,
  },
  {
    table: "org_data_keys",
    idColumn: "org_id",
    dataColumn: "wrapped_key",
    keyColumn: "master_key_id",
    aad: dekAad,
    hasExpiresAt: false,
  },
  {
    table: "account_initial_passwords",
    idColumn: "account_id",
    dataColumn: "ciphertext",
    keyColumn: "master_key_id",
    aad: initialPasswordAad,
    hasExpiresAt: true,
  },
  {
    table: "platform_sealed_reveals",
    idColumn: "id",
    dataColumn: "ciphertext",
    keyColumn: "master_key_id",
    aad: platformSealedRevealAad,
    hasExpiresAt: true,
  },
  {
    table: "platform_sealed_inputs",
    idColumn: "approval_id",
    dataColumn: "ciphertext",
    keyColumn: "master_key_id",
    aadColumns: ["paths"],
    aad: (id, row) => platformSealedInputAad(id, row.paths as string[]),
    hasExpiresAt: true,
  },
  {
    table: "push_registrations",
    idColumn: "id",
    dataColumn: "token_ciphertext",
    keyColumn: "master_key_id",
    aad: pushTokenAad,
    hasExpiresAt: false,
  },
  {
    table: "extension_db_logins",
    idColumn: "name",
    dataColumn: "password_sealed",
    keyColumn: "password_master_key_id",
    aadColumns: ["password_revision"],
    aad: (name, row, { database }) =>
      extensionDbLoginAad(
        name,
        extensionLoginName(database, name),
        row.password_revision as number,
      ),
    hasExpiresAt: false,
  },
  {
    table: "extension_db_logins",
    idColumn: "name",
    dataColumn: "pending_password_sealed",
    keyColumn: "pending_master_key_id",
    aadColumns: ["pending_revision"],
    aad: (name, row, { database }) =>
      extensionDbLoginAad(name, extensionLoginName(database, name), row.pending_revision as number),
    hasExpiresAt: false,
  },
];

function staleRows(db: AnyDb, t: MasterKeyedTable, keyring: Keyring) {
  // A NULL key column (an unsealed pending password) never compares unequal, so it is skipped.
  let q = db.withSchema("capybara").selectFrom(t.table).where(t.keyColumn, "!=", keyring.currentId);
  if (t.hasExpiresAt) q = q.where("expires_at", ">", sql<Date>`now()`);
  return q;
}

function assertKnown(t: MasterKeyedTable, keyring: Keyring, rows: { id: string; mk: string }[]) {
  const unknown = rows.filter((r) => !keyring.has(r.mk));
  if (unknown.length === 0) return;
  if (t.table.startsWith("device_cleanup_"))
    throw new Error("secrets: missing master key for device cleanup");
  const shown = unknown.slice(0, 20).map((r) => `${r.id}(${t.keyColumn}=${r.mk})`);
  throw new Error(
    `secrets: master key not in keyring for ${t.table}.${t.idColumn}: ${shown.join(", ")}`,
  );
}

/**
 * Rewraps everything sealed with a master key other than the keyring's current one (org data keys,
 * unexpired initial passwords, sealed reveals and sealed inputs, push tokens, extension database
 * passwords and device cleanup material) with the current key, `batchSize` rows per transaction.
 * Check all key ids before the first write. Cleanup rows never identify themselves in errors.
 * Idempotent: a second run finds nothing; concurrent runs lock the same rows and skip the ones
 * already done.
 */
export async function rewrapToCurrentMasterKey(
  handles: RewrapHandles,
  keyring: Keyring,
  opts: { batchSize?: number } = {},
): Promise<RewrapResult> {
  const batchSize = opts.batchSize ?? REWRAP_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("rewrap batch size must be a positive integer");
  }
  const db = (): AnyDb => handles.db.db;
  for (const t of MASTER_KEYED) {
    const rows = await staleRows(db(), t, keyring)
      .select([`${t.idColumn} as id`, `${t.keyColumn} as mk`])
      .orderBy(t.idColumn)
      .execute();
    assertKnown(t, keyring, rows);
  }
  const database = (await sql<{ name: string }>`select current_database() as name`.execute(db()))
    .rows[0]?.name;
  if (database === undefined) throw new Error("secrets: cannot read the current database");
  const context: RewrapContext = { database };
  const counts = new Map<MasterKeyedTable["table"], number>();
  for (const t of MASTER_KEYED) {
    let total = 0;
    for (;;) {
      const done = await handles.txHost.run(async () => {
        const trx = db();
        // Project immutable escrow AAD in the locked batch.
        const escrow = t.table === "device_cleanup_recovery";
        const resource = sql`(select json_build_object(
          'provider', r.provider, 'engine_id', r.engine_id,
          'deployment_id', r.deployment_id, 'engine_resource_id', r.engine_resource_id)
          from capybara.device_cleanup_resources r
          where r.key_version = device_cleanup_recovery.key_version
            and r.digest = device_cleanup_recovery.digest)`.as("resource");
        const rows: ({ id: string; mk: string; data: Uint8Array } & Record<string, unknown>)[] =
          await staleRows(trx, t, keyring)
            .select([
              `${t.idColumn} as id`,
              `${t.keyColumn} as mk`,
              `${t.dataColumn} as data`,
              ...(t.aadColumns ?? []),
              ...(escrow ? [resource] : []),
            ])
            .orderBy(escrow ? [t.idColumn, "digest"] : [t.idColumn])
            .limit(batchSize)
            .forUpdate()
            .execute();
        // a row written meanwhile by a replica that runs an older config
        assertKnown(t, keyring, rows);
        for (const r of rows) {
          let plain: Buffer | undefined;
          let w: ReturnType<Keyring["wrap"]>;
          try {
            const aad = t.aad(r.id, r, context);
            plain = keyring.unwrap(r.mk, Buffer.from(r.data), aad);
            w = keyring.wrap(plain, aad);
          } catch (e) {
            if (t.table.startsWith("device_cleanup_"))
              throw new Error("secrets: cannot unwrap device cleanup material");
            const why = e instanceof Error ? e.message : String(e);
            throw new Error(
              `secrets: cannot unwrap ${t.table}.${t.dataColumn} at ${t.idColumn}=${r.id}: ${why}`,
            );
          } finally {
            plain?.fill(0);
          }
          // Preserve both parts of the cleanup key during rotation.
          let update = trx
            .withSchema("capybara")
            .updateTable(t.table)
            .set({ [t.dataColumn]: w.data, [t.keyColumn]: w.masterKeyId })
            .where(t.idColumn, "=", r.id);
          if (escrow) update = update.where("digest", "=", r.digest);
          await update.execute();
        }
        return rows.length;
      });
      total += done;
      if (done === 0) break;
    }
    counts.set(t.table, (counts.get(t.table) ?? 0) + total);
  }
  return {
    dataKeys: counts.get("org_data_keys") ?? 0,
    initialPasswords: counts.get("account_initial_passwords") ?? 0,
    sealedReveals: counts.get("platform_sealed_reveals") ?? 0,
    sealedInputs: counts.get("platform_sealed_inputs") ?? 0,
    pushTokens: counts.get("push_registrations") ?? 0,
    extensionDbPasswords: counts.get("extension_db_logins") ?? 0,
  };
}
