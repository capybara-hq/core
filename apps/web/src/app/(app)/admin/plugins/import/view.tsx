"use client";

import {
  AttachmentChip,
  Button,
  Callout,
  Card,
  Checkbox,
  ContentSection,
  Field,
  FilePicker,
  Input,
  RadioGroup,
  Stack,
  Text,
  useToast,
  versionLabel,
  WizardPage,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useCatalogErrorLines } from "../../../../../components/CatalogParts";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { useCapabilityLabel } from "../../../../../components/ExtensionTabs";
import { FormError } from "../../../../../components/form-error";
import { NoAccess } from "../../../../../components/NoAccess";
import { UpdateImpact, useLeftDisabledLine } from "../../../../../components/PlatformUpdateDialog";
import { PluginReviewBody } from "../../../../../components/PluginReviewBody";
import { ScopeFields } from "../../../../../components/PluginScopeDialog";
import { fromReview } from "../../../../../components/plugin-contents/from-review";
import { PluginContents } from "../../../../../components/plugin-contents/PluginContents";
import { withUpdateMarks } from "../../../../../components/plugin-contents/update-marks";
import {
  PermissionReview,
  useAcknowledgeLabel,
} from "../../../../../components/plugins/review/PermissionReview";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { useAdminThemeName } from "../../../../../components/ThemeImpact";
import { Link, useRouter } from "../../../../../i18n/navigation";
import { ApiClientError, type ApiErrorDetail, issueLines } from "../../../../../lib/api";
import {
  confirmImportUpdate,
  confirmPluginImport,
  displayNameOf,
  importPageHref,
  ownerOrgOf,
  type PermissionsMismatch,
  type PlatformUpdatePreview,
  type PluginConfirmResult,
  type PluginPrepared,
  type PluginReview,
  type PluginScope,
  pluginReviewSensitive,
  preparePluginGit,
  preparePluginNpm,
  uploadPluginPackage,
} from "../../../../../lib/catalog";
import { capabilityOfPoint } from "../../../../../lib/extension-capabilities";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import {
  type FullAccessAcknowledgement,
  fullAccessAcknowledgement,
} from "../../../../../lib/permission-review";
import { adminDeploymentExtensionHref } from "../../../../../lib/plugin-surface";
import {
  adminOrgsQuery,
  catalogItemsQuery,
  deploymentRequestsQuery,
  extensionChangeKeys,
  stagedImportQuery,
  stagedUpdatePreviewQuery,
} from "../../../../../lib/query/admin";
import { pluginScopeChangeKeys } from "../../../../../lib/query/catalog";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { useAdmin } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";

type Step = 0 | 1;
type Problem = { message: string; extra: string[] };
/**
 * The staged import named by `?staging=<id>`: none (null), the loaded review, or why it could not
 * be loaded (`problem`, the kernel's error as sent).
 */
export type StagedImport = PluginPrepared | null | { problem: StagedFailure };
export interface StagedFailure {
  status: number;
  code: string;
  message: string;
  details: ApiErrorDetail[];
  rawDetails: unknown[];
}
/** What the page shows for the staged import: the review, or the problem as drawn. */
type Staged = PluginPrepared | null | { problem: Problem };

