"use client";

import { Badge, Button, Dialog, Skeleton, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { ApiClientError, configIssues } from "../lib/api";
import {
  type OrgOverrideView,
  putOrgOverrides,
  resetOrgOverrides,
  takeOrgOverrides,
} from "../lib/extensions";
import type { ConfigIssue } from "../lib/json-schema";
import { orgExtensionChangeKeys } from "../lib/query/admin";
import { orgExtensionOverridesQuery } from "../lib/query/channels";
import { retryOnMountOf } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { ConfigForm } from "./config-form/ConfigForm";
import { buildTree, fromDraft, nonMissingIssues, toDraft } from "./config-form/model";
import { overrideForm, overrideValues } from "./config-form/org";
import { FormError } from "./form-error";
import { OrgOverrideDiff } from "./OrgOverrideDiff";

/**
 * The org's deployment config of an extension on its extension page (spec A §5.3 to §5.6): the
 * overridable fields in one form. While the org follows the platform
 * the fields show the platform's values and the first edit says the org will use its own
 * configuration, with its own keys in the same save. An existing copy can be compared or cleared.
 * The kernel decides what an org may see and write.
 */
export function OrgOverrideSection({
  orgId,
  plugin,
  onDirty,
  fields,
  sectionOf,
  spansSections = false,
}: {
  orgId: string;
  plugin: string;
  /** The form has unsaved changes; a stable function (it is an effect's dependency). */
  onDirty(dirty: boolean): void;
  /**
   * One capability section's top-level fields (multi-capability extension pages spec §2): the
   * form draws and saves only these. The copy is still one copy of every overridable field: the
   * first save while following takes all of them, as before.
   */
  fields?: readonly string[];
  /** With `fields`: the title of the section drawing a top-level key (issues of other sections). */
  sectionOf?: (key: string) => string | undefined;
  /** The overridable fields span several sections: one line says the copy covers all of them. */
  spansSections?: boolean;
}) {
  const t = useTranslations("extensions.overrides");
  const q = orgExtensionOverridesQuery(orgId, plugin);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  if (read.data === undefined) {
    if (read.error)
      return (
        <Stack gap={8}>
          <FormError message={t("loadFailed")} />
          <Stack direction="row">
            <Button density="dense" onClick={() => void read.refetch()}>
              {t("retry")}
            </Button>
          </Stack>
        </Stack>
      );
    return <Skeleton rows={3} />;
  }
  return (
    <Loaded
      orgId={orgId}
      plugin={plugin}
      view={read.data}
      onDirty={onDirty}
      fields={fields}
      sectionOf={sectionOf}
      spansSections={spansSections}
    />
  );
}

function Loaded({
  orgId,
  plugin,
  view,
  onDirty,
  fields,
  sectionOf,
  spansSections,
}: {
  orgId: string;
  plugin: string;
  view: OrgOverrideView;
  onDirty(dirty: boolean): void;
  fields: readonly string[] | undefined;
  sectionOf: ((key: string) => string | undefined) | undefined;
  spansSections: boolean;
}) {
  const t = useTranslations("extensions.overrides");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const form = useMemo(() => overrideForm(view), [view]);
  const tree = useMemo(() => buildTree(form.schema, locale), [form, locale]);
  // What a save compares against: the opening value as the form reads it back.
  const opened = useMemo(
    () =>
      fromDraft(tree, toDraft(tree, form.value), {
        secretSet: (p) => form.meta[p]?.secretSet === true,
      }),
    [tree, form],
  );
  const [current, setCurrent] = useState<{ value: unknown; ok: boolean; dirty: boolean }>({
    value: opened.value,
    ok: true,
    dirty: false,
  });
  const [rounds, setRounds] = useState(0);
  const [comparing, setComparing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<{ message: string; issues: ConfigIssue[] }>();
  // The stored config's issues of this section's fields (each section shows its own); a failed
  // save's issues all reach the form, which lists other sections' by label and section.
  const viewIssues = useMemo(() => {
    const all = nonMissingIssues(view.issues, form.value);
    if (fields === undefined) return all;
    return all.filter((i) => fields.includes(i.path.split(".")[0] ?? i.path));
  }, [view.issues, form.value, fields]);
  // A section starts over only when its own values or issues changed: another section's save
  // (the first one also turns following into a copy) keeps its unsaved edits.
  const formKey = useMemo(() => {
    if (fields === undefined) return `${view.state}:${view.createdAt ?? ""}`;
    const mine = (path: string) => fields.includes(path.split(".")[0] ?? path);
    const value = form.value as Record<string, unknown>;
    return JSON.stringify([
      form.schema,
      fields.map((k) => value[k] ?? null),
      view.issues.filter((i) => mine(i.path)),
    ]);
  }, [fields, view, form]);
  const following = view.state === "following";
  const platformUnset =
    view.fields.length > 0 &&
    view.fields.every((f) => (f.secret ? f.platform.set === false : f.platform.value == null));
  const values = overrideValues(view, opened.value, current.value, fields);
  const changed = Object.keys(values).length > 0;

  useEffect(() => onDirty(current.dirty), [current.dirty, onDirty]);
  // A form that goes away (the extension stopped or became unavailable) leaves nothing unsaved;
  // `onDirty` must be stable (a state setter or a useCallback) so this runs only on unmount
  useEffect(() => () => onDirty(false), [onDirty]);

  const qc = keys.org(orgId);
  const invalidates = () => [
    qc.orgExtensionOverrides(plugin),
    qc.orgExtensions(),
    ...orgExtensionChangeKeys(orgId),
  ];
  const save = useAppMutation({
    fn: (v: Record<string, unknown>) => putOrgOverrides(orgId, plugin, v),
    invalidates,
  });
  const take = useAppMutation({
    fn: (path: string) => takeOrgOverrides(orgId, plugin, [path]),
    invalidates,
  });
  const reset = useAppMutation({ fn: () => resetOrgOverrides(orgId, plugin), invalidates });
  const busy = save.isPending || take.isPending || reset.isPending;

  const run = async (
    action: () => Promise<unknown>,
    done: () => void,
    failed: (e: unknown) => void,
  ) => {
    setError(undefined);
    try {
      await action();
      done();
    } catch (e) {
      failed(e);
    }
  };
  const onSave = () =>
    void run(
      () => save.mutateAsync(values),
      () => {
        toast.success(t("saved"));
        setRounds((n) => n + 1);
      },
      (e) => {
        const issues = configIssues(e);
        setError({
          message:
            issues.length > 0 && e instanceof ApiClientError ? t("saveInvalid") : errorMessage(e),
          issues,
        });
      },
    );
  const onTake = (path: string) =>
    void run(
      () => take.mutateAsync(path),
      () => {
        toast.success(t("taken"));
        setRounds((n) => n + 1);
      },
      (e) => setError({ message: errorMessage(e), issues: [] }),
    );
  const onReset = () =>
    void run(
      () => reset.mutateAsync(),
      () => {
        setConfirming(false);
        setComparing(false);
        toast.success(t("resetDone"));
        setRounds((n) => n + 1);
      },
      (e) => {
        setConfirming(false);
        setError({ message: errorMessage(e), issues: [] });
      },
    );

  return (
    <Stack gap={12}>
      {following ? (
        <Stack gap={4}>
          <Stack direction="row" gap={8}>
            <Badge tone="accent">{t("following")}</Badge>
          </Stack>
          <Text variant="prose" tone="muted">
            {t("followingHint")}
          </Text>
          {spansSections && (
            <Text variant="small" tone="muted">
              {t("spansSections")}
            </Text>
          )}
        </Stack>
      ) : (
        <Stack gap={8}>
          <Text variant="prose">{t("ownConfig")}</Text>
          {spansSections && (
            <Text variant="small" tone="muted">
              {t("spansSections")}
            </Text>
          )}
          <Stack direction="row" gap={8}>
            <Button density="dense" disabled={busy} onClick={() => setComparing((c) => !c)}>
              {t("compare")}
            </Button>
            <Button
              variant="danger"
              density="dense"
              disabled={busy}
              onClick={() => setConfirming(true)}
            >
              {t("clear")}
            </Button>
          </Stack>
        </Stack>
      )}
      {!following && comparing && (
        <OrgOverrideDiff view={view} tree={tree} busy={busy} onTake={onTake} />
      )}
      {following && changed && (
        <Text variant="prose" tone="muted">
          {t("firstEdit")}
        </Text>
      )}
      <ConfigForm
        key={`${plugin}:${rounds}:${formKey}`}
        schema={form.schema}
        value={form.value}
        meta={form.meta}
        issues={error?.issues ?? viewIssues}
        disabled={busy}
        {...(fields !== undefined && { fields })}
        {...(sectionOf !== undefined && { sectionOf })}
        onChange={(value, _entries, s) =>
          setCurrent({ value, ok: s.problems.length === 0, dirty: s.dirty })
        }
      />
      {error !== undefined && <FormError message={error.message} />}
      <Stack direction="row" gap={8}>
        <Button
          variant="primary"
          loading={save.isPending}
          disabled={busy || !changed || !current.ok}
          aria-label={t("saveLabel")}
          onClick={onSave}
        >
          {t("save")}
        </Button>
      </Stack>
      {confirming && (
        <Dialog
          open
          onOpenChange={(o) => {
            if (!o) setConfirming(false);
          }}
          title={t("clearTitle")}
          danger
          initialFocus="cancel"
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirming(false)}>
                {t("cancel")}
              </Button>
              <Button variant="danger-solid" loading={reset.isPending} onClick={onReset}>
                {t("clear")}
              </Button>
            </>
          }
        >
          <Text variant="prose">{t(platformUnset ? "clearBodyUnconfigured" : "clearBody")}</Text>
        </Dialog>
      )}
    </Stack>
  );
}
