import type {
  ExtensionNet,
  ObjectStore,
  StorageOperation,
  StorageStep,
} from "@capybara-hq/plugin-sdk";
import type { CodecInvocation, CodecScope } from "./codecs/index.js";
import {
  refuseStore,
  storageHandle,
  storageOperation,
  storageStep,
} from "./codecs/object-store.js";
import { IsolatedRpcError } from "./rpc-frame.js";
import { type reviewedStorageConfig, S3Transport } from "./s3-transport.js";

type Config = ReturnType<typeof reviewedStorageConfig>;
type Invocation = CodecInvocation<unknown, unknown>;
type Confirm = () => Promise<boolean>;

/** The provider selects steps, never a URL, key, credential, policy, deletion page or result. */
export class StorageBinding {
  readonly operation: StorageOperation;
  private readonly transport: S3Transport;
  private busy = false;
  private failed = false;
  private page: string[] | undefined;
  private previous: string | undefined;
  private deleted = 0;
  private result: unknown;
  private terminal = false;
  private confirm?: Confirm;
  constructor(
    value: StorageOperation,
    private readonly config: Config,
    net: Pick<ExtensionNet, "fetch">,
    private readonly current: () => boolean,
  ) {
    this.operation = storageOperation(value);
    this.transport = new S3Transport(config, net);
  }
  request(codec: Invocation, confirm: Confirm) {
    if (this.confirm || codec.laneScope().mode !== "deployment") return refuseStore();
    this.confirm = confirm;
    return { operation: this.operation, handle: codec.issueHandle(this) };
  }
  private async check(codec: Invocation) {
    codec.remainingMs();
    if (!(await this.confirm?.()) || this.failed || !this.current()) return refuseStore();
    codec.remainingMs();
  }
  async step(
    codec: Invocation,
    scope: CodecScope,
    id: string,
    action: StorageStep,
    signal: AbortSignal,
  ) {
    if (
      this.busy ||
      this.terminal ||
      this.operation.method === "uri" ||
      codec.resolveHandle(id, scope) !== this
    )
      return refuseStore();
    this.busy = true;
    try {
      await this.check(codec);
      signal.throwIfAborted();
      const count = await this.perform(action, signal);
      await this.check(codec);
      signal.throwIfAborted();
      if (count !== undefined) return { done: false, count };
      if (!codec.releaseHandle(id, scope)) return refuseStore();
      this.terminal = true;
      return { done: true, instruction: codec.issueHandle(this) };
    } catch (error) {
      this.failed = true;
      // Never pass vendor errors, headers, policies or response bodies back through RPC.
      throw error instanceof IsolatedRpcError ? error : new IsolatedRpcError("failed");
    } finally {
      this.busy = false;
    }
  }
  private async perform(action: StorageStep, signal: AbortSignal): Promise<number | undefined> {
    const op = this.operation;
    if (op.method === "deletePrefix") {
      if (action === "listForDeletion" && !this.page) {
        const { items } = await this.transport.list(op.prefix, 1000, undefined, signal);
        if (!items.length) {
          this.result = this.deleted;
          return;
        }
        if (items[0]?.key === this.previous) return refuseStore();
        this.page = items.map((item) => item.key);
        this.previous = this.page[0];
        return items.length;
      }
      if (action === "deletePage" && this.page) {
        await this.transport.deletePage(this.page, signal);
        this.deleted += this.page.length;
        this.page = undefined;
        return this.deleted;
      }
      return refuseStore();
    }
    if (action !== op.method) return refuseStore();
    switch (op.method) {
      case "head":
        this.result = await this.transport.head(op.key, signal);
        return;
      case "delete":
        await this.transport.delete(op.key, signal);
        return;
      case "list":
        this.result = await this.transport.list(op.prefix, op.limit, op.cursor, signal);
        return;
      case "presignGet":
      case "presignPut":
        return;
      // Streaming steps require a bound byte exchange. Never accept a body via Control.
      default:
        return refuseStore();
    }
  }
  async redeem(codec: Invocation, value: unknown) {
    const op = this.operation;
    await this.check(codec);
    if (op.method === "uri") {
      if (value !== `s3://${this.config.bucket}/${op.key}`) return refuseStore();
      return value;
    }
    const scope = codec.laneScope();
    const id = storageHandle(value);
    if (
      !this.terminal ||
      this.busy ||
      codec.resolveHandle(id, scope) !== this ||
      !codec.releaseHandle(id, scope)
    )
      return refuseStore();
    if (op.method !== "presignGet" && op.method !== "presignPut") return this.result;
    try {
      const signed = await this.transport.sign(op);
      await this.check(codec);
      return signed;
    } catch {
      throw new IsolatedRpcError("failed");
    }
  }
  close() {
    this.failed = true;
    this.transport.close();
  }
}

export async function dispatchStorageStep(
  codec: Invocation,
  scope: CodecScope,
  args: unknown[],
  signal: AbortSignal,
) {
  if (args.length !== 2 || scope.mode !== "deployment" || scope.orgId !== undefined)
    return refuseStore();
  const id = storageHandle(args[0]);
  const binding = codec.resolveHandle(id, scope);
  if (!(binding instanceof StorageBinding)) return refuseStore();
  return binding.step(codec, scope, id, storageStep(args[1]), signal);
}

export function storageAdapter(
  hasUri: boolean,
  call: <T>(op: StorageOperation, signal?: AbortSignal) => Promise<T>,
): ObjectStore {
  return {
    head: (key) => call({ method: "head", key }),
    delete: (key) => call({ method: "delete", key }),
    list: (prefix, opts) =>
      call({
        method: "list",
        prefix,
        limit: Math.min(1000, opts?.limit ?? 1000),
        ...(opts?.cursor !== undefined && { cursor: opts.cursor }),
      }),
    deletePrefix: (prefix) => call({ method: "deletePrefix", prefix }),
    presignGet: (key, options) => call({ method: "presignGet", key, options }),
    presignPut: (key, options) => call({ method: "presignPut", key, options }),
    ...(hasUri && { uri: (key: string) => call<string>({ method: "uri", key }) }),
    get: async () => refuseStore(),
    put: async () => refuseStore(),
  };
}
