import {
  FILE_PREVIEW_EXTENSION_POINT,
  type FilePreviewArgs,
  type FilePreviewConversationArgs,
  type FilePreviewer,
  type FilePreviewProvider,
  type FilePreviewShareArgs,
  type FilePreviewSkillArgs,
  type Logger,
  previewerAccepts,
  type UiView,
  validateUiView,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { ConversationFiles } from "../conversations/files.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { ExtensionHost } from "../extensions/host.js";
import type { KeyedInflight } from "../extensions/inflight.js";
import {
  FILE_PREVIEW_TIMEOUT_MS,
  previewSources,
} from "../extensions/isolated/codecs/file-preview.js";
import { isolatedCallBudget } from "../extensions/isolated/cold-start.js";
import { PlatformCapabilityPolicy } from "../extensions/platform-capability-policy.js";
import { isHtmlType, isSvgType } from "../html/html-type.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { type ResolvedSkillFile, SkillFiles } from "../skills/skill-files.js";
import { StorageService } from "../storage/storage.service.js";
import { callExtension } from "../ui/call-extension.js";
import { type BlobRef, BlobsService } from "./blobs.service.js";
import { LibraryQuery } from "./library-query.js";

/** Time limit of a previewer's render (UI refresh spec §5.3: 10 s on the conversation page). */
export { FILE_PREVIEW_TIMEOUT_MS };

/** A previewer that takes a file, as listed for the conversation page. */
export interface PreviewerItem {
  plugin: string;
  id: string;
  title: { zh: string; en: string };
  kind: "view" | "embed";
  /** The most bytes the previewer takes: the web caps what it posts to an embed at this. */
  maxBytes: number;
}

/** A previewer in the org's order (the admin list). */
export interface OrgPreviewerItem extends PreviewerItem {
  accepts: FilePreviewer["accepts"];
  maxBytes: number;
  position: number;
  disabled: boolean;
}

interface PreviewerRegistryDeps {
  /** The context-aware handle (the `@Transactional` method's transaction, else the pool). */
  readonly db: KernelSchemaDb;
  host: Pick<ExtensionHost, "list">;
  /** Extensions enabled in the org (queried every time). */
  enabledPlugins(orgId: string): Promise<Set<string>>;
  files: Pick<ConversationFiles, "file">;
  /** A library file of the viewer's own (no conversation; file library spec §6). */
  library: Pick<LibraryQuery, "live">;
  /** A conversation file's bytes, read through its blob (size and etag checked). */
  blobs: Pick<BlobsService, "open">;
  /** Skill files: visibility as `GET /skills/:id`, manifest paths only, verified reads. */
  skillFiles: Pick<SkillFiles, "resolve" | "bytes">;
  storage: Pick<StorageService, "kernel">;
  /** The effective deployment config of an extension for an org (layering spec A §6). */
  effective: Pick<EffectiveConfigs, "get">;
  log: Pick<Logger, "warn">;
}

interface Loaded {
  plugin: string;
  previewer: FilePreviewer;
  /** The provider's in-flight tracker under its `provides:` key (plan task 1.5c). */
  inflight: KeyedInflight;
  /** The provider object (its render's budget: `isolatedCallBudget`). */
  impl: unknown;
}

const notFound = () => new ApiError("ui.not_found", "Previewer not found");

/** The file a previewer reads: the share's snapshot or a conversation file (no storage key). */
type PreviewFile = { name: string; contentType: string; size: number };

/**
 * Who and what a render is for: a conversation file, a share's snapshot (`file.id` = share id), or
 * a skill version's file (`file.id` = `<skillId>@<version>/<path>`).
 */
type PreviewIdentity =
  | Pick<FilePreviewConversationArgs, "source" | "orgId" | "accountId" | "conversationId" | "file">
  | Pick<FilePreviewShareArgs, "source" | "orgId" | "shareId" | "file">
  | Pick<
      FilePreviewSkillArgs,
      "source" | "orgId" | "accountId" | "skillId" | "version" | "path" | "file"
    >;

/** A skill file as a previewer sees it: its name is the last segment of its path. */
const skillPreviewFile = (f: ResolvedSkillFile): PreviewFile => ({
  name: f.path.slice(f.path.lastIndexOf("/") + 1),
  contentType: f.contentType,
  size: f.size,
});

/**
 * A skill's HTML and SVG files show as source text only (skill file browser spec; the web's
 * `skillFileSourceOnly`, the share routes refuse HTML likewise): no previewer, render or embed for
 * them (404 `ui.not_found`).
 */
const previewableSkillFile = (f: ResolvedSkillFile): PreviewFile => {
  const shown = skillPreviewFile(f);
  if (isHtmlType(shown.name, shown.contentType) || isSvgType(shown.name, shown.contentType)) {
    throw notFound();
  }
  return shown;
};

/** One chunk of bytes as a stream (what {@link PreviewerRegistry.renderWith}'s `open` returns). */
const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });

