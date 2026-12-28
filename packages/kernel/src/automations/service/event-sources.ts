import type { TriggerEventDeclaration, TriggerSource } from "@capybara-hq/plugin-sdk";
import { type EffectiveAutomationSettings, readAutomationSettings } from "../effective-settings.js";
import { eventSourceUnavailable, eventTypeUnknown, filterInvalid } from "../errors.js";
import { TriggerSourceTimeout, withDeadline } from "../events/deadline.js";
import { validateFilter } from "../events/guards.js";
import type { AutomationTrigger } from "../types.js";
import type { AutomationsHost } from "./host.js";
import type { EventSourceSetting, EventSourceView, EventTriggerInput } from "./types.js";

/** A trigger source's declarations, within `tools.timeoutMs` (as the dispatcher asks it). */
async function declaredEvents(
  host: AutomationsHost,
  p: { extension: string; impl: TriggerSource },
): Promise<TriggerEventDeclaration[]> {
  const ms = host.config.get().tools.timeoutMs;
  return withDeadline(p.extension, "events()", ms, () => p.impl.events());
}

/**
 * The trigger sources that serve the org now (`trigger-source@1` providers enabled in it with a
 * valid config, admitted by platform policy) and the org has not switched off (`eventSourcesOff`),
 * each with its extension's display name and event declarations: what the automation form builds
 * its event picker and filter rows from. A source whose `events()` fails or does not answer within
 * `tools.timeoutMs` is left out (logged), so one broken source does not take the others' list down.
 */
export async function listEventSources(
  host: AutomationsHost,
  orgId: string,
): Promise<EventSourceView[]> {
  const settings = await readAutomationSettings(host.db, host.config, orgId);
  const { providers } = await host.points.providersFor<TriggerSource>(orgId, "trigger-source");
  const on = providers.filter((p) => !settings.eventSourcesOff.includes(p.extension));
  const declared = await Promise.all(
    on.map(async (p) => {
      if (!(await host.availability.platformAllows("trigger-source", p.extension))) {
        return null;
      }
      try {
        return { p, events: await declaredEvents(host, p) };
      } catch (err) {
        host.log.warn("trigger source events() failed; left out of the event sources", {
          orgId,
          plugin: p.extension,
          err,
        });
        return null;
      }
    }),
  );
  const ok = declared.filter((d) => d !== null);
  const names = await host.displayNames.many(ok.map((d) => d.p.extension));
  return ok.map(({ p, events }) => ({
    source: p.extension,
    name: names.get(p.extension) ?? { zh: p.extension, en: p.extension },
    events,
  }));
}

/** Management also shows paused sources that are ineligible for the authoring picker. */
export async function readEventSourceSettings(
  host: AutomationsHost,
  orgId: string,
): Promise<{ items: EventSourceSetting[]; off: string[] }> {
  const [{ eventSourcesOff: off }, { providers }, denied] = await Promise.all([
    readAutomationSettings(host.db, host.config, orgId),
    host.points.providersFor<TriggerSource>(orgId, "trigger-source"),
    host.platformCapabilities.deniedExtensions("trigger-source"),
  ]);
  const names = await host.displayNames.many(providers.map((p) => p.extension));
  return {
    items: providers.map(({ extension }) => ({
      source: extension,
      name: names.get(extension) ?? { zh: extension, en: extension },
      enabled: !off.includes(extension),
      platformAllowed: !denied.has(extension),
    })),
    off,
  };
}

/**
 * An event trigger as stored: the source must serve the org and not be switched off
 * (`automation.event_source_unavailable`), every type must be declared by it and not directed
 * (`automation.event_type_unknown`: a directed event wakes one agent through acceptance, never
 * through an automation), and the filter must fit the selected types' facts
 * (`automation.filter_invalid`). Whether an owner may see a subject is not checked here: dispatch
 * enforces it through the source's `visible()` for the automation's owner.
 */
export async function checkEventTrigger(
  host: AutomationsHost,
  orgId: string,
  input: EventTriggerInput,
  settings: EffectiveAutomationSettings,
): Promise<AutomationTrigger> {
  const source = input.source.trim();
  const { providers } = await host.points.providersFor<TriggerSource>(orgId, "trigger-source");
  const provider = providers.find((p) => p.extension === source);
  if (
    provider === undefined ||
    settings.eventSourcesOff.includes(source) ||
    !(await host.availability.platformAllows("trigger-source", source))
  ) {
    throw eventSourceUnavailable(
      `${source} is unavailable as an event source. Ask an org admin to check whether it is enabled and provides trigger events, or a super admin to check for a platform pause.`,
    );
  }
  let declared: TriggerEventDeclaration[];
  try {
    declared = await declaredEvents(host, provider);
  } catch (err) {
    host.log.warn("trigger source events() failed while checking an event trigger", {
      orgId,
      plugin: source,
      err,
    });
    throw eventSourceUnavailable(
      `${source} did not answer with its event types (${err instanceof TriggerSourceTimeout ? "it timed out" : "it failed"}); try again later, or use another source or a schedule`,
    );
  }
  const types = [...new Set(input.types.map((x) => x.trim()))];
  const decls: TriggerEventDeclaration[] = [];
  for (const type of types) {
    const d = declared.find((e) => e.type === type);
    if (d === undefined) {
      throw eventTypeUnknown(
        `${source} declares no event type "${type}"; it declares: ${declared.map((e) => e.type).join(", ") || "none"}`,
      );
    }
    if (d.directed) {
      throw eventTypeUnknown(
        `Event type "${type}" is directed at one agent and cannot trigger an automation`,
      );
    }
    decls.push(d);
  }
  const filter = input.filter ?? [];
  const problems = validateFilter(filter, decls);
  if (problems.length > 0) throw filterInvalid(problems.join("; "));
  return { kind: "event", source, types, filter };
}
