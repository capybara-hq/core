"use client";

import {
  Button,
  Field,
  FormSection,
  Input,
  ItemList,
  LinkButton,
  Select,
  Stack,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useRef, useState } from "react";
import { type AutomationGrant, connectionOf, type GrantableTool } from "../../lib/automations";
import {
  allowHostProblem,
  NETWORK_GRANT_PREFIX,
  networkGrantHost,
  normalizeHost,
} from "../../lib/network-hosts";
import { grantableToolsQuery } from "../../lib/query/automations";
import { retryOnMountOf } from "../../lib/query/client";
import { ApiErrorDetail } from "../ApiErrorDetail";

/**
 * The agent's tools as the grant picker offers them (`GET …/grantable-tools`), each grantable or
 * why not by the kernel's rule; undefined while they load.
 */
export function useGrantableTools(orgId: string, agentId: string): GrantableTool[] | undefined {
  const q = grantableToolsQuery(orgId, agentId);
  return useQuery({ ...q, enabled: agentId !== "", retryOnMount: retryOnMountOf(q.queryKey) }).data
    ?.items;
}

function missingToolAction({
  key,
  slug,
  readOnly,
  refusal,
  toolsLoaded,
  pending,
  onAdd,
  connectLabel,
  addMissingLabel,
}: {
  key: string;
  slug: string | null;
  readOnly: boolean;
  refusal: string | null;
  toolsLoaded: boolean;
  pending: boolean;
  onAdd(toolKey: string): void;
  connectLabel: string;
  addMissingLabel: string;
}): ReactNode | undefined {
  if (readOnly || refusal !== null || (slug === null && !toolsLoaded)) return undefined;
  if (slug !== null) {
    return (
      <LinkButton href="/account/connections" density="dense">
        {connectLabel}
      </LinkButton>
    );
  }
  return (
    <Button density="dense" disabled={pending} onClick={() => onAdd(key)}>
      {addMissingLabel}
    </Button>
  );
}

/**
 * The approved tools (spec §7): the granted ones with a remove action (an out-of-date one says so),
 * a picker of the agent's grantable tools, and what the latest runs were refused: an add-to-approved
 * action when allowed, the reason otherwise (needs a role, forbidden, always asks), or a connect
 * link for a personal connector. `onAdd` / `onRemove` are the create form's draft or the saved
 * task's grant routes.
 */
export function ApprovedToolsSection({
  granted: grantedAll,
  tools,
  refused: refusedAll,
  readOnly = false,
  pending = false,
  onAdd,
  onRemove,
}: {
  granted: Pick<AutomationGrant, "toolKey" | "stale">[];
  /** The agent's tools with their flags; undefined while they load. */
  tools: GrantableTool[] | undefined;
  refused: string[];
  readOnly?: boolean;
  pending?: boolean;
  onAdd(toolKey: string): void;
  onRemove(toolKey: string): void;
}) {
  const t = useTranslations("automations.form");
  const [pick, setPick] = useState("");
  // Domains (`network:<host>`) are the Network access section's.
  const granted = grantedAll.filter((g) => networkGrantHost(g.toolKey) === null);
  const refused = refusedAll.filter((k) => networkGrantHost(k) === null);
  const keys = granted.map((g) => g.toolKey);
  const byKey = new Map((tools ?? []).map((x) => [x.key, x]));
  const name = (k: string) => byKey.get(k)?.title ?? k;
  const open = (tools ?? []).filter((x) => x.grantable && !keys.includes(x.key));
  const missing = refused.filter((k) => !keys.includes(k));
  const why = (k: string): string | null => {
    const tool = byKey.get(k);
    if (tool === undefined) return tools === undefined ? null : t("refusal.not_available");
    return tool.grantable ? null : t(`refusal.${tool.reason ?? "not_available"}`);
  };
  return (
    <FormSection id="tools" title={t("tools")} description={t("toolsHint")}>
      <Stack gap={12}>
        <ItemList
          label={t("toolsLabel")}
          empty={t("toolsEmpty")}
          rows={granted.map((g) => ({
            id: g.toolKey,
            title: name(g.toolKey),
            ...(g.stale === true ? { status: { label: t("stale"), tone: "accent" as const } } : {}),
            ...(readOnly
              ? {}
              : {
                  actions: (
                    <Button density="dense" disabled={pending} onClick={() => onRemove(g.toolKey)}>
                      {t("remove")}
                    </Button>
                  ),
                }),
          }))}
        />
        {!readOnly && open.length > 0 && (
          <Stack direction="row" gap={8} align="end">
            <Field label={t("addTool")}>
              <Select
                value={pick}
                onChange={(e) => setPick(e.target.value)}
                options={[
                  { value: "", label: t("pickTool") },
                  ...open.map((x) => ({ value: x.key, label: x.title ?? x.key })),
                ]}
              />
            </Field>
            <Button
              disabled={pick === "" || pending}
              onClick={() => {
                onAdd(pick);
                setPick("");
              }}
            >
              {t("add")}
            </Button>
          </Stack>
        )}
        {missing.length > 0 && (
          <ItemList
            label={t("missingTitle")}
            rows={missing.map((k) => {
              const slug = connectionOf(k);
              const refusal = slug === null ? why(k) : null;
              const actions = missingToolAction({
                key: k,
                slug,
                readOnly,
                refusal,
                toolsLoaded: tools !== undefined,
                pending,
                onAdd,
                connectLabel: slug !== null ? t("connect", { slug }) : "",
                addMissingLabel: t("addMissing"),
              });
              return {
                id: k,
                title: slug ?? name(k),
                ...(refusal !== null ? { status: { label: refusal } } : {}),
                ...(actions !== undefined ? { actions } : {}),
              };
            })}
          />
        )}
      </Stack>
    </FormSection>
  );
}