/** A share's snapshot as the share routes pass it (`ShareLiveness`'s `LiveShare`). */
export interface ShareSnapshot extends PreviewFile {
  id: string;
  orgId: string;
  /** The share's blob, read through `BlobsService` (size and etag checked). */
  blob: BlobRef;
}

const item = (l: Loaded): PreviewerItem => ({
  plugin: l.plugin,
  id: l.previewer.id,
  title: { zh: l.previewer.title.zh, en: l.previewer.title.en },
  kind: l.previewer.embed !== undefined ? "embed" : "view",
  maxBytes: l.previewer.maxBytes,
});

/** Reads a stream into one buffer; more than `max` bytes → throws (the grant's cap). */
async function readAtMost(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) throw new Error(`the file is larger than this previewer's maxBytes (${max})`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Optional provider: a view previewer's render time limit (ms) instead of {@link FILE_PREVIEW_TIMEOUT_MS} (tests). */
export const FILE_PREVIEW_TIMEOUT = Symbol("FILE_PREVIEW_TIMEOUT");

/**
 * `file-preview@1` (UI refresh spec §5.8): which previewers take a file, in the org's order
 * (`capybara.file_previewers` rows first by position, then the rest in provider order; disabled ones
 * dropped; only extensions enabled in the org), and rendering a view previewer through a read grant
 * for that one file (valid only during the call, capped at the previewer's `maxBytes`; the extension
 * never gets a storage key or URL). The file is a conversation file, a share's snapshot or a skill
 * version's file (`SkillFiles`: visibility as `GET /skills/:id`, manifest paths only). Providers
 * are validated when they are provided (`ctx.provide`). No state across requests.
 */
@Injectable()
export class PreviewerRegistry {
  private readonly d: PreviewerRegistryDeps;

  constructor(
    @Inject(KernelDb) kdb: Pick<KernelDb, "db">,
    @Inject(ExtensionHost) host: Pick<ExtensionHost, "list" | "enabledPlugins">,
    @Inject(ConversationFiles) files: Pick<ConversationFiles, "file">,
    @Inject(LibraryQuery) library: Pick<LibraryQuery, "live">,
    @Inject(BlobsService) blobs: Pick<BlobsService, "open">,
    @Inject(SkillFiles) skillFiles: Pick<SkillFiles, "resolve" | "bytes">,
    @Inject(StorageService) storage: Pick<StorageService, "kernel">,
    @Inject(EffectiveConfigs) effective: Pick<EffectiveConfigs, "get">,
    @Inject(KERNEL_LOGGER) log: Pick<Logger, "warn">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PlatformCapabilityPolicy)
    private readonly availability: Pick<PlatformCapabilityPolicy, "allows">,
    @Optional()
    @Inject(FILE_PREVIEW_TIMEOUT)
    private readonly timeoutMs: number = FILE_PREVIEW_TIMEOUT_MS,
  ) {
    this.d = {
      get db(): KernelSchemaDb {
        return kdb.db;
      },
      host,
      enabledPlugins: (orgId) => host.enabledPlugins(orgId),
      files,
      library,
      blobs,
      skillFiles,
      storage,
      effective,
      log,
    };
  }

  /** Every previewer loaded on this replica, in provider order (load order, then list order). */
  private loaded(): Loaded[] {
    return this.d.host
      .list("file-preview")
      .filter((e) => e.capability === FILE_PREVIEW_EXTENSION_POINT)
      .flatMap((e) =>
        (e.impl as FilePreviewProvider).previewers.map((previewer) => ({
          plugin: e.plugin,
          previewer,
          inflight: e.inflight,
          impl: e.impl,
        })),
      );
  }

  /** The org's previewers (enabled extensions only) in its order, disabled ones included. */
  private async ordered(orgId: string): Promise<(Loaded & { disabled: boolean })[]> {
    const enabled = await this.d.enabledPlugins(orgId);
    const registered = this.loaded().filter((l) => enabled.has(l.plugin));
    const providers = new Set(registered.map((l) => l.plugin));
    const permitted = new Map(
      await Promise.all(
        [...providers].map(
          async (plugin) =>
            [plugin, await this.availability.allows("file-preview", plugin)] as const,
        ),
      ),
    );
    const loaded = registered.filter((l) => permitted.get(l.plugin));
    if (loaded.length === 0) return [];
    const rows = await this.d.db
      .selectFrom("file_previewers")
      .select(["plugin", "previewer_id", "position", "disabled"])
      .where("org_id", "=", orgId)
      .execute();
    const rowOf = new Map(rows.map((r) => [`${r.plugin}/${r.previewer_id}`, r]));
    const keyed = loaded.map((l, i) => {
      const r = rowOf.get(`${l.plugin}/${l.previewer.id}`);
      return { l, r, i };
    });
    keyed.sort((a, b) => {
      if (a.r && b.r) return a.r.position - b.r.position || a.i - b.i;
      if (a.r) return -1;
      if (b.r) return 1;
      return a.i - b.i;
    });
    return keyed.map(({ l, r }) => ({ ...l, disabled: r?.disabled ?? false }));
  }

  /** The admin list: every previewer of the org's enabled extensions, in order. */
  async list(orgId: string): Promise<OrgPreviewerItem[]> {
    return (await this.ordered(orgId)).map((l, position) => ({
      ...item(l),
      accepts: l.previewer.accepts,
      position,
      disabled: l.disabled,
    }));
  }

  /**
   * Sets the org's order: `items` first in the given order (with their `disabled`), the rest after
   * them in provider order. An item naming no previewer of an enabled extension, or named twice →
   * 400 `validation_failed`. Only rows of previewers currently available here are replaced. Rows of a
   * paused, disabled or unloaded extension retain their positions and `disabled` flags. If a
   * retained position ties with a newly assigned one when the provider returns, the order in
   * which the providers registered their previewers breaks the tie.
   * Audited as `org.file_previewers.updated`.
   */
  async put(
    orgId: string,
    items: { plugin: string; id: string; disabled: boolean }[],
    actor: { accountId?: string; tokenId?: string } = {},
    auditDetail?: Record<string, unknown>,
  ): Promise<OrgPreviewerItem[]> {
    const known = new Set((await this.ordered(orgId)).map((l) => `${l.plugin}/${l.previewer.id}`));
    const seen = new Set<string>();
    for (const i of items) {
      const k = `${i.plugin}/${i.id}`;
      if (!known.has(k) || seen.has(k)) {
        throw new ApiError(
          "validation_failed",
          `${k} is not a previewer of an extension enabled in this organization, or is listed twice`,
        );
      }
      seen.add(k);
    }
    await this.putIn(orgId, items, known, actor, auditDetail);
    return this.list(orgId);
  }

  /** Replaces the org's rows of the previewers this replica knows, in one transaction. */
  @Transactional({ propagation: "requires_new" })
  private async putIn(
    orgId: string,
    items: { plugin: string; id: string; disabled: boolean }[],
    known: Set<string>,
    actor: { accountId?: string; tokenId?: string },
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    if (known.size > 0) {
      await this.d.db
        .deleteFrom("file_previewers")
        .where("org_id", "=", orgId)
        .where(sql<string>`plugin || '/' || previewer_id`, "in", [...known])
        .execute();
    }
    if (items.length > 0) {
      await this.d.db
        .insertInto("file_previewers")
        .values(
          items.map((i, position) => ({
            org_id: orgId,
            plugin: i.plugin,
            previewer_id: i.id,
            position,
            disabled: i.disabled,
          })),
        )
        .execute();
    }
    await audit(this.d.db, {
      ...(actor.accountId !== undefined && { actorAccountId: actor.accountId }),
      ...(actor.tokenId !== undefined && { actorTokenId: actor.tokenId }),
      orgId,
      action: "org.file_previewers.updated",
      detail: { items, ...auditDetail },
    });
  }

  /**
   * The file a conversation or library previewer reads: with `conversationId`, a file of that
   * conversation (the viewer must read it; `ConversationFiles.file`); without, one of the viewer's
   * own library files (`LibraryQuery.live`: 404 `file.not_found` for anyone else's).
   */
  private async fileFor(
    orgId: string,
    conversationId: string | undefined,
    viewer: string,
    fileId: string,
  ): Promise<PreviewFile & { id: string; blob: BlobRef }> {
    return conversationId === undefined
      ? this.d.library.live(orgId, viewer, fileId)
      : this.d.files.file(orgId, conversationId, viewer, fileId);
  }

  /**
   * Previewers that take this file, in the org's order: a file of the conversation (the viewer
   * must read it), or without `conversationId` one of the viewer's library files.
   */
  async forFile(
    orgId: string,
    conversationId: string | undefined,
    viewer: string,
    fileId: string,
  ): Promise<PreviewerItem[]> {
    const file = await this.fileFor(orgId, conversationId, viewer, fileId);
    return (await this.accepting(orgId, file)).map(item);
  }

  /**
   * The org's enabled previewers that take the file, each with its extension's effective config
   * for the org. An extension whose effective config is not valid in the org (or cannot be read)
   * previews nothing there (layering spec A §6): its previewers are left out, so the next one or a
   * built-in takes the file.
   */
  private async accepting(
    orgId: string,
    file: { name: string; contentType: string; size: number },
  ): Promise<(Loaded & { config: unknown })[]> {
    const taking = (await this.ordered(orgId)).filter(
      (l) => !l.disabled && previewerAccepts(l.previewer, file),
    );
    const configs = new Map<string, { config: unknown } | null>();
    for (const plugin of new Set(taking.map((l) => l.plugin))) {
      try {
        const e = await this.d.effective.get(orgId, plugin);
        configs.set(plugin, e.ok ? { config: e.config } : null);
      } catch (err) {
        this.d.log.warn("file previewer left out: cannot read its effective config", {
          orgId,
          plugin,
          err,
        });
        configs.set(plugin, null);
      }
    }
    return taking.flatMap((l) => {
      const c = configs.get(l.plugin);
      return c ? [{ ...l, config: c.config }] : [];
    });
  }

  /**
   * Renders a view previewer for one file (of a conversation, or without `conversationId` of the
   * viewer's library; args `source: "conversation"` then carry no `conversationId`): 404
   * `ui.not_found` when it does not take the file (or is disabled, not enabled, an embed); the
   * render's errors as for plugin views (504 / 502).
   */
  async render(t: {
    orgId: string;
    accountId: string;
    conversationId?: string;
    fileId: string;
    plugin: string;
    id: string;
    locale: "zh" | "en";
  }): Promise<UiView> {
    const file = await this.fileFor(t.orgId, t.conversationId, t.accountId, t.fileId);
    const l = await this.viewPreviewer(t.orgId, file, t.plugin, t.id);
    return this.renderWith(
      l,
      t,
      {
        source: "conversation",
        orgId: t.orgId,
        accountId: t.accountId,
        ...(t.conversationId !== undefined && { conversationId: t.conversationId }),
        file: { id: file.id, name: file.name, contentType: file.contentType, size: file.size },
      },
      async (signal) => {
        // the file's blob, still the recorded bytes (a replaced object is not the file any more)
        const got = await this.d.blobs.open(t.orgId, file.blob, { signal });
        if (!got) throw new Error("the file is no longer available");
        return got.body;
      },
    );
  }

  /** The previewers that take a share's snapshot, in the org's order (file sharing spec §7). */
  async forShare(orgId: string, file: PreviewFile): Promise<PreviewerItem[]> {
    return (await this.accepting(orgId, file)).map(item);
  }

  /**
   * Renders a view previewer for a share's snapshot (file sharing spec §7): args `source: "share"`
   * with the share's org and id (`file.id` is the share id), no account and no conversation; the
   * read grant reads the snapshot. The caller has opened the share (`ShareOpenService.open`).
   * Errors as {@link render}; a previewer that needs the conversation declines by throwing (502).
   */
  async renderShare(t: {
    orgId: string;
    shareId: string;
    file: ShareSnapshot;
    plugin: string;
    id: string;
    locale: "zh" | "en";
  }): Promise<UiView> {
    const l = await this.viewPreviewer(t.orgId, t.file, t.plugin, t.id);
    return this.renderWith(
      l,
      t,
      {
        source: "share",
        orgId: t.orgId,
        shareId: t.shareId,
        file: {
          id: t.shareId,
          name: t.file.name,
          contentType: t.file.contentType,
          size: t.file.size,
        },
      },
      async (signal) => {
        // the share's blob, still the recorded bytes
        const got = await this.d.blobs.open(t.orgId, t.file.blob, { signal });
        if (!got) throw new Error("the file is no longer available");
        return got.body;
      },
    );
  }

  /**
   * The `file.preview` contribution of an embed previewer that takes a share's snapshot (enabled in
   * the org, not disabled, a valid effective config), or null: what a share embed token may name.
   */
  async shareEmbed(
    orgId: string,
    file: PreviewFile,
    plugin: string,
    previewerId: string,
  ): Promise<{ contribution: string } | null> {
    const l = (await this.accepting(orgId, file)).find(
      (x) => x.plugin === plugin && x.previewer.id === previewerId,
    );
    const contribution = l?.previewer.embed;
    return contribution === undefined ? null : { contribution };
  }

  /**
   * The previewers that take file `path` of version `version` (default: current) of a skill, in
   * the org's order (skill file browser spec). Visibility as `GET /skills/:id` (`skill.not_found`);
   * a version or path not in the skill → `skill.file_not_found`; nothing is read.
   */
  async forSkillFile(
    orgId: string,
    skillId: string,
    version: number | undefined,
    path: string,
  ): Promise<PreviewerItem[]> {
    const file = await this.d.skillFiles.resolve(orgId, skillId, version, path);
    return (await this.accepting(orgId, previewableSkillFile(file))).map(item);
  }

  /**
   * Renders a view previewer for a skill file: args `source: "skill"` with the viewer, the skill,
   * the resolved version and the path (`file.id` is `<skillId>@<version>/<path>`). The file is read
   * and checked against its manifest before the extension is called (a changed object is 409
   * `skill.file_changed`, the extension is not called); the read grant hands those bytes, that one
   * object only, during the call. The read and the render share one time limit (over it: 504
   * `ui.timeout`). Not found and render errors as {@link render}.
   */
  async renderSkill(t: {
    orgId: string;
    accountId: string;
    skillId: string;
    version: number | undefined;
    path: string;
    plugin: string;
    id: string;
    locale: "zh" | "en";
  }): Promise<UiView> {
    const file = await this.d.skillFiles.resolve(t.orgId, t.skillId, t.version, t.path);
    const shown = previewableSkillFile(file);
    const l = await this.viewPreviewer(t.orgId, shown, t.plugin, t.id);
    // one deadline for the read and the render: the read uses part of the render's time limit
    const deadline = performance.now() + this.timeoutMs;
    const readTimeout = () =>
      new ApiError(
        "ui.timeout",
        `The skill file could not be read within ${this.timeoutMs / 1000}s`,
      );
    const signal = AbortSignal.timeout(this.timeoutMs);
    let bytes: Uint8Array;
    try {
      // the previewer takes the file only within its maxBytes, so this keeps the whole file
      bytes = await this.d.skillFiles.bytes(file, { keepBytes: l.previewer.maxBytes, signal });
    } catch (err) {
      if (!signal.aborted) throw err;
      this.d.log.warn("file preview read timed out", {
        plugin: t.plugin,
        previewer: t.id,
        orgId: t.orgId,
        timeoutMs: this.timeoutMs,
      });
      throw readTimeout();
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw readTimeout();
    return this.renderWith(
      l,
      t,
      {
        source: "skill",
        orgId: t.orgId,
        accountId: t.accountId,
        skillId: t.skillId,
        version: file.version,
        path: file.path,
        file: { id: `${t.skillId}@${file.version}/${file.path}`, ...shown },
      },
      async () => streamOf(bytes),
      remaining,
    );
  }

  /**
   * The skill file an embed token for a `file.preview` contribution may name: the file resolved as
   * {@link forSkillFile} (its errors), and an enabled previewer of that extension with
   * `embed: contribution` takes it; else null.
   */
  async skillEmbed(t: {
    orgId: string;
    skillId: string;
    version: number | undefined;
    path: string;
    plugin: string;
    contribution: string;
  }): Promise<{ skillId: string; version: number; path: string } | null> {
    const file = await this.d.skillFiles.resolve(t.orgId, t.skillId, t.version, t.path);
    const takes = (await this.accepting(t.orgId, previewableSkillFile(file))).some(
      (l) => l.plugin === t.plugin && l.previewer.embed === t.contribution,
    );
    return takes ? { skillId: t.skillId, version: file.version, path: file.path } : null;
  }

  /** The enabled view previewer that takes the file, else 404 `ui.not_found`. */
  private async viewPreviewer(
    orgId: string,
    file: PreviewFile,
    plugin: string,
    id: string,
  ): Promise<Loaded & { config: unknown }> {
    const l = (await this.accepting(orgId, file)).find(
      (x) => x.plugin === plugin && x.previewer.id === id,
    );
    if (!l || l.previewer.render === undefined) throw notFound();
    return l;
  }

  /**
   * Calls a view previewer's render with a read grant over `open` (the file's bytes, capped at the
   * previewer's `maxBytes`, valid only during the call) and validates the view.
   */
  private async renderWith(
    l: Loaded & { config: unknown },
    t: { orgId: string; plugin: string; id: string; locale: "zh" | "en" },
    identity: PreviewIdentity,
    open: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>,
    /** The render's time limit (default the previewer limit; less when a read already used some). */
    timeoutMs: number = this.timeoutMs,
  ): Promise<UiView> {
    const render = l.previewer.render;
    if (render === undefined) throw notFound();
    const maxBytes = l.previewer.maxBytes;
    // an isolated previewer's render may first wait for its lane to start
    timeoutMs = isolatedCallBudget(l.impl, timeoutMs);
    const deadline = performance.now() + timeoutMs;
    let granted = true;
    const expired = () => new Error("the file read grant has expired");
    const fields = { plugin: t.plugin, previewer: t.id, orgId: t.orgId };
    let view: UiView;
    // The grant ends when the kernel stops waiting (return, throw, timeout, unload), whether or not
    // the render has settled; read() also refuses once its signal aborted, since an object store
    // need not honour an already-aborted signal.
    try {
      view = await callExtension({
        log: this.d.log,
        plugin: t.plugin,
        what: "file preview",
        fields,
        timeoutMs,
        failCode: "ui.render_failed",
        failMessage: `Plugin ${t.plugin} failed to preview the file with ${t.id}`,
        fn: (signal) =>
          l.inflight.run(signal, async (s) => {
            try {
              const args: FilePreviewArgs = {
                ...identity,
                locale: t.locale,
                config: l.config,
                signal: s,
                read: async () => {
                  if (!granted || s.aborted) throw expired();
                  if (identity.file.size > maxBytes) {
                    throw new Error(
                      `the file is larger than this previewer's maxBytes (${maxBytes})`,
                    );
                  }
                  const body = await open(s);
                  if (!granted || s.aborted) {
                    await body.cancel().catch(() => {});
                    throw expired();
                  }
                  const bytes = await readAtMost(body, maxBytes);
                  if (!granted || s.aborted) throw expired();
                  return bytes;
                },
              };
              previewSources.set(args, { open, deadline });
              return await render.call(l.previewer, args);
            } finally {
              granted = false;
            }
          }),
      });
    } finally {
      granted = false;
    }
    const problems = validateUiView(view);
    if (problems.length > 0) {
      this.d.log.warn("file previewer returned an invalid view", {
        ...fields,
        problems: problems.slice(0, 10),
      });
      throw new ApiError("ui.invalid_view", `Plugin ${t.plugin} returned an invalid view`);
    }
    return view;
  }

  /**
   * Whether an embed token for a `file.preview` contribution may be issued for this file: the
   * viewer reads the conversation and the file is in it (without `conversationId`: the file is
   * one of the viewer's own library files), and an enabled previewer of that extension with
   * `embed: contribution` takes it. Conversation / file not found throws 404.
   */
  async embedAllowed(t: {
    orgId: string;
    accountId: string;
    conversationId?: string;
    fileId: string;
    plugin: string;
    contribution: string;
  }): Promise<boolean> {
    const file = await this.fileFor(t.orgId, t.conversationId, t.accountId, t.fileId);
    return (await this.accepting(t.orgId, file)).some(
      (l) => l.plugin === t.plugin && l.previewer.embed === t.contribution,
    );
  }
}
