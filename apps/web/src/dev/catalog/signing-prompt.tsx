"use client";

import {
  AuthPage,
  Body,
  Button,
  Checkbox,
  EmptyState,
  FormSection,
  ItemList,
  ItemListItem,
  ReferenceBlock,
  SigningPrompt,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { SigningRoute } from "./routes";

const device = "MacBook Pro · macOS";
const service = 'browser.preview ("bin/preview")';
const keys = ["6a12-f03d-919e-4b7c", "db80-4e21-0329-bacc"];
const noop = () => {};

export function SigningCatalog({ route }: { route: SigningRoute }) {
  const t = useTranslations("signing");
  const state = route.slice("pages/signing-prompt-".length);
  const [outside, setOutside] = useState(state === "delegation-outside");
  const [second, setSecond] = useState(state === "link-registered");
  const [first, setFirst] = useState(true);
  const common = {
    device,
    state: "pending" as const,
    action: t("sign"),
    dismiss: t("later"),
    status: t("pending"),
    onSign: noop,
    onDismiss: noop,
  };
  const names = [t("key1"), t("key2")];
  if (state.startsWith("link")) {
    return (
      <AuthPage title={t("link")} subtitle={device}>
        <Stack gap={16}>
          <Stack gap={4}>
            <Text variant="prose">{t("verify")}</Text>
            <Text variant="h1">K7DT-4MXP</Text>
          </Stack>
          <Stack gap={8}>
            <Text variant="h3">{t("choose")}</Text>
            {state === "link-registered" && (
              <Text icon="circle-check" tone="ok">
                {t("registered")}
              </Text>
            )}
            {keys.slice(0, state === "link" ? 1 : 2).map((key, i) => (
              <Checkbox
                key={key}
                checked={i === 0 ? first : second}
                onChange={i === 0 ? setFirst : setSecond}
                label={
                  <Stack gap={0}>
                    <Text>{names[i]}</Text>
                    <Text variant="small" tone="muted">
                      {key}
                    </Text>
                  </Stack>
                }
              />
            ))}
            <Button>{t("add")}</Button>
          </Stack>
          <Text variant="prose" tone="muted">
            {first || second ? t("fingerprints") : t("noSigning")}
          </Text>
          <Button variant="primary" density="prominent">
            {first || second ? t("enroll") : t("skip")}
          </Button>
          <Button variant="ghost">{t("cancel")}</Button>
        </Stack>
      </AuthPage>
    );
  }
  const machine = (kind: string) => {
    const toggle = kind === "machine-outside";
    const updated = kind === "machine-updated";
    return (
      <SigningPrompt
        {...common}
        title={t("allow")}
        context={toggle ? t("switch") : updated ? t("updated") : t("combined")}
        statement={
          toggle
            ? t("machineOutside")
            : `${t(updated ? "updateQuestion" : "question", { service })}\n\n${t("residual")}`
        }
        status={toggle ? t("pending") : t("machineHint")}
      />
    );
  };
  if (state === "device" || state === "logged-out" || state === "device-requests") {
    const remove = <Button density="dense">{t("remove")}</Button>;
    const revoke = <Button density="dense">{t("revoke")}</Button>;
    return (
      <ReferenceBlock id={state} pad>
        <Body layout="centered" contentPadded width="content" loose>
          <Stack gap={4}>
            <Text variant="small" tone="muted" icon="cpu">
              {device}
            </Text>
            <Text variant="h1">{state === "device-requests" ? t("requests") : t("device")}</Text>
          </Stack>
          {state === "device-requests" && machine("machine-combined")}

          <FormSection
            id="keys"
            title={t("keys")}
            description={state === "logged-out" ? t("loggedOut") : t("keyHint")}
            flush
          >
            {state === "logged-out" ? (
              <EmptyState size="panel" text={t("noKeys")} hint={t("loginHint")} />
            ) : (
              <ItemList label={t("keys")} inset="flush">
                {keys.map((key, i) => (
                  <ItemListItem key={key} title={names[i] ?? ""} actions={remove} meta={key} />
                ))}
              </ItemList>
            )}
          </FormSection>
          {state !== "logged-out" && (
            <>
              <FormSection id="delegations" title={t("active")} flush>
                <ItemList label={t("active")} inset="flush">
                  <ItemListItem title={t("conversation")} meta={t("convDetails")} actions={revoke}>
                    <Text pre variant="small">
                      /Users/lin/Atlas
                    </Text>
                  </ItemListItem>
                  <ItemListItem title={t("task")} meta={t("taskDetails")} actions={revoke}>
                    <Text pre variant="small">
                      db.corp:5432
                    </Text>
                  </ItemListItem>
                </ItemList>
              </FormSection>
              <FormSection id="consents" title={t("consents")} flush>
                <ItemList label={t("consents")} inset="flush">
                  <ItemListItem title={t("serviceSwitch")} actions={remove} />
                  <ItemListItem title={t("service")} meta={t("serviceNote")} actions={remove}>
                    <Text pre variant="small">
                      {service}
                    </Text>
                  </ItemListItem>
                </ItemList>
              </FormSection>
            </>
          )}
        </Body>
      </ReferenceBlock>
    );
  }
  if (state.startsWith("delegation-")) {
    const replace = state === "delegation-replace";
    return (
      <SigningPrompt
        {...common}
        dialog
        title={t(replace ? "replacement" : "delegate")}
        dismiss={t("cancel")}
        context={t("context", { profile: t(replace ? "auto" : "full") })}
        {...(replace && { notice: t("replaceNote") })}
        statement={[
          t("scope"),
          t(replace ? "roots" : "narrow"),
          t(outside ? "outside" : "inside"),
        ].join("\n\n")}
      >
        <Checkbox label={t("optIn")} checked={outside} onChange={setOutside} />
      </SigningPrompt>
    );
  }
  const failed = state === "project-failed";
  const signer =
    state === "waiting" || state === "error" || state === "cancelled" || state === "signed"
      ? state
      : "pending";
  return (
    <ReferenceBlock id={state} pad>
      {state.startsWith("machine-") ? (
        machine(state)
      ) : state.startsWith("project-") ? (
        <SigningPrompt
          {...common}
          title={t(failed ? "projectFailed" : "project")}
          context={t("projectContext")}
          notice={t(failed ? "failed" : "missing")}
          statement={t("projectStatement")}
        />
      ) : (
        <SigningPrompt
          {...common}
          state={signer}
          status={t(signer)}
          action={t(
            signer === "waiting"
              ? "busy"
              : signer === "error" || signer === "cancelled"
                ? "retry"
                : "sign",
          )}
          dismiss={t(signer === "waiting" ? "cancel" : "decline")}
          title={t("command")}
          command
          exactLabel={t("exact")}
          rows={[
            { label: t("cmd"), value: "pnpm build --filter @atlas/web" },
            { label: t("cwd"), value: "/Users/lin/Atlas" },
            { label: t("env"), value: "CI, NODE_ENV" },
            { label: t("timeout"), value: "120000" },
            { label: t("output"), value: "/Users/lin/Atlas/logs/build-web.log" },
            { label: t("until"), value: "2026-12-14T10:00:00.000Z" },
          ]}
          context={t("commandContext")}
          notice={t("commandWarning")}
          statement={t("statement", {
            cmd: "pnpm build --filter @atlas/web",
            cwd: "/Users/lin/Atlas",
            env: 'CI="1", NODE_ENV="production"',
            timeout: "120000",
            path: "/Users/lin/Atlas/logs/build-web.log",
            until: "2026-12-14T10:00:00.000Z",
          })}
        />
      )}
    </ReferenceBlock>
  );
}
