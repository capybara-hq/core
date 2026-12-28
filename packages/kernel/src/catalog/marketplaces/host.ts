import type { MarketplaceEntry } from "@capybara-hq/plugin-sdk";
import type { ClaudeEntryOverlay } from "../../claude-code/manifest.js";
import type { createSecrets, Keyring } from "../../ctx/secrets.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { SuperAdminLock } from "../../identity/super-admin.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelLogger } from "../../log.js";
import type { KernelFetch } from "../../net/kernel-fetch-owner.js";
import type { CatalogSourceLock } from "../locks.js";
import type {
  ActorOpts,
  GitFetchResult,
  MarketplaceCredentials,
  MarketplaceView,
  RecordRefreshInput,
  ResolvedHead,
  SourceRow,
  WriteAddInput,
  WriteIconsInput,
  WriteUpdatePatch,
} from "./types.js";

/**
 * Live adapter exposing `MarketplacesService` dependencies and methods to submodules.
 * Cross-method calls route through `this` on the service instance so `@Transactional`
 * decorators and `vi.spyOn` test seams keep working identically.
 */
export interface MarketplacesHost {
  readonly db: KernelSchemaDb;
  readonly adminLock: SuperAdminLock;
  readonly sourceLock: CatalogSourceLock;
  readonly config: KernelConfigService;
  readonly keyring: Keyring;
  readonly log: KernelLogger;

  secrets(): ReturnType<typeof createSecrets>;
  configToken(id: string): string | undefined;
  credentialsOf(
    row: Pick<SourceRow, "id" | "builtin" | "managed" | "username">,
  ): Promise<MarketplaceCredentials>;
  views(rows: SourceRow[]): Promise<MarketplaceView[]>;
  get(id: string): Promise<MarketplaceView>;
  backfillBootstrapItems(id: string): Promise<void>;
  writeAdd(actor: string, id: string, input: WriteAddInput, opts: ActorOpts): Promise<void>;
  writeUpdate(
    actor: string,
    id: string,
    name: string | undefined,
    patch: WriteUpdatePatch,
    opts: ActorOpts,
  ): Promise<void>;
  refresh(
    id: string,
    signal: AbortSignal,
    actor?: string,
    opts?: ActorOpts & { throwOnError?: boolean },
  ): Promise<MarketplaceView>;
  fetchGit(
    row: SourceRow,
    creds: MarketplaceCredentials,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<GitFetchResult | "not_modified">;
  resolveHeads(
    id: string,
    fresh: MarketplaceEntry[] | undefined,
    m: { url: string } & MarketplaceCredentials,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<Map<string, ResolvedHead>>;
  recordRefresh(
    row: SourceRow,
    r: RecordRefreshInput,
    actor: string | undefined,
    opts: ActorOpts,
  ): Promise<"stale" | SourceRow["last_status"]>;
  replaceEntries(
    id: string,
    entries: MarketplaceEntry[],
    trees?: Map<string, string>,
    overlays?: Map<string, ClaudeEntryOverlay>,
  ): Promise<void>;
  syncIcons(
    row: SourceRow,
    fresh: Map<string, Uint8Array> | undefined,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<void>;
  writeIcons(id: string, w: WriteIconsInput): Promise<void>;
}
