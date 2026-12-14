"use client";
import { Button, Checkbox, Field, SigningPrompt, Stack, Text, Textarea } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiClientError } from "../lib/api";
import { automationQuery } from "../lib/query/automations";
import { conversationQuery } from "../lib/query/conversation";
import { devicesQuery } from "../lib/query/devices";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { delegationsQuery, machineKeysQuery, signingKeysQuery } from "../lib/query/signing";
import {
  assertSignature,
  canonical,
  delegationScope,
  eligibleConsent,
  machineSubject,
  matchesContext,
  matchesDelegation,
  type OutsideExec,
  requestDelegation,
  reviewDelegation,
  type SignedApproval,
  type SigningRequest,
  signStatement,
  statementChallengeExpired,
} from "../lib/signing";

type Props = {
  orgId: string;
  request: SigningRequest;
  dialog?: boolean;
  embedded?: boolean;
  customize?: boolean;
  deviceId?: string | undefined;
  conversationId?: string | undefined;
  taskId?: string | undefined;
  exec?: OutsideExec | undefined;
  completed?: boolean;
  projectReason?: "missing" | "failed";
  projectName?: string;
  onSigned?: (request: SigningRequest) => void;
  onDismiss?: () => void;
  onDecline?: () => void;
  submit?: (approval: SignedApproval) => Promise<void>;
};

function scopeText(
  scope: NonNullable<ReturnType<typeof delegationScope>>,
  t: ReturnType<typeof useTranslations<"signing">>,
) {
  return [
    ...scope.kinds.map((k) =>
      k === "outside-sandbox"
        ? t("outsideKind")
        : k === "directory"
          ? `${t("directories")} · ${scope.directories?.join(", ") || t("none")}`
          : k === "private-host"
            ? `${t("hosts")} · ${scope.hosts?.join(", ")}`
            : `${t("services")} · ${scope.services?.join(", ")}`,
    ),
    ...(scope.serviceScopes ? [`${t("scopeLabel")} · ${canonical(scope.serviceScopes)}`] : []),
    `${t("starts")} · ${new Date(scope.notBefore).toISOString()}`,
    `${t("expiry")} · ${new Date(scope.expiresAt).toISOString()}`,
  ].join("\n");
}
const lines = (s: string) =>
  s
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean);

