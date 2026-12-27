import {
  AGENTS_KEY,
  type AgentsCtx,
  CONVERSATION_TARGET_EXTENSION_POINT,
  CONVERSATIONS_KEY,
  type ConversationsCtx,
  CtxReadError,
  type ExtensionContext,
  type ExtensionManifest,
  type ExtensionModels,
  type ExtensionStorage,
  type ObjectStore,
  PEOPLE_FIELD_KEY_PREFIX,
  type PeopleCtx,
  permissionKeys,
} from "@capybara-hq/plugin-sdk";
import { checkExternalText } from "../../conversations/external/external-calls.js";
import type { ExternalConversationsBackend } from "../../conversations/external/external-conversations.service.js";
import { mirrorScope } from "../../conversations/external/mirror-scope.js";
import { OrderedDrafts } from "../../conversations/external/ordered-drafts.js";
import { ApiError } from "../../errors.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import { PrefixedStorage } from "../../storage/storage.service.js";
import { createPeopleContext } from "../people.js";
import { createScopedSecrets, createSecrets, type ScopedSecrets } from "../secrets.js";
import type { ExtensionAuthority } from "./authority.js";
import type { ExtensionIdentity, KernelDeps, PluginReadsBackend } from "./types.js";

export function createSecretsApis(
  deps: KernelDeps,
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
): {
  scopedSecrets: ScopedSecrets | undefined;
  secretsApi: ExtensionContext["secrets"] | undefined;
} {
  const hasScopedSecrets =
    (perms.secretReferences?.length ?? 0) > 0 ||
    (perms.secretsRawRead?.length ?? 0) > 0 ||
    (perms.credentialPlacements?.length ?? 0) > 0;
  const store =
    perms.secrets || hasScopedSecrets ? createSecrets(deps.db, deps.keyring, name) : undefined;
  const scopedSecrets =
    store !== undefined
      ? createScopedSecrets({
          namespace: name,
          store,
          keys: new Set(permissionKeys({ permissions: perms })),
          async authorize(key) {
            if (!authority.lease) authority.refuse(key);
            await authority.revoked(key);
            return authority.leaseSignal(key);
          },
          generation: () => authority.lease?.current()?.generation,
          refuse: authority.deny,
        })
      : undefined;
  const secretsApi: ExtensionContext["secrets"] | undefined = scopedSecrets && {
    get: scopedSecrets.readRaw,
    set: scopedSecrets.write,
    reference: async () => authority.deny("secrets.reference requires an isolated org invocation"),
  };
  return { scopedSecrets, secretsApi };
}

/**
 * Builds `ctx.storage` via the loaded `object-store@1` provider (resolved per call; dependency
 * ordering guarantees the provider sets up before this plugin), with keys prefixed by
 * `plugins/<name>/<orgId>/`. Without a provider every method rejects with `storage.unavailable`
 * (the host never loads such a plugin; unit tests constructing ctx alone reach this path).
 */
export function createStorageApi(
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  objectStore: () => ObjectStore | undefined,
  authority: ExtensionAuthority,
): ExtensionStorage | undefined {
  if (!perms.storage) return undefined;
  return authority.leased(
    new PrefixedStorage({
      provider: objectStore,
      plugins: async () => [name],
    }).forPlugin(name),
    "permissions.storage",
  );
}

/**
 * Builds `ctx.models`: only with `permissions.models`; each broker accepts only the purposes
 * declared there with its kind (embedding: spec B §5.4; image_generation: image generation
 * spec §5.5), aborted by this instance's signal.
 */
