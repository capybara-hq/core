import { ApiError } from "../../errors.js";
import type { LoadedUiContribution } from "../../extensions/host.js";
import { can } from "../../orgs/roles.js";
import { canUseSlot } from "../registry.js";
import type { UiResolveNeed } from "./resolve.js";
import {
  notFound,
  type ResolvedArgs,
  type UiEmbedRequest,
  type UiEmbedTarget,
  type UiOrgTarget,
  type UiTarget,
  type UiViewsDeps,
} from "./types.js";

function findFilePreviewEmbed(
  deps: UiViewsDeps,
  plugin: string,
  contributionId: string,
): LoadedUiContribution | undefined {
  return deps.host
    .uiContributions()
    .find(
      (c) =>
        c.plugin === plugin &&
        c.contribution.id === contributionId &&
        c.contribution.kind === "embed" &&
        c.slot.id === "file.preview",
    );
}

/**
 * A `file.preview` embed for a skill file (skill file browser spec).
 */
export async function resolveSkillFileEmbed(
  deps: UiViewsDeps,
  t: Omit<UiOrgTarget, "locale"> & {
    skillFile: { skillId: string; version?: number; path: string };
  },
  fileId: string | undefined,
): Promise<UiEmbedTarget> {
  if (t.conversationId !== undefined || t.agentId !== undefined || fileId !== undefined) {
    throw new ApiError(
      "validation_failed",
      "a skill file embed takes no conversationId, agentId or fileId",
    );
  }
  const entry = findFilePreviewEmbed(deps, t.plugin, t.id);
  const path = entry?.contribution.path;
  if (entry === undefined || path === undefined) throw notFound();
  if (!canUseSlot(entry.slot, t.role) || !can(t.role, "skills.read")) throw notFound();
  if (!(await deps.enabledPlugins(t.orgId)).has(t.plugin)) throw notFound();
  const file =
    deps.skillPreviewEmbed === undefined
      ? null
      : await deps.skillPreviewEmbed({
          orgId: t.orgId,
          skillId: t.skillFile.skillId,
          version: t.skillFile.version,
          path: t.skillFile.path,
          plugin: t.plugin,
          contribution: t.id,
        });
  if (file === null) throw notFound();
  return { plugin: t.plugin, contribution: t.id, path, skillFile: file };
}

/**
 * A `file.preview` embed for one of the caller's own library files (file library spec §6).
 */
export async function resolveLibraryFileEmbed(
  deps: UiViewsDeps,
  t: Omit<UiOrgTarget, "locale">,
  fileId: string,
): Promise<UiEmbedTarget> {
  const entry = findFilePreviewEmbed(deps, t.plugin, t.id);
  const path = entry?.contribution.path;
  if (entry === undefined || path === undefined) throw notFound();
  if (!canUseSlot(entry.slot, t.role) || !can(t.role, "agents.use")) throw notFound();
  if (!(await deps.enabledPlugins(t.orgId)).has(t.plugin)) throw notFound();
  const allowed =
    deps.previewEmbedAllowed !== undefined &&
    (await deps.previewEmbedAllowed({
      orgId: t.orgId,
      accountId: t.accountId,
      fileId,
      plugin: t.plugin,
      contribution: t.id,
    }));
  if (!allowed) throw notFound();
  return { plugin: t.plugin, contribution: t.id, path, fileId };
}

/**
 * The path of a loaded `file.preview` embed contribution (a share page's embed previewer, file
 * sharing spec §7), else 404 `ui.not_found`.
 */
export function findShareEmbedPath(
  deps: UiViewsDeps,
  plugin: string,
  contribution: string,
): string {
  const path = findFilePreviewEmbed(deps, plugin, contribution)?.contribution.path;
  if (path === undefined) throw notFound();
  return path;
}

/** Validates an embed request and returns the target used to sign its embed token. */
export async function resolveEmbedTarget(
  deps: UiViewsDeps,
  t: UiEmbedRequest,
  handlers: {
    resolve: (
      target: UiTarget,
      need: UiResolveNeed,
    ) => Promise<{ entry: LoadedUiContribution; args: ResolvedArgs }>;
    skillFileEmbed: (
      target: Omit<UiOrgTarget, "locale"> & {
        skillFile: { skillId: string; version?: number; path: string };
      },
      fileId: string | undefined,
    ) => Promise<UiEmbedTarget>;
    libraryFileEmbed: (
      target: Omit<UiOrgTarget, "locale">,
      fileId: string,
    ) => Promise<UiEmbedTarget>;
  },
): Promise<UiEmbedTarget> {
  let fileId: string | undefined;
  let target: UiTarget;
  if (t.scope === "platform") target = { ...t, locale: "en" };
  else {
    const { fileId: f, skillFile, ...org } = t;
    if (skillFile !== undefined) return handlers.skillFileEmbed({ ...org, skillFile }, f);
    if (f !== undefined && org.conversationId === undefined) {
      if (org.agentId !== undefined) {
        throw new ApiError("validation_failed", "fileId is not allowed with agentId");
      }
      return handlers.libraryFileEmbed(org, f);
    }
    fileId = f;
    target = { ...org, locale: "en" };
  }
  const { entry, args } = await handlers.resolve(target, "embed");
  const path = entry.contribution.path;
  if (path === undefined) throw notFound();
  const preview = entry.slot.id === "file.preview";
  if (preview !== (fileId !== undefined)) {
    throw new ApiError(
      "validation_failed",
      preview
        ? "fileId is required for a file-preview embed"
        : "fileId is only allowed for a file-preview embed",
    );
  }
  if (fileId !== undefined) {
    // a file-preview embed is an org's (a platform target never carries a fileId)
    if (args.orgId === undefined) throw notFound();
    const allowed =
      deps.previewEmbedAllowed !== undefined &&
      (await deps.previewEmbedAllowed({
        orgId: args.orgId,
        accountId: t.accountId,
        conversationId: args.conversationId as string,
        fileId,
        plugin: t.plugin,
        contribution: t.id,
      }));
    if (!allowed) throw notFound();
  }
  return {
    plugin: t.plugin,
    contribution: t.id,
    path,
    ...(args.conversationId !== undefined && { conversationId: args.conversationId }),
    ...(args.agentId !== undefined && { agentId: args.agentId }),
    ...(fileId !== undefined && { fileId }),
  };
}