/**
 * Network access (network ask spec §8.1): the domains the task's unattended runs may reach on its
 * device without asking, each a `network:<host>` grant (exact hosts), with a remove action; an add
 * field; and the domains the latest runs were refused with an add action. The kernel refuses a
 * domain outside the org's network (only an admin can add it) or any domain when the task's device
 * takes no network changes; `error` is that refusal, shown with the kernel's reason.
 */
export function NetworkAccessSection({
  granted,
  refused,
  readOnly = false,
  pending = false,
  error = null,
  onAdd,
  onRemove,
}: {
  /** Grant keys; only the `network:<host>` ones are listed. */
  granted: string[];
  /** What the latest runs were refused; only the `network:<host>` keys are listed. */
  refused: string[];
  readOnly?: boolean;
  pending?: boolean;
  error?: unknown;
  onAdd(key: string): Promise<unknown> | undefined;
  onRemove(key: string): Promise<unknown> | undefined;
}) {
  const t = useTranslations("automations.form");
  const [host, setHost] = useState("");
  const [problem, setProblem] = useState<string>();
  const keys = granted.filter((k) => networkGrantHost(k) !== null);
  const missing = refused.filter((k) => networkGrantHost(k) !== null && !keys.includes(k));
  // The observer can publish pending after the next Enter. Staged grants return synchronously.
  const inFlight = useRef(false);
  const [changing, setChanging] = useState(false);
  const busy = pending || changing;
  const addDisabled = busy || host.trim() === "";
  const changeGrant = (action: typeof onAdd, key: string) => {
    if (busy || inFlight.current) return;
    const request = action(key);
    if (!request) return;
    inFlight.current = true;
    setChanging(true);
    const release = () => {
      inFlight.current = false;
      setChanging(false);
    };
    void request.then(release, release);
  };
  const add = () => {
    if (addDisabled || inFlight.current) return;
    const h = normalizeHost(host);
    const why = allowHostProblem(h, { wildcard: false });
    if (why !== null) {
      setProblem(t(why === "wildcard" ? "networkWildcard" : "networkInvalid"));
      return;
    }
    setProblem(undefined);
    setHost("");
    if (!keys.includes(NETWORK_GRANT_PREFIX + h)) changeGrant(onAdd, NETWORK_GRANT_PREFIX + h);
  };
  return (
    <FormSection id="network" title={t("network")} description={t("networkHint")}>
      <Stack gap={12}>
        <ItemList
          label={t("networkLabel")}
          empty={t("networkEmpty")}
          rows={keys.map((k) => ({
            id: k,
            title: networkGrantHost(k) ?? k,
            ...(readOnly
              ? {}
              : {
                  actions: (
                    <Button
                      density="dense"
                      disabled={busy}
                      onClick={() => changeGrant(onRemove, k)}
                    >
                      {t("remove")}
                    </Button>
                  ),
                }),
          }))}
        />
        {!readOnly && (
          <Field
            label={t("domain")}
            help={t("addDomainHelp")}
            action={
              <Button disabled={addDisabled} onClick={add}>
                {t("addDomain")}
              </Button>
            }
            {...(problem !== undefined ? { error: problem } : {})}
          >
            <Input
              value={host}
              maxLength={253}
              placeholder="example.com"
              onChange={(e) => {
                setHost(e.target.value);
                setProblem(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  add();
                }
              }}
            />
          </Field>
        )}
        {missing.length > 0 && (
          <ItemList
            label={t("networkMissing")}
            rows={missing.map((k) => ({
              id: k,
              title: networkGrantHost(k) ?? k,
              ...(readOnly
                ? {}
                : {
                    actions: (
                      <Button density="dense" disabled={busy} onClick={() => changeGrant(onAdd, k)}>
                        {t("addMissing")}
                      </Button>
                    ),
                  }),
            }))}
          />
        )}
        {error !== null && error !== undefined && (
          <ApiErrorDetail
            error={error}
            open
            summaries={{ "automation.grant_not_allowed": t("networkRefused") }}
          />
        )}
      </Stack>
    </FormSection>
  );
}
