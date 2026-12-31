"use client";

import {
  Badge,
  Disclosure,
  FormSection,
  ItemList,
  KeyValue,
  LinkButton,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { AdminExtension } from "../../lib/admin-extensions";
import {
  hasUnsupportedHost,
  isPendingRevision,
  type PermissionInventoryEntry,
  pendingCandidate,
  reviewCandidate,
} from "../../lib/admin-permission-inventory";
import {
  type CatalogItemVersion,
  declaredPermissions,
  type FullAccessDisclosure,
} from "../../lib/catalog";
import type { PermissionGroup } from "../../lib/extensions";
import { extensionPermissionConfirmHref } from "../../lib/permission-review";
import { permissionInventoryQuery } from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";

/**
 * The plugin package's permissions (plugin package and extension spec §1, §4): what a package
 * revision declares and where it runs belong to the package, so its page shows them, never the
 * extension page. Three `FormSection`s, each left out when it has nothing to show:
 *
 * - **Where it runs**: the server (an isolated process or the kernel process with full access, or
 *   why it cannot run), the members' browsers when it ships client code, devices when it asks for
 *   host services.
 * - **Declared permissions** of the version shown, grouped as the confirm page groups them: the
 *   groups that need reading (sensitive) open, the others folded with their count.
 * - **Approval per version** (the platform only): each revision's grant state from the permission
 *   inventory; a revision waiting for consent links to the one confirm page, which is the only
 *   place that gives it.
 *
 * The org reads the same declared permissions (from its extension's permission view) and the
 * approval the platform gave (`audience: "org"`), never a confirm action.
 */

/** One declared permission group (a category of the kernel's permission view). */
export interface DeclaredGroup {
  category: string;
  items: string[];
  sensitive: boolean;
}

/** How a realm runs the package's code. */
export type RealmMode = "isolated" | "full-access" | "unavailable" | "pending" | "declared";

/** One place the package's code runs. */
export interface RealmLine {
  realm: "server" | "browser" | "device";
  mode: RealmMode;
}

/** The grant state of one package revision (spec §4). */
export interface RevisionGrant {
  version: string;
  state: "pending" | "approved" | "partiallyRevoked";
  /** The platform runs this revision now. */
  running: boolean;
  /** Where its consent is given (a revision waiting for it). */
  confirmHref?: string;
}

/** The declared permissions of a catalog version's extension; null without an extension. */
export function declaredOfRelease(release: CatalogItemVersion | undefined): DeclaredGroup[] | null {
  const ext = release?.manifest.extension;
  if (ext === undefined) return null;
  return declaredPermissions(ext.manifest, ext.client);
}

/** The declared permissions of an extension's permission view (the org's projection). */
export const declaredOfView = (groups: readonly PermissionGroup[]): DeclaredGroup[] =>
  groups.map((g) => ({ category: g.category, items: g.items, sensitive: g.sensitive }));

/** Code in the members' browsers or on devices: from the declared groups. */
function declaredRealms(declared: readonly DeclaredGroup[]): RealmLine[] {
  const has = (c: string) => declared.some((g) => g.category === c);
  return [
    ...(has("client") || has("components")
      ? [{ realm: "browser" as const, mode: "declared" as const }]
      : []),
    ...(has("deviceAccess") ? [{ realm: "device" as const, mode: "declared" as const }] : []),
  ];
}

function serverRealmMode(entry: PermissionInventoryEntry | undefined): RealmMode | null {
  const placements = new Set(entry?.placements.map((e) => e.placement) ?? []);
  if (placements.has("unavailable")) return "unavailable";
  if (placements.has("pending_review")) return "pending";
  if (placements.has("in_process")) return "full-access";
  if (placements.has("isolated")) return "isolated";
  if ((entry?.decision.uncoveredForcing?.server ?? []).length > 0) return "full-access";
  return null;
}

/**
 * Where the platform's revision runs, from its inventory entry: the server's placement across the
 * replicas (full access wins over isolated, a waiting or unavailable host is said as such), then
 * the browser and device realms the declared groups name (full access when the revision still
 * needs it confirmed there).
 */
export function realmsOfEntry(
  entry: PermissionInventoryEntry | undefined,
  declared: readonly DeclaredGroup[],
): RealmLine[] {
  const server = serverRealmMode(entry);
  return [
    ...(server === null ? [] : [{ realm: "server" as const, mode: server }]),
    ...declaredRealms(declared).map((r) =>
      (entry?.decision.uncoveredForcing?.[r.realm] ?? []).length > 0
        ? { ...r, mode: "full-access" as const }
        : r,
    ),
  ];
}

/**
 * Where the org's approved revision runs: the realms the platform approved with full access (the
 * org's full-access disclosure), the server isolated otherwise.
 */
export function realmsOfDisclosure(
  disclosure: FullAccessDisclosure | null | undefined,
  declared: readonly DeclaredGroup[],
): RealmLine[] {
  const full = new Set(disclosure?.realms ?? []);
  return [
    { realm: "server", mode: full.has("server") ? "full-access" : "isolated" },
    ...declaredRealms(declared).map((r) =>
      full.has(r.realm) ? { ...r, mode: "full-access" as const } : r,
    ),
  ];
}

/**
 * Each revision's grant state from the inventory entry: the approved revision the platform keeps
 * running while another waits, the installed revision (approved, partially revoked or waiting),
 * then a candidate waiting for review. A waiting revision links to its confirm page unless a
 * replica's host cannot run it at all (then consent would change nothing).
 */
export function revisionGrants(entry: PermissionInventoryEntry | undefined): RevisionGrant[] {
  if (entry === undefined) return [];
  // a host that cannot isolate it: no consent can let it run there, so no confirm link
  const confirm =
    hasUnsupportedHost(entry) && !reviewCandidate(entry)
      ? {}
      : { confirmHref: extensionPermissionConfirmHref(entry.plugin) };
  const out: RevisionGrant[] = [];
  const pending = isPendingRevision(entry);
  if (entry.approved !== null)
    out.push({ version: entry.approved.version, state: "approved", running: true });
  const candidate = pendingCandidate(entry);
  const installedWaits = pending && (!entry.decision.wouldServe || candidate === null);
  let installedState: RevisionGrant["state"] = "approved";
  if (installedWaits) installedState = "pending";
  else if (entry.status === "partially_revoked") installedState = "partiallyRevoked";
  out.push({
    version: entry.revision.version,
    state: installedState,
    running: entry.approved === null && !installedWaits,
    ...(installedWaits && !reviewCandidate(entry) && confirm),
  });
  if (candidate)
    out.push({
      version: candidate.version,
      state: "pending",
      running: false,
      ...(reviewCandidate(entry) && confirm),
    });
  return out;
}

function toolPolicyStatus(params: {
  audience: "platform" | "org";
  category: string;
  item: string;
  policy: "allow" | "ask" | undefined;
  silentGrants: ReadonlySet<string> | undefined;
  t: ReturnType<typeof useTranslations<"packagePermissions">>;
}): string | null {
  const { audience, category, item, policy, silentGrants, t } = params;
  if (audience === "platform" && category === "silentTools") {
    if (policy === "allow") return t("toolSilent");
    if (policy === undefined && silentGrants?.has(item)) return t("silentGrantOnly");
    return t("toolAsksEachTime");
  }
  if (audience === "org" && category === "tools" && policy !== undefined) {
    return t(policy === "allow" ? "toolSilent" : "toolAsks");
  }
  return null;
}

function realmToneProps(mode: RealmMode): { tone?: "warn" | "fail" } {
  if (mode === "full-access" || mode === "pending") return { tone: "warn" };
  if (mode === "unavailable") return { tone: "fail" };
  return {};
}

export function PackagePermissions({
  audience,
  version,
  declared,
  realms,
  revisions = [],
  approvedVersion,
  toolDefaults,
  silentGrants,
}: {
  audience: "platform" | "org";
  /** The version whose declarations are shown. */
  version: string;
  /** Its extension's declared permissions; null: the package ships no extension. */
  declared: DeclaredGroup[] | null;
  realms: RealmLine[];
  /** The platform: each revision's grant state. */
  revisions?: RevisionGrant[];
  /** The org: the revision the platform approved, when it says so. */
  approvedVersion?: string;
  toolDefaults?: ReadonlyMap<string, "allow" | "ask"> | undefined;
  silentGrants?: ReadonlySet<string> | undefined;
}) {
  const t = useTranslations("packagePermissions");
  const te = useTranslations("extensions");
  const label = (category: string) =>
    te.has(`category.${category}`) ? te(`category.${category}`) : category;
  if (declared === null) {
    return (
      <FormSection id="package-permissions" title={t("declared.title")}>
        <Text tone="muted">{t("declared.noExtension")}</Text>
      </FormSection>
    );
  }
  const row = (g: DeclaredGroup) => ({
    k: g.category === "silentTools" ? t("silentToolGroup") : label(g.category),
    v: (
      <Stack gap={4}>
        {g.sensitive && <Badge tone="warn">{te("sensitive")}</Badge>}
        {g.items.map((x) => {
          const status = toolPolicyStatus({
            audience,
            category: g.category,
            item: x,
            policy: toolDefaults?.get(x),
            silentGrants,
            t,
          });
          if (status === null) {
            return (
              <Text key={x} variant="small" tone="muted">
                {x}
              </Text>
            );
          }
          return (
            <Stack key={x} direction="row" gap={8} wrap>
              <Text variant="small" tone="muted">
                {x}
              </Text>
              <Text variant="small" tone="muted">
                {status}
              </Text>
            </Stack>
          );
        })}
      </Stack>
    ),
  });
  const attention = declared.filter((g) => g.sensitive);
  const quiet = declared.filter((g) => !g.sensitive);
  const quietCount = quiet.reduce((n, g) => n + g.items.length, 0);
  return (
    <>
      {realms.length > 0 && (
        <FormSection
          id="package-realms"
          title={t("realms.title")}
          description={t("realms.description", { version: versionLabel(version) })}
        >
          <KeyValue
            keyWidth="12ch"
            wrap
            rows={realms.map((r) => ({
              k: t(`realms.realm.${r.realm}`),
              v: <Text {...realmToneProps(r.mode)}>{t(`realms.mode.${r.mode}`)}</Text>,
            }))}
          />
        </FormSection>
      )}
      <FormSection
        id="package-permissions"
        title={t("declared.title")}
        {...(realms.length === 0 && {
          description: t("declared.description", { version: versionLabel(version) }),
        })}
      >
        {declared.length === 0 ? (
          <Text tone="muted">{t("declared.none")}</Text>
        ) : (
          <Stack gap={12}>
            {audience === "platform" &&
              attention.some(({ category }) => category === "silentTools") && (
                <Text variant="prose" tone="muted">
                  {t("toolDefaultScope")}
                </Text>
              )}
            {attention.length > 0 && <KeyValue keyWidth="12ch" wrap rows={attention.map(row)} />}
            {quiet.length > 0 && (
              <Disclosure summary={t("declared.quiet", { n: quietCount })}>
                <KeyValue keyWidth="12ch" wrap rows={quiet.map(row)} />
              </Disclosure>
            )}
          </Stack>
        )}
      </FormSection>
      {audience === "platform" && revisions.length > 0 && (
        <FormSection
          id="package-grants"
          title={t("grants.title")}
          description={t("grants.description")}
          flush
        >
          <ItemList
            label={t("grants.title")}
            inset="flush"
            rows={revisions.map((r) => ({
              id: r.version,
              title: versionLabel(r.version),
              status: {
                label: t(`grants.state.${r.state}`),
                tone: r.state === "approved" ? "default" : "warn",
              },
              ...(r.running && { meta: t("grants.running") }),
              ...(r.confirmHref !== undefined && {
                actions: (
                  <LinkButton density="dense" href={r.confirmHref}>
                    {t("grants.confirm")}
                  </LinkButton>
                ),
              }),
            }))}
          />
        </FormSection>
      )}
      {audience === "org" && approvedVersion !== undefined && (
        <FormSection id="package-grants" title={t("grants.title")}>
          <Text>{t("grants.orgApproved", { version: versionLabel(approvedVersion) })}</Text>
        </FormSection>
      )}
    </>
  );
}

/**
 * The platform package's permissions for the version the platform runs: its declarations from
 * the catalog, its placement and every revision's grant from the permission inventory (a section
 * read: until it answers, or when it fails, the declarations alone); without a version the
 * platform runs, a line that says so.
 */
export function PlatformPackagePermissions({
  release,
  extension,
}: {
  release: CatalogItemVersion | undefined;
  extension?: AdminExtension | undefined;
}) {
  const t = useTranslations("packagePermissions");
  const iq = permissionInventoryQuery();
  const inventory = useQuery({ ...iq, retry: false, retryOnMount: retryOnMountOf(iq.queryKey) });
  if (release === undefined) {
    return (
      <FormSection id="package-permissions" title={t("declared.title")}>
        <Text tone="muted">{t("declared.noVersion")}</Text>
      </FormSection>
    );
  }
  const declared = declaredOfRelease(release);
  const name = release.manifest.extension?.manifest.name;
  const entry =
    name === undefined ? undefined : inventory.data?.entries.find((e) => e.plugin === name);
  const installed =
    release.extensionSha256 !== null && extension?.sha256 === release.extensionSha256
      ? extension
      : undefined;
  const grants = installed?.permissions.find(({ category }) => category === "silentTools")?.entries;
  return (
    <PackagePermissions
      toolDefaults={new Map(Object.entries(installed?.toolDefaults ?? {}))}
      silentGrants={new Set(grants?.filter(({ granted }) => granted).map(({ value }) => value))}
      audience="platform"
      version={release.version}
      declared={declared}
      realms={declared === null ? [] : realmsOfEntry(entry, declared)}
      revisions={revisionGrants(entry)}
    />
  );
}
