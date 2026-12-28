"use client";

import { Checkbox, FormSection, Select, Stack, Subsection, Text } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { TEMPLATE_LIMITS } from "../../../lib/agent-templates";
import { retryOnMountOf } from "../../../lib/query/client";
import { skillsQuery } from "../../../lib/query/skills";
import {
  canonicalOff,
  disallowedToOff,
  offToDisallowed,
  skillIsOff,
  skillNameKeys,
} from "../../../lib/skills-off";
import { OrgSkillsPicker } from "../../AgentSkills";
import { sameJson } from "../../agent/definition-parts";
import { useSectionDraft } from "../../agent/useSectionDraft";
import { navLevelOf } from "../../shell/nav";
import { useSession } from "../../shell/session";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { EditFrame } from "./shared";

/**
 * Skills: what the template turns off (`disallowedSkills`) with the agent page's grouped list
 * (`OrgSkillsPicker`, a checked row is on; a plugin head is `<plugin>:*`, a plugin's row
 * `<plugin>:<name>`, a skill without a plugin its bare name), and the skills a sub-agent made
 * from it loads first (`skills`, at most 3: the chosen names, unticking drops one, a select adds
 * one of the org's on skills). A name the org does not have stays listed and is marked (creating
 * from the template leaves it out). Entries for skills the org does not show stay as saved.
 */
export function SkillsEdit() {
  const t = useTranslations("agents.templatePage");
  const { orgId, template, definition } = useTemplatePage();
  const { me } = useSession();
  const save = useTemplateSave();
  const sq = skillsQuery(orgId);
  const skills = useQuery({ ...sq, retryOnMount: retryOnMountOf(sq.queryKey) });
  const saved = {
    off: disallowedToOff(definition.disallowedSkills ?? []),
    first: definition.skills ?? [],
  };
  const draft = useSectionDraft(saved);
  const d = draft.draft;
  const org = skills.data?.skills.filter((s) => s.scope !== "agent");
  const orgNames = new Set((org ?? []).map((s) => s.name));
  const edit = (fn: (cur: typeof saved) => typeof saved) => {
    save.begin();
    draft.set(fn);
  };
  const disallowed = offToDisallowed(canonicalOff(d.off));
  const tooMany = disallowed.length > TEMPLATE_LIMITS.disallowedSkills;
  const offChanged = !sameJson(disallowed, offToDisallowed(canonicalOff(saved.off)));
  const unsaved = [offChanged, !sameJson(d.first, saved.first)].filter(Boolean).length;
  /** The org's skills a sub-agent may load first: on, in the model's catalog, not chosen yet. */
  const addable = (org ?? []).filter(
    (s) => s.manual !== true && !d.first.includes(s.name) && !skillIsOff(d.off, s, skillNameKeys),
  );

  async function onSave() {
    if (save.pending || tooMany) return;
    const r = await save.send(
      withDefinition(template, {
        skills: d.first.length === 0 && definition.skills === undefined ? undefined : d.first,
        disallowedSkills:
          disallowed.length === 0 && definition.disallowedSkills === undefined
            ? undefined
            : disallowed,
      }),
    );
    if (r.saved) draft.reset();
  }

  return (
    <EditFrame
      save={save}
      unsaved={unsaved}
      errors={tooMany ? 1 : 0}
      onSave={() => void onSave()}
      onDiscard={draft.reset}
    >
      <FormSection id="skills" title={t("sections.skills")} description={t("skills.hint")}>
        {/* while the skills load, nothing: never the empty state */}
        {org === undefined && !skills.isError ? null : (
          <OrgSkillsPicker
            skills={org}
            value={d.off}
            onChange={(off) => edit((cur) => ({ ...cur, off }))}
            keyOf={skillNameKeys}
            skillsHref={navLevelOf(me) === "guest" ? undefined : "/skills"}
            disabled={save.pending}
          />
        )}
        {tooMany ? (
          <Text variant="small" tone="fail">
            {t("skills.tooMany", { max: TEMPLATE_LIMITS.disallowedSkills })}
          </Text>
        ) : null}
        <Subsection
          variant="divided"
          title={t("skills.firstLabel")}
          description={t("skills.firstHint")}
          actions={
            <Text variant="small" tone="faint">
              {t("skills.firstCount", { count: d.first.length, max: TEMPLATE_LIMITS.skills })}
            </Text>
          }
        >
          <Stack gap={4}>
            {d.first.map((name) => (
              <Checkbox
                key={`first:${name}`}
                label={
                  org === undefined || orgNames.has(name) ? name : t("skills.missing", { name })
                }
                checked
                disabled={save.pending}
                onChange={() =>
                  edit((cur) => ({ ...cur, first: cur.first.filter((x) => x !== name) }))
                }
              />
            ))}
            {d.first.length < TEMPLATE_LIMITS.skills && addable.length > 0 ? (
              <Select
                aria-label={t("skills.addFirst")}
                placeholder={t("skills.addFirst")}
                density="dense"
                disabled={save.pending}
                value=""
                onChange={(e) => {
                  const name = e.target.value;
                  if (name !== "") edit((cur) => ({ ...cur, first: [...cur.first, name] }));
                }}
                options={addable.map((s) => ({ value: s.name, label: s.name }))}
              />
            ) : null}
            {d.first.length === 0 && addable.length === 0 ? (
              <Text variant="small" tone="faint">
                {t("skills.noFirst")}
              </Text>
            ) : null}
          </Stack>
        </Subsection>
      </FormSection>
    </EditFrame>
  );
}
