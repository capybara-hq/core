"use client";

import {
  Field,
  FormSection,
  Input,
  RadioGroup,
  Select,
  Stack,
  Text,
  useTimeZone,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  type Automation,
  type AutomationMode,
  type AutomationPreset,
  HOURLY_MINUTES,
  MONTH_DAYS,
  PRESET_KINDS,
  type PresetKind,
  switchPreset,
  zoneOf,
} from "../../lib/automations";
import { useTimeZoneOptions } from "../../lib/use-time-zone-options";
import { type AutomationDraft, COALESCE_MAX_SECONDS, coalesceValid, type SetDraft } from "./draft";
import { EventTriggerFields } from "./EventTriggerFields";

function triggerKindPatch(
  kind: "time" | "event",
  mode: AutomationMode,
): Partial<Pick<AutomationDraft, "mode" | "chat">> {
  // A mode the new trigger cannot have falls back to a new conversation per run.
  if (kind === "event" && mode === "chat") return { mode: "new", chat: null };
  if (kind === "time" && mode === "subject") return { mode: "new" };
  return {};
}

export function ScheduleSection({
  orgId,
  draft,
  setDraft,
  existing,
  readOnly,
  minIntervalMinutes,
  createZone,
}: {
  orgId: string;
  draft: AutomationDraft;
  setDraft: SetDraft;
  existing?: Automation | undefined;
  readOnly: boolean;
  minIntervalMinutes?: number | undefined;
  createZone?: string | undefined;
}) {
  const t = useTranslations("automations.form");
  const isEvent = draft.triggerKind === "event";
  const set = <K extends keyof AutomationDraft>(k: K, v: AutomationDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));
  const setKind = (kind: "time" | "event") =>
    setDraft((d) => ({
      ...d,
      triggerKind: kind,
      ...triggerKindPatch(kind, d.mode),
    }));

  return (
    <FormSection id="schedule" title={t("schedule")} description={t("scheduleHint")}>
      <Stack gap={12}>
        <RadioGroup
          label={t("triggerKind")}
          value={draft.triggerKind}
          disabled={readOnly}
          onChange={(v) => setKind(v as "time" | "event")}
          options={[
            { value: "time", label: t("kind.time") },
            { value: "event", label: t("kind.event") },
          ]}
        />
        {isEvent && (
          <EventTriggerFields
            orgId={orgId}
            event={draft.event}
            disabled={readOnly}
            onChange={(f) => setDraft((d) => ({ ...d, event: f(d.event) }))}
          />
        )}
        {isEvent && (
          <Field
            label={t("coalesce.label")}
            optional
            help={t("coalesce.hint")}
            {...(!coalesceValid(draft.coalesce) && {
              error: t("coalesce.invalid", { max: COALESCE_MAX_SECONDS }),
            })}
          >
            <Input
              type="number"
              name="coalesce"
              min={1}
              max={COALESCE_MAX_SECONDS}
              value={draft.coalesce}
              disabled={readOnly}
              onChange={(e) => set("coalesce", e.target.value.trim())}
            />
          </Field>
        )}
        {!isEvent && (
          <TimeScheduleFields
            draft={draft}
            setDraft={setDraft}
            existing={existing}
            readOnly={readOnly}
            minIntervalMinutes={minIntervalMinutes}
            createZone={createZone}
          />
        )}
      </Stack>
    </FormSection>
  );
}

function TimeScheduleFields({
  draft,
  setDraft,
  existing,
  readOnly,
  minIntervalMinutes,
  createZone,
}: {
  draft: AutomationDraft;
  setDraft: SetDraft;
  existing?: Automation | undefined;
  readOnly: boolean;
  minIntervalMinutes?: number | undefined;
  createZone?: string | undefined;
}) {
  const t = useTranslations("automations.form");
  const tw = useTranslations("automations");
  const zone = useTimeZone();
  const p = draft.preset;
  const set = <K extends keyof AutomationDraft>(k: K, v: AutomationDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));
  const setPreset = (preset: AutomationPreset) => set("preset", preset);
  const existingZone = existing === undefined ? null : zoneOf(existing.trigger);
  const zones = useTimeZoneOptions(existingZone);

  return (
    <>
      <Field label={t("preset")}>
        <Select
          value={p.kind}
          disabled={readOnly}
          onChange={(e) => setPreset(switchPreset(p, e.target.value as PresetKind))}
          options={PRESET_KINDS.map((k) => ({ value: k, label: t(`presets.${k}`) }))}
        />
      </Field>
      {p.kind === "hourly" && (
        <Field label={t("minute")}>
          <Select
            value={String(p.minute)}
            disabled={readOnly}
            onChange={(e) => setPreset({ kind: "hourly", minute: Number(e.target.value) })}
            options={HOURLY_MINUTES.map((m) => ({
              value: String(m),
              label: `:${String(m).padStart(2, "0")}`,
            }))}
          />
        </Field>
      )}
      {p.kind === "weekly" && (
        <Field label={t("weekday")}>
          <Select
            value={String(p.day)}
            disabled={readOnly}
            onChange={(e) => setPreset({ ...p, day: Number(e.target.value) })}
            options={[1, 2, 3, 4, 5, 6, 0].map((d) => ({
              value: String(d),
              label: tw(`weekday.${d}` as "weekday.0"),
            }))}
          />
        </Field>
      )}
      {p.kind === "monthly" && (
        <Field label={t("dayOfMonth")}>
          <Select
            value={String(p.day)}
            disabled={readOnly}
            onChange={(e) => setPreset({ ...p, day: Number(e.target.value) })}
            options={Array.from({ length: MONTH_DAYS }, (_, i) => ({
              value: String(i + 1),
              label: String(i + 1),
            }))}
          />
        </Field>
      )}
      {"time" in p && (
        <Field label={t("time")}>
          <Input
            type="time"
            value={p.time}
            disabled={readOnly}
            onChange={(e) => setPreset({ ...p, time: e.target.value })}
          />
        </Field>
      )}
      {p.kind === "once" && (
        <Field label={t("at")} required>
          <Input
            type="datetime-local"
            value={p.at}
            disabled={readOnly}
            onChange={(e) => setPreset({ kind: "once", at: e.target.value })}
          />
        </Field>
      )}
      {p.kind === "custom" && (
        <Field label={t("cron")} required help={t("cronHelp")}>
          <Input
            value={p.expr}
            maxLength={200}
            disabled={readOnly}
            onChange={(e) => setPreset({ kind: "custom", expr: e.target.value })}
          />
        </Field>
      )}
      {existingZone === null ? (
        <Text variant="small" tone="muted">
          {t("zoneCreate", { zone: createZone ?? zone ?? "UTC" })}
        </Text>
      ) : (
        <Field label={t("zone")}>
          <Select
            name="timeZone"
            value={draft.timeZone ?? existingZone}
            disabled={readOnly}
            onChange={(e) => set("timeZone", e.target.value)}
            options={zones}
          />
        </Field>
      )}
      {p.kind !== "once" && (
        <Text variant="small" tone="muted">
          {t("jitter")}
        </Text>
      )}
      {p.kind !== "once" && minIntervalMinutes !== undefined && (
        <Text variant="small" tone="muted">
          {t("minInterval", { n: minIntervalMinutes })}
        </Text>
      )}
      {p.kind !== "once" && (
        <Field label={t("expires")} optional help={t("expiresHelp")}>
          <Input
            type="date"
            name="expires"
            value={draft.expires}
            disabled={readOnly}
            onChange={(e) => set("expires", e.target.value)}
          />
        </Field>
      )}
    </>
  );
}
