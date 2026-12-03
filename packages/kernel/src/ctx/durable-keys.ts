import { randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  DEPLOYMENT_SECRETS_ORG,
  SECRETS_NAMESPACE,
} from "../extensions/deployment-config-store.js";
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

type StoredKeyring = EnvelopeKeyring & { activeSince: number };

@Injectable()
export class ExtensionEffectKeys {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly lock: XactLock,
    @Inject(KEYRING) private readonly masterKeys: Keyring,
  ) {}

  private get store() {
    return createSecrets(this.kdb.db, this.masterKeys, SECRETS_NAMESPACE);
  }

  private read(): Promise<StoredKeyring | undefined> {
    return asPlatform("Read the kernel extension-effect signing keyring", async () => {
      const stored = await this.store.get(DEPLOYMENT_SECRETS_ORG, SECRET);
      return stored === null ? undefined : (JSON.parse(stored) as StoredKeyring);
    });
  }

  async forSigning(): Promise<EnvelopeKeyring> {
    const staleBefore = Date.now() - KEY_LIFETIME_MS;
    const previous = await this.read();
    if (previous && previous.activeSince >= staleBefore) return previous;
    return this.rotate({ staleBefore });
  }

  async forVerification(): Promise<EnvelopeKeyring> {
    const ring = await this.read();
    if (!ring) throw new Error("Extension effect signature keyring is unavailable");
    return ring;
  }

  /**
   * The key and its active ID are published in one shared transaction. Readers load the
   * current record per operation. Old IDs remain usable for previously signed obligations.
   */
  @Transactional({ propagation: "requires_new" })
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
      await this.store.set(DEPLOYMENT_SECRETS_ORG, SECRET, JSON.stringify(next));
      return next;
    });
  }
}
