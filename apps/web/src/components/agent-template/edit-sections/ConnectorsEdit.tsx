"use client";

import {
  Button,
  Field,
  FormSection,
  Input,
  ItemList,
  ItemListItem,
  Select,
  Stack,
  Text,
  Textarea,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import {
  type EndpointProblem,
  endpointIndexOf,
  endpointProblem,
  TEMPLATE_LIMITS,
  type TemplateConnector,
} from "../../../lib/agent-templates";
import type { TightenedPolicy } from "../../../lib/agents";
import { ApiClientError } from "../../../lib/api";
import { retryOnMountOf } from "../../../lib/query/client";
import { orgComponentsQuery } from "../../../lib/query/components";
import { sameJson } from "../../agent/definition-parts";
import { useSectionDraft } from "../../agent/useSectionDraft";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { useConnectorTemplateName } from "../labels";
import { EditFrame, linesOf, textOf } from "./shared";

/** A connector entry as the editor holds it: the tools as text, a stable key. */
type ConnectorDraft = {
  key: string;
  kind: "template" | "needs";
  template: string;
  protocol: "mcp" | "openapi";
  endpoint: string;
  label: string;
  /** One tool name per line; empty on a template entry = all its tools. */
  toolsText: string;
  policies: Record<string, TightenedPolicy>;
};

const connectorDraftOf = (c: TemplateConnector, i: number): ConnectorDraft =>
  "needs" in c
    ? {
        key: `saved-${i}`,
        kind: "needs",
        template: "",
        protocol: c.needs.protocol,
        endpoint: c.needs.endpoint,
        label: c.needs.label,
        toolsText: textOf(c.needs.tools),
        policies: c.policies ?? {},
      }
    : {
        key: `saved-${i}`,
        kind: "template",
        template: c.template,
        protocol: "mcp",
        endpoint: "",
        label: "",
        toolsText: textOf(c.tools),
        policies: c.policies ?? {},
      };

/** What a draft entry saves; the policies follow the tools that stay named. */
function connectorOf(d: ConnectorDraft): TemplateConnector {
  const tools = linesOf(d.toolsText);
  const keep = (names: string[] | undefined) => {
    const p = Object.fromEntries(
      Object.entries(d.policies).filter(([k]) => names === undefined || names.includes(k)),
    );
    return Object.keys(p).length === 0 ? {} : { policies: p };
  };
  if (d.kind === "template") {
    const named = tools.length === 0 ? undefined : tools;
    return {
      template: d.template,
      ...(named !== undefined ? { tools: named } : {}),
      ...keep(named),
    };
  }
  return {
    needs: { protocol: d.protocol, endpoint: d.endpoint.trim(), tools, label: d.label.trim() },
    ...keep(tools),
  };
}

/**
 * A connector entry's tool policies (ruling P4-5: they carry over for kept tools): one select per
 * listed tool, as the Tools section's; an entry naming no tools (a template entry: all its tools)
 * keeps its saved policies read-only and says so.
 */
function ConnectorPolicies({
  entry,
  disabled,
  onChange,
}: {
  entry: ConnectorDraft;
  disabled: boolean;
  onChange(tool: string, v: TightenedPolicy | ""): void;
}) {
  const t = useTranslations("agents.templatePage");
  const tf = useTranslations("agents.form");
  const tools = linesOf(entry.toolsText);
  if (tools.length === 0) {
    const kept = Object.entries(entry.policies);
    return kept.length === 0 ? null : (
      <Text variant="small" tone="muted">
        {t("connectors.policiesKept", {
          count: kept.length,
          list: kept.map(([tool, p]) => `${tool} · ${t(`policy.${p}`)}`).join(", "),
        })}
      </Text>
    );
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings browser styles; apps/web writes none
    <div role="group" aria-label={t("connectors.policies")}>
      <Stack gap={4}>
        <Text variant="small" tone="muted">
          {t("connectors.policies")}
        </Text>
        {tools.map((tool) => (
          <Field key={tool} label={tool}>
            <Select
              value={entry.policies[tool] ?? ""}
              disabled={disabled}
              onChange={(e) => onChange(tool, e.target.value as TightenedPolicy | "")}
              options={[
                { value: "", label: tf("policy.default") },
                { value: "ask", label: tf("policy.ask") },
                { value: "deny", label: tf("policy.deny") },
              ]}
            />
          </Field>
        ))}
      </Stack>
    </div>
  );
}

/**
 * Connectors: the template entries (a platform connector template, by name) and the needs entries
 * (a connector by protocol, endpoint and tools; ruling P4-11, never credentials). Needs entries are
 * edited in place and may be added; any entry may be removed. An endpoint carrying userinfo, a
 * query or a fragment is refused here and by the kernel, with the clean form to use.
 */
export function ConnectorsEdit() {
  const t = useTranslations("agents.templatePage");
  const { orgId, template, definition } = useTemplatePage();
  const templateName = useConnectorTemplateName();
  const save = useTemplateSave();
  const cq = orgComponentsQuery(orgId, {});
  const offered = useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) });
  const [picked, setPicked] = useState("");
  const savedList = definition.connectors ?? [];
  const saved = { items: savedList.map(connectorDraftOf) };
  const draft = useSectionDraft(saved);
  const items = draft.draft.items;
  const [checked, setChecked] = useState(false);
  const [serverEndpoints, setServerEndpoints] = useState<Record<number, true>>({});
  const next = useRef(0);
  const edit = (fn: (items: ConnectorDraft[]) => ConnectorDraft[]) => {
    save.begin();
    draft.set((d) => ({ items: fn(d.items) }));
  };
  const update = (key: string, patch: Partial<ConnectorDraft>) => {
    setServerEndpoints({});
    edit((list) => list.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  };

  const endpointText = (p: EndpointProblem): string =>
    p.kind === "invalid"
      ? t("connectors.endpointInvalid")
      : t("connectors.endpointCarries", {
          parts: p.parts.map((x) => t(`connectors.part.${x}`)).join(t("connectors.partSep")),
          clean: p.clean,
        });
  const problems = items.map((x, i) => {
    if (x.kind !== "needs") return {};
    const p = endpointProblem(x.endpoint);
    let endpoint: string | undefined;
    if (p !== null) endpoint = endpointText(p);
    else if (serverEndpoints[i]) endpoint = t("connectors.endpointRefused");
    return {
      ...(x.label.trim() === "" ? { label: t("connectors.labelRequired") } : {}),
      ...(endpoint !== undefined ? { endpoint } : {}),
    };
  });
  const shown = (i: number) => (checked || serverEndpoints[i] ? (problems[i] ?? {}) : {});
  const errorCount = items.reduce((n, _, i) => n + Object.keys(shown(i)).length, 0);
  const unsaved =
    draft.dirty && !sameJson(items.map(connectorOf), saved.items.map(connectorOf)) ? 1 : 0;
  // the connector templates on in the org that the template does not name yet
  const addable = (offered.data?.components ?? []).filter(
    (c) =>
      c.kind === "connector_template" &&
      c.on &&
      !items.some((x) => x.kind === "template" && x.template === c.id),
  );
  const full = items.length >= TEMPLATE_LIMITS.connectors;
  const add = (entry: Omit<ConnectorDraft, "key">) => {
    next.current += 1;
    const key = `new-${next.current}`;
    edit((list) => [...list, { key, ...entry }]);
  };
  const setPolicy = (key: string, tool: string, v: TightenedPolicy | "") =>
    edit((list) =>
      list.map((x) => {
        if (x.key !== key) return x;
        const policies = { ...x.policies };
        if (v === "") delete policies[tool];
        else policies[tool] = v;
        return { ...x, policies };
      }),
    );

  async function onSave() {
    if (save.pending) return;
    setChecked(true);
    setServerEndpoints({});
    if (problems.some((p) => Object.keys(p).length > 0)) return;
    const list = items.map(connectorOf);
    const r = await save.send(
      withDefinition(template, {
        connectors: list.length === 0 && definition.connectors === undefined ? undefined : list,
      }),
    );
    if (r.saved) {
      draft.reset();
      setChecked(false);
      return;
    }
    // the kernel's endpoint refusals land on their fields (its words stay behind raw error details)
    if (r.error instanceof ApiClientError && r.error.code === "validation_failed") {
      const at: Record<number, true> = {};
      for (const x of r.error.details) {
        const i = endpointIndexOf(x.path);
        if (i !== null) at[i] = true;
      }
      setServerEndpoints(at);
    }
  }

  return (
    <EditFrame
      save={save}
      unsaved={unsaved}
      errors={errorCount}
      onSave={() => void onSave()}
      onDiscard={() => {
        draft.reset();
        setChecked(false);
        setServerEndpoints({});
      }}
    >
      <FormSection
        id="connectors"
        title={t("sections.connectors")}
        description={t("connectors.hint")}
      >
        <ItemList label={t("connectors.list")} empty={t("connectors.none")}>
          {items.map((x, i) => {
            const p = shown(i);
            const title =
              x.kind === "needs" ? x.label || t("connectors.newNeeds") : templateName(x.template);
            return (
              <ItemListItem
                key={x.key}
                title={title}
                invalid={Object.keys(p).length > 0}
                meta={
                  x.kind === "needs"
                    ? t("connectors.needsKind", {
                        protocol: t(`connectors.protocol.${x.protocol}`),
                      })
                    : t("connectors.templateKind")
                }
                actions={
                  <Button
                    variant="ghost"
                    density="dense"
                    disabled={save.pending}
                    aria-label={t("connectors.removeLabel", { name: title })}
                    onClick={() => {
                      setServerEndpoints({});
                      edit((list) => list.filter((y) => y.key !== x.key));
                    }}
                  >
                    {t("connectors.remove")}
                  </Button>
                }
              >
                <Stack gap={8}>
                  {x.kind === "needs" ? (
                    <>
                      <Field
                        label={t("connectors.label")}
                        required
                        count={{ value: x.label.length, max: TEMPLATE_LIMITS.labelChars }}
                        {...(p.label !== undefined ? { error: p.label } : {})}
                      >
                        <Input
                          value={x.label}
                          maxLength={TEMPLATE_LIMITS.labelChars}
                          disabled={save.pending}
                          onChange={(e) => update(x.key, { label: e.target.value })}
                        />
                      </Field>
                      <Field label={t("connectors.protocolLabel")}>
                        <Select
                          value={x.protocol}
                          disabled={save.pending}
                          onChange={(e) =>
                            update(x.key, { protocol: e.target.value as "mcp" | "openapi" })
                          }
                          options={(["mcp", "openapi"] as const).map((v) => ({
                            value: v,
                            label: t(`connectors.protocol.${v}`),
                          }))}
                        />
                      </Field>
                      <Field
                        label={t("connectors.endpoint")}
                        required
                        help={t("connectors.endpointHelp")}
                        {...(p.endpoint !== undefined ? { error: p.endpoint } : {})}
                      >
                        <Input
                          value={x.endpoint}
                          maxLength={TEMPLATE_LIMITS.endpointChars}
                          disabled={save.pending}
                          onChange={(e) => update(x.key, { endpoint: e.target.value })}
                        />
                      </Field>
                    </>
                  ) : null}
                  <Field
                    label={t("connectors.tools")}
                    optional={x.kind === "template"}
                    help={
                      x.kind === "template"
                        ? t("connectors.templateToolsHelp")
                        : t("connectors.needsToolsHelp")
                    }
                  >
                    <Textarea
                      rows={3}
                      disabled={save.pending}
                      value={x.toolsText}
                      onChange={(e) => update(x.key, { toolsText: e.target.value })}
                    />
                  </Field>
                  <ConnectorPolicies
                    entry={x}
                    disabled={save.pending}
                    onChange={(tool, v) => setPolicy(x.key, tool, v)}
                  />
                </Stack>
              </ItemListItem>
            );
          })}
        </ItemList>
        <Stack direction="row" gap={8} align="end" wrap>
          <Field label={t("connectors.addTemplateLabel")}>
            <Select
              name="add-template"
              value={picked}
              disabled={save.pending || full || addable.length === 0}
              onChange={(e) => setPicked(e.target.value)}
              options={[
                {
                  value: "",
                  label:
                    addable.length === 0
                      ? t("connectors.noTemplates")
                      : t("connectors.pickTemplate"),
                },
                ...addable.map((c) => ({ value: c.id, label: c.name })),
              ]}
            />
          </Field>
          <Button
            disabled={save.pending || full || picked === ""}
            onClick={() => {
              add({
                kind: "template",
                template: picked,
                protocol: "mcp",
                endpoint: "",
                label: "",
                toolsText: "",
                policies: {},
              });
              setPicked("");
            }}
          >
            {t("connectors.addTemplate")}
          </Button>
          <Button
            disabled={save.pending || full}
            onClick={() =>
              add({
                kind: "needs",
                template: "",
                protocol: "mcp",
                endpoint: "",
                label: "",
                toolsText: "",
                policies: {},
              })
            }
          >
            {t("connectors.addNeeds")}
          </Button>
        </Stack>
      </FormSection>
    </EditFrame>
  );
}