// The origin is browser-owned. Render the review only once it can be checked.
const subscribe = () => () => {};
const browser = () => true;
const server = () => false;
export function SigningCard(props: Props) {
  const ready = useSyncExternalStore(subscribe, browser, server);
  return ready ? <StatementReview {...props} /> : null;
}
function StatementReview({
  orgId,
  request: original,
  dialog = false,
  embedded = false,
  customize,
  deviceId,
  conversationId,
  taskId,
  exec,
  completed,
  projectReason,
  projectName,
  onSigned,
  onDismiss,
  onDecline,
  submit,
}: Props) {
  const t = useTranslations("signing");
  const lang = useLocale() === "zh" ? "zh" : "en";
  const [request, setRequest] = useState(() => structuredClone(original));
  const [state, setState] = useState<"pending" | "waiting" | "cancelled" | "signed" | "error">(
    "pending",
  );
  const [hidden, setHidden] = useState(false);
  const { statement: s } = request;
  const devices = useQuery({ ...devicesQuery(orgId), retry: false });
  const name = devices.data?.items.find((d) => d.id === s.deviceId)?.name;
  const qc = useQueryClient();
  const conversation = useQuery({
    ...conversationQuery(orgId, conversationId ?? ""),
    enabled: !!conversationId,
    retry: false,
  });
  const scope = s.kind === "delegation" ? delegationScope(s) : null;
  // Only the device list has no originating action. Resolve its task against the device in view.
  const taskLookup = taskId ?? (embedded ? scope?.taskId : undefined);
  const task = useQuery({
    ...automationQuery(orgId, taskLookup ?? ""),
    enabled: !!scope && !!taskLookup,
    retry: false,
  });
  const automation = task.data?.task;
  const expected = {
    orgId,
    conversationId,
    taskId: taskId ?? (embedded ? automation?.id : undefined),
    deviceId: conversationId ? (conversation.data?.deviceId ?? "") : (deviceId ?? ""),
  };
  const mismatch =
    !matchesContext(s, expected) ||
    (s.kind === "delegation" &&
      (!matchesDelegation(scope, expected) ||
        (scope?.taskId
          ? task.isError ||
            automation?.id !== scope.taskId ||
            !automation?.name ||
            (automation.deviceId != null && automation.deviceId !== expected.deviceId)
          : conversation.isError ||
            conversation.data?.id !== scope?.conversationId ||
            (!!deviceId && deviceId !== expected.deviceId))));
  const targetName = scope?.taskId
    ? automation?.id === scope.taskId
      ? automation.name
      : ""
    : scope?.conversationId === conversation.data?.id
      ? (conversation.data?.title ?? t("untitled"))
      : "";
  const target = scope
    ? [
        t(scope.taskId ? "taskTarget" : "conversationTarget"),
        targetName,
        scope.taskId ?? scope.conversationId,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const machine = s.kind === "machine-consent";
  const live = useQuery({
    ...machineKeysQuery(orgId, expected.deviceId),
    enabled: machine && !completed && !mismatch,
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });

  const [directories, setDirectories] = useState(scope?.directories?.join("\n") ?? "");
  const [hosts, setHosts] = useState(scope?.hosts?.join("\n") ?? "");
  const dirty =
    scope &&
    (directories !== (scope.directories ?? []).join("\n") ||
      hosts !== (scope.hosts ?? []).join("\n"));
  const existing = useQuery({
    ...delegationsQuery(orgId, expected.deviceId),
    staleTime: 0,
    refetchOnMount: "always",
    enabled: !!scope && !completed && !mismatch,
    retry: false,
  });
  const prior =
    scope &&
    existing.data?.delegations.find((d) => {
      const old = delegationScope(d.statement);
      if (!old) return false;
      return scope.taskId
        ? old.taskId === scope.taskId
        : old.conversationId === scope.conversationId;
    });
  const removed = prior && delegationScope(prior.statement);
  // The account-scoped list cannot show another person's grant changing.
  const [reviewRequired, setReviewRequired] = useState(false);
  const stale =
    !!scope &&
    (reviewRequired ||
      !existing.isFetchedAfterMount ||
      existing.isFetching ||
      existing.isError ||
      existing.data?.delegations.some(
        (d) => !delegationScope(d.statement) || !matchesContext(d.statement, expected),
      ) ||
      (request.replacesOtherAccount
        ? !!prior || request.replacesDelegationId !== undefined
        : (prior?.id ?? null) !== request.replacesDelegationId));
  const update = useAppMutation({
    fn: (outside: boolean | "review") => {
      if (outside === "review") return reviewDelegation(orgId, request.id);
      const roots = lines(directories),
        privateHosts = lines(hosts);
      return requestDelegation(orgId, s.deviceId, {
        ...(scope?.taskId
          ? { taskId: scope.taskId }
          : { conversationId: scope?.conversationId as string }),
        kinds: [
          "directory",
          ...(outside ? ["outside-sandbox" as const] : []),
          ...(privateHosts.length ? ["private-host" as const] : []),
          ...(scope?.services?.length ? ["host-service" as const] : []),
        ],
        ...(roots.length ? { directories: roots } : {}),
        ...(privateHosts.length ? { hosts: privateHosts } : {}),
        ...(scope?.services && { services: scope.services }),
        ...(scope?.serviceScopes && { serviceScopes: scope.serviceScopes }),
        expiresAt: s.expiresAt,
      });
    },
    invalidates: () => [],
    onSuccess: (r) => {
      void existing.refetch();
      setReviewRequired(false);
      setRequest(r);
      setState("pending");
    },
    onError: () => setState("error"),
  });
  const sign = useAppMutation({
    fn: async () => {
      if (mismatch || stale) throw new Error("Stale signing request");
      let candidate = request;
      if (machine) {
        const [pins, account] = await Promise.all([
          live.refetch({ throwOnError: true }),
          qc.fetchQuery({ ...signingKeysQuery(orgId), staleTime: 0, retry: false }),
        ]);
        const m = pins.data;
        if (!m || !eligibleConsent(request, m)) throw new Error("Consent unavailable");
        candidate = {
          ...request,
          allowCredentials: request.allowCredentials.filter((c) =>
            account.keys.some(
              (k) =>
                k.keyId === c.keyId &&
                k.credentialId === c.id &&
                m.keys.some((p) => p.keyId === k.keyId && p.fingerprint === k.fingerprint),
            ),
          ),
        };
      }
      if (scope) {
        const latest = await existing.refetch({ throwOnError: true });
        if (
          !latest.data ||
          canonical(latest.data.delegations) !== canonical(existing.data?.delegations)
        )
          throw new Error("Delegation changed");
      }
      const approval = await signStatement(candidate, expected, exec);
      if (submit) await submit(approval);
      else await assertSignature(orgId, request.id, approval);
    },
    invalidates: () =>
      submit
        ? []
        : [
            keys.org(orgId).deviceSigning(s.deviceId, "signing-requests"),
            ...(scope ? [keys.org(orgId).deviceSigning(s.deviceId, "delegations")] : []),
          ],
    onSuccess: () => {
      setState("signed");
      onSigned?.(request);
    },
    onError: (e) => {
      if (scope && e instanceof ApiClientError && e.status === 409) setReviewRequired(true);
      if (scope) void existing.refetch();
      setState(e.name === "NotAllowedError" || e.name === "AbortError" ? "cancelled" : "error");
    },
  });
  if ((conversationId && conversation.isPending) || (scope && taskLookup && task.isPending))
    return null;
  if (
    machine &&
    !completed &&
    !mismatch &&
    (!live.isFetchedAfterMount || live.isError || !eligibleConsent(request, live.data))
  )
    return null;
  if (hidden && !completed) return <Button onClick={() => setHidden(false)}>{t("review")}</Button>;
  const expired = statementChallengeExpired(request);
  const busy = state === "waiting" || update.isPending;
  const outside = scope?.kinds.includes("outside-sandbox") ?? false;
  const consent = machine || s.kind === "machine-consent-remove" ? machineSubject(s.subject) : null;
  const rows =
    exec && s.kind === "outside-sandbox"
      ? [
          { label: t("cmd"), value: exec.command },
          { label: t("cwd"), value: exec.cwd ?? "—" },
          { label: t("env"), value: Object.keys(exec.env ?? {}).join(", ") || t("none") },
          { label: t("timeout"), value: String(exec.timeoutMs) },
          ...(exec.background
            ? [
                { label: t("output"), value: exec.background.outputPath },
                { label: t("until"), value: new Date(exec.background.retainUntilMs).toISOString() },
              ]
            : []),
        ]
      : consent
        ? [
            { label: t("setting"), value: consent.switch },
            { label: t("services"), value: consent.service },
            { label: t("digest"), value: consent.digest },
            { label: t("entry"), value: consent.entry },
            { label: t("argsDigest"), value: consent.argsDigest },
          ].filter((r): r is { label: string; value: string } => !!r.value)
        : s.kind === "host-call" || s.kind === "host-service"
          ? [
              { label: t("services"), value: s.service ?? "—" },
              { label: t("scopeLabel"), value: canonical(s.scope ?? null) },
              { label: t("digest"), value: s.subject },
            ]
          : scope
            ? []
            : [
                {
                  label: t(
                    s.kind === "directory"
                      ? "directories"
                      : s.kind === "private-host"
                        ? "hosts"
                        : "subject",
                  ),
                  value: s.subject,
                },
              ];
  const signed = completed || state === "signed";
  const failed =
    mismatch || state === "error" || expired || !s.text?.[lang] || (!!scope && existing.isError);
  return (
    <SigningPrompt
      dialog={dialog}
      embedded={embedded}
      title={t(
        machine
          ? "allow"
          : scope
            ? prior || request.replacesOtherAccount
              ? "replacement"
              : "delegate"
            : exec
              ? "command"
              : projectReason === "failed"
                ? "projectFailed"
                : s.kind === "directory" && s.lifetime === "device"
                  ? "project"
                  : submit
                    ? "remove"
                    : "review",
      )}
      device={name && name !== s.deviceId ? `${name} · ${s.deviceId}` : s.deviceId}
      context={scope ? target : (projectName ?? request.projectName ?? "")}
      command={!!exec}
      rows={rows}
      exactLabel={t("exact")}
      statement={s.text?.[lang] ?? ""}
      {...(exec
        ? { notice: t("commandWarning") }
        : projectReason
          ? { notice: t(projectReason) }
          : {})}
      state={signed ? "signed" : failed ? "error" : state}
      status={t(
        signed
          ? "done"
          : mismatch
            ? "mismatch"
            : stale && !existing.isFetching
              ? "stale"
              : expired
                ? "expired"
                : failed
                  ? "problem"
                  : state,
      )}
      action={t(machine ? "allow" : "sign")}
      dismiss={t(onDecline ? "decline" : dialog ? "cancel" : "later")}
      disabled={
        mismatch ||
        stale ||
        busy ||
        !!dirty ||
        !s.text?.[lang] ||
        expired ||
        (!!scope && !existing.data)
      }
      onDismiss={onDecline ?? onDismiss ?? (() => setHidden(true))}
      onSign={() => {
        setState("waiting");
        sign.mutate(undefined);
      }}
    >
      {scope && (
        <Stack gap={8}>
          {request.replacesOtherAccount && <Text>{t("otherAccount")}</Text>}
          {removed && !existing.isError && existing.isFetchedAfterMount && (
            <>
              <Text variant="h3">{t("previous")}</Text>
              <Text pre>{scopeText(removed, t)}</Text>
            </>
          )}
          <Text variant="h3">{t("next")}</Text>
          <Text pre>{scopeText(scope, t)}</Text>
          {stale && !mismatch && !existing.isFetching && !signed && (
            <Button disabled={busy} onClick={() => update.mutate("review")}>
              {t("renew")}
            </Button>
          )}
          {customize && !mismatch && (
            <>
              <Field label={t("directories")} help={t("optional")}>
                <Textarea
                  rows={2}
                  value={directories}
                  disabled={busy}
                  onChange={(e) => setDirectories(e.target.value)}
                />
              </Field>
              <Field label={t("hosts")} help={t("optional")}>
                <Textarea
                  rows={2}
                  value={hosts}
                  disabled={busy}
                  onChange={(e) => setHosts(e.target.value)}
                />
              </Field>
              {dirty && (
                <Button disabled={busy} onClick={() => update.mutate(outside)}>
                  {t("update")}
                </Button>
              )}
              <Checkbox
                checked={outside}
                disabled={busy}
                onChange={(checked) => update.mutate(checked)}
                label={t("optIn")}
              />
            </>
          )}
        </Stack>
      )}
    </SigningPrompt>
  );
}

type Review = {
  taskId: string | undefined;
  conversationId: string | undefined;
  deviceId: string | undefined;
  request: SigningRequest;
  customize: boolean;
  resolve: (r: SigningRequest | null) => void;
};
type Proof = { signingRequestId: string; conversationId?: string };
/** Keep the originating mutation pending while the person reviews the actual statement.
 * A refusal may reserve a conversation id. Only replay the same operation, once. */
export function useSigningRetry(orgId: string, deviceId?: string, conversationId?: string) {
  const current = useRef<Review | null>(null);
  const mounted = useRef(true);
  const [review, setReview] = useState<Review | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      current.current?.resolve(null);
      current.current = null;
    };
  }, []);
  function finish(value: SigningRequest | null) {
    current.current?.resolve(value);
    current.current = null;
    setReview(null);
  }
  const taskRequest = useAppMutation({
    fn: ({ deviceId, taskId }: { deviceId: string; taskId: string }) =>
      requestDelegation(orgId, deviceId, { taskId, kinds: ["directory"] }),
    invalidates: () => [],
  });
  async function retry<T>(
    send: (proof?: Proof) => Promise<T>,
    target: { taskId?: string; deviceId?: string | undefined; conversationId?: string } = {},
  ): Promise<T> {
    const { taskId } = target;
    try {
      return await send();
    } catch (e) {
      if (
        !(e instanceof ApiClientError) ||
        e.status !== 409 ||
        (e.code !== "signature_required" && e.code !== "delegation_required")
      )
        throw e;
      const detail = e.rawDetails[0] as
        | { signingRequest?: SigningRequest; conversationId?: string; deviceId?: string }
        | undefined;
      const customize = e.code === "delegation_required";
      const request =
        detail?.signingRequest ??
        (customize && taskId && detail?.deviceId
          ? await taskRequest.mutateAsync({ deviceId: detail.deviceId, taskId })
          : null);
      if (!request || current.current || !mounted.current) throw e;
      const signed = await new Promise<SigningRequest | null>((resolve) => {
        current.current = {
          request,
          customize,
          resolve,
          taskId,
          conversationId: target.conversationId ?? conversationId,
          deviceId: taskId ? detail?.deviceId : (target.deviceId ?? deviceId),
        };
        setReview(current.current);
      });
      if (!signed || !mounted.current) throw e;
      return send({
        signingRequestId: signed.id,
        ...(detail?.conversationId && { conversationId: detail.conversationId }),
      });
    }
  }
  return {
    retry,
    dialog: review ? (
      <SigningCard
        key={review.request.id}
        orgId={orgId}
        deviceId={review.deviceId}
        conversationId={review.conversationId}
        taskId={review.taskId}
        request={review.request}
        customize={review.customize}
        dialog
        onSigned={finish}
        onDismiss={() => finish(null)}
      />
    ) : null,
  };
}
