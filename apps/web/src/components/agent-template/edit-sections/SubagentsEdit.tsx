"use client";

import {
  Button,
  Checkbox,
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
  TEMPLATE_LIMITS,
  TEMPLATE_NAME_RE,
  type TemplateInlineSubagent,
} from "../../../lib/agent-templates";
import { AGENT_TIERS, type AgentTier } from "../../../lib/agents";
import { agentTemplatesQuery } from "../../../lib/query/agents";
import { retryOnMountOf } from "../../../lib/query/client";
import { sameJson } from "../../agent/definition-parts";
import { useSectionDraft } from "../../agent/useSectionDraft";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { EditFrame, linesOf, textOf } from "./shared";

/** An inline sub-agent as the editor holds it. */
type InlineDraft = {
  key: string;
  name: string;
  description: string;
  instructions: string;
  model: AgentTier;
  /** `all`: no allowlist (every tool of the agent); `none`: `[]`; `list`: the keys in `toolsText`. */
  toolsMode: "all" | "none" | "list";
  toolsText: string;
  skillsText: string;
};

function toolsModeOf(tools: readonly string[] | undefined): InlineDraft["toolsMode"] {
  if (tools === undefined) return "all";
  if (tools.length === 0) return "none";
  return "list";
}

const inlineDraftOf = (x: TemplateInlineSubagent, i: number): InlineDraft => ({
  key: `saved-${i}`,
  name: x.name,
  description: x.description,
  instructions: x.instructions,
  model: x.model,
  toolsMode: toolsModeOf(x.tools),
  toolsText: textOf(x.tools),
  skillsText: textOf(x.skills),
});

function inlineOf(x: InlineDraft): TemplateInlineSubagent {
  const base: TemplateInlineSubagent = {
    name: x.name.trim(),
    description: x.description.trim(),
    instructions: x.instructions,
    model: x.model,
    skills: linesOf(x.skillsText),
  };
  if (x.toolsMode === "none") return { ...base, tools: [] };
  if (x.toolsMode === "list") return { ...base, tools: linesOf(x.toolsText) };
  return base;
}

/**
 * Sub-agents: the general-purpose sub-agent, sub-agent types (templates usable in the org, by
 * type; a type the org cannot use stays picked and marked) and sub-agents described inline (name,
 * description, instructions, tier, tools: all / none / listed, skill names).
 */
