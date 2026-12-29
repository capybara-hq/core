"use client";

import {
  AuthPage,
  Button,
  Card,
  Disclosure as Expandable,
  Field,
  type FieldShape,
  Input,
  KeyValue,
  Select,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { DeviceIdentity } from "../../../../components/DeviceIdentity";
import { FormError } from "../../../../components/form-error";
import { useRouter } from "../../../../i18n/navigation";
import { ApiClientError } from "../../../../lib/api";
import { loginPathFor } from "../../../../lib/auth-sources";
import { navigateBrowser } from "../../../../lib/browser";
import { displayNameOf } from "../../../../lib/catalog";
import {
  codeParam,
  confirmDevice,
  type DeviceChoice,
  type DeviceConfirmInput,
  type DeviceProviderChoice,
  defaultDeviceOrg,
  denyDevice,
  normalizeUserCode,
  osLabel,
  type PendingMachine,
} from "../../../../lib/device-sign-in";
import { isDeviceName } from "../../../../lib/devices";
import { usePreferences } from "../../../../lib/preferences";
import { retryOnMountOf } from "../../../../lib/query/client";
import { deviceProvidersQuery, pendingDeviceQuery } from "../../../../lib/query/device-sign-in";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { maybeMeQuery } from "../../../../lib/query/shell";
import { HOME_PATH } from "../../../../lib/routes";
import type { Me } from "../../../../lib/session";
import { useErrorMessage } from "../../../../lib/use-error-message";

/** No session or an expired one (apiFetch tried one refresh): sign in and come back here. */
const needsLogin = (e: unknown) => e instanceof ApiClientError && e.status === 401;

/**
 * The code is unknown, expired or no longer available for delivery. An earlier confirmation
 * might have succeeded in another tab, so a missing receipt needs reconciliation.
 */
const startOver = (e: unknown) =>
  e instanceof ApiClientError &&
  (e.code === "device_sign_in.code_invalid" ||
    e.code === "device_sign_in.expired" ||
    e.code === "device_sign_in.unavailable");

/** This page's address for a code, keeping the link's `org`. */
const linkPath = (code: string, org: string | undefined) =>
  `/devices/link?code=${code}${org === undefined ? "" : `&org=${encodeURIComponent(org)}`}`;

/** The `新建设备` choice of the device select (a device id is a uuid, never this). */
const NEW = "new";

/** The confirm card while it loads: the code, the machine's rows, org, device and name. */
const LOADING_FIELDS: FieldShape[] = [
  { control: "text" },
  { control: "key-value", rows: 3, keyWidth: "10ch" },
  { control: "select" },
  { control: "select" },
  { control: "select" },
  { control: "input" },
];

/** What confirming allows (static: the loading card shows it too). */
function Disclosure() {
  const t = useTranslations("deviceLink");
  return (
    <Card tone="danger">
      <div role="note">
        <Text tone="warn">{t("disclosure")}</Text>
      </div>
    </Card>
  );
}

/**
 * `/devices/link`: confirm a machine's `capybara-device login` (AuthPage; environments spec §6.2,
 * §13.3). The code stands out for comparison with the terminal, then the machine (name, system,
 * program version), the org, the dial-in provider (hidden when the org has exactly one), the
 * device (a new device named after the machine by default, or one of the person's devices of that
 * provider in that org) and the disclosure; then confirm or decline.
 * Without a code the page asks for the one the terminal shows.
 */
export default function DeviceLinkView({
  code: raw,
  org,
}: {
  code: string;
  org?: string | undefined;
}) {
  const code = codeParam(raw);
  if (code === "") return <EnterCode org={org} />;
  return <ConfirmDevice key={code} code={code} org={org} />;
}

/** No `?code=`: the person types the code the terminal shows. */
function EnterCode({ org }: { org?: string | undefined }) {
  const t = useTranslations("deviceLink");
  const router = useRouter();
  const preferences = usePreferences();
  const [value, setValue] = useState("");
  const code = normalizeUserCode(value);
  const submit = () => {
    if (code !== null) router.replace(linkPath(code, org));
  };
  return (
    <AuthPage title={t("enterTitle")} subtitle={t("enterSubtitle")} preferences={preferences}>
      <form
        method="post"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Stack gap={16}>
          <Field label={t("code")} help={t("codeHelp")}>
            <Input
              value={value}
              autoFocus
              autoComplete="off"
              maxLength={16}
              placeholder="XXXX-XXXX"
              onChange={(e) => setValue(e.target.value)}
            />
          </Field>
          <Button type="submit" variant="primary" density="prominent" disabled={code === null}>
            {t("continue")}
          </Button>
        </Stack>
      </form>
    </AuthPage>
  );
}

type Outcome =
  | { kind: "confirmed"; orgId: string; deviceId: string; machineId: string; created: boolean }
  | { kind: "replacement"; orgId: string; deviceId: string; machineId: string }
  | { kind: "unverified"; reviewed?: { orgId: string; deviceId: string; machineId: string } }
  | { kind: "denied" };

function OutcomePanel({
  outcome,
  currentOrgId,
  preferences,
  home,
}: {
  outcome: Outcome;
  currentOrgId: string | null | undefined;
  preferences: ReturnType<typeof usePreferences>;
  home: () => void;
}) {
  const t = useTranslations("deviceLink");
  const panel = (
    {
      confirmed: { title: t("doneTitle"), subtitle: t("doneHint"), result: { tone: "success" } },
      replacement: { title: t("approvedTitle"), subtitle: t("approvedHint") },
      denied: { title: t("deniedTitle"), subtitle: t("deniedHint"), result: { tone: "neutral" } },
      unverified: {
        title: t("reconcileTitle"),
        subtitle:
          "reviewed" in outcome && outcome.reviewed
            ? t("reconcileReplacementHint")
            : t("reconcileHint"),
        result: { tone: "danger" },
      },
    } as const
  )[outcome.kind];

  let identityBlock = null;
  if (outcome.kind === "confirmed") {
    identityBlock = (
      <Expandable summary={t("recoverySummary")}>
        <Stack gap={12}>
          {outcome.created && <Text variant="prose">{t("lostDelivery")}</Text>}
          <DeviceIdentity
            orgId={outcome.orgId}
            deviceId={outcome.deviceId}
            machineId={outcome.machineId}
          />
        </Stack>
      </Expandable>
    );
  } else if ("machineId" in outcome) {
    identityBlock = (
      <DeviceIdentity
        orgId={outcome.orgId}
        deviceId={outcome.deviceId}
        machineId={outcome.machineId}
        machineRole="predecessor"
      />
    );
  } else if (outcome.kind === "unverified" && outcome.reviewed) {
    identityBlock = <DeviceIdentity {...outcome.reviewed} machineRole="predecessor" />;
  }

  return (
    <AuthPage {...panel} preferences={preferences}>
      <Stack gap={12}>
        {identityBlock}
        {outcome.kind === "confirmed" && currentOrgId === outcome.orgId ? (
          <Button
            variant="primary"
            density="prominent"
            onClick={() => navigateBrowser(`/devices/${encodeURIComponent(outcome.deviceId)}`)}
          >
            {t("openDevice")}
          </Button>
        ) : (
          <Button variant="primary" density="prominent" onClick={home}>
            {t("goHome")}
          </Button>
        )}
      </Stack>
    </AuthPage>
  );
}

function ConfirmDevice({ code, org }: { code: string; org?: string | undefined }) {
  const t = useTranslations("deviceLink");
  const tc = useTranslations("common");
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const preferences = usePreferences();
  const pendingQ = pendingDeviceQuery(code);
  const pending = useQuery({ ...pendingQ, retryOnMount: retryOnMountOf(pendingQ.queryKey) });
  const meQ = maybeMeQuery();
  const me = useQuery({ ...meQ, retryOnMount: retryOnMountOf(meQ.queryKey) });
  const [outcome, setOutcome] = useState<Outcome>();
  // A confirm or deny that found the code unusable meanwhile.
  const [gone, setGone] = useState<unknown>();
  const here = linkPath(code, org);
  // Into the workspace: a full navigation, so its layout's import map runs (server-rendered)
  const home = () => navigateBrowser(HOME_PATH);

  // A refused read or action that needs a new session signs in again, back here.
  const onFailure = (e: unknown): string | undefined => {
    if (needsLogin(e)) router.replace(loginPathFor(here));
    else if (startOver(e)) setGone(e);
    else return errorMessage(e);
    return undefined;
  };

  // Signed out in the browser (the session ended after the layout let the page through).
  const signedOut = me.data === null || (pending.data === undefined && needsLogin(pending.error));
  useEffect(() => {
    if (signedOut) router.replace(loginPathFor(here));
  }, [signedOut, router, here]);
  if (signedOut) return null;

  const failure =
    gone ??
    (pending.data === undefined ? pending.error : null) ??
    (me.data === undefined ? me.error : null);
  if (failure) {
    const over = startOver(failure);
    return (
      <AuthPage
        title={over ? t("invalidTitle") : t("title")}
        {...(over ? { subtitle: t("invalidHint") } : {})}
        result={{ tone: "danger" }}
        preferences={preferences}
      >
        <FormError message={errorMessage(failure)} />
        {!over && (
          <Button
            variant="primary"
            density="prominent"
            onClick={() => {
              if (pending.error) void pending.refetch();
              if (me.error) void me.refetch();
            }}
          >
            {tc("retry")}
          </Button>
        )}
        <Button density="prominent" onClick={home}>
          {t("goHome")}
        </Button>
      </AuthPage>
    );
  }
  if (outcome !== undefined) {
    return (
      <OutcomePanel
        outcome={outcome}
        currentOrgId={me.data?.currentOrgId}
        preferences={preferences}
        home={home}
      />
    );
  }
  if (pending.data === undefined || me.data === undefined || me.data === null) {
    return (
      <AuthPage
        title={t("title")}
        subtitle={t("subtitle")}
        preferences={preferences}
        // the disclosure is static: it renders for real; then 确认连接 and 拒绝
        loading={{ fields: LOADING_FIELDS, note: <Disclosure />, buttons: 2 }}
      />
    );
  }
  return (
    <AuthPage title={t("title")} subtitle={t("subtitle")} preferences={preferences}>
      <ConfirmForm
        code={code}
        machine={pending.data.machine}
        me={me.data}
        org={org}
        onFailure={onFailure}
        onDone={setOutcome}
      />
    </AuthPage>
  );
}

function resolveConfirmResponse(
  r: Awaited<ReturnType<typeof confirmDevice>>,
  orgId: string,
  target: string,
  selected: DeviceChoice | undefined,
  unverified: Outcome,
): Outcome {
  if (selected?.selection) {
    if (
      r &&
      "pending" in r &&
      r.pending === true &&
      r.deviceId === selected.id &&
      r.predecessorId === selected.machineId
    ) {
      return { kind: "replacement", orgId, deviceId: r.deviceId, machineId: r.predecessorId };
    }
    return unverified;
  }
  if (
    r &&
    "machineId" in r &&
    r.machineId &&
    r.deviceId &&
    (target === NEW || r.deviceId === target)
  ) {
    return {
      kind: "confirmed",
      orgId,
      deviceId: r.deviceId,
      machineId: r.machineId,
      created: target === NEW,
    };
  }
  return unverified;
}

type ProviderListData = { providers: DeviceProviderChoice[]; requiredProtocol?: string };
type ProviderEntry = ProviderListData["providers"][number];

function ProviderDeviceFields({
  providersRead,
  providers,
  provider,
  devices,
  canCreate,
  target,
  busy,
  onSelectProvider,
  onSelectTarget,
}: {
  providersRead: { error: unknown; data: ProviderListData | undefined };
  providers: ProviderEntry[];
  provider: ProviderEntry | undefined;
  devices: DeviceChoice[];
  canCreate: boolean;
  target: string | undefined;
  busy: boolean;
  onSelectProvider: (plugin: string) => void;
  onSelectTarget: (next: typeof NEW | (DeviceChoice & { provider: string }) | null) => void;
}) {
  const t = useTranslations("deviceLink");
  const locale = useLocale();
  const errorMessage = useErrorMessage();
  if (providersRead.error !== null && providersRead.data === undefined) {
    return <FormError message={errorMessage(providersRead.error)} />;
  }
  if (providersRead.data !== undefined && provider === undefined) {
    return (
      <Text variant="prose" tone="muted">
        {providersRead.data.requiredProtocol
          ? t("updateProgram", { protocol: providersRead.data.requiredProtocol })
          : t("noProvider")}
      </Text>
    );
  }
  if (provider === undefined) return null;
  return (
    <>
      {providers.length > 1 && (
        <Field label={t("provider")}>
          <Select
            value={provider.plugin}
            disabled={busy}
            onChange={(e) => onSelectProvider(e.target.value)}
            options={providers.map((p) => ({
              value: p.plugin,
              label: displayNameOf({ name: p.plugin, displayName: p.displayName }, locale),
            }))}
          />
        </Field>
      )}
      <Field label={t("device")}>
        <Select
          value={target ?? ""}
          placeholder={t("device")}
          disabled={busy}
          onChange={(e) => {
            if (e.target.value === NEW) {
              onSelectTarget(NEW);
              return;
            }
            const d = devices.find((item) => item.id === e.target.value);
            onSelectTarget(d ? { ...d, provider: provider.plugin } : null);
          }}
          options={[
            ...(canCreate ? [{ value: NEW, label: t("newDevice") }] : []),
            ...devices.map((d) => ({
              value: d.id,
              label: d.attach ? t("attachOption", { name: d.name }) : d.name,
            })),
          ]}
        />
      </Field>
    </>
  );
}

function ConfirmForm({
  code,
  machine,
  me,
  org,
  onFailure,
  onDone,
}: {
  code: string;
  machine: PendingMachine;
  me: Me;
  org?: string | undefined;
  onFailure(e: unknown): string | undefined;
  onDone(o: Outcome): void;
}) {
  const t = useTranslations("deviceLink");
  const te = useTranslations("devices");
  const memberships = me.memberships;
  const [orgId, setOrgId] = useState(() =>
    // the `org` of the link, when the person is in it; else their default
    org !== undefined && memberships.some((m) => m.orgId === org) ? org : defaultDeviceOrg(me),
  );
  const [chosenProvider, setChosenProvider] = useState<string>();
  const [choice, setTarget] = useState<typeof NEW | (DeviceChoice & { provider: string }) | null>(
    NEW,
  );
  const [name, setName] = useState(machine.name);
  const [error, setError] = useState<string>();
  const providersQ = deviceProvidersQuery(orgId ?? "", code);
  const providersRead = useQuery({
    ...providersQ,
    enabled: orgId !== undefined,
    retryOnMount: retryOnMountOf(providersQ.queryKey),
  });
  const providers = providersRead.data?.providers ?? [];
  // the person's choice while it is still offered, else the first provider
  const provider = providers.find((p) => p.plugin === chosenProvider) ?? providers[0];
  const devices = provider?.devices ?? [];
  const canCreate = provider !== undefined && provider.canCreate !== false;
  // Pin the displayed snapshot. A refresh cannot silently pick a successor or a new device.
  const selected =
    choice === NEW || !choice
      ? undefined
      : devices.find(
          (d) =>
            choice.provider === provider?.plugin &&
            d.id === choice.id &&
            d.machineId === choice.machineId &&
            d.selection === choice.selection &&
            d.attach === choice.attach &&
            d.name === choice.name,
        );
  const stale = choice !== NEW && !selected;
  useEffect(() => {
    if (stale) setTarget(null);
  }, [stale]);
  const target = choice === NEW && canCreate ? NEW : selected?.id;
  const confirm = useAppMutation({
    fn: (input: DeviceConfirmInput) => confirmDevice(input),
    invalidates: (input) => [
      keys.org(input.orgId).devices(),
      keys.deployment().deviceProviders(input.orgId, input.userCode),
    ],
  });
  const deny = useAppMutation({ fn: () => denyDevice(code), invalidates: () => [] });
  const busy = confirm.isPending || deny.isPending;
  const valid =
    orgId !== undefined &&
    provider !== undefined &&
    target !== undefined &&
    (!selected ||
      (selected.machineId === undefined && selected.selection === undefined) ||
      Boolean(selected.machineId && selected.selection)) &&
    !providersRead.isError &&
    !providersRead.isFetching &&
    (target !== NEW || isDeviceName(name));

  const onConfirm = async () => {
    if (orgId === undefined || provider === undefined || target === undefined || !valid || busy)
      return;
    setError(undefined);
    const input: DeviceConfirmInput =
      target === NEW
        ? { userCode: code, orgId, provider: provider.plugin, name: name.trim() }
        : {
            userCode: code,
            orgId,
            provider: provider.plugin,
            deviceId: target,
            ...(selected?.selection && { selection: selected.selection }),
          };
    // What the person reviewed: an uncertain replacement still names it, and never a later machine.
    const unverified: Outcome = {
      kind: "unverified",
      ...(selected?.selection &&
        selected.machineId && {
          reviewed: { orgId, deviceId: selected.id, machineId: selected.machineId },
        }),
    };
    try {
      const r = await confirm.mutateAsync(input);
      onDone(resolveConfirmResponse(r, orgId, target, selected, unverified));
    } catch (e) {
      if (!(e instanceof ApiClientError) || e.status === 0 || (e.status >= 500 && !startOver(e)))
        onDone(unverified);
      else setError(onFailure(e));
    }
  };
  const onDeny = async () => {
    if (busy) return;
    setError(undefined);
    try {
      await deny.mutateAsync(undefined);
      onDone({ kind: "denied" });
    } catch (e) {
      setError(onFailure(e));
    }
  };

  return (
    <Stack gap={16}>
      <Stack gap={8}>
        <Text variant="h1" as="p">
          {code}
        </Text>
        <KeyValue
          keyWidth="10ch"
          rows={[
            { k: t("machine"), v: machine.name },
            { k: t("system"), v: `${osLabel(machine.os)} · ${machine.arch}` },
            { k: t("programVersion"), v: versionLabel(machine.programVersion) },
          ]}
        />
      </Stack>
      {orgId === undefined ? (
        <Text variant="prose" tone="muted">
          {t("noOrg")}
        </Text>
      ) : (
        <Stack gap={12}>
          <Field label={t("org")}>
            <Select
              value={orgId}
              disabled={busy}
              onChange={(e) => {
                setOrgId(e.target.value);
                setChosenProvider(undefined);
                setTarget(NEW);
              }}
              options={memberships.map((m) => ({ value: m.orgId, label: m.name }))}
            />
          </Field>
          <ProviderDeviceFields
            providersRead={providersRead}
            providers={providers}
            provider={provider}
            devices={devices}
            canCreate={canCreate}
            target={target}
            busy={busy}
            onSelectProvider={(plugin) => {
              setChosenProvider(plugin);
              setTarget(NEW);
            }}
            onSelectTarget={setTarget}
          />
          {stale && (
            <Text variant="prose" tone="warn">
              {t("reviewAgain")}
            </Text>
          )}
          {selected?.attach && <Text variant="prose">{t("attachHint")}</Text>}
          {selected?.machineId && (
            <>
              <DeviceIdentity
                orgId={orgId}
                deviceId={selected.id}
                machineId={selected.machineId}
                machineRole="predecessor"
              />
              <Text variant="prose">{t("reviewHint")}</Text>
            </>
          )}
          {provider !== undefined && target === NEW && (
            <Field label={t("name")} required help={te("create.nameHelp")}>
              <Input
                value={name}
                maxLength={64}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
          )}
        </Stack>
      )}
      <Disclosure />
      {error !== undefined && <FormError message={error} />}
      <Stack gap={8}>
        <Button
          variant="primary"
          density="prominent"
          loading={confirm.isPending}
          disabled={!valid || busy}
          onClick={() => void onConfirm()}
        >
          {t("confirm")}
        </Button>
        <Button
          density="prominent"
          loading={deny.isPending}
          disabled={busy}
          onClick={() => void onDeny()}
        >
          {t("deny")}
        </Button>
      </Stack>
    </Stack>
  );
}