/**
 * `/admin/plugins/import` (安装插件 / 更新插件: "Upload plugin package", and the review of a
 * marketplace entry or an approved `import` request): bring a plugin in (super admins,
 * WizardPage), reviewed as a whole in one pass. A plugin the platform already has (a live platform
 * item of the review's name in the catalog) is **updated** instead (maintainer decision
 * 2026-11-13, one wizard; plugin contents spec: one review page): its review step shows the
 * package's contents with the update preview's change marks on the rows
 * (`GET imports/:stagingId/update-preview`), then what the update does beyond them (the
 * extension's move, the orgs and connectors affected, the templates needing config), and its one
 * confirm imports the version and updates the platform together (`POST imports/:stagingId/update`
 * with `reviewHash` and `diffHash`). Nothing is written before that confirm, so cancelling at
 * any step changes nothing; an update failing after the import says plainly that the version was
 * imported and the platform stayed on its version (409 `plugin.imported_not_updated`), and the
 * plugin's page offers the update again. The steps of a new plugin:
 * 1. choose the plugin package: upload a tgz, give an npm package name, or read it straight from git
 *    (a one-off import: an https git URL or `owner/repo`, an optional branch / tag / commit and
 *    directory; no marketplace is added) (prepare stages it for 24 hours) and the address becomes
 *    `?staging=<id>`. A marketplace entry is prepared on the Marketplace tab (or by approving an
 *    org's `import` request), which opens this page with `?staging=<id>`; the page loads that
 *    staged review (and a marketplace import's permission mismatch) from the kernel
 *    (`GET admin/catalog/imports/:stagingId`) and skips this step. An expired or confirmed one
 *    says so and offers a new import;
 * 2. review: the extension (its action on the deployment and its permissions, sensitive items
 *    highlighted), the skills, the connector templates (endpoint and auth) and the dependencies
 *    (with the catalog version each resolves to); a warning when the marketplace's permission
 *    summary differs from the package; where it comes from (the git host, repo and commit, pinned
 *    or following a branch) and the npm provenance ("built from <repo>@<sha> by <workflow>", or
 *    why it was not checked, with a warning when a git marketplace's repository differs from the
 *    attested one); a build version (`1.0.0+git.<sha12>`) says the release has other content;
 *    A Claude Code plugin also shows its translation report (five groups with reasons), its
 *    `repository` (display only, from the plugin, not verified); every plugin shows the root
 *    LICENSE text (collapsed) and each skill's SKILL.md (collapsed);
 *    under the review, the confirm (an installed plugin: the update's impact instead, no scope):
 *    the scope (spec §5; default "Organizations choose", or "Selected organizations" = the
 *    requesting org for a staging prepared by approving an org's `import` request); confirming
 *    installs and enables the extension (an import below the deployed version only joins the
 *    catalog, said as a notice); with sensitive items (an update: only sensitive items or
 *    migration warnings it adds), the acknowledgement must be checked too.
 * The staged import comes from the query cache (the layout prefetched it on a first load); a
 * refusal (4xx: expired, already confirmed) is the page's own problem with a restart. A prepared
 * import is written into the cache before the address names it; confirming reads the catalog (and
 * what a deployed extension brings) again.
 */
export default function PluginImportView({ staging }: { staging: string | null }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  if (staging === null) return <PluginImportWizard initial={null} orgId={gate.me.currentOrgId} />;
  return <StagedImportRead staging={staging} orgId={gate.me.currentOrgId} />;
}

function StagedImportRead({ staging, orgId }: { staging: string; orgId: string | null }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("catalog.admin.review");
  const tw = useTranslations("admin.extensions.wizard");
  const o = stagedImportQuery(staging);
  const q = useQuery({ ...o, retryOnMount: retryOnMountOf(o.queryKey) });
  const e = q.error;
  // A refusal (expired, confirmed, not found) is the page's own problem, even over a cached review.
  if (e && e.status >= 400 && e.status < 500) {
    const { status, code, message, details, rawDetails } = e;
    return (
      <PluginImportWizard
        initial={{ problem: { status, code, message, details, rawDetails } }}
        orgId={orgId}
      />
    );
  }
  if (q.data !== undefined) return <PluginImportWizard initial={q.data} orgId={orgId} />;
  if (e) return <ErrorFrame reset={() => void q.refetch()} />;
  // The review step while its staged import loads (the source step is skipped for it).
  return (
    <WizardPage
      header={{
        path: [...scope, pw("plugins", "/admin/plugins"), pw("import")],
        title: t("title"),
      }}
      // Install and update have the same two steps
      steps={[t("steps.source"), t("steps.reviewConfirm")]}
      current={1}
      actionRow={{
        cancel: { label: tw("cancel"), onSelect: () => {} },
        primary: { label: tw("next"), onSelect: () => {}, disabled: true },
      }}
      // The review stack: the plugin line over its facts (package, origin, provenance), then the
      // five component sections (extension, skills, connector templates, agent templates,
      // dependencies).
      loading={{
        content: [
          { kind: "lines", lines: 4 },
          { kind: "list" },
          { kind: "list" },
          { kind: "list" },
          { kind: "list" },
          { kind: "list" },
        ],
      }}
    />
  );
}

