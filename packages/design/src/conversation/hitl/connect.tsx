import type { JSX } from "react";
import { Button, IconButton } from "../../controls/button";
import { initialOf } from "../../display/initial";
import { Icon } from "../../icons/icon";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";

export type ConnectBlockProps = {
  /** The service (e.g. "Acme Docs"); its first letter is drawn as the initial. */
  service: string;
  /** Which service and why (e.g. "Connect Acme Docs to read this file"). */
  reason: string;
  /** The line under the reason; defaults to "Only affects you". */
  note?: string;
  /** Set once connected: the block collapses to one line. */
  closed?: { who: string; when: string };
  busy?: boolean;
  onConnect?(): void;
  dismiss?: { label: string; onDismiss(): void };
};

/** A connect request (§6.16.13): the person authorizes a service for themselves. */
export function ConnectBlock(p: ConnectBlockProps): JSX.Element {
  const t = useDesignT();
  if (p.closed) {
    return (
      <div className="cb-tool-line" data-part="tool-line">
        <Icon name="connector" size={12} />
        <span className="cb-tool-label">
          {fillCopy(t("hitl.connected"), { who: p.closed.who, service: p.service })}
          <span className="cb-faint">{` · ${p.closed.when}`}</span>
        </span>
      </div>
    );
  }
  const initial = initialOf(p.service.trim()) || "?";
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own border and legend layout
    <div
      className="cb-hcard cb-hcard-row"
      data-part="connect-block"
      role="group"
      aria-label={p.reason}
    >
      <span className="cb-connect-initial" data-part="connect-initial" aria-hidden="true">
        {initial}
      </span>
      <div className="cb-hcard-text">
        <div>{p.reason}</div>
        <div className="cb-muted cb-small">{p.note ?? t("hitl.onlyYou")}</div>
      </div>
      <Button variant="primary" disabled={p.busy} onClick={p.onConnect}>
        {t("hitl.connect")}
      </Button>
      {p.dismiss ? (
        <IconButton
          label={p.dismiss.label}
          icon={<Icon name="x" size={14} />}
          density="dense"
          disabled={p.busy}
          onClick={p.dismiss.onDismiss}
        />
      ) : null}
    </div>
  );
}
