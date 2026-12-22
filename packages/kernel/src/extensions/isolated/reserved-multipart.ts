import type { ExtensionNet } from "@capybara-hq/plugin-sdk";
import { storageCreateRoute } from "../../ctx/net.js";
import { type ExchangeGuard, MultipartExchange } from "../../net/multipart-exchange.js";
import { S3Transport, storageDestination } from "./s3-transport.js";

export type { ExchangeGuard };

type Config = ConstructorParameters<typeof S3Transport>[0];

/** The signer has no ordinary client or fallback route. The network owner checks
 * the signed commands and the original Create result before SDK deserialization. */
export class ReservedMultipart {
  private readonly exchange: MultipartExchange;
  private readonly signer: S3Transport;
  private used = false;
  private spent = false;
  private id?: string;
  constructor(
    net: Pick<ExtensionNet, "fetch">,
    config: Config,
    private readonly key: string,
    private readonly guard: ExchangeGuard,
  ) {
    const snapshot = { ...config };
    let original: typeof net | undefined = net;
    this.exchange = new MultipartExchange(
      (url, headers) => {
        if (!original) throw new Error("Create already dispatched");
        const route = storageCreateRoute(original, url, headers, guard.alias, guard.signal);
        original = undefined;
        return route;
      },
      snapshot.bucket,
      key,
      storageDestination(snapshot, false).base,
      snapshot.forcePathStyle,
      guard,
    );
    this.signer = new S3Transport(snapshot, {
      fetch: (url, init) => this.exchange.send(url, init),
    });
  }
  get lost() {
    return this.exchange.lost;
  }
  get httpStatus() {
    return this.exchange.httpStatus;
  }
  async create(contentType: string) {
    if (this.used) throw new Error("Multipart Create already attempted");
    this.used = true;
    const id = await this.signer.begin(this.key, contentType, this.guard.signal);
    if (id !== this.exchange.uploadId) throw new Error("Unconfirmed upload identity");
    this.id = id;
    return id;
  }
  async abort() {
    if (!this.id || this.spent || this.lost) throw new Error("Multipart abort unavailable");
    this.spent = true;
    await this.signer.abort(this.key, this.id, this.guard.signal);
    return this.httpStatus;
  }
  close() {
    this.exchange.close();
    this.signer.close();
  }
}
