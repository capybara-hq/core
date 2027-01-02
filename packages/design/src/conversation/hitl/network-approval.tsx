import { type JSX, type ReactNode, useId, useState } from "react";
import { Button } from "../../controls/button";
import { Checkbox } from "../../controls/toggles";
import { Callout, type CalloutAction } from "../../display/callout";
import { Icon } from "../../icons/icon";
import { useDesignT } from "../../provider";
import { registrableDomain } from "../registrable";
import { fillCopy } from "../tool-copy";
import { ApprovalFooter } from "./approval-footer";
import { ApprovalDenyForm, ScopeChoice } from "./approval-parts";
import { ApprovalCode, reviewActions, useApprovalText } from "./approval-text";
import {
  type ApprovalBlockProps,
  type ApprovalScope,
  type ApprovalState,
  type NetworkAsk,
  SCOPE_LABEL,
} from "./approval-types";
import { joinDots, plainCopy, richCopy, stackActions, useActionOrder, whoNode } from "./shared";

/** One host: its registrable domain prominent, the full host in code style (spec §6.4). */
function HostName({ host }: { host: string }): JSX.Element {
  return (
    <span className="cb-net-host" data-part="network-host">
      <strong className="cb-hcard-strong" data-part="registrable">
        {registrableDomain(host)}
      </strong>
      <code className="cb-md-code" data-part="inline-code">
        {host}
      </code>
    </span>
  );
}

const NETWORK_SCOPES: ApprovalScope[] = ["once", "session", "always"];

const NETWORK_DECIDED = {
  denied: "hitl.network.denied",
  expired: "hitl.network.expired",
  cancelled: "hitl.network.cancelled",
  skipped: "hitl.network.skipped",
} as const;

type DecidedApprovalState = Extract<ApprovalState, { kind: "decided" }>;

function networkApprovedWord(
  scope: ApprovalScope | undefined,
  priv: boolean,
  t: ReturnType<typeof useDesignT>,
): string {
  if (scope === "always") {
    return t(priv ? "hitl.network.allowedOnDevice" : "hitl.network.allowedDevice");
  }
  if (scope === "session") return t("hitl.network.allowedSession");
  return t("hitl.network.allowedOnce");
}

function networkDecidedWord(
  state: DecidedApprovalState,
  priv: boolean,
  t: ReturnType<typeof useDesignT>,
): string {
  if (state.decision === "approved") {
    return networkApprovedWord(state.scope, priv, t);
  }
  return t(NETWORK_DECIDED[state.decision]);
}

function networkTitleTemplate(
  priv: boolean,
  one: boolean,
  t: ReturnType<typeof useDesignT>,
): string {
  if (priv) {
    return t(one ? "hitl.network.privateTitleOne" : "hitl.network.privateTitleMany");
  }
  return t(one ? "hitl.network.titleOne" : "hitl.network.titleMany");
}

function networkBodyText(
  network: NetworkAsk,
  priv: boolean,
  description: string | undefined,
  t: ReturnType<typeof useDesignT>,
): string {
  if (network.body !== undefined) return network.body;
  if (description) {
    return fillCopy(t(priv ? "hitl.network.privateBody" : "hitl.network.body"), { description });
  }
  return t(priv ? "hitl.network.privateBodyPlain" : "hitl.network.bodyPlain");
}

function networkScopeLabel(
  scope: ApprovalScope,
  variant: NetworkAsk["variant"],
  scopeLabels: Partial<Record<ApprovalScope, string>> | undefined,
  t: ReturnType<typeof useDesignT>,
): string {
  const custom = scopeLabels?.[scope];
  if (custom !== undefined) return custom;
  if (scope === "once")
    return t(variant === "private-command" ? "hitl.command.allowOnce" : "hitl.network.once");
  if (scope === "always") {
    return t(variant === "private" ? "hitl.network.allowOnDevice" : "hitl.network.addToDevice");
  }
  return t(SCOPE_LABEL[scope]);
}

function networkScopeHint(
  scope: ApprovalScope,
  appliesAt: NetworkAsk["appliesAt"],
  scopeHints: Partial<Record<ApprovalScope, string>> | undefined,
  t: ReturnType<typeof useDesignT>,
): ReactNode {
  const custom = scopeHints?.[scope];
  if (custom !== undefined) return custom;
  if (scope === "once") return t("hitl.network.hintOnce");
  if (scope === "always" && appliesAt) {
    return t(`hitl.network.applies.${appliesAt}` as const);
  }
  return undefined;
}

