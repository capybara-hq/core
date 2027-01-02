import type { ActionRowProps, ListDetailFact } from "@capybara-hq/design";
import type { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { Approval } from "../../../lib/approvals";
import {
  type AutomationAttention,
  hasNotice,
  type InboxItem,
  type PersonalInboxItem,
} from "../../../lib/inbox";
import type { SkillChange } from "../../../lib/skills";

export type Translate = ReturnType<typeof useTranslations>;

export type LocaleKey = "zh" | "en";

export function localeKey(locale: string): LocaleKey {
  return locale === "zh" ? "zh" : "en";
}

/**
 * The open item (spec §6.47, §5.7): its title and status, its facts (translated labels), what
 * belongs with them, the content after them and the decision row.
 */
export interface Detail {
  title: string;
  status?: ReactNode;
  facts: ListDetailFact[];
  aside?: ReactNode | undefined;
  content: ReactNode;
  actionRow: ActionRowProps;
}

/** The labels the row titles start with. */
export interface Labels {
  directChat: string;
  skillChange: Record<SkillChange["kind"], string>;
  request: string;
  setup: string;
  setupDecided: string;
  notice: Translate;
  decided: string;
  approved: string;
  rejected: string;
  cancelled: string;
  schedule: string;
  automationReason(a: AutomationAttention): string;
  item(i: PersonalInboxItem): { source: string; label: string | null };
  offer: string;
}

/**
 * An item that waits for my decision (the row's warn dot, spec §6.47); notices, answers and
 * personal items without buttons don't.
 */
export function waitsForMe(i: InboxItem): boolean {
  return (
    (i.type === "item" && i.item.actions.length > 0) ||
    i.type === "automation_offer" ||
    i.type === "tool_approval" ||
    i.type === "skill_change" ||
    i.type === "automation_attention" ||
    i.type === "catalog_request"
  );
}

/** The id of what an item asks to decide (the approval, the skill change, the request, the notice). */
export function subjectOf(i: InboxItem): string {
  if (i.type === "tool_approval") return i.approval.id;
  if (i.type === "skill_change") return i.skillChange.id;
  if (i.type === "automation_attention" || i.type === "item" || i.type === "automation_offer") {
    return i.id;
  }
  if (hasNotice(i)) return i.notice.id;
  return i.request.id;
}

/**
 * The inbox's approval with what the cache knows of it since: a cached detail that is no longer
 * pending (decided, superseded) wins over the listed copy.
 */
export function knownApproval(listed: Approval, cached: Approval | undefined): Approval {
  return cached !== undefined && cached.id === listed.id && listed.status === "pending"
    ? { ...listed, ...cached }
    : listed;
}