function PluginImportWizard({ initial, orgId }: { initial: StagedImport; orgId: string | null }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("catalog.admin.review");
  const tw = useTranslations("admin.extensions.wizard");
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const catalogLines = useCatalogErrorLines();
  const problem = (e: unknown): Problem => ({
    message: errorMessage(e),
    extra: [...issueLines(e), ...catalogLines(e)],
  });

  // The staged import named in the address was read on the server: the review is shown at once.
  const [staged, setStaged] = useState<Staged>(() =>
    initial !== null && "problem" in initial
      ? {
          problem: problem(
            new ApiClientError(
              initial.problem.status,
              initial.problem.code,
              initial.problem.message,
              initial.problem.details,
              initial.problem.rawDetails,
            ),
          ),
        }
      : initial,
  );
  const loaded = initial !== null && !("problem" in initial) ? initial : null;
  const [step, setStep] = useState<Step>(loaded === null ? 0 : 1);
  const [source, setSource] = useState<"file" | "npm" | "git">("file");
  const [file, setFile] = useState<File | null>(null);
  const [pkg, setPkg] = useState("");
  const [version, setVersion] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [gitPath, setGitPath] = useState("");
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<Problem>();
  const [prepared, setPrepared] = useState<PluginPrepared | null>(loaded);
  const [ack, setAck] = useState(false);
  const [realmChecks, setRealmChecks] = useState<FullAccessAcknowledgement>();
  /** The scope the admin picked; until then the default (see `defaultScope`). */
  const [scopeChoice, setScopeChoice] = useState<{ scope: PluginScope; orgs: string[] }>();
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<Problem>();
  const [result, setResult] = useState<PluginConfirmResult | null>(null);
  /**
   * The confirm consumed the staging (the kernel answers 404 for it from then on): no staged read
   * may run again, or the page flashes the not-found state before the navigation lands.
   */
  const [stagedConsumed, setStagedConsumed] = useState(false);
  /**
   * Install or update, frozen when the confirm is pressed. The confirm's invalidations refetch
   * the catalog, which makes a just-installed plugin look installed: without the freeze the wizard
   * would switch to the update panel while it is still leaving.
   */
  const mode = useRef<boolean | null>(null);
  /** The update preview was read again after a stale confirm (said once above it). */
  const [updateNotice, setUpdateNotice] = useState<string>();
  /** The import was committed but the update failed (409 `plugin.imported_not_updated`). */
  const [importedNotUpdated, setImportedNotUpdated] = useState<{
    version: string;
    from: string | null;
    code: string;
  } | null>(null);
  const tu = useTranslations("catalog.update");
  const tcm = useTranslations("common");
  const locale = useLocale();
  const leftDisabledLine = useLeftDisabledLine();
  const capabilityLabel = useCapabilityLabel();
  const lang = labelLocale(useLocale());
  const qc = useQueryClient();
  // Prepares only stage the import (nothing cached changes until it is confirmed).
  const prepareFile = useAppMutation({ fn: uploadPluginPackage, invalidates: () => [] });
  const prepareNpm = useAppMutation({
    fn: (v: { pkg: string; version: string }) => preparePluginNpm(v.pkg, v.version),
    invalidates: () => [],
  });
  const prepareGit = useAppMutation({
    fn: (v: { url: string; ref: string; path: string }) => preparePluginGit(v.url, v.ref, v.path),
    invalidates: () => [],
  });
  // A confirmed import is a new catalog item or version (and maybe an extension on the
  // deployment), it may answer an org's request (the Pending tab and the nav count); the staged import is
  // gone.
  const confirm = useAppMutation({
    fn: (v: { stagingId: string; body: Parameters<typeof confirmPluginImport>[1] }) =>
      confirmPluginImport(v.stagingId, v.body),
    invalidates: () => [
      ...pluginScopeChangeKeys(orgId),
      keys.deployment().catalogRequests(),
      keys.deployment().marketplaceEntriesAll(),
      ...extensionChangeKeys(orgId),
    ],
    onSuccess: () => setStagedConsumed(true),
  });
  // An installed plugin's import and update: the same caches as a confirmed import, and both
  // staged reads are gone
  const confirmUpdate = useAppMutation({
    fn: (v: { stagingId: string; body: Parameters<typeof confirmImportUpdate>[1] }) =>
      confirmImportUpdate(v.stagingId, v.body),
    invalidates: () => [
      ...pluginScopeChangeKeys(orgId),
      keys.deployment().catalogRequests(),
      keys.deployment().marketplaceEntriesAll(),
      ...extensionChangeKeys(orgId),
    ],
    onSuccess: () => setStagedConsumed(true),
  });
  // The staged reads are dropped when this page unmounts, never while it still observes them:
  // removing them earlier would read them again (404) and flash the not-found state before the
  // navigation lands. `plugin.imported_not_updated` consumes the staging too, though that path
  // stays on this page, so the consumption is state, not the mutation's own success.
  useEffect(() => {
    if (!stagedConsumed || prepared === null) return;
    const stagingId = prepared.stagingId;
    return () => {
      qc.removeQueries({ queryKey: stagedImportQuery(stagingId).queryKey });
      qc.removeQueries({ queryKey: stagedUpdatePreviewQuery(stagingId).queryKey });
    };
  }, [stagedConsumed, prepared, qc]);

  const accept = (p: PluginPrepared) => {
    // A new package decides install or update afresh (the last one's choice does not carry over)
    mode.current = null;
    setPrepared(p);
    setAck(false);
    setRealmChecks(undefined);
    setUpdateNotice(undefined);
    setStep(1);
  };

  /** Starts a new import on this page (the address drops `?staging`). */
  const restart = () => {
    setStaged(null);
    setPrepared(null);
    setResult(null);
    setSubmitError(undefined);
    setFetchError(undefined);
    setStagedConsumed(false);
    setUpdateNotice(undefined);
    mode.current = null;
    setStep(0);
    router.replace("/admin/plugins/import");
  };

  const fetchReview = async () => {
    setFetchError(undefined);
    setFetching(true);
    try {
      let p: PluginPrepared;
      if (source === "file") {
        if (file === null) return;
        p = await prepareFile.mutateAsync(file);
      } else if (source === "npm") {
        p = await prepareNpm.mutateAsync({ pkg: pkg.trim(), version: version.trim() });
      } else {
        p = await prepareGit.mutateAsync({
          url: gitUrl.trim(),
          ref: gitRef.trim(),
          path: gitPath.trim(),
        });
      }
      // The address names the staged import (a reload comes back to the review, read from the
      // cache). Written with history.replaceState like useUrlTab: a router navigation would re-key
      // the page and remount this wizard, losing a step taken before it lands.
      qc.setQueryData(stagedImportQuery(p.stagingId).queryKey, p);
      window.history.replaceState(window.history.state, "", importPageHref(p.stagingId));
      accept(p);
    } catch (e) {
      setFetchError(problem(e));
    } finally {
      setFetching(false);
    }
  };

  const baseReview = prepared?.review ?? null;
  // The catalog decides install or update: a live platform item of the review's name is updated
  // (a section: until it is read the next step waits; a failed read installs, as before)
  const cq = catalogItemsQuery();
  const catalogRead = useQuery({
    ...cq,
    enabled: prepared !== null,
    retryOnMount: retryOnMountOf(cq.queryKey),
  });
  const installedItem =
    baseReview === null
      ? null
      : (catalogRead.data?.items.find(
          (i) => i.name === baseReview.name && ownerOrgOf(i) === null,
        ) ?? null);
  const modePending = baseReview !== null && catalogRead.data === undefined && !catalogRead.isError;
  const updating = installedItem !== null;
  /** What the review step shows: install or update, fixed when its confirm was pressed. */
  const shownUpdating = mode.current ?? updating;
  /** Install or update is known (until the catalog is read the review step shows it loading). */
  const modeKnown = mode.current !== null || !modePending;
  const installedName = installedItem === null ? "" : displayNameOf(installedItem, locale);
  // The update preview of the staged version (the marks and the impact on an update's review)
  const upq = stagedUpdatePreviewQuery(prepared?.stagingId ?? "");
  const updateRead = useQuery({
    ...upq,
    enabled: shownUpdating && step === 1 && prepared !== null && !stagedConsumed,
    retry: false,
    retryOnMount: retryOnMountOf(upq.queryKey),
  });
  const updatePreview = updateRead.data ?? null;
  // The pending requests, once there is a review (a section: none while it loads or failed)
  const rq = deploymentRequestsQuery();
  const requestsRead = useQuery({
    ...rq,
    enabled: prepared !== null,
    retryOnMount: retryOnMountOf(rq.queryKey),
  });
  const requests = requestsRead.data?.requests;
  // Until the requests are read the default is not known: the confirm waits for them (a failed read
  // sends no scope, so the kernel's own default applies)
  const requestsPending = prepared !== null && requests === undefined && !requestsRead.isError;
  const sendScope = scopeChoice !== undefined || requests !== undefined;
  // A staging prepared by approving an org's `import` request offers the plugin to that org by
  // default (the kernel's default too, spec §5.1 rule 3); any other import: "Organizations choose".
  const linked =
    prepared === null
      ? undefined
      : requests?.find((r) => r.kind === "import" && r.stagingId === prepared.stagingId);
  const target =
    scopeChoice ??
    (linked !== undefined
      ? { scope: "named" as const, orgs: [linked.orgId] }
      : { scope: "optional" as const, orgs: [] });
  const scopeInvalid = target.scope === "named" && target.orgs.length === 0;
  const scopeReviewNeeded =
    baseReview?.extension?.revision !== undefined &&
    (linked !== undefined || (!shownUpdating && scopeChoice !== undefined));
  const scopeReviewQuery = stagedImportQuery(
    prepared?.stagingId ?? "",
    linked !== undefined || (!shownUpdating && scopeChoice !== undefined)
      ? { ...target, orgs: [...target.orgs].sort() }
      : undefined,
  );
  const scopedRead = useQuery({
    ...scopeReviewQuery,
    enabled: scopeReviewNeeded && !scopeInvalid && step === 1 && !stagedConsumed,
    retry: false,
  });
  const scopeReviewPending =
    scopeReviewNeeded &&
    (scopedRead.data === undefined || scopedRead.isFetching || scopedRead.isError);
  const review = (scopeReviewNeeded ? scopedRead.data?.review : undefined) ?? baseReview;
  const revision = review?.extension?.revision;
  const acknowledgement = fullAccessAcknowledgement(revision, realmChecks);
  const fullAccessPending =
    scopeReviewPending ||
    revision?.blocked !== undefined ||
    (!!revision?.acknowledge.length && acknowledgement === undefined);
  const permissionReview =
    revision === undefined ? null : (
      <PermissionReview
        review={revision}
        version={review?.version}
        privateEndpoints={review?.extension?.privateEndpoints}
        plugin={review?.extension?.name}
      />
    );
  // The acknowledgement names the review currently displayed for the selected scope.
  const acknowledgeLabel = useAcknowledgeLabel();
  const consent =
    revision !== undefined && !revision.blocked && revision.acknowledge.length > 0
      ? [
          {
            label: acknowledgeLabel(revision.acknowledge),
            checked: acknowledgement !== undefined,
            disabled: submitting,
            onChange: (value: boolean) =>
              setRealmChecks(
                value ? { reviewHash: revision.hash, realms: revision.acknowledge } : undefined,
              ),
          },
        ]
      : undefined;
  const sensitive = review !== null && pluginReviewSensitive(review);
  const updateSensitive = review !== null && updateAddsSensitive(review);
  const deployable = review?.extension !== undefined && review.extension.action !== "keep";
  // Loaded from the address: there is no source step to go back to
  const fromElsewhere = staged !== null;
  const stagedProblem =
    typeof staged === "object" && staged !== null && "problem" in staged ? staged.problem : null;

  const submit = async () => {
    if (prepared === null || review === null || fullAccessPending) return;
    setSubmitting(true);
    setSubmitError(undefined);
    try {
      const r = await confirm.mutateAsync({
        stagingId: prepared.stagingId,
        body: {
          reviewHash: review.reviewHash,
          ...(acknowledgement && { fullAccessAcknowledgement: acknowledgement }),
          ...(sendScope && { scope: target.scope }),
          ...(sendScope && target.scope === "named" && { orgs: target.orgs }),
        },
      });
      toast.success(t("done", { name: r.item.name }));
      // Failed, or left disabled for a single-provider point: stay and say so
      if (r.deploy === null || (r.deploy.result !== "failed" && !r.deploy.singleProvider)) {
        router.push(`/admin/plugins/${r.item.id}`);
      } else setResult(r);
    } catch (e) {
      setSubmitError(problem(e));
    } finally {
      setSubmitting(false);
    }
  };

  /** Confirms an installed plugin's import and update (see the component comment). */
  const submitUpdate = async () => {
    if (
      prepared === null ||
      review === null ||
      updatePreview === null ||
      installedItem === null ||
      requestsPending ||
      fullAccessPending
    )
      return;
    setSubmitting(true);
    setSubmitError(undefined);
    setUpdateNotice(undefined);
    try {
      const r = await confirmUpdate.mutateAsync({
        stagingId: prepared.stagingId,
        body: {
          reviewHash: review.reviewHash,
          diffHash: updatePreview.diffHash,
          ...(acknowledgement && { fullAccessAcknowledgement: acknowledgement }),
        },
      });
      toast.success(tu("done", { name: installedName, version: versionLabel(r.update.version) }));
      if (r.update.extensionLeftDisabled !== undefined) {
        toast.error(leftDisabledLine(r.update.extensionLeftDisabled, installedName));
      }
      router.push(`/admin/plugins/${encodeURIComponent(installedItem.id)}`);
    } catch (e) {
      if (e instanceof ApiClientError && e.code === "plugin.upgrade_stale") {
        await updateRead.refetch();
        setUpdateNotice(tu("stale"));
      } else if (e instanceof ApiClientError && e.code === "plugin.imported_not_updated") {
        // The version is in the catalog now (the staging is consumed): the caches follow
        const d = e.rawDetails[0] as
          | { version?: string; from?: string | null; code?: string }
          | undefined;
        setImportedNotUpdated({
          version: d?.version ?? prepared.review.version,
          from: d?.from ?? updatePreview.from,
          code: d?.code ?? e.code,
        });
        setStagedConsumed(true);
        await Promise.all(
          pluginScopeChangeKeys(orgId).map((queryKey) => qc.invalidateQueries({ queryKey })),
        );
      } else setSubmitError(problem(e));
    } finally {
      setSubmitting(false);
    }
  };

  // Cancelling writes nothing (the staged import expires on its own): an update goes back to the
  // plugin, an install to the plugins
  const cancel = {
    label: tw("cancel"),
    onSelect: () =>
      router.push(
        installedItem === null
          ? "/admin/plugins"
          : `/admin/plugins/${encodeURIComponent(installedItem.id)}`,
      ),
  };
  const back = () => {
    setSubmitError(undefined);
    if (step <= 1) mode.current = null;
    setStep((s) => (s > 0 ? ((s - 1) as Step) : s));
  };
  const actionRow =
    step === 0
      ? {
          cancel,
          primary: {
            label: t("fetch"),
            onSelect: () => void fetchReview(),
            loading: fetching,
            disabled:
              fetching ||
              fromElsewhere ||
              (source === "file"
                ? file === null
                : source === "npm"
                  ? pkg.trim() === ""
                  : gitUrl.trim() === ""),
          },
        }
      : step === 1 && !shownUpdating
        ? {
            ...(consent !== undefined && { consent }),
            cancel,
            ...(!fromElsewhere && {
              secondary: { label: tw("back"), onSelect: back, disabled: submitting },
            }),
            primary: {
              label: t("confirm"),
              onSelect: () => {
                mode.current = false;
                void submit();
              },
              loading: submitting,
              disabled:
                submitting ||
                modePending ||
                result !== null ||
                requestsPending ||
                scopeInvalid ||
                fullAccessPending ||
                (sensitive && !ack),
            },
          }
        : {
            ...(consent !== undefined && importedNotUpdated === null && { consent }),
            cancel,
            ...(!fromElsewhere && {
              secondary: {
                label: tw("back"),
                onSelect: back,
                disabled: submitting || importedNotUpdated !== null,
              },
            }),
            primary: {
              label: tu("confirmTo", { version: versionLabel(review?.version ?? "") }),
              onSelect: () => {
                mode.current = true;
                void submitUpdate();
              },
              loading: submitting,
              disabled:
                submitting ||
                updatePreview === null ||
                requestsPending ||
                importedNotUpdated !== null ||
                fullAccessPending ||
                (updateSensitive && !ack),
            },
          };

  return (
    <WizardPage
      header={{
        path: [...scope, pw("plugins", "/admin/plugins"), pw("import")],
        title: shownUpdating ? tu("pageTitle", { name: installedName }) : t("title"),
      }}
      steps={[t("steps.source"), t("steps.reviewConfirm")]}
      current={step}
      actionRow={actionRow}
    >
      {step === 0 &&
        (stagedProblem !== null ? (
          <Card tone="danger">
            <Stack gap={8}>
              <FormError message={stagedProblem.message} extra={stagedProblem.extra} />
              <Text tone="muted">{t("gone")}</Text>
              <Stack direction="row">
                <Button onClick={restart}>{t("restart")}</Button>
              </Stack>
            </Stack>
          </Card>
        ) : (
          <Stack gap={16}>
            <Card title={t("sourceLabel")}>
              <RadioGroup
                label={t("sourceLabel")}
                variant="card"
                value={source}
                onChange={(v) => {
                  setSource(v as "file" | "npm" | "git");
                  setFetchError(undefined);
                }}
                options={[
                  { value: "file", label: t("sourceFile"), description: t("sourceFileHint") },
                  { value: "npm", label: t("sourceNpm"), description: t("sourceNpmHint") },
                  { value: "git", label: t("sourceGit"), description: t("sourceGitHint") },
                ]}
              />
            </Card>
            {source === "file" ? (
              <FilePicker
                label={tw("choose")}
                dropLabel={tw("drop")}
                accept=".tgz,application/gzip,application/x-gzip"
                disabled={fetching}
                onFiles={(files) => {
                  setFile(files[0] ?? null);
                  setFetchError(undefined);
                }}
              >
                {file !== null && (
                  <AttachmentChip
                    name={file.name}
                    size={file.size}
                    status="ready"
                    onRemove={() => setFile(null)}
                  />
                )}
              </FilePicker>
            ) : source === "git" ? (
              <Stack gap={12}>
                <Field label={t("gitUrl")} help={t("gitUrlHelp")}>
                  <Input
                    value={gitUrl}
                    placeholder="owner/repo"
                    onChange={(e) => setGitUrl(e.target.value)}
                  />
                </Field>
                <Field label={t("gitRef")} help={t("gitRefHelp")} optional>
                  <Input value={gitRef} onChange={(e) => setGitRef(e.target.value)} />
                </Field>
                <Field label={t("gitPath")} help={t("gitPathHelp")} optional>
                  <Input value={gitPath} onChange={(e) => setGitPath(e.target.value)} />
                </Field>
              </Stack>
            ) : (
              <Stack gap={12}>
                <Field label={tw("npmPackage")}>
                  <Input value={pkg} onChange={(e) => setPkg(e.target.value)} />
                </Field>
                <Field label={tw("npmVersion")} help={tw("npmVersionHelp")}>
                  <Input value={version} onChange={(e) => setVersion(e.target.value)} />
                </Field>
              </Stack>
            )}
            {fetchError !== undefined && <ProminentError problem={fetchError} />}
          </Stack>
        ))}
      {step === 1 && review !== null && !modeKnown && (
        <Text variant="prose" tone="muted">
          {tcm("loading")}
        </Text>
      )}
      {step === 1 && review !== null && modeKnown && shownUpdating && (
        <Stack gap={16}>
          {permissionReview}
          <UpdateContents
            review={review}
            installedVersion={installedItem?.latestVersion ?? null}
            preview={updatePreview}
            mismatch={prepared?.permissionsMismatch ?? null}
          />
          <ContentSection title={tu("after")}>
            {updatePreview !== null ? (
              <UpdatePreview preview={updatePreview} />
            ) : updateRead.error ? (
              <ProminentError problem={problem(updateRead.error)} />
            ) : (
              <Text variant="prose" tone="muted">
                {tu("loading")}
              </Text>
            )}
          </ContentSection>
          <Text variant="small" tone="muted">
            {tu("hint", { version: versionLabel(review.version) })}
          </Text>
          {/* A stale confirm read the preview again: said next to the confirm it concerns */}
          {updateNotice !== undefined && <Callout tone="warn">{updateNotice}</Callout>}
          {updateSensitive && importedNotUpdated === null && (
            <Stack gap={8}>
              <Text variant="prose" tone="warn">
                {tu("ackHint")}
              </Text>
              <Checkbox checked={ack} onChange={setAck} label={tu("ack")} />
            </Stack>
          )}
          {importedNotUpdated !== null && (
            <Callout tone="warn">
              <Stack gap={4}>
                <Text>
                  {tu("importedNotUpdated", {
                    version: versionLabel(importedNotUpdated.version),
                    from:
                      importedNotUpdated.from === null
                        ? "—"
                        : versionLabel(importedNotUpdated.from),
                    code: importedNotUpdated.code,
                  })}
                </Text>
                {installedItem !== null && (
                  <Text>
                    <Link href={`/admin/plugins/${encodeURIComponent(installedItem.id)}`}>
                      {t("openItem")}
                    </Link>
                  </Text>
                )}
              </Stack>
            </Callout>
          )}
          {submitError !== undefined && <ProminentError problem={submitError} />}
        </Stack>
      )}
      {step === 1 && review !== null && modeKnown && !shownUpdating && (
        <Stack gap={16}>
          <PluginReviewBody
            review={review}
            mismatch={prepared?.permissionsMismatch ?? null}
            installedVersion={installedItem?.latestVersion ?? null}
          />
          {permissionReview}
          {/* An install ends here: the scope, the sensitive ack and the result sit under the
              review */}
          {!modePending && (
            <Stack gap={16}>
              {review.extension === undefined ? (
                <Text tone="muted">{t("noExtension")}</Text>
              ) : review.extension.olderThanDeployed === true ? (
                <Text variant="prose" tone="warn">
                  {t("olderThanDeployed")}
                </Text>
              ) : !deployable ? (
                <Text tone="muted">
                  {t("keepExtension", {
                    name: review.extension.name,
                    version: versionLabel(
                      review.extension.currentVersion ?? review.extension.version,
                    ),
                  })}
                </Text>
              ) : (
                <Text variant="small" tone="muted">
                  {t("deployOn")}
                </Text>
              )}
              <Card title={t("scopeTitle")}>
                <Stack gap={8}>
                  {linked !== undefined && (
                    <Text variant="small" tone="muted">
                      {t("requestDefault", { org: linked.orgName })}
                    </Text>
                  )}
                  <ScopeFields
                    scope={target.scope}
                    orgs={target.orgs}
                    onScope={(next) =>
                      setScopeChoice({ scope: next, orgs: next === "named" ? target.orgs : [] })
                    }
                    onOrgs={(next) => setScopeChoice({ scope: "named", orgs: next })}
                    disabled={submitting || result !== null}
                  />
                  {scopeInvalid && (
                    <Text variant="small" tone="muted">
                      {t("namedNeedsOrg")}
                    </Text>
                  )}
                </Stack>
              </Card>
              {sensitive && (
                <Stack gap={8}>
                  <Text variant="prose" tone="warn">
                    {t("ackHint")}
                  </Text>
                  <Checkbox checked={ack} onChange={setAck} label={t("ack")} />
                </Stack>
              )}
              {scopedRead.isError && scopeReviewNeeded && (
                <ProminentError problem={problem(scopedRead.error)} />
              )}
              {submitError !== undefined && <ProminentError problem={submitError} />}
              {result?.deploy?.singleProvider && (
                <Card title={t("deployResult")}>
                  <Stack gap={4}>
                    <Text tone="warn">
                      {t(
                        result.deploy.singleProvider.required === true
                          ? "deployLeftDisabledRequired"
                          : "deployLeftDisabled",
                        {
                          name: result.deploy.name,
                          version: versionLabel(result.deploy.version),
                          point: capabilityLabel(
                            capabilityOfPoint(result.deploy.singleProvider.extensionPoint),
                          ),
                          other: extensionLabel(result.deploy.singleProvider.enabled, lang),
                        },
                      )}
                    </Text>
                    <Text>
                      <Link
                        href={adminDeploymentExtensionHref(
                          result.deploy.singleProvider.enabled.name,
                        )}
                      >
                        {t("openEnabled", {
                          name: extensionLabel(result.deploy.singleProvider.enabled, lang),
                        })}
                      </Link>
                    </Text>
                    <Text>
                      <Link href={`/admin/plugins/${result.item.id}`}>{t("openItem")}</Link>
                    </Text>
                  </Stack>
                </Card>
              )}
              {result?.deploy && result.deploy.result === "failed" && (
                <Card title={t("deployResult")}>
                  <Stack gap={4}>
                    <Text tone="fail">
                      {t("deployFailed", {
                        name: result.deploy.name,
                        version: versionLabel(result.deploy.version),
                        code: result.deploy.code ?? "",
                      })}
                    </Text>
                    {result.deploy.message !== undefined && (
                      <Text variant="small" tone="muted">
                        {result.deploy.message}
                      </Text>
                    )}
                    {result.deploy.note !== undefined && (
                      <Text variant="small" tone="warn">
                        {result.deploy.note}
                      </Text>
                    )}
                    <Text>
                      <Link href={`/admin/plugins/${result.item.id}`}>{t("openItem")}</Link>
                    </Text>
                  </Stack>
                </Card>
              )}
            </Stack>
          )}
        </Stack>
      )}
    </WizardPage>
  );
}

