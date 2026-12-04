import type { ExtensionDbConnection } from "../../db/extension-db.js";
import {
  type ExtensionDbCredentials,
  type ExtensionDbPoolControl,
  recoverExtensionCredential,
} from "../../db/extension-db-pool.js";
import type { GateCredentialSource, GateSecret } from "./postgres-gate.js";

function secretOf(login: string, connection: ExtensionDbConnection): GateSecret {
  const url = URL.canParse(connection.url) ? new URL(connection.url) : undefined;
  if (!url?.password || connection.login !== login || !connection.dedicated) {
    throw new Error("The isolated extension credential is not its dedicated password login");
  }
  return { revision: connection.revision, password: decodeURIComponent(url.password) };
}

/**
 * The password of one isolated revision's dedicated login, held in the host and read only by its
 * lanes' PostgreSQL gates. The host tracks it like a `ctx.db` pool, so the
 * `extension-db-login-changed` hint pushes a promoted password here; new upstream connections
 * use it and open ones finish. Split mode passes `credentials`; without them it never rotates.
 */
export class IsolatedDbCredential implements GateCredentialSource, ExtensionDbPoolControl {
  private secret: GateSecret;
  private recovering: Promise<GateSecret | undefined> | undefined;
  private untrack: (() => void) | undefined;
  private closed = false;

  constructor(
    readonly login: string,
    connection: ExtensionDbConnection,
    private readonly credentials?: ExtensionDbCredentials,
  ) {
    this.secret = secretOf(login, connection);
  }

  get revision(): number | undefined {
    return this.secret.revision;
  }

  current(): GateSecret {
    return this.secret;
  }

  /** Starts following the rotation hint; {@link close} stops it. */
  open(): void {
    if (this.closed || this.untrack) return;
    this.untrack = this.credentials?.track?.(this);
  }

  close(): void {
    this.closed = true;
    this.untrack?.();
    this.untrack = undefined;
  }

  async refresh(revision: number): Promise<void> {
    if (!this.credentials || this.closed || (this.revision ?? 0) >= revision) return;
    const [current] = await this.credentials.candidates();
    if (current && (current.revision ?? 0) > (this.revision ?? 0)) {
      this.secret = secretOf(this.login, current);
    }
  }

  /** One shared recovery at a time; a password another session already replaced is not retried. */
  recover(
    failed: GateSecret,
    authenticates: (secret: GateSecret) => Promise<boolean>,
  ): Promise<GateSecret | undefined> {
    const credentials = this.credentials;
    if (!credentials || this.closed) return Promise.resolve(undefined);
    if (this.secret !== failed) return Promise.resolve(this.secret);
    this.recovering ??= recoverExtensionCredential(credentials, (candidate) =>
      authenticates(secretOf(this.login, candidate)),
    )
      .then((found) => {
        if (!found) return undefined;
        const secret = secretOf(this.login, found);
        if (!this.closed) this.secret = secret;
        return secret;
      })
      .finally(() => {
        this.recovering = undefined;
      });
    return this.recovering;
  }
}
