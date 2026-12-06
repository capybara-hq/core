"use client";

import {
  Button,
  Callout,
  DangerConfirm,
  Skeleton,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { clearExtensionConfig, putExtensionConfig } from "../lib/admin-extensions";
import { ApiClientError, configIssues } from "../lib/api";
import type { ConfigIssue } from "../lib/json-schema";
import { extensionConfigQuery } from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { ConfigForm, type ConfigFormState, type ConfigSecretEntry } from "./config-form/ConfigForm";
import { deploymentBody, deploymentForm, reloads } from "./config-form/deployment";
import { buildTree, fromDraft, nonMissingIssues, toDraft } from "./config-form/model";
import { ExtensionOrgCopies } from "./ExtensionOrgCopies";
import { FormError } from "./form-error";

interface Options {
  name: string;
  drainSeconds: number;
  /** The extension waits for config: one warn line names the missing fields. */
  pending?: boolean;
  /** Read the config (false: the extension has none, nothing is fetched). */
  enabled?: boolean;
  /** The config was saved (the extension's state and the org's readiness may have changed). */
  onChanged(): void;
  /** Drawn in a Sheet: the org copies are a divided region of their own. */
  sheet?: boolean;
  /**
   * One capability section's top-level fields: the form draws only these, the save sends only
   * their paths, and 清空配置 is left to the tab (it clears every field). None: the whole config.
   * english-comments-ok: quotes the zh UI labels the spec names.
   */
  fields?: readonly string[];
  /** With `fields`: the title of the section drawing a top-level key (issues of other sections). */
  sectionOf?: (key: string) => string | undefined;
  /**
   * Leave the org copies out (a directory merges them into its per-org sync rows, spec §2).
   */
  noCopies?: boolean;
  /** The org copies note that a copy covers every overridable field of the extension. */
  copiesSpanSections?: boolean;
}

/** The page form's options: unsaved edits are reported (the page's leave guard). */
interface PageOptions extends Options {
  /** The form has unsaved edits; a stable function. */
  onDirty?: (dirty: boolean) => void;
}

/** The deployment config's parts, for a page (stacked) or a Sheet (the save in its footer). */
export interface DeploymentConfigParts {
  /** The one warn line naming what is missing (pending config only). */
  notice: ReactNode;
  /** The form with its hints and errors; `null` when the extension has no deployment config. */
  form: ReactNode;
  /**
   * The save action, with 清空配置 beside it while something is stored here (it asks first);
   * `null` until the form is there.
   */
  save: ReactNode;
  /**
   * The orgs holding their own copy of the overridable fields (read only); `null` when the
   * extension has no overridable field.
   */
  copies: ReactNode;
  /** Unsaved changes (a Sheet asks before closing). */
  dirty: boolean;
  /**
   * The level of every field drawn, when they share one (the section says it once and the fields
   * drop their own tag); `mixed` when they differ; null without fields.
   */
  level: "platform" | "override" | "mixed" | null;
}

interface Current {
  value: unknown;
  entries: ConfigSecretEntry[];
  state: ConfigFormState;
}

/**
 * The deployment config of an extension (D8 / C10), drawn by the one config form renderer.
 * Fields given by the startup config (file / Nacos / environment variables) are read-only and
 * name their source (one line says so, only when there is such a field); secrets only show
 * whether they are set and can be replaced or cleared (a record drawn per item, such as an
 * endpoint's API key, per key); hot fields apply on save, the others reload the extension after
 * saving (up to about the drain time limit).
 *
 * A pristine form that is merely waiting for config shows one warn line naming the missing
 * fields and no red errors: the view's "missing" issues stay off the fields until a save fails
 * or the person edits a field into an invalid state. Issues that are more than missing values
 * (a stored value that does not validate) still show on their fields.
 */
export function useDeploymentConfig({
  name,
  drainSeconds,
  pending = false,
  enabled = true,
  onChanged,
  sheet = false,
  fields,
  sectionOf,
  noCopies = false,
  copiesSpanSections = false,
}: Options): DeploymentConfigParts {
  const te = useTranslations("admin.extensions");
  const t = useTranslations("admin.extensions.config");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const qc = useQueryClient();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  // A section of the page's prefetch: a failure is the tab's own error (not read again on mount).
  const q = extensionConfigQuery(name);
  const read = useQuery({ ...q, enabled, retryOnMount: retryOnMountOf(q.queryKey) });
  // Bumped on every save: replacing a secret that is already set returns an identical view, and
  // the form must still start over (the typed value gone, nothing left to save).
  const [saves, setSaves] = useState(0);
  const view = read.data;
  const fieldsKey = fields === undefined ? null : fields.join("\n");
  /** The field paths this form draws (every path without `fields`). */
  const own = useMemo(() => {
    if (view === undefined) return [];
    if (fieldsKey === null) return view.fields;
    const keep = fieldsKey.split("\n");
    return view.fields.filter((f) => keep.includes(f.path.split(".")[0] ?? f.path));
  }, [view, fieldsKey]);
  const usable = view?.configurable === true && own.length > 0;
  // A section starts over only when its own fields or their issues changed: another section's
  // save (which may move the view's validation and its other issues) keeps its unsaved edits.
  const formKey = usable
    ? `${saves}:${
        fieldsKey === null
          ? JSON.stringify(view)
          : JSON.stringify([
              view.schema,
              own,
              view.issues.filter((i) =>
                fieldsKey.split("\n").includes(i.path.split(".")[0] ?? i.path),
              ),
            ])
      }`
    : "";
  const form = useMemo(() => {
    if (!usable) return null;
    const f = deploymentForm(view);
    if (fieldsKey === null) return f;
    // One level for the whole section: it is said once in the section, not per field
    const levels = new Set(own.map((x) => x.level));
    if (levels.size !== 1) return f;
    const meta = Object.fromEntries(
      Object.entries(f.meta).map(([k, m]) => {
        const { level: _, ...rest } = m;
        return [k, rest];
      }),
    );
    return { ...f, meta };
  }, [usable, view, fieldsKey, own]);
  const tree = useMemo(() => (form ? buildTree(form.schema, locale) : null), [form, locale]);
  // What a save compares against: the opening value as the form reads it back.
  const opened = useMemo(() => {
    if (form === null || tree === null) return null;
    const secretSet = (p: string) => form.meta[p]?.secretSet === true;
    return fromDraft(tree, toDraft(tree, form.value), { secretSet });
  }, [tree, form]);
  // The view's missing values are the notice's, never red errors (once the person edits, the
  // form's own checks say what is still missing); other issues show on their fields.
  const viewIssues = useMemo(() => {
    if (!usable || !view.validated || form === null) return [];
    const all = nonMissingIssues(view.issues, form.value);
    if (fieldsKey === null) return all;
    const keep = fieldsKey.split("\n");
    return all.filter((i) => keep.includes(i.path.split(".")[0] ?? i.path));
  }, [usable, view, form, fieldsKey]);
  // The form's own state belongs to one opening (`formKey`): a new one starts over.
  const [state, setOwn] = useState<{
    key: string;
    current?: Current | undefined;
    error?: { message: string; issues: ConfigIssue[] } | undefined;
  }>({ key: "" });
  const live = state.key === formKey ? state : { key: formKey };
  const setLive = (patch: Partial<Omit<typeof state, "key">>) =>
    setOwn((prev: typeof state) => ({
      ...(prev.key === formKey ? prev : { key: formKey }),
      ...patch,
    }));
  const [busy, setBusy] = useState(false);
  const put = useAppMutation({
    fn: (v: Parameters<typeof putExtensionConfig>) => putExtensionConfig(...v),
    // a platform change moves what each org copy differs in
    invalidates: (v) => [keys.deployment().extensionOrgOverrides(v[0])],
  });
  const [clearing, setClearing] = useState(false);
  const clear = useAppMutation({
    fn: (plugin: string) => clearExtensionConfig(plugin),
    // the org copies now differ from an emptier platform config
    invalidates: (plugin) => [keys.deployment().extensionOrgOverrides(plugin)],
  });

  const none = { notice: null, form: null, save: null, copies: null, dirty: false, level: null };
  if (!enabled) return none;
  if (view === undefined) {
    const loading = read.error ? (
      <Stack gap={8}>
        <FormError message={te("loadFailed")} />
        <Stack direction="row">
          <Button density="dense" onClick={() => void read.refetch()}>
            {te("retry")}
          </Button>
        </Stack>
      </Stack>
    ) : (
      <Skeleton rows={4} />
    );
    return { ...none, form: loading };
  }
  if (!usable || form === null || tree === null || opened === null) return none;

  const current: Current = live.current ?? {
    value: opened.value,
    entries: [],
    state: { problems: opened.problems, dirty: false },
  };
  const error = live.error;
  const body = deploymentBody(view, tree, opened.value, current.value, current.entries, fields);
  const changed = Object.keys(body.values).length > 0 || body.secretEntries.length > 0;
  // Fields left empty (inside existing items too) or lists without their minimum of items.
  const missing = [
    ...new Set(
      opened.problems
        .filter((p) => p.kind === "required" || p.kind === "minItems")
        .filter((p) => fields === undefined || fields.includes(String(p.segments[0])))
        .map((p) => p.label),
    ),
  ];
  const readonly = own.some((f) => f.readonly);
  // Something saved here (values or secrets): only that can be cleared, never the startup config.
  // A section leaves clearing to the tab: it clears every field, not the section's.
  const stored = fields === undefined && view.fields.some((f) => f.source === "db");
  const levels = new Set(own.map((f) => f.level));
  const level = levels.size === 1 ? (own[0]?.level ?? null) : "mixed";

  const save = async () => {
    setBusy(true);
    setLive({ error: undefined });
    try {
      const next = await put.mutateAsync([view.plugin, body.values, body.secretEntries]);
      toast.success(t("saved"));
      // The answer is the config as it is now: it replaces the cached one.
      qc.setQueryData(q.queryKey, next);
      setSaves((n) => n + 1);
      onChanged();
    } catch (e) {
      const issues = configIssues(e);
      setLive({
        error: {
          message:
            issues.length > 0 && e instanceof ApiClientError ? t("saveInvalid") : errorMessage(e),
          issues,
        },
      });
    } finally {
      setBusy(false);
    }
  };

  const copies =
    !noCopies && own.some((f) => f.level === "override") ? (
      <ExtensionOrgCopies
        name={view.plugin}
        variant={sheet ? "divided" : "guide"}
        {...(fields !== undefined && { fields })}
        spansSections={copiesSpanSections}
      />
    ) : null;

  return {
    notice:
      pending && missing.length > 0 ? (
        // The tinted bar on the extension's page, the warn line in the list's Sheet: the Callout
        // reads the box it sits in (spec §6.19)
        <Callout tone="warn">{t("pendingMissing", { fields: missing.join(t("listSep")) })}</Callout>
      ) : null,
    form: (
      <Stack gap={16}>
        {/* The form's notes as one quiet line over it (read-only fields, not validated now) */}
        {(readonly || !view.validated) && (
          <Text variant="small" tone="muted">
            {[readonly ? t("hint") : null, view.validated ? null : t("notValidated")]
              .filter((x): x is string => x !== null)
              .join(t("noteSep"))}
          </Text>
        )}
        {error === undefined && viewIssues.length > 0 && <FormError message={t("invalid")} />}
        <ConfigForm
          key={formKey}
          schema={form.schema}
          value={form.value}
          meta={form.meta}
          issues={error?.issues ?? viewIssues}
          disabled={busy}
          {...(fields !== undefined && { fields })}
          {...(sectionOf !== undefined && { sectionOf })}
          onChange={(value, entries, state) => setLive({ current: { value, entries, state } })}
        />
        {error !== undefined && <FormError message={error.message} />}
      </Stack>
    ),
    // What saving does sits beside the save (one quiet line), never as a sentence in the form
    save: (
      <Stack direction="row" gap={12} align="center">
        {stored && (
          <Button disabled={busy} onClick={() => setClearing(true)}>
            {t("clear")}
          </Button>
        )}
        {changed && (
          <Text variant="small" tone="muted">
            {busy && reloads(view, body)
              ? t("saving", { seconds: drainSeconds })
              : reloads(view, body)
                ? t("willReload", { seconds: drainSeconds })
                : t("appliesNow")}
          </Text>
        )}
        <Button
          variant="primary"
          loading={busy}
          disabled={busy || !changed || current.state.problems.length > 0}
          onClick={() => void save()}
        >
          {t("save")}
        </Button>
        <DangerConfirm
          open={clearing}
          onOpenChange={setClearing}
          title={t("clearConfirm.title", { name: view.plugin })}
          description={t("clearConfirm.hint")}
          confirmName={view.plugin}
          confirmLabel={t("clearConfirm.confirm")}
          onConfirm={async () => {
            const next = await clear.mutateAsync(view.plugin);
            setClearing(false);
            toast.success(t("cleared"));
            // The answer is the config as it is now: it replaces the cached one.
            qc.setQueryData(q.queryKey, next);
            setSaves((n) => n + 1);
            onChanged();
          }}
        />
      </Stack>
    ),
    copies,
    dirty: changed,
    level,
  };
}

/**
 * The deployment configuration on an extension's page (the platform extension page): the notice,
 * the form, the save under it and the org copies.
 */
export function ExtensionDeploymentConfig({ onDirty, ...props }: PageOptions) {
  const t = useTranslations("admin.extensions.config");
  const parts = useDeploymentConfig(props);
  const dirty = parts.dirty;
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
  // leaving the tab takes its edits along: the page's guard has nothing left to hold
  useEffect(() => () => onDirty?.(false), [onDirty]);
  if (parts.form === null) return <Text tone="muted">{t("none")}</Text>;
  return (
    <Stack gap={16}>
      {parts.notice}
      {parts.form}
      {parts.save !== null && (
        <Stack direction="row" gap={8}>
          {parts.save}
        </Stack>
      )}
      {parts.copies}
    </Stack>
  );
}