/**
 * Whether an update's review asks for the acknowledgement (plugin contents spec, ruling R5): only
 * when it adds something sensitive. A new extension brings all of its permissions and warnings;
 * an upgraded one only the sensitive permissions it adds and its migration warnings (they run on
 * this update); a kept one nothing.
 */
function updateAddsSensitive(review: PluginReview): boolean {
  const ext = review.extension;
  if (ext === undefined || ext.olderThanDeployed === true) return false;
  if (ext.action === "install") return pluginReviewSensitive(review);
  if (ext.action === "upgrade")
    return ext.addedItems.some((i) => i.sensitive) || ext.warnings.length > 0;
  return false;
}

/**
 * The staged package's contents on an update's review: the update stage, the head reading
 * installed → staged, and the preview's change marks on the rows once it is read.
 */
function UpdateContents({
  review,
  installedVersion,
  preview,
  mismatch,
}: {
  review: PluginReview;
  installedVersion: string | null;
  preview: PlatformUpdatePreview | null;
  mismatch: PermissionsMismatch;
}) {
  const locale = useLocale();
  const model = fromReview(review, { installedVersion, locale });
  return (
    <PluginContents
      model={preview === null ? model : withUpdateMarks(model, preview)}
      audience="platform"
      stage="update"
      mismatch={mismatch}
    />
  );
}

