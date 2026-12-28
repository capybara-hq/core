"use client";

import {
  Button,
  Card,
  DangerConfirm,
  Field,
  Input,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  useToast,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import {
  ConnectorEndpointCard,
  useConnectorTemplate,
} from "../../../../../components/ConnectorEndpointCard";
import { useRouter } from "../../../../../i18n/navigation";
import {
  CONNECTOR_DESCRIPTION_MAX,
  type ConnectorDetail,
  deleteConnector,
  ownershipOf,
  setGitPushPolicy,
  type ToolPolicy,
  templateDescriptionOf,
} from "../../../../../lib/connectors";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import type { Update } from "./shared";

const POLICIES = ["allow", "ask", "deny"] as const satisfies readonly ToolPolicy[];

/**
 * Git push (sandbox git credentials spec §7): the org's default for pushes through the connector's
 * credential in sandboxes (Allow / Ask / Deny), read on every push. Org admins change it; others
 * read it. A member's "Always allow" for a repository on a personal connector applies over Ask.
 */
function GitPushCard({
  orgId,
  app,
  git,
  manage,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  /** The hosts its credential serves (the card shows only for a connector that has them). */
  git: NonNullable<ConnectorDetail["git"]>;
  manage: boolean;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const saved = app.gitPushPolicy;
  // The pick not yet saved (null: none); without one the select follows the saved value, so a
  // change saved elsewhere (another tab, a refetch) shows at once.
  const [draft, setDraft] = useState<ToolPolicy | null>(null);
  const policy = draft ?? saved;
  const set = useAppMutation({
    fn: (p: ToolPolicy) => setGitPushPolicy(orgId, app.id, p),
    invalidates: () => [keys.org(orgId).connectors()],
    onSuccess: (r) => onSaved(r.connector),
  });

  async function save() {
    try {
      await set.mutateAsync(policy);
      setDraft(null);
      toast.success(t("settings.saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  return (
    <Card title={t("gitPush.title")}>
      <Stack gap={12}>
        <Text variant="prose" tone="muted">
          {t(ownershipOf(app.auth) === "personal" ? "gitPush.hint" : "gitPush.hintShared", {
            hosts: git.hosts.map((h) => h.host).join(", "),
          })}
        </Text>
        <Field label={t("gitPush.label")}>
          <Select
            value={policy}
            disabled={!manage}
            onChange={(e) => {
              const next = e.target.value as ToolPolicy;
              setDraft(next === saved ? null : next);
            }}
            options={POLICIES.map((p) => ({ value: p, label: t(`policy.${p}`) }))}
          />
        </Field>
        {manage && (
          <Stack direction="row">
            <Button
              variant="primary"
              loading={set.isPending}
              disabled={policy === saved}
              onClick={() => void save()}
            >
              {t("settings.save")}
            </Button>
          </Stack>
        )}
      </Stack>
    </Card>
  );
}

export function SettingsTab({
  orgId,
  app,
  manage,
  update,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  manage: boolean;
  update: Update;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const locale = useLocale();
  const [name, setName] = useState(app.name);
  const [description, setDescription] = useState(app.description ?? "");
  const [active, setActive] = useState(app.status === "active");
  const [pending, setPending] = useState(false);
  // the template's description stands in while the connector has none of its own
  const fallback = templateDescriptionOf(app, locale);
  // the endpoint fields its template lets the org edit (a needs_config one edits them on its
  // configure form)
  const { template } = useConnectorTemplate(
    orgId,
    manage && app.setup !== "needs_config" ? app : { platformTemplateId: null },
  );
  const [confirm, setConfirm] = useState(false);
  // A delete invalidates the org's connectors (the list this page goes back to) and forgets the
  // connector once this page is left.
  const remove = useAppMutation({
    fn: () => deleteConnector(orgId, app.id),
    invalidates: () => [keys.org(orgId).connectors()],
    forgetsOnLeave: () => [keys.org(orgId).connector(app.id)],
  });
  const descriptionDirty = description.trim() !== (app.description ?? "");
  const dirty =
    name.trim() !== app.name || active !== (app.status === "active") || descriptionDirty;

  async function save() {
    if (name.trim() === "") return;
    setPending(true);
    try {
      await update({
        name: name.trim(),
        status: active ? "active" : "disabled",
        // blank clears it: the pages then show the template's description again
        ...(descriptionDirty && {
          description: description.trim() === "" ? null : description.trim(),
        }),
      });
      toast.success(t("settings.saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Stack gap={16}>
      <Card title={t("settings.title")}>
        <Stack gap={12}>
          <Field label={t("form.nameLabel")} required>
            <Input
              value={name}
              maxLength={80}
              disabled={!manage}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field
            label={t("form.descriptionLabel")}
            optional
            help={fallback !== null ? t("settings.descriptionFallback") : t("form.descriptionHint")}
            count={{ value: description.length, max: CONNECTOR_DESCRIPTION_MAX }}
          >
            <Textarea
              name="connector-description"
              rows={3}
              maxLength={CONNECTOR_DESCRIPTION_MAX}
              value={description}
              disabled={!manage}
              {...(fallback !== null ? { placeholder: fallback } : {})}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <Stack direction="row" gap={12} align="center">
            <Switch
              label={t("settings.activeLabel")}
              checked={active}
              disabled={!manage}
              onChange={setActive}
            />
            <Text>{t("settings.activeLabel")}</Text>
          </Stack>
          {manage && (
            <Stack direction="row">
              <Button
                variant="primary"
                loading={pending}
                disabled={!dirty || name.trim() === ""}
                onClick={() => void save()}
              >
                {t("settings.save")}
              </Button>
            </Stack>
          )}
        </Stack>
      </Card>
      {template !== undefined && (
        <ConnectorEndpointCard key={app.updatedAt} app={app} template={template} update={update} />
      )}
      {app.git !== null && (
        <GitPushCard orgId={orgId} app={app} git={app.git} manage={manage} onSaved={onSaved} />
      )}
      {manage && (
        <Card tone="danger" title={t("settings.dangerTitle")}>
          <Stack gap={12}>
            <Text variant="prose" tone="muted">
              {t("settings.deleteHint")}
            </Text>
            <Stack direction="row">
              <Button variant="danger" onClick={() => setConfirm(true)}>
                {t("settings.delete")}
              </Button>
            </Stack>
          </Stack>
        </Card>
      )}
      <DangerConfirm
        open={confirm}
        onOpenChange={setConfirm}
        title={t("settings.deleteTitle", { name: app.name })}
        description={t("settings.deleteHint")}
        confirmName={app.name}
        confirmLabel={t("settings.delete")}
        onConfirm={async () => {
          try {
            await remove.mutateAsync(undefined);
          } catch (e) {
            // the dialog stays open and shows why (the translated text)
            throw new Error(errorMessage(e));
          }
          setConfirm(false);
          router.push("/connectors");
        }}
      />
    </Stack>
  );
}
