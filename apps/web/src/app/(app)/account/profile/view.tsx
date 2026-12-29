"use client";

import {
  AVATAR_UPLOAD_ACCEPT,
  Avatar,
  Button,
  Field,
  FileButton,
  FormSection,
  Icon,
  Input,
  SettingsPage,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { FormError } from "../../../../components/form-error";
import { useAccountNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { ApiClientError } from "../../../../lib/api";
import type { AuthSource } from "../../../../lib/auth-sources";
import { cropAvatar } from "../../../../lib/avatar-crop";
import { splitSource } from "../../../../lib/identities";
import { patchProfile, uploadAccountAvatar } from "../../../../lib/profile";
import { authSourcesQuery } from "../../../../lib/query/auth";
import { retryOnMountOf } from "../../../../lib/query/client";
import { keys } from "../../../../lib/query/keys";
import { cachedMembersKeys } from "../../../../lib/query/members";
import { useAppMutation } from "../../../../lib/query/mutation";
import { meQuery } from "../../../../lib/query/shell";
import type { Account } from "../../../../lib/session";
import { useErrorMessage } from "../../../../lib/use-error-message";

/** The kernel's limit on a display name, in code points. */
const NAME_MAX = 64;

const lengthOf = (s: string) => [...s].length;

/**
 * What a profile change refreshes: `me`, every cached members list, and the admin accounts list
 * (the person's row shows the name and avatar there too).
 */
const profileKeys = (qc: QueryClient) => [
  keys.account("self").me(),
  ...cachedMembersKeys(qc),
  keys.deployment().adminAccountsAll(),
];

/**
 * The words for an identity source key (`lark:t1`): its sign-in source's label (the localized Lark name) when
 * the deployment offers it, else the plugin name; never the tenant.
 */
function sourceLabel(source: string, sources: AuthSource[] | undefined, locale: string): string {
  const plugin = splitSource(source).plugin;
  const known = sources?.find((s) => s.plugin === plugin);
  if (known === undefined) return plugin;
  return locale === "zh" ? known.label.zh : known.label.en;
}

/**
 * `/account/profile`: the person's name and avatar (SettingsPage). An avatar change saves at once
 * (a picked image is cropped square, uploaded, then named in the profile; the remove button sends `null`); the
 * name saves from the action row. Both refresh what shows the person ({@link profileKeys}).
 */
export default function ProfileView() {
  const me = useQuery(meQuery()).data;
  if (me === undefined) return null;
  return <ProfileForm account={me.account} />;
}

function ProfileForm({ account }: { account: Account }) {
  const scope = usePagePath("home");
  const pw = usePathWord("home");
  const t = useTranslations("profile");
  const tc = useTranslations("common");
  const locale = useLocale();
  const sourcesQ = authSourcesQuery();
  const sources = useQuery({ ...sourcesQ, retryOnMount: retryOnMountOf(sourcesQ.queryKey) }).data;
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const nav = useAccountNav();
  const qc = useQueryClient();
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [storageOff, setStorageOff] = useState(false);
  const [uploading, setUploading] = useState(false);

  const save = useAppMutation({
    fn: patchProfile,
    invalidates: () => profileKeys(qc),
  });

  // register, upload to storage, then name the upload in the profile
  const saveUpload = useAppMutation({
    fn: async (square: Blob) =>
      patchProfile({ avatar: { kind: "upload", ...(await uploadAccountAvatar(square)) } }),
    invalidates: () => profileKeys(qc),
  });

  const name = draft ?? account.displayName;
  const trimmed = name.trim();
  const tooLong = lengthOf(trimmed) > NAME_MAX;
  const dirty = trimmed !== account.displayName;
  let nameError: string | undefined;
  if (trimmed === "") nameError = t("nameRequired");
  else if (tooLong) nameError = t("nameTooLong", { max: NAME_MAX });
  const busy = save.isPending || uploading;

  async function saveName() {
    if (nameError !== undefined) return;
    try {
      await save.mutateAsync({ displayName: trimmed });
      setDraft(undefined);
      toast.success(t("saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  async function onUpload(file: File) {
    setAvatarError(null);
    // the picker's `accept` is a hint only: a dropped or forced file is checked here
    if (!AVATAR_UPLOAD_ACCEPT.split(",").includes(file.type)) {
      setAvatarError(t("uploadType"));
      return;
    }
    setUploading(true);
    try {
      const square = await cropAvatar(file);
      await saveUpload.mutateAsync(square);
      toast.success(t("avatarSaved"));
    } catch (e) {
      if (e instanceof ApiClientError && e.code === "storage.unavailable") setStorageOff(true);
      else setAvatarError(e instanceof ApiClientError ? errorMessage(e) : t("uploadFailed"));
    } finally {
      setUploading(false);
    }
  }

  async function onRemove() {
    setAvatarError(null);
    try {
      await save.mutateAsync({ avatar: null });
      toast.success(t("avatarRemoved"));
    } catch (e) {
      setAvatarError(errorMessage(e));
    }
  }

  const source = account.avatarSource;
  const hasAvatar = account.avatarUrl !== null;
  let avatarHint: string;
  if (storageOff) avatarHint = t("uploadOff");
  else if (source?.kind === "identity") {
    avatarHint = t("fromSourceHint", { source: sourceLabel(source.source, sources, locale) });
  } else avatarHint = t("avatarHint");
  return (
    <SettingsPage
      header={{
        path: [...scope, pw("profile")],
        title: t("title"),
      }}
      nav={nav}
      activeNav="profile"
      {...(dirty
        ? {
            actionRow: {
              unsaved: 1,
              ...(nameError === undefined ? {} : { errors: 1 }),
              cancel: { label: tc("cancel"), onSelect: () => setDraft(undefined) },
              primary: {
                label: t("save"),
                onSelect: () => void saveName(),
                loading: save.isPending && !uploading,
                disabled: nameError !== undefined || busy,
              },
            },
          }
        : {})}
    >
      <FormSection id="profile" title={t("section")} description={t("description")}>
        {/* biome-ignore lint/a11y/useSemanticElements: fieldset has browser default styles; apps/web writes none */}
        <div role="group" aria-label={t("avatarLabel")}>
          <Stack gap={8}>
            <Text variant="body">{t("avatarLabel")}</Text>
            <Stack direction="row" gap={16} align="center">
              <Avatar
                shape="circle"
                size={64}
                name={account.displayName}
                value={account.avatarUrl ? { kind: "image", src: account.avatarUrl } : null}
              />
              <Stack gap={8}>
                <Stack gap={8} direction="row" wrap>
                  <FileButton
                    showLabel
                    label={hasAvatar ? t("replace") : t("upload")}
                    accept={AVATAR_UPLOAD_ACCEPT}
                    icon={<Icon name="upload" size={14} />}
                    disabled={busy || storageOff}
                    onFiles={([file]) => {
                      if (file !== undefined) void onUpload(file);
                    }}
                  />
                  {source?.kind === "upload" ? (
                    <Button disabled={busy} onClick={() => void onRemove()}>
                      {t("remove")}
                    </Button>
                  ) : null}
                </Stack>
                <Text variant="prose" tone="muted">
                  {avatarHint}
                </Text>
              </Stack>
            </Stack>
            {avatarError !== null ? <FormError message={avatarError} /> : null}
          </Stack>
        </div>
        <Field
          label={t("nameLabel")}
          required
          count={{ value: lengthOf(trimmed), max: NAME_MAX }}
          {...(nameError === undefined ? {} : { error: nameError })}
        >
          <Input name="displayName" value={name} onChange={(e) => setDraft(e.target.value)} />
        </Field>
      </FormSection>
    </SettingsPage>
  );
}