/**
 * What an installed plugin's staged version does beyond its rows (the review's last section): the
 * orgs it names are read here, only for an update, and the themes only when it removes some. The
 * kernel reports `needsApproval` false: this confirm approves the permissions the review showed.
 */
function UpdatePreview({ preview }: { preview: PlatformUpdatePreview }) {
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) }).data?.orgs;
  const orgName = (id: string) => orgs?.find((o) => o.id === id)?.name;
  return preview.themes !== undefined && preview.themes.length > 0 ? (
    <ThemedUpdateImpact preview={preview} orgName={orgName} />
  ) : (
    <UpdateImpact preview={preview} orgName={orgName} />
  );
}

/** {@link UpdateImpact} naming the platform's themes (an update removing some). */
function ThemedUpdateImpact({
  preview,
  orgName,
}: {
  preview: PlatformUpdatePreview;
  orgName(id: string): string | undefined;
}) {
  const themeName = useAdminThemeName();
  return <UpdateImpact preview={preview} orgName={orgName} themeName={themeName} />;
}

/**
 * A prominent error (e.g. `marketplace.integrity_mismatch`, `catalog.invalid_manifest`): the error row
 * in a danger card.
 */
function ProminentError({ problem }: { problem: Problem }) {
  return (
    <Card tone="danger">
      <FormError message={problem.message} extra={problem.extra} />
    </Card>
  );
}