export function createModelsApi(
  deps: KernelDeps,
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
): ExtensionModels | undefined {
  // a frozen copy: the approved manifest, not an object the extension could change later
  const declaredModels = Object.freeze(
    structuredClone(perms.models ?? []).map((m) => Object.freeze(m)),
  );
  if (declaredModels.length === 0) return undefined;
  /** The permission key of a declared model purpose (undefined: not declared, the broker refuses). */
  const modelKey = (req: unknown): string | undefined => {
    const purpose = (req as { purpose?: unknown } | null)?.purpose;
    const declared = declaredModels.find((d) => d.purpose === purpose);
    return declared ? `permissions.models:${declared.purpose} (${declared.kind})` : undefined;
  };
  return {
    embed: async (req) => {
      if (!deps.models) throw new Error(`plugin ${name}: ctx.models is not available`);
      const key = modelKey(req);
      if (key !== undefined) await authority.revoked(key);
      const call = authority.leaseLink(key);
      try {
        return await deps.models.embeddings.embed(
          name,
          declaredModels,
          req,
          call?.signal ?? authority.lifecycleSignal,
          deps.hooks,
        );
      } finally {
        call?.dispose();
      }
    },
    generateImage: async (req) => {
      if (!deps.models) throw new Error(`plugin ${name}: ctx.models is not available`);
      const key = modelKey(req);
      if (key !== undefined) await authority.revoked(key);
      const call = authority.leaseLink(key);
      try {
        return await deps.models.images.generateForExtension(
          name,
          declaredModels,
          req,
          call?.signal ?? authority.lifecycleSignal,
          deps.hooks,
        );
      } finally {
        call?.dispose();
      }
    },
    // by the declared purpose's kind; an undeclared purpose has none, so its refusal
    // (model.purpose_unknown) names no kind
    describe: async (req) => {
      const models = deps.models;
      if (!models) throw new Error(`plugin ${name}: ctx.models is not available`);
      const orgId = req?.orgId;
      const purpose = req?.purpose;
      const kind = declaredModels.find((d) => d.purpose === purpose)?.kind;
      if (kind === undefined && typeof purpose === "string") {
        throw new ApiError(
          "model.purpose_unknown",
          `Extension ${name} declared no model purpose "${purpose}" in permissions.models`,
        );
      }
      if (typeof orgId !== "string" || orgId === "" || typeof purpose !== "string") {
        throw new ApiError("validation_failed", "describe needs orgId and purpose strings");
      }
      const key = modelKey(req);
      if (key !== undefined) await authority.revoked(key);
      const target = { orgId, purpose };
      return withOrgScope(orgId, () =>
        kind === "image_generation"
          ? models.images.describeForExtension(name, declaredModels, target)
          : models.embeddings.describe(name, declaredModels, target),
      );
    },
  };
}

export interface PluginReadsApis {
  agentsApi: AgentsCtx | undefined;
  conversationsApi: ConversationsCtx | undefined;
  peopleApi: PeopleCtx | undefined;
  closeDrafts: () => void;
}

/**
 * Builds `ctx.agents`, `ctx.conversations` (including external `conversation-target@1` methods),
 * and `ctx.people`.
 */