function NetworkDecidedLine({
  state,
  hosts,
  priv,
}: {
  state: DecidedApprovalState;
  hosts: string[];
  priv: boolean;
}): JSX.Element {
  const t = useDesignT();
  const shown = state.hosts && state.hosts.length > 0 ? state.hosts : hosts;
  const approved = state.decision === "approved";
  const word = networkDecidedWord(state, priv, t);
  // who decided: an approval, a denial, a skip (the person who wrote); expiry and cancel name no one
  const who =
    state.decision === "expired" || state.decision === "cancelled" ? "" : whoNode(state.who);
  return (
    <div
      className="cb-tool-line"
      data-part="tool-line"
      data-decision={state.decision}
      data-network="true"
    >
      <Icon name={approved ? "check" : "x"} size={12} />
      <span className="cb-tool-label">
        {word}{" "}
        <span className="cb-faint" data-part="tool-key">
          {joinDots([shown.join(", "), who])}
        </span>
        {state.reason ? (
          <span className="cb-muted">
            {` · ${fillCopy(t("hitl.reasonQuote"), { reason: state.reason })}`}
          </span>
        ) : null}
        {state.when ? <span className="cb-faint">{` · ${state.when}`}</span> : null}
      </span>
    </div>
  );
}

function NetworkHostsList({
  hosts,
  variant,
  one,
  canSelect,
  checked,
  busy,
  onToggle,
}: {
  hosts: string[];
  variant: NetworkAsk["variant"];
  one: boolean;
  canSelect: boolean;
  checked: string[];
  busy: boolean;
  onToggle(host: string, on: boolean): void;
}): JSX.Element | null {
  const t = useDesignT();
  if (variant === "private-command" && one) {
    const host = hosts[0] ?? "";
    const name = registrableDomain(host);
    if (name === host.toLowerCase()) return null;
    return (
      <strong className="cb-hcard-strong" data-part="registrable">
        {name}
      </strong>
    );
  }
  if (variant === "private") {
    // an address as the command requested it: an IP or an internal name has no registrable
    // domain worth setting apart
    return (
      <div className="cb-net-hosts">
        {hosts.map((h) => (
          <span key={h} className="cb-net-host" data-part="network-host">
            <code className="cb-md-code" data-part="inline-code">
              {h}
            </code>
          </span>
        ))}
      </div>
    );
  }
  if (one || !canSelect) {
    return (
      <div className="cb-net-hosts">
        {hosts.map((host) => (
          <HostName key={host} host={host} />
        ))}
      </div>
    );
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own border and legend layout
    <div className="cb-net-hosts" role="group" aria-label={t("hitl.network.hosts")}>
      {hosts.map((h) => (
        <Checkbox
          key={h}
          aria-label={h}
          checked={checked.includes(h)}
          disabled={busy}
          onChange={(on) => onToggle(h, on)}
          label={<HostName host={h} />}
        />
      ))}
    </div>
  );
}

