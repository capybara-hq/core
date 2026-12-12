import type { ReactNode } from "react";
import { Button } from "../controls/button";
import { Callout } from "../display/callout";
import { Icon } from "../icons/icon";
import { Card, Stack, Text } from "../layout/index";
import { Dialog } from "../overlays/dialog";

export type SigningPromptProps = {
  title: string;
  device: string;
  context: string;
  /** The localized statement supplied by the signer. Preserve whitespace and never render markup. */
  statement: string;
  command?: boolean;
  notice?: string;
  children?: ReactNode;
  state: "pending" | "waiting" | "cancelled" | "error" | "signed";
  status: string;
  action: string;
  dismiss: string;
  onSign(): void;
  onDismiss(): void;
  dialog?: boolean;
};

/** A controlled statement review. The caller owns selection, signing, and retry. */
export function SigningPrompt({
  title,
  device,
  context,
  statement,
  command,
  notice,
  children,
  state,
  status,
  action,
  dismiss,
  onSign,
  onDismiss,
  dialog,
}: SigningPromptProps) {
  const waiting = state === "waiting";
  const signed = state === "signed";
  const actions = (
    <>
      {!signed && <Button onClick={onDismiss}>{dismiss}</Button>}
      {!signed && (
        <Button variant="primary" loading={waiting} onClick={onSign}>
          {!waiting && <Icon name="lock" size={14} />}
          {action}
        </Button>
      )}
    </>
  );
  const body = (
    <Stack gap={16}>
      <Stack gap={4}>
        <Text variant="h3" icon="cpu">
          {device}
        </Text>
        <Text variant="small" tone="muted" pre>
          {context}
        </Text>
      </Stack>
      {children}
      {notice && <Callout tone="warn">{notice}</Callout>}
      <div data-part="signing-statement" className="cb-signing-statement">
        <Text pre variant={command ? "body" : "prose"}>
          {statement}
        </Text>
      </div>
      <div role={state === "error" ? "alert" : "status"} data-part="signing-status">
        <Text
          variant="prose"
          pre
          icon={
            signed
              ? "circle-check"
              : state === "error"
                ? "circle-x"
                : state === "cancelled"
                  ? "circle-alert"
                  : waiting
                    ? "clock"
                    : "shield-check"
          }
          tone={
            signed ? "ok" : state === "error" ? "fail" : state === "cancelled" ? "warn" : "muted"
          }
        >
          {status}
        </Text>
      </div>
    </Stack>
  );
  if (dialog)
    return (
      <Dialog
        title={title}
        size={640}
        compactForm="fullscreen"
        open
        onOpenChange={(open) => {
          if (!open) onDismiss();
        }}
        initialFocus="cancel"
        footer={actions}
      >
        {body}
      </Dialog>
    );
  return (
    <div className="cb-signing-prompt" data-part="signing-prompt">
      <Card tone={signed ? "default" : "accent"} title={<Text variant="h2">{title}</Text>}>
        <Stack gap={16}>
          {body}
          {!signed && (
            <Stack direction="row" justify="end" gap={8} wrap>
              {actions}
            </Stack>
          )}
        </Stack>
      </Card>
    </div>
  );
}
