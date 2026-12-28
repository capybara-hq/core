"use client";

import { Text, useToast, versionLabel, WizardPage } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useCatalogErrorLines } from "../../../../../components/CatalogParts";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { NoAccess } from "../../../../../components/NoAccess";
import { useLeftDisabledLine } from "../../../../../components/PlatformUpdateDialog";
import {
  PermissionReview,
  useReviewConsent,
} from "../../../../../components/plugins/review/PermissionReview";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { useRouter } from "../../../../../i18n/navigation";
import { replaceAddress } from "../../../../../lib/address";
import { ApiClientError, type ApiErrorDetail, issueLines } from "../../../../../lib/api";
import {
  confirmImportUpdate,
  confirmPluginImport,
  displayNameOf,
  importPageHref,
  ownerOrgOf,
  type PluginConfirmResult,
  type PluginPrepared,
  type PluginScope,
  pluginReviewSensitive,
  preparePluginGit,
  preparePluginNpm,
  uploadPluginPackage,
} from "../../../../../lib/catalog";
import {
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
import {
  type ImportedNotUpdatedInfo,
  InstallReviewStep,
  UpdateReviewStep,
  updateAddsSensitive,
} from "./ReviewSteps";
import { type ImportSource, isSourceInputMissing, type Problem, SourceStep } from "./SourceStep";

type Step = 0 | 1;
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
 * `/admin/plugins/import` (install / update plugin: "Upload plugin package", and the review of a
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
      // Install and update have the same two steps.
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

function buildWizardActionRow(params: {
  step: Step;
  shownUpdating: boolean;
  cancel: { label: string; onSelect: () => void };
  back: () => void;
  fromElsewhere: boolean;
  waitingNote: string | undefined;
  fetching: boolean;
  sourceMissing: boolean;
  submitting: boolean;
  modePending: boolean;
  hasResult: boolean;
  requestsPending: boolean;
  scopeInvalid: boolean;
  fullAccessPending: boolean;
  hasUpdatePreview: boolean;
  hasImportedNotUpdated: boolean;
  reviewVersion: string;
  t: ReturnType<typeof useTranslations<"catalog.admin.review">>;
  tu: ReturnType<typeof useTranslations<"catalog.update">>;
  tw: ReturnType<typeof useTranslations<"admin.extensions.wizard">>;
  onFetchReview: () => void;
  onConfirmInstall: () => void;
  onConfirmUpdate: () => void;
}) {
  const { step, shownUpdating, cancel, back, fromElsewhere, waitingNote, t, tu, tw } = params;
  if (step === 0) {
    return {
      cancel,
      primary: {
        label: t("fetch"),
        onSelect: params.onFetchReview,
        loading: params.fetching,
        disabled: params.fetching || fromElsewhere || params.sourceMissing,
      },
    };
  }
  if (!shownUpdating) {
    return {
      ...(waitingNote !== undefined && { note: waitingNote }),
      cancel,
      ...(!fromElsewhere && {
        secondary: { label: tw("back"), onSelect: back, disabled: params.submitting },
      }),
      primary: {
        label: t("confirm"),
        onSelect: params.onConfirmInstall,
        loading: params.submitting,
        disabled:
          params.submitting ||
          params.modePending ||
          params.hasResult ||
          params.requestsPending ||
          params.scopeInvalid ||
          params.fullAccessPending,
      },
    };
  }
  return {
    ...(waitingNote !== undefined && !params.hasImportedNotUpdated && { note: waitingNote }),
    cancel,
    ...(!fromElsewhere && {
      secondary: {
        label: tw("back"),
        onSelect: back,
        disabled: params.submitting || params.hasImportedNotUpdated,
      },
    }),
    primary: {
      label: tu("confirmTo", { version: versionLabel(params.reviewVersion) }),
      onSelect: params.onConfirmUpdate,
      loading: params.submitting,
      disabled:
        params.submitting ||
        !params.hasUpdatePreview ||
        params.requestsPending ||
        params.hasImportedNotUpdated ||
        params.fullAccessPending,
    },
  };
}

function initialStagedOf(initial: StagedImport, toProblem: (e: unknown) => Problem): Staged {
  if (initial !== null && "problem" in initial) {
    return {
      problem: toProblem(
        new ApiClientError(
          initial.problem.status,
          initial.problem.code,
          initial.problem.message,
          initial.problem.details,
          initial.problem.rawDetails,
        ),
      ),
    };
  }
  return initial;
}

function useImportMutations(orgId: string | null, onConsumed: () => void) {
  const prepareFile = useAppMutation({ fn: uploadPluginPackage, invalidates: () => [] });
  const prepareNpm = useAppMutation({
    fn: (v: { pkg: string; version: string }) => preparePluginNpm(v.pkg, v.version),
    invalidates: () => [],
  });
  const prepareGit = useAppMutation({
    fn: (v: { url: string; ref: string; path: string }) => preparePluginGit(v.url, v.ref, v.path),
    invalidates: () => [],
  });
  const invalidations = () => [
    ...pluginScopeChangeKeys(orgId),
    keys.deployment().catalogRequests(),
    keys.deployment().marketplaceEntriesAll(),
    ...extensionChangeKeys(orgId),
  ];
  const confirm = useAppMutation({
    fn: (v: { stagingId: string; body: Parameters<typeof confirmPluginImport>[1] }) =>
      confirmPluginImport(v.stagingId, v.body),
    invalidates: invalidations,
    onSuccess: onConsumed,
  });
  const confirmUpdate = useAppMutation({
    fn: (v: { stagingId: string; body: Parameters<typeof confirmImportUpdate>[1] }) =>
      confirmImportUpdate(v.stagingId, v.body),
    invalidates: invalidations,
    onSuccess: onConsumed,
  });
  return { prepareFile, prepareNpm, prepareGit, confirm, confirmUpdate };
}

function useImportScopeReview(params: {
  prepared: PluginPrepared | null;
  shownUpdating: boolean;
  step: Step;
  stagedConsumed: boolean;
  scopeChoice: { scope: PluginScope; orgs: string[] } | undefined;
}) {
  const { prepared, shownUpdating, step, stagedConsumed, scopeChoice } = params;
  const baseReview = prepared?.review ?? null;
  const rq = deploymentRequestsQuery();
  const requestsRead = useQuery({
    ...rq,
    enabled: prepared !== null,
    retryOnMount: retryOnMountOf(rq.queryKey),
  });
  const requests = requestsRead.data?.requests;
  const requestsPending = prepared !== null && requests === undefined && !requestsRead.isError;
  const sendScope = scopeChoice !== undefined || requests !== undefined;
  const linked =
    prepared === null
      ? undefined
      : requests?.find((r) => r.kind === "import" && r.stagingId === prepared.stagingId);
  const defaultTarget =
    linked !== undefined
      ? { scope: "named" as const, orgs: [linked.orgId] }
      : { scope: "optional" as const, orgs: [] };
  const target = scopeChoice ?? defaultTarget;
  const scopeInvalid = target.scope === "named" && target.orgs.length === 0;
  const hasCustomScope = linked !== undefined || (!shownUpdating && scopeChoice !== undefined);
  const scopeReviewNeeded = baseReview?.extension?.revision !== undefined && hasCustomScope;
  const scopeReviewQuery = stagedImportQuery(
    prepared?.stagingId ?? "",
    hasCustomScope ? { ...target, orgs: [...target.orgs].sort() } : undefined,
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
  return {
    requestsPending,
    sendScope,
    linked,
    target,
    scopeInvalid,
    scopeReviewNeeded,
    scopedRead,
    scopeReviewPending,
    review,
  };
}

function useWizardReviewState(params: {
  prepared: PluginPrepared | null;
  step: Step;
  stagedConsumed: boolean;
  frozenMode: boolean | null;
  scopeChoice: { scope: PluginScope; orgs: string[] } | undefined;
  submitting: boolean;
  locale: string;
}) {
  const { prepared, step, stagedConsumed, frozenMode, scopeChoice, submitting, locale } = params;
  const baseReview = prepared?.review ?? null;
  // The catalog decides install or update: a live platform item of the review's name is updated.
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
  const shownUpdating = frozenMode ?? installedItem !== null;
  const modeKnown = frozenMode !== null || !modePending;
  const installedName = installedItem === null ? "" : displayNameOf(installedItem, locale);

  const upq = stagedUpdatePreviewQuery(prepared?.stagingId ?? "");
  const updateRead = useQuery({
    ...upq,
    enabled: shownUpdating && step === 1 && prepared !== null && !stagedConsumed,
    retry: false,
    retryOnMount: retryOnMountOf(upq.queryKey),
  });
  const updatePreview = updateRead.data ?? null;

  const scopeReview = useImportScopeReview({
    prepared,
    shownUpdating,
    step,
    stagedConsumed,
    scopeChoice,
  });
  const revision = scopeReview.review?.extension?.revision;
  const sensitive = scopeReview.review !== null && pluginReviewSensitive(scopeReview.review);
  const updateSensitive = scopeReview.review !== null && updateAddsSensitive(scopeReview.review);
  const consented = useReviewConsent(revision, {
    sensitive: shownUpdating ? updateSensitive : sensitive,
    key: scopeReview.review?.reviewHash,
    disabled: submitting,
  });
  const acknowledgement = consented.ack;
  const fullAccessPending =
    consented.pending ||
    scopeReview.scopeReviewPending ||
    revision?.blocked !== undefined ||
    (!!revision?.acknowledge.length && acknowledgement === undefined);

  return {
    installedItem,
    modePending,
    shownUpdating,
    modeKnown,
    installedName,
    updateRead,
    updatePreview,
    ...scopeReview,
    revision,
    consented,
    acknowledgement,
    fullAccessPending,
  };
}

function importedNotUpdatedFromError(
  error: ApiClientError,
  fallbackVersion: string,
  fallbackFrom: string | null,
): ImportedNotUpdatedInfo {
  const detail = error.rawDetails[0] as
    | { version?: string; from?: string | null; code?: string }
    | undefined;
  return {
    version: detail?.version ?? fallbackVersion,
    from: detail?.from ?? fallbackFrom,
    code: detail?.code ?? error.code,
  };
}

function PluginImportWizard({ initial, orgId }: { initial: StagedImport; orgId: string | null }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("catalog.admin.review");
  const tw = useTranslations("admin.extensions.wizard");
  const tu = useTranslations("catalog.update");
  const tcn = useTranslations("catalog.admin.permissionReview");
  const tcm = useTranslations("common");
  const router = useRouter();
  const toast = useToast();
  const locale = useLocale();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const catalogLines = useCatalogErrorLines();
  const leftDisabledLine = useLeftDisabledLine();

  const problem = (e: unknown): Problem => ({
    message: errorMessage(e),
    extra: [...issueLines(e), ...catalogLines(e)],
  });

  // The staged import named in the address was read on the server: the review is shown at once.
  const [staged, setStaged] = useState<Staged>(() => initialStagedOf(initial, problem));
  const loaded = initial !== null && !("problem" in initial) ? initial : null;
  const [step, setStep] = useState<Step>(loaded === null ? 0 : 1);
  const [source, setSource] = useState<ImportSource>("file");
  const [file, setFile] = useState<File | null>(null);
  const [pkg, setPkg] = useState("");
  const [version, setVersion] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [gitPath, setGitPath] = useState("");
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<Problem>();
  const [prepared, setPrepared] = useState<PluginPrepared | null>(loaded);
  /** The scope the admin picked; until then the default (see `target`). */
  const [scopeChoice, setScopeChoice] = useState<{ scope: PluginScope; orgs: string[] }>();
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<Problem>();
  const [result, setResult] = useState<PluginConfirmResult | null>(null);
  const [stagedConsumed, setStagedConsumed] = useState(false);
  const mode = useRef<boolean | null>(null);
  const [updateNotice, setUpdateNotice] = useState<string>();
  const [importedNotUpdated, setImportedNotUpdated] = useState<ImportedNotUpdatedInfo | null>(null);

  const { prepareFile, prepareNpm, prepareGit, confirm, confirmUpdate } = useImportMutations(
    orgId,
    () => setStagedConsumed(true),
  );

  // Drop staged reads only when this page unmounts, never while it still observes them.
  useEffect(() => {
    if (!stagedConsumed || prepared === null) return;
    const stagingId = prepared.stagingId;
    return () => {
      qc.removeQueries({ queryKey: stagedImportQuery(stagingId).queryKey });
      qc.removeQueries({ queryKey: stagedUpdatePreviewQuery(stagingId).queryKey });
    };
  }, [stagedConsumed, prepared, qc]);

  const state = useWizardReviewState({
    prepared,
    step,
    stagedConsumed,
    frozenMode: mode.current,
    scopeChoice,
    submitting,
    locale,
  });

  const permissionReview =
    state.revision === undefined ? null : (
      <PermissionReview
        review={state.revision}
        version={state.review?.version}
        privateEndpoints={state.review?.extension?.privateEndpoints}
        plugin={state.review?.extension?.name}
      />
    );
  const waitingNote = state.consented.pending ? tcn("consentWaitingShort") : undefined;
  const fromElsewhere = staged !== null;
  const stagedProblem =
    typeof staged === "object" && staged !== null && "problem" in staged ? staged.problem : null;

  const accept = (p: PluginPrepared) => {
    mode.current = null;
    setPrepared(p);
    state.consented.reset();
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

  const prepareSelectedSource = async (): Promise<PluginPrepared | null> => {
    if (source === "file") {
      if (file === null) return null;
      return prepareFile.mutateAsync(file);
    }
    if (source === "npm") {
      return prepareNpm.mutateAsync({ pkg: pkg.trim(), version: version.trim() });
    }
    return prepareGit.mutateAsync({
      url: gitUrl.trim(),
      ref: gitRef.trim(),
      path: gitPath.trim(),
    });
  };

  const fetchReview = async () => {
    setFetchError(undefined);
    setFetching(true);
    try {
      const p = await prepareSelectedSource();
      if (p === null) return;
      qc.setQueryData(stagedImportQuery(p.stagingId).queryKey, p);
      replaceAddress(importPageHref(p.stagingId));
      accept(p);
    } catch (e) {
      setFetchError(problem(e));
    } finally {
      setFetching(false);
    }
  };

  const submit = async () => {
    if (prepared === null || state.review === null || state.fullAccessPending) return;
    setSubmitting(true);
    setSubmitError(undefined);
    try {
      const r = await confirm.mutateAsync({
        stagingId: prepared.stagingId,
        body: {
          reviewHash: state.review.reviewHash,
          ...(state.acknowledgement && { fullAccessAcknowledgement: state.acknowledgement }),
          ...(state.sendScope && { scope: state.target.scope }),
          ...(state.sendScope && state.target.scope === "named" && { orgs: state.target.orgs }),
        },
      });
      toast.success(t("done", { name: r.item.name }));
      if (r.deploy === null || (r.deploy.result !== "failed" && !r.deploy.singleProvider)) {
        router.push(`/admin/plugins/${r.item.id}`);
      } else setResult(r);
    } catch (e) {
      setSubmitError(problem(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateError = async (e: unknown) => {
    if (e instanceof ApiClientError && e.code === "plugin.upgrade_stale") {
      await state.updateRead.refetch();
      setUpdateNotice(tu("stale"));
      return;
    }
    if (e instanceof ApiClientError && e.code === "plugin.imported_not_updated" && prepared) {
      setImportedNotUpdated(
        importedNotUpdatedFromError(e, prepared.review.version, state.updatePreview?.from ?? null),
      );
      setStagedConsumed(true);
      await Promise.all(
        pluginScopeChangeKeys(orgId).map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
      return;
    }
    setSubmitError(problem(e));
  };

  /** Confirms an installed plugin's import and update. */
  const submitUpdate = async () => {
    if (
      prepared === null ||
      state.review === null ||
      state.updatePreview === null ||
      state.installedItem === null ||
      state.requestsPending ||
      state.fullAccessPending
    )
      return;
    setSubmitting(true);
    setSubmitError(undefined);
    setUpdateNotice(undefined);
    try {
      const r = await confirmUpdate.mutateAsync({
        stagingId: prepared.stagingId,
        body: {
          reviewHash: state.review.reviewHash,
          diffHash: state.updatePreview.diffHash,
          ...(state.acknowledgement && { fullAccessAcknowledgement: state.acknowledgement }),
        },
      });
      toast.success(
        tu("done", { name: state.installedName, version: versionLabel(r.update.version) }),
      );
      if (r.update.extensionLeftDisabled !== undefined) {
        toast.error(leftDisabledLine(r.update.extensionLeftDisabled, state.installedName));
      }
      router.push(`/admin/plugins/${encodeURIComponent(state.installedItem.id)}`);
    } catch (e) {
      await handleUpdateError(e);
    } finally {
      setSubmitting(false);
    }
  };

  const cancel = {
    label: tw("cancel"),
    onSelect: () =>
      router.push(
        state.installedItem === null
          ? "/admin/plugins"
          : `/admin/plugins/${encodeURIComponent(state.installedItem.id)}`,
      ),
  };
  const back = () => {
    setSubmitError(undefined);
    if (step <= 1) mode.current = null;
    setStep((s) => (s > 0 ? ((s - 1) as Step) : s));
  };

  const actionRow = buildWizardActionRow({
    step,
    shownUpdating: state.shownUpdating,
    cancel,
    back,
    fromElsewhere,
    waitingNote,
    fetching,
    sourceMissing: isSourceInputMissing(source, file, pkg, gitUrl),
    submitting,
    modePending: state.modePending,
    hasResult: result !== null,
    requestsPending: state.requestsPending,
    scopeInvalid: state.scopeInvalid,
    fullAccessPending: state.fullAccessPending,
    hasUpdatePreview: state.updatePreview !== null,
    hasImportedNotUpdated: importedNotUpdated !== null,
    reviewVersion: state.review?.version ?? "",
    t,
    tu,
    tw,
    onFetchReview: () => void fetchReview(),
    onConfirmInstall: () => {
      mode.current = false;
      void submit();
    },
    onConfirmUpdate: () => {
      mode.current = true;
      void submitUpdate();
    },
  });

  return (
    <WizardPage
      header={{
        path: [...scope, pw("plugins", "/admin/plugins"), pw("import")],
        title: state.shownUpdating ? tu("pageTitle", { name: state.installedName }) : t("title"),
      }}
      steps={[t("steps.source"), t("steps.reviewConfirm")]}
      current={step}
      actionRow={actionRow}
    >
      {step === 0 && (
        <SourceStep
          stagedProblem={stagedProblem}
          onRestart={restart}
          source={source}
          onSourceChange={(next) => {
            setSource(next);
            setFetchError(undefined);
          }}
          file={file}
          onFile={(next) => {
            setFile(next);
            setFetchError(undefined);
          }}
          pkg={pkg}
          onPkg={setPkg}
          version={version}
          onVersion={setVersion}
          gitUrl={gitUrl}
          onGitUrl={setGitUrl}
          gitRef={gitRef}
          onGitRef={setGitRef}
          gitPath={gitPath}
          onGitPath={setGitPath}
          fetching={fetching}
          fetchError={fetchError}
        />
      )}
      {step === 1 && state.review !== null && !state.modeKnown && (
        <Text variant="prose" tone="muted">
          {tcm("loading")}
        </Text>
      )}
      {step === 1 && state.review !== null && state.modeKnown && state.shownUpdating && (
        <UpdateReviewStep
          review={state.review}
          installedItem={state.installedItem}
          updatePreview={state.updatePreview}
          updateError={state.updateRead.error ? problem(state.updateRead.error) : null}
          mismatch={prepared?.permissionsMismatch ?? null}
          permissionReview={permissionReview}
          updateNotice={updateNotice}
          importedNotUpdated={importedNotUpdated}
          consented={state.consented}
          submitError={submitError}
        />
      )}
      {step === 1 && state.review !== null && state.modeKnown && !state.shownUpdating && (
        <InstallReviewStep
          review={state.review}
          mismatch={prepared?.permissionsMismatch ?? null}
          installedVersion={state.installedItem?.latestVersion ?? null}
          permissionReview={permissionReview}
          modePending={state.modePending}
          linkedOrgName={state.linked?.orgName}
          target={state.target}
          onScopeChange={setScopeChoice}
          submitting={submitting}
          result={result}
          scopeInvalid={state.scopeInvalid}
          consented={state.consented}
          scopedError={
            state.scopedRead.isError && state.scopeReviewNeeded
              ? problem(state.scopedRead.error)
              : null
          }
          submitError={submitError}
        />
      )}
    </WizardPage>
  );
}