export function createPluginReadsApis(
  deps: KernelDeps,
  name: string,
  manifest: ExtensionManifest,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  identity: ExtensionIdentity,
  authority: ExtensionAuthority,
): PluginReadsApis {
  const readsBackend = (): PluginReadsBackend => {
    const b = deps.pluginReads?.();
    if (!b) {
      throw new Error("Agent, conversation and people reads are not available in this process.");
    }
    return b;
  };
  const readArgs = (args: unknown): Record<string, unknown> & { orgId: string } => {
    const a = args as Record<string, unknown> | null;
    if (typeof a !== "object" || a === null || typeof a.orgId !== "string" || a.orgId === "") {
      throw new CtxReadError("invalid_args", "orgId is required");
    }
    return a as Record<string, unknown> & { orgId: string };
  };
  const agentsApi: AgentsCtx | undefined = perms.agents
    ? {
        usableBy: async (args) => {
          await authority.revoked(AGENTS_KEY);
          const a = readArgs(args);
          if (typeof a.accountId !== "string" || a.accountId === "") {
            throw new CtxReadError("invalid_args", "accountId is required");
          }
          const accountId = a.accountId;
          return withOrgScope(a.orgId, () => readsBackend().usableBy(name, a.orgId, accountId));
        },
      }
    : undefined;

  // bySubject needs `permissions.conversations`; the external-conversation methods belong to a
  // `conversation-target@1` provider, on its own conversations only (the backend checks that and
  // that it serves the org); every call runs in the named org's scope
  const providesTarget = manifest.provides.includes(CONVERSATION_TARGET_EXTENSION_POINT);
  const externalBackend = (): ExternalConversationsBackend => {
    if (!providesTarget) authority.deny(`provides ${CONVERSATION_TARGET_EXTENSION_POINT}`);
    const b = deps.externalConversations?.();
    if (!b) throw new Error("External conversations are not available in this process.");
    return b;
  };
  const drafts = providesTarget ? new OrderedDrafts(deps.redis) : undefined;
  const targetKey = `provides:${CONVERSATION_TARGET_EXTENSION_POINT}`;
  const targetAuthority = (orgId: string, conversationId: string) => {
    const scope = mirrorScope(name, orgId, conversationId);
    if (identity.inProcess === false && !scope) {
      throw new CtxReadError("invalid_args", "A scoped external conversation is required");
    }
    const signal = authority.leaseSignal(targetKey);
    const needsLease = identity.sha256 !== null || identity.revision !== undefined;
    const fence = () => {
      if (needsLease && !authority.lease?.confirmedAllows(targetKey)) authority.refuse(targetKey);
      if (signal.aborted) authority.refuse(targetKey);
      scope?.signal.throwIfAborted();
      scope?.check();
    };
    const confirm = async () => {
      if (needsLease && !(await authority.lease?.confirm(targetKey))) authority.refuse(targetKey);
      fence();
    };
    return { signal, scope, confirm, fence };
  };
  const conversationsApi: ConversationsCtx | undefined =
    perms.conversations || providesTarget
      ? {
          bySubject: async (args) => {
            if (!perms.conversations) authority.deny("permissions.conversations");
            await authority.revoked(CONVERSATIONS_KEY);
            const a = readArgs(args);
            const s = a.subject as { kind?: unknown; id?: unknown } | null;
            if (
              typeof s !== "object" ||
              s === null ||
              typeof s.kind !== "string" ||
              s.kind === "" ||
              typeof s.id !== "string" ||
              s.id === ""
            ) {
              throw new CtxReadError("invalid_args", "subject needs a kind and an id");
            }
            const subject = { kind: s.kind, id: s.id };
            return withOrgScope(a.orgId, () => readsBackend().bySubject(name, a.orgId, subject));
          },
          appendExternal: async (args) => {
            const b = externalBackend();
            const a = readArgs(args);
            const auth = targetAuthority(a.orgId, a.conversationId as string);
            await auth.confirm();
            return withOrgScope(a.orgId, () =>
              b.appendExternal(
                name,
                {
                  orgId: a.orgId,
                  conversationId: a.conversationId as string,
                  events: a.events,
                },
                auth.fence,
              ),
            );
          },
          setExternalState: async (args) => {
            const b = externalBackend();
            const a = readArgs(args);
            const auth = targetAuthority(a.orgId, a.conversationId as string);
            await auth.confirm();
            return withOrgScope(a.orgId, () =>
              b.setExternalState(
                name,
                {
                  orgId: a.orgId,
                  conversationId: a.conversationId as string,
                  state: a.state,
                },
                auth.fence,
              ),
            );
          },
          streamExternalText: async (args) => {
            const b = externalBackend();
            const a = checkExternalText(args);
            if (!drafts) throw new Error("Draft publisher unavailable");
            const auth = targetAuthority(a.orgId, a.conversationId);
            if (auth.signal.aborted) authority.refuse(targetKey);
            const link = linkSignals([auth.signal, auth.scope?.signal]);
            try {
              await drafts.publish(
                a,
                link.signal,
                async () => {
                  await auth.confirm();
                  await withOrgScope(a.orgId, () => b.authorizeDraft(name, a));
                },
                auth.fence,
              );
            } catch (error) {
              if (auth.signal.aborted) authority.refuse(targetKey);
              throw error;
            } finally {
              link.dispose();
            }
          },
        }
      : undefined;

  const peopleApi: PeopleCtx | undefined = perms.people
    ? createPeopleContext(name, perms.people.fields ?? [], readsBackend, {
        require: async (key) => {
          await authority.revoked(key);
          if (key.startsWith(PEOPLE_FIELD_KEY_PREFIX) && !authority.lease?.confirmedAllows(key)) {
            authority.refuse(key);
          }
        },
        allows: async (key) =>
          authority.lease !== undefined &&
          (await authority.lease.check(key)) &&
          authority.lease.confirmedAllows(key),
        deny: (key) => authority.refuse(key, key, "undeclared"),
      })
    : undefined;

  return {
    agentsApi,
    conversationsApi,
    peopleApi,
    closeDrafts: () => drafts?.close(),
  };
}
