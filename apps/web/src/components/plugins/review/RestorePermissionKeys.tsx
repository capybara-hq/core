"use client";

import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  ItemList,
  ItemListItem,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { useId, useState } from "react";
import { ApiClientError } from "../../../lib/api";
import type {
  ExtensionPermissionRestoration,
  ReviewRealm,
  RevisionPermissionReview,
} from "../../../lib/permission-review";
import { useErrorMessage } from "../../../lib/use-error-message";
import { FormError } from "../../form-error";
import { useAcknowledgeLabel } from "./PermissionReview";

export function RestorePermissionKeys({
  review,
  restoration,
  disabled = false,
  pending = false,
  onRestore,
  onRefresh,
}: {
  review: RevisionPermissionReview;
  restoration: ExtensionPermissionRestoration;
  disabled?: boolean;
  pending?: boolean;
  onRestore: (
    keys: string[],
    realms: ReviewRealm[],
    platformCredentialKeys?: string[],
  ) => Promise<void>;
  onRefresh?: () => Promise<unknown>;
}) {
  const t = useTranslations("admin.extensions.approve");
  const common = useTranslations("common");
  const locale = useLocale();
  const acknowledgeLabel = useAcknowledgeLabel();
  const errorMessage = useErrorMessage();
  const description = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const [checked, setChecked] = useState<ReviewRealm[]>([]);
  const [error, setError] = useState<{ message: string; stale: boolean }>();
  const rows = new Map(review.display.rows.map((row) => [row.key, row]));
  const [platformChecked, setPlatformChecked] = useState(false);
  const platformKeys = selected.filter((key) => rows.get(key)?.platformCredential);
  const platformPending = platformKeys.length > 0 && !platformChecked;
  const reviewText = useTranslations("catalog.admin.permissionReview");
  const selectedKeys = new Set(selected);
  const realms = restoration.choices.flatMap(({ key, realm }) =>
    selectedKeys.has(key) && realm !== undefined ? [realm] : [],
  );
  const show = (keys: string[]) => {
    setPlatformChecked(false);
    setSelected(keys);
    setChecked([]);
    setError(undefined);
  };
  const submit = async () => {
    if (
      pending ||
      error?.stale ||
      platformPending ||
      realms.some((realm) => !checked.includes(realm))
    )
      return;
    setError(undefined);
    try {
      if (platformKeys.length) await onRestore(selected, realms, platformKeys);
      else await onRestore(selected, realms);
      show([]);
    } catch (cause) {
      const stale =
        cause instanceof ApiClientError && cause.code === "extension.permission_review_stale";
      setError({ stale, message: stale ? t("stale") : errorMessage(cause) });
    }
  };
  return (
    <Stack gap={8} align="stretch">
      <ItemList label={t("restore.title")} inset="flush">
        {restoration.choices.map(({ key }) => {
          const row = rows.get(key);
          const purpose = locale.startsWith("zh") ? row?.zh : row?.en;
          return (
            <ItemListItem key={key} title={key}>
              <Stack gap={4}>
                {purpose && <Text variant="prose">{purpose}</Text>}
                <Stack direction="row" align="center" wrap>
                  <Badge tone="warn">{t("restore.mark")}</Badge>
                  <Button
                    disabled={disabled || pending}
                    aria-label={t("restore.restoreKey", { key })}
                    onClick={() => show([key])}
                  >
                    {t("restore.action")}
                  </Button>
                </Stack>
              </Stack>
            </ItemListItem>
          );
        })}
      </ItemList>
      {restoration.choices.length > 1 && (
        <Stack direction="row">
          <Button
            disabled={disabled || pending}
            onClick={() => show(restoration.choices.map(({ key }) => key))}
          >
            {t("restore.all")}
          </Button>
        </Stack>
      )}
      <Dialog
        open={selected.length > 0}
        onOpenChange={(open) => {
          if (!open && !pending) show([]);
        }}
        title={t("restore.title")}
        describedBy={description}
        footer={
          <>
            <Button variant="ghost" disabled={pending} onClick={() => show([])}>
              {common("cancel")}
            </Button>
            {error?.stale && onRefresh ? (
              <Button
                onClick={() =>
                  void onRefresh()
                    .then(() => show([]))
                    .catch(() => {})
                }
              >
                {t("refresh")}
              </Button>
            ) : (
              <Button
                variant="primary"
                loading={pending}
                disabled={
                  platformPending ||
                  error?.stale === true ||
                  realms.some((realm) => !checked.includes(realm))
                }
                onClick={() => void submit()}
              >
                {t("restore.confirm")}
              </Button>
            )}
          </>
        }
      >
        <Stack gap={12}>
          <div id={description}>
            <Text variant="prose">{t("restore.consequences")}</Text>
          </div>
          <Stack gap={4}>
            {selected.map((key) => (
              <Text key={key} variant="small" pre>
                {key}
              </Text>
            ))}
          </Stack>
          {platformKeys.length > 0 && (
            <Checkbox
              label={reviewText("platformConsent")}
              checked={platformChecked}
              disabled={pending}
              onChange={setPlatformChecked}
            />
          )}
          {realms.map((realm) => (
            <Checkbox
              key={realm}
              label={acknowledgeLabel([realm])}
              checked={checked.includes(realm)}
              disabled={pending}
              onChange={(value) =>
                setChecked((old) => (value ? [...old, realm] : old.filter((key) => key !== realm)))
              }
            />
          ))}
          {error && <FormError message={error.message} />}
        </Stack>
      </Dialog>
    </Stack>
  );
}