export function SubagentsEdit() {
  const t = useTranslations("agents.templatePage");
  const ts = useTranslations("agents.form.subagents");
  const { orgId, template, definition } = useTemplatePage();
  const save = useTemplateSave();
  const tq = agentTemplatesQuery(orgId);
  const templates = useQuery({ ...tq, retryOnMount: retryOnMountOf(tq.queryKey) });
  const s = definition.subagents ?? {};
  const saved = {
    general: s.general === true,
    types: s.types ?? [],
    inline: (s.inline ?? []).map(inlineDraftOf),
  };
  const draft = useSectionDraft(saved);
  const d = draft.draft;
  const [checked, setChecked] = useState(false);
  const next = useRef(0);
  const edit = (fn: (cur: typeof saved) => typeof saved) => {
    save.begin();
    draft.set(fn);
  };
  const updateInline = (key: string, patch: Partial<InlineDraft>) =>
    edit((cur) => ({
      ...cur,
      inline: cur.inline.map((x) => (x.key === key ? { ...x, ...patch } : x)),
    }));
  const offered = (templates.data?.templates ?? []).filter((x) => x.type !== template.type);
  const offeredTypes = new Set(offered.map((x) => x.type));
  const unknown = [...new Set([...saved.types, ...d.types])].filter((x) => !offeredTypes.has(x));
  const inlineProblems = d.inline.map((x) => ({
    ...(TEMPLATE_NAME_RE.test(x.name.trim()) ? {} : { name: t("subagents.nameInvalid") }),
    ...(x.description.trim() === "" ? { description: t("subagents.descriptionRequired") } : {}),
    ...(x.instructions.trim() === "" ? { instructions: t("subagents.instructionsRequired") } : {}),
    ...(x.toolsMode === "list" && linesOf(x.toolsText).length === 0
      ? { tools: t("subagents.toolsListEmpty") }
      : {}),
    ...(linesOf(x.skillsText).length > TEMPLATE_LIMITS.skills
      ? { skills: t("subagents.tooManySkills", { max: TEMPLATE_LIMITS.skills }) }
      : {}),
  }));
  const tooMany = d.types.length + d.inline.length > TEMPLATE_LIMITS.subagentTypes;
  const errors =
    (checked ? inlineProblems.reduce((n, p) => n + Object.keys(p).length, 0) : 0) +
    (tooMany ? 1 : 0);
  const blockOf = (x: typeof saved) => ({
    general: x.general,
    types: x.types,
    inline: x.inline.map(inlineOf),
  });
  const unsaved = draft.dirty && !sameJson(blockOf(d), blockOf(saved)) ? 1 : 0;

  async function onSave() {
    if (save.pending) return;
    setChecked(true);
    if (tooMany || inlineProblems.some((p) => Object.keys(p).length > 0)) return;
    const inline = d.inline.map(inlineOf);
    const block = {
      ...(d.general || s.general !== undefined ? { general: d.general } : {}),
      ...(d.types.length > 0 || s.types !== undefined ? { types: d.types } : {}),
      ...(inline.length > 0 || s.inline !== undefined ? { inline } : {}),
    };
    const r = await save.send(
      withDefinition(template, {
        subagents:
          Object.keys(block).length === 0 && definition.subagents === undefined ? undefined : block,
      }),
    );
    if (r.saved) {
      draft.reset();
      setChecked(false);
    }
  }

  return (
    <EditFrame
      save={save}
      unsaved={unsaved}
      errors={errors}
      onSave={() => void onSave()}
      onDiscard={() => {
        draft.reset();
        setChecked(false);
      }}
    >
      <FormSection id="subagents" title={t("sections.subagents")} description={t("subagents.hint")}>
        <Checkbox
          label={ts("general")}
          checked={d.general}
          disabled={save.pending}
          onChange={(general) => edit((cur) => ({ ...cur, general }))}
        />
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset brings browser styles; apps/web writes none */}
        <div role="group" aria-label={ts("templatesLabel")}>
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {ts("templatesLabel")}
            </Text>
            {offered.length === 0 && unknown.length === 0 ? (
              <Text variant="small" tone="faint">
                {ts("templatesNone")}
              </Text>
            ) : null}
            {offered.map((x) => (
              <Checkbox
                key={x.id}
                checked={d.types.includes(x.type)}
                disabled={save.pending}
                onChange={(on) =>
                  edit((cur) => ({
                    ...cur,
                    types: on ? [...cur.types, x.type] : cur.types.filter((y) => y !== x.type),
                  }))
                }
                label={
                  <Stack gap={0}>
                    <Text>{`${x.type} · ${ts(`tier.${x.model}`)}`}</Text>
                    <Text variant="small" tone="muted">
                      {x.description}
                    </Text>
                  </Stack>
                }
              />
            ))}
            {unknown.map((type) => (
              <Checkbox
                key={`unknown:${type}`}
                checked={d.types.includes(type)}
                disabled={save.pending}
                onChange={(on) =>
                  edit((cur) => ({
                    ...cur,
                    types: on ? [...cur.types, type] : cur.types.filter((y) => y !== type),
                  }))
                }
                label={t("subagents.typeUnavailable", { type })}
              />
            ))}
          </Stack>
        </div>
        <Stack gap={8}>
          <Text variant="small" tone="muted">
            {ts("inlineLabel")}
          </Text>
          <ItemList label={ts("inlineLabel")}>
            {d.inline.map((x, i) => {
              const p: Record<string, string> = checked ? (inlineProblems[i] ?? {}) : {};
              const title = x.name || ts("inlineNew");
              return (
                <ItemListItem
                  key={x.key}
                  title={title}
                  invalid={Object.keys(p).length > 0}
                  actions={
                    <Button
                      variant="ghost"
                      density="dense"
                      disabled={save.pending}
                      aria-label={ts("removeInline", { name: title })}
                      onClick={() =>
                        edit((cur) => ({
                          ...cur,
                          inline: cur.inline.filter((y) => y.key !== x.key),
                        }))
                      }
                    >
                      {ts("remove")}
                    </Button>
                  }
                >
                  <Stack gap={8}>
                    <Field
                      label={ts("inlineName")}
                      help={ts("inlineNameHelp")}
                      {...(p.name ? { error: p.name } : {})}
                    >
                      <Input
                        value={x.name}
                        maxLength={64}
                        disabled={save.pending}
                        onChange={(e) => updateInline(x.key, { name: e.target.value })}
                      />
                    </Field>
                    <Field
                      label={ts("inlineDescription")}
                      {...(p.description ? { error: p.description } : {})}
                    >
                      <Textarea
                        rows={2}
                        maxLength={TEMPLATE_LIMITS.descriptionChars}
                        disabled={save.pending}
                        value={x.description}
                        onChange={(e) => updateInline(x.key, { description: e.target.value })}
                      />
                    </Field>
                    <Field
                      label={ts("inlineInstructions")}
                      {...(p.instructions ? { error: p.instructions } : {})}
                    >
                      <Textarea
                        code
                        rows={4}
                        maxLength={TEMPLATE_LIMITS.inlineInstructionsChars}
                        disabled={save.pending}
                        value={x.instructions}
                        onChange={(e) => updateInline(x.key, { instructions: e.target.value })}
                      />
                    </Field>
                    <Field label={ts("inlineModel")}>
                      <Select
                        value={x.model}
                        disabled={save.pending}
                        onChange={(e) =>
                          updateInline(x.key, { model: e.target.value as AgentTier })
                        }
                        options={AGENT_TIERS.map((tier) => ({
                          value: tier,
                          label: ts(`tier.${tier}`),
                        }))}
                      />
                    </Field>
                    <Field label={t("subagents.tools")}>
                      <Select
                        value={x.toolsMode}
                        disabled={save.pending}
                        onChange={(e) =>
                          updateInline(x.key, {
                            toolsMode: e.target.value as InlineDraft["toolsMode"],
                          })
                        }
                        options={(["all", "none", "list"] as const).map((m) => ({
                          value: m,
                          label: t(`subagents.toolsMode.${m}`),
                        }))}
                      />
                    </Field>
                    {x.toolsMode === "list" ? (
                      <Field
                        label={t("subagents.toolKeys")}
                        help={t("subagents.toolKeysHelp")}
                        {...(p.tools ? { error: p.tools } : {})}
                      >
                        <Textarea
                          rows={3}
                          disabled={save.pending}
                          value={x.toolsText}
                          onChange={(e) => updateInline(x.key, { toolsText: e.target.value })}
                        />
                      </Field>
                    ) : null}
                    <Field
                      label={t("subagents.skills")}
                      optional
                      help={t("subagents.skillsHelp", { max: TEMPLATE_LIMITS.skills })}
                      {...(p.skills ? { error: p.skills } : {})}
                    >
                      <Textarea
                        rows={2}
                        disabled={save.pending}
                        value={x.skillsText}
                        onChange={(e) => updateInline(x.key, { skillsText: e.target.value })}
                      />
                    </Field>
                  </Stack>
                </ItemListItem>
              );
            })}
          </ItemList>
          <Stack direction="row" gap={8}>
            <Button
              disabled={
                save.pending || d.types.length + d.inline.length >= TEMPLATE_LIMITS.subagentTypes
              }
              onClick={() => {
                next.current += 1;
                const key = `new-${next.current}`;
                edit((cur) => ({
                  ...cur,
                  inline: [
                    ...cur.inline,
                    {
                      key,
                      name: "",
                      description: "",
                      instructions: "",
                      model: "inherit",
                      toolsMode: "all",
                      toolsText: "",
                      skillsText: "",
                    },
                  ],
                }));
              }}
            >
              {ts("addInline")}
            </Button>
          </Stack>
          {tooMany ? (
            <Text variant="small" tone="fail">
              {t("subagents.tooMany", { max: TEMPLATE_LIMITS.subagentTypes })}
            </Text>
          ) : null}
        </Stack>
      </FormSection>
    </EditFrame>
  );
}
