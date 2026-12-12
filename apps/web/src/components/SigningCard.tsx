"use client";
import { Button, Checkbox, Field, SigningPrompt, Stack, Text, Textarea } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../lib/api";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { delegationsQuery } from "../lib/query/signing";
import {
  assertSignature,
  canOfferConsent,
  type DelegationScope,
  type OutsideExec,
  requestDelegation,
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
  device?: string | undefined;
  exec?: OutsideExec | undefined;
  completed?: boolean;
  projectReason?: "missing" | "failed";
  projectName?: string;
  onSigned?: (request: SigningRequest) => void;
  onDismiss?: () => void;
  onDecline?: () => void;
  submit?: (approval: SignedApproval) => Promise<void>;
};

function scopeOf(subject: string): DelegationScope {
  return JSON.parse(subject);
}
function scopeText(scope: DelegationScope, t: ReturnType<typeof useTranslations<"signing">>) {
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
    ...(scope.serviceScopes ? [`${t("scopeLabel")} · ${JSON.stringify(scope.serviceScopes)}`] : []),
    ...(scope.expiresAt ? [`${t("expiry")} · ${new Date(scope.expiresAt).toISOString()}`] : []),
  ].join("\n");
}
const lines = (s: string) =>
  s
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean);

export function SigningCard({
  orgId,
  request: original,
  dialog = false,
  embedded = false,
  customize,
  device,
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
  const scope = s.kind === "delegation" ? scopeOf(s.subject) : null;
  const [directories, setDirectories] = useState(scope?.directories?.join("\n") ?? "");
  const [hosts, setHosts] = useState(scope?.hosts?.join("\n") ?? "");
  const dirty =
    scope &&
    (directories !== (scope.directories ?? []).join("\n") ||
      hosts !== (scope.hosts ?? []).join("\n"));
  const existing = useQuery({
    ...delegationsQuery(orgId, s.deviceId),
    enabled: !!scope && !completed,
    retry: false,
  });
  const prior =
    scope &&
    existing.data?.delegations.find((d) => {
      const old = scopeOf(d.statement.subject);
      return scope.taskId
        ? old.taskId === scope.taskId
        : old.conversationId === scope.conversationId;
    });
  const update = useAppMutation({
    fn: (outside: boolean) => {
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
      setRequest(r);
      setState("pending");
    },
    onError: () => setState("error"),
  });
  const sign = useAppMutation({
    fn: async () => {
      if (s.orgId !== orgId) throw new Error("Wrong organization");
      const approval = await signStatement(request, exec);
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
    onError: (e) =>
      setState(e.name === "NotAllowedError" || e.name === "AbortError" ? "cancelled" : "error"),
  });
  const machine = s.kind === "machine-consent";
  if (machine && !canOfferConsent(request)) return null;
  if (hidden && !completed) return <Button onClick={() => setHidden(false)}>{t("review")}</Button>;
  const expired = statementChallengeExpired(request);
  const busy = state === "waiting" || update.isPending;
  const outside = scope?.kinds.includes("outside-sandbox") ?? false;
  const rows = exec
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
    : [];
  const signed = completed || state === "signed";
  const failed = state === "error" || expired || !s.text?.[lang] || (!!scope && existing.isError);
  return (
    <SigningPrompt
      dialog={dialog}
      embedded={embedded}
      title={t(
        machine
          ? "allow"
          : scope
            ? prior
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
      device={device ?? s.deviceId}
      context={projectName ?? request.projectName ?? ""}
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
      status={t(signed ? "done" : expired ? "expired" : failed ? "problem" : state)}
      action={t(machine ? "allow" : "sign")}
      dismiss={t(onDecline ? "decline" : dialog ? "cancel" : "later")}
      disabled={busy || !!dirty || !s.text?.[lang] || expired || (!!scope && !existing.data)}
      onDismiss={onDecline ?? onDismiss ?? (() => setHidden(true))}
      onSign={() => {
        setState("waiting");
        sign.mutate(undefined);
      }}
    >
      {scope && (
        <Stack gap={8}>
          {prior && (
            <>
              <Text variant="h3">{t("previous")}</Text>
              <Text pre>{scopeText(scopeOf(prior.statement.subject), t)}</Text>
            </>
          )}
          <Text variant="h3">{t("next")}</Text>
          <Text pre>{scopeText(scope, t)}</Text>
          {customize && (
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
  request: SigningRequest;
  customize: boolean;
  resolve: (r: SigningRequest | null) => void;
};
type Proof = { signingRequestId: string; conversationId?: string };
/** Keep the originating mutation pending while the person reviews the actual statement.
 * A refusal may reserve a conversation id. Only replay the same operation, once. */
export function useSigningRetry(orgId: string) {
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
  async function retry<T>(send: (proof?: Proof) => Promise<T>, taskId?: string): Promise<T> {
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
        current.current = { request, customize, resolve };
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
        request={review.request}
        customize={review.customize}
        dialog
        onSigned={finish}
        onDismiss={() => finish(null)}
      />
    ) : null,
  };
}
