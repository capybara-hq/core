import { createHash, createPublicKey } from "node:crypto";
import { keyFingerprint, type PinnedKey, signingKeyIssue } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { generateRegistrationOptions, verifyRegistrationResponse } from "@simplewebauthn/server";
import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import type { Redis } from "ioredis";
import type { Selectable } from "kysely";
import type { z } from "zod";
import type { AccountSigningKeysTable, KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { REDIS } from "../infra/tokens.js";
import type { RegistrationBody } from "./dto.js";

type KeyRow = Selectable<AccountSigningKeysTable>;
const ALGORITHMS = [-7, -257, -8];
const CHALLENGE_TTL_SECONDS = 300;

export function signingOrigin(config: Pick<KernelConfigService, "get">): URL {
  const url = config.get().http.publicUrl;
  if (!url)
    throw new ApiError("signature_unavailable", "Signing needs the deployment's public URL.");
  return new URL(url);
}

export function liveSigningKeys(db: KernelSchemaDb, orgId: string, accountId: string) {
  return db
    .selectFrom("account_signing_keys")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("revoked_at", "is", null);
}

export function pinnedSigningKey(row: KeyRow): PinnedKey {
  return {
    keyId: row.key_id,
    kind: row.kind,
    alg: row.alg as PinnedKey["alg"],
    publicKeySpki: row.public_key_spki,
    clientName: row.client_name,
    signCount: Number(row.sign_count),
  };
}

async function keyView(row: KeyRow) {
  return {
    ...pinnedSigningKey(row),
    credentialId: row.credential_id,
    fingerprint: await keyFingerprint(row.public_key_spki),
    createdAt: row.created_at.toISOString(),
  };
}

function challengeKey(orgId: string, accountId: string, challenge: string) {
  const hash = createHash("sha256").update(challenge).digest("hex");
  return `signing:register:${orgId}:${accountId}:${hash}`;
}

function publicKey(bytes: Uint8Array): { alg: PinnedKey["alg"]; spki: string } {
  const cose = decodeCredentialPublicKey(Uint8Array.from(bytes)) as unknown as Pick<
    ReadonlyMap<number, unknown>,
    "get"
  >;
  // COSE labels 1 and 3 identify the key type and algorithm. Negative labels depend on the type.
  const kty = cose.get(1);
  const alg = cose.get(3);
  const b64 = (part: unknown) => {
    if (!(part instanceof Uint8Array)) throw new Error("Missing COSE key component");
    return Buffer.from(part).toString("base64url");
  };
  let jwk: Parameters<typeof createPublicKey>[0];
  if (alg === -7 && kty === 2 && cose.get(-1) === 1) {
    jwk = {
      format: "jwk",
      key: { kty: "EC", crv: "P-256", x: b64(cose.get(-2)), y: b64(cose.get(-3)) },
    };
  } else if (alg === -257 && kty === 3) {
    jwk = { format: "jwk", key: { kty: "RSA", n: b64(cose.get(-1)), e: b64(cose.get(-2)) } };
  } else if (alg === -8 && kty === 1 && cose.get(-1) === 6) {
    jwk = { format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: b64(cose.get(-2)) } };
  } else {
    throw new Error("Unsupported COSE signing key");
  }
  const spki = createPublicKey(jwk).export({ type: "spki", format: "der" }).toString("base64url");
  return { alg, spki };
}

function invalidRegistration() {
  return new ApiError(
    "approval_signature_invalid",
    "The signing key registration could not be verified. Start registration again.",
  );
}

@Injectable()
export class SigningKeys {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  async registrationOptions(orgId: string, accountId: string) {
    const url = signingOrigin(this.config);
    const keys = await liveSigningKeys(this.kdb.db, orgId, accountId).execute();
    const options = await generateRegistrationOptions({
      rpName: "Capybara",
      rpID: url.hostname,
      userID: Uint8Array.from(
        createHash("sha256")
          .update(JSON.stringify([orgId, accountId]))
          .digest(),
      ),
      userName: accountId,
      timeout: CHALLENGE_TTL_SECONDS * 1000,
      attestationType: "none",
      authenticatorSelection: { userVerification: "required" },
      supportedAlgorithmIDs: ALGORITHMS,
      excludeCredentials: keys.flatMap((key) =>
        key.credential_id === null ? [] : [{ id: key.credential_id }],
      ),
    });
    await this.redis.set(
      challengeKey(orgId, accountId, options.challenge),
      url.origin,
      "EX",
      CHALLENGE_TTL_SECONDS,
    );
    return options;
  }

  async register(orgId: string, accountId: string, body: z.infer<typeof RegistrationBody>) {
    const url = signingOrigin(this.config);
    const { response, clientName } = body;
    let challenge: unknown;
    try {
      ({ challenge } = JSON.parse(
        Buffer.from(response.response.clientDataJSON, "base64url").toString("utf8"),
      ));
    } catch {
      throw invalidRegistration();
    }
    if (
      typeof challenge !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      (await this.redis.getdel(challengeKey(orgId, accountId, challenge))) !== url.origin
    ) {
      throw invalidRegistration();
    }

    let key: { alg: PinnedKey["alg"]; spki: string; id: string; counter: number };
    try {
      if (response.id !== response.rawId) throw invalidRegistration();
      const result = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: url.origin,
        expectedRPID: url.hostname,
        requireUserVerification: true,
        supportedAlgorithmIDs: ALGORITHMS,
      });
      if (!result.verified) throw invalidRegistration();
      const { publicKey: cose, id, counter } = result.registrationInfo.credential;
      const { alg, spki } = publicKey(cose);
      if (
        id !== response.id ||
        spki.length > 4096 ||
        (await signingKeyIssue({ alg, publicKeySpki: spki }))
      )
        throw invalidRegistration();
      key = { alg, spki, id, counter };
    } catch {
      throw invalidRegistration();
    }
    return this.store(orgId, accountId, clientName, key);
  }

  @Transactional()
  private async store(
    orgId: string,
    accountId: string,
    clientName: string,
    key: { alg: PinnedKey["alg"]; spki: string; id: string; counter: number },
  ) {
    const db = this.kdb.db;
    const row = await db
      .insertInto("account_signing_keys")
      .values({
        org_id: orgId,
        account_id: accountId,
        kind: "webauthn",
        alg: key.alg,
        public_key_spki: key.spki,
        credential_id: key.id,
        client_name: clientName,
        sign_count: key.counter,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["org_id", "credential_id"])
          .where("credential_id", "is not", null)
          .where("revoked_at", "is", null)
          .doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new ApiError("conflict", "This passkey is already registered.");
    const view = await keyView(row);
    await audit(db, {
      orgId,
      actorAccountId: accountId,
      action: "device.key_enrolled",
      target: view.keyId,
      detail: { keyId: view.keyId, clientName, fingerprint: view.fingerprint },
    });
    return view;
  }

  async list(orgId: string, accountId: string) {
    const keys = await liveSigningKeys(this.kdb.db, orgId, accountId)
      .orderBy("created_at")
      .orderBy("key_id")
      .execute();
    const machines = await this.kdb.db
      .selectFrom("device_machines")
      .select(["device_id", "pinned_keys"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null)
      .orderBy("device_id")
      .execute();
    return Promise.all(
      keys.map(async (key) => {
        const view = await keyView(key);
        return {
          ...view,
          pinnedDeviceIds: machines
            .filter((m) =>
              m.pinned_keys?.some(
                (p) => p.keyId === key.key_id && p.fingerprint === view.fingerprint,
              ),
            )
            .map((m) => m.device_id),
        };
      }),
    );
  }
}