/** The network variant of {@link ApprovalBlock} (network ask spec §6.5). */
export function NetworkApproval(p: ApprovalBlockProps & { network: NetworkAsk }): JSX.Element {
  const actionOrder = useActionOrder();
  const t = useDesignT();
  const hosts = p.network.hosts;
  const review = useApprovalText(p.network.command, p.network.reviewId);
  const [checked, setChecked] = useState<string[]>(hosts);
  const [denying, setDenying] = useState(p.defaultDeny !== undefined);
  const [reason, setReason] = useState(p.defaultDeny?.reason ?? "");
  const inputId = useId();
  const s = p.state;

  const priv = p.network.variant === "private";
  if (s.kind === "decided") {
    return <NetworkDecidedLine state={s} hosts={hosts} priv={priv} />;
  }

  const busy = s.busy === true;
  const one = hosts.length === 1;
  const titleTpl = networkTitleTemplate(priv, one, t);
  const vars = { host: hosts[0] ?? "", count: hosts.length };
  const description = p.network.description?.trim();
  // a private ask covers every address it lists (no checkboxes)
  const picked = one || priv ? hosts : hosts.filter((h) => checked.includes(h));
  const none = picked.length === 0;
  // a network ask offers this run only (once) and adding the host to the device's list (always);
  // a private ask only allowing it on this device (always), whatever else the page lists
  const scopes: ApprovalScope[] = priv
    ? ["always"]
    : NETWORK_SCOPES.filter((scope) => p.scopes.includes(scope));
  const appliesAt = p.network.appliesAt;

  const actions = denying ? (
    <ApprovalDenyForm
      inputId={inputId}
      reason={reason}
      busy={busy}
      onReasonChange={setReason}
      onDeny={p.onDeny}
      onCancel={() => setDenying(false)}
    />
  ) : (
    <div
      className="cb-hcard-actions"
      data-hints="true"
      data-stack={stackActions(scopes.length + 1)}
    >
      {actionOrder(
        reviewActions(
          review,
          scopes.map((scope, i) => (
            <ScopeChoice
              key={`${scope}:${p.network.reviewId ?? ""}`}
              primary={i === 0}
              disabled={busy || none}
              label={networkScopeLabel(scope, p.network.variant, p.scopeLabels, t)}
              hint={networkScopeHint(scope, appliesAt, p.scopeHints, t)}
              onClick={() => p.onApprove?.(scope, picked)}
            />
          )),
        ),
        <Button key="deny" disabled={busy} onClick={() => setDenying(true)}>
          {t("hitl.network.deny")}
        </Button>,
        <Button key="deny" disabled={busy} onClick={() => setDenying(true)}>
          {t("hitl.deny")}
        </Button>,
      )}
    </div>
  );

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own border and legend layout
    <div
      className="cb-hcard"
      data-part="approval-block"
      data-pending="true"
      data-network="true"
      data-variant={p.network.variant}
      role="group"
      aria-label={p.network.title ?? plainCopy(titleTpl, vars)}
    >
      <div className="cb-hcard-head">
        <span className="cb-hcard-dot" aria-hidden="true" />
        <strong className="cb-hcard-strong" data-part="network-title">
          {p.network.title ?? richCopy(titleTpl, vars)}
        </strong>
      </div>
      {p.network.body === "" ? null : (
        <div data-part="network-body">{networkBodyText(p.network, priv, description, t)}</div>
      )}
      {(p.network.command !== "" || p.network.emptyCommand) && (
        <div data-part="network-command">
          <ApprovalCode review={review} incomplete={p.network.incomplete === true} />
        </div>
      )}
      <NetworkHostsList
        hosts={hosts}
        variant={p.network.variant}
        one={one}
        canSelect={scopes.length > 0}
        checked={checked}
        busy={busy}
        onToggle={(h, on) =>
          setChecked((cur) =>
            on ? hosts.filter((x) => x === h || cur.includes(x)) : cur.filter((x) => x !== h),
          )
        }
      />
      <ApprovalFooter
        subject={hosts.join(", ")}
        hideSingleContext={p.network.variant === "private-command"}
      >
        {actions}
      </ApprovalFooter>
    </div>
  );
}

// ── Network facts ───────────────────────────────────────────────────────────

/** A host refused by a layer no card can lift: the org's allowlist, or a private address. */
export type NetworkFact = { host: string; layer: "org" | "address" };

export type NetworkBlockedFactsProps = {
  hosts: NetworkFact[];
  /**
   * The org-layer action (phase 2: "Ask an admin to add" for a member, a settings link for an org
   * admin); none in phase 1.
   */
  action?: CalloutAction;
};

/**
 * What a command was refused that no one in the conversation can lift (network ask spec §6.5):
 * hosts outside the org's network allowlist, and private or local addresses. Text only, under the
 * command's row; device-layer hosts are the ask's, never listed here.
 */
export function NetworkBlockedFacts({
  hosts,
  action,
}: NetworkBlockedFactsProps): JSX.Element | null {
  const t = useDesignT();
  const org = hosts.filter((h) => h.layer === "org");
  const address = hosts.filter((h) => h.layer === "address");
  if (org.length === 0 && address.length === 0) return null;
  return (
    <div className="cb-net-facts" data-part="network-facts">
      {org.length > 0 ? (
        <Callout tone="info" {...(action ? { action } : {})}>
          {org.map((h) => (
            <span key={h.host} className="cb-net-fact" data-part="network-fact" data-layer="org">
              {richCopy(t("hitl.network.org"), { host: h.host })}
            </span>
          ))}
        </Callout>
      ) : null}
      {address.length > 0 ? (
        <Callout tone="info">
          {address.map((h) => (
            <span
              key={h.host}
              className="cb-net-fact"
              data-part="network-fact"
              data-layer="address"
            >
              {richCopy(t("hitl.network.address"), { host: h.host })}
            </span>
          ))}
        </Callout>
      ) : null}
    </div>
  );
}
