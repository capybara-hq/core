import { randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import {
  DEPLOYMENT_SECRETS_ORG,
  SECRETS_NAMESPACE,
} from "../extensions/deployment-config-store.js";
import {
  handoffKeysInUse,
  pinSigningKey,
  tryLockRetiredKey,
} from "../infra/database/extension-effect-key-lock.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KEYRING } from "../infra/tokens.js";
import type { EnvelopeKeyring } from "./durable-envelope.js";
import { createSecrets, type Keyring } from "./secrets.js";

const SECRET = "extension-outbox-signing-key";
const KEY_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const EMPTY_KEYRING: EnvelopeKeyring = { active: "", keys: {} };

type StoredKeyring = EnvelopeKeyring & { activeSince: number };

@Injectable()
export class ExtensionEffectKeys {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly lock: XactLock,
    @Inject(KEYRING) private readonly masterKeys: Keyring,
    @Inject(ConfiguredExtensionDbIdentity) private readonly identity: ExtensionDbIdentity,
  ) {}

  private store(db: KernelDb["db"]) {
    return createSecrets(db, this.masterKeys, SECRETS_NAMESPACE);
  }

  private read(db = this.kdb.db): Promise<StoredKeyring | undefined> {
    return asPlatform("Read the kernel extension-effect signing keyring", async () => {
      const stored = await this.store(db).get(DEPLOYMENT_SECRETS_ORG, SECRET);
      return stored === null ? undefined : (JSON.parse(stored) as StoredKeyring);
    });
  }

  async forSigning(extensionTx?: Kysely<unknown>): Promise<EnvelopeKeyring> {
    const staleBefore = Date.now() - KEY_LIFETIME_MS;
    const previous = await this.read(this.kdb.pool);
    const ring =
      previous && previous.activeSince >= staleBefore
        ? previous
        : await this.rotate({ staleBefore });
    if (!extensionTx) return ring;

    // Rotation can race the first read. Recheck the committed active ID after taking its pin.
    let candidate = ring;
    for (;;) {
      const pinned = await pinSigningKey(extensionTx, candidate.active);
      const current = await this.read(this.kdb.pool);
      if (!current || !Object.hasOwn(current.keys, current.active)) {
        throw new Error("The active extension effect signing key is unavailable");
      }
      if (current.active !== candidate.active) {
        candidate = current;
        continue;
      }
      if (!pinned) throw new Error("The active extension effect signing key could not be pinned");
      return current;
    }
  }

  async forVerification(): Promise<EnvelopeKeyring> {
    return (await this.read(this.kdb.pool)) ?? EMPTY_KEYRING;
  }

  /**
   * The key and its active ID are published in one shared transaction. Readers load the
   * current record per operation. Old IDs remain usable for previously signed obligations.
   */
  @Transactional({ propagation: "requires_new", isolationLevel: "read committed" })
  async rotate({ staleBefore }: { staleBefore?: number } = {}): Promise<EnvelopeKeyring> {
    return asPlatform("Update the kernel extension-effect signing keyring", async () => {
      await this.lock.lock(SECRET);
      const previous = await this.read();
      if (previous && staleBefore !== undefined && previous.activeSince >= staleBefore) {
        return previous;
      }
      const active = randomUUID();
      const next = {
        active,
        activeSince: Date.now(),
        keys: { ...previous?.keys, [active]: randomBytes(32).toString("base64url") },
      };
      await this.store(this.kdb.db).set(DEPLOYMENT_SECRETS_ORG, SECRET, JSON.stringify(next));
      return next;
    });
  }

  @Transactional({ propagation: "requires_new", isolationLevel: "read committed" })
  async retireUnused(): Promise<void> {
    const ring = await this.read();
    if (!ring || Object.keys(ring.keys).length < 2) return;
    await asPlatform("Retire unused extension-effect signing keys", async () => {
      await this.lock.lock(SECRET);
      const current = await this.read();
      if (!current) return;
      const candidates = new Set<string>();
      for (const id of Object.keys(current.keys)) {
        if (id !== current.active && (await tryLockRetiredKey(this.kdb.db, id))) candidates.add(id);
      }
      if (candidates.size === 0) return;

      // Every successful pin precedes its append and lasts through commit or rollback.
      // READ COMMITTED makes appends visible to the scan once the exclusive lock succeeds.
      const referenced = await handoffKeysInUse(this.kdb.db, [...candidates], this.identity);
      for (const id of referenced) candidates.delete(id);
      if (candidates.size === 0) return;
      const keys = Object.fromEntries(
        Object.entries(current.keys).filter(([id]) => !candidates.has(id)),
      );
      await this.store(this.kdb.db).set(
        DEPLOYMENT_SECRETS_ORG,
        SECRET,
        JSON.stringify({ ...current, keys }),
      );
    });
  }
}
