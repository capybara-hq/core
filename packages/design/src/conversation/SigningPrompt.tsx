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
  rows?: { label: string; value: string }[];
  exactLabel?: string;
  disabled?: boolean;
  embedded?: boolean;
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
  rows,
  exactLabel,
  disabled,
  embedded,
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
      {!signed && (
        <Button disabled={waiting} onClick={onDismiss}>
          {dismiss}
        </Button>
      )}
      {!signed && (
        <Button
          variant="primary"
          loading={waiting}
          disabled={waiting || !!disabled}
          onClick={onSign}
        >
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
      {rows?.map(({ label, value }) => (
        <Stack key={label} gap={0}>
          <Text variant="small" tone="muted">
            {label}
          </Text>
          <Text pre>{value}</Text>
        </Stack>
      ))}
      <div className="cb-signing-statement">
        {exactLabel && <Text variant="h3">{exactLabel}</Text>}
        <div data-part="signing-statement">
          <Text pre variant={command ? "body" : "prose"}>
            {statement}
          </Text>
        </div>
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
          if (!open && !waiting) onDismiss();
        }}
        initialFocus="cancel"
        footer={actions}
      >
        {body}
      </Dialog>
    );
  if (embedded)
    return (
      <Stack gap={12}>
        <Text variant="h2">{title}</Text>
        {body}
        <Stack direction="row" justify="end" wrap gap={8}>
          {actions}
        </Stack>
      </Stack>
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
