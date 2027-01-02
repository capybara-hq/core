import { versionLabel } from "@capybara-hq/design";
import {
  type CatalogRequest,
  displayNameOf,
  isSetupRequest,
  requestSubject,
  requestVersion,
} from "../../../lib/catalog";
import { hasNotice, type InboxItem, localizedText, type OrgNotice } from "../../../lib/inbox";
import { approvalToolLabel, toolLabelText } from "../../../lib/tool-label";
import { noticeLine } from "./inbox-copy";
import { type Labels, localeKey } from "./inbox-types";

export interface InboxRow {
  title: string;
  trailing: string | null;
  description: string;
}

function joined(...parts: string[]): string {
  return parts.filter((p) => p !== "").join(" · ");
}

function decidedStatusLabel(status: CatalogRequest["status"], labels: Labels): string {
  if (status === "approved") return labels.approved;
  if (status === "cancelled") return labels.cancelled;
  return labels.rejected;
}

function setupRowOf(
  type: "catalog_request" | "catalog_request_decided",
  request: CatalogRequest,
  labels: Labels,
): InboxRow {
  const description =
    type === "catalog_request"
      ? labels.setup
      : joined(
          labels.setupDecided,
          request.status === "approved" ? labels.approved : labels.rejected,
        );
  return {
    title: request.agent?.name ?? "—",
    trailing: null,
    description,
  };
}

function noticeRowOf(notice: OrgNotice, labels: Labels, locale: string): InboxRow {
  const line = noticeLine(notice, labels.notice, locale);
  if (line.name === null) {
    return { title: line.label, trailing: null, description: "" };
  }
  return {
    title: line.name,
    trailing: line.version,
    description: joined(line.label, line.subtitle),
  };
}

/**
 * One list row (spec §5.7): it leads with what the item is about (the tool, the skill, the
 * plugin's display name), the version beside it (never cut, the name takes the ellipsis), and
 * the kind of item on the second line (shared skill · the agent, shared · the org, upload
 * confirmed ...).
 */
export function rowOf(item: InboxItem, labels: Labels, locale: string): InboxRow {
  if (item.type === "automation_offer") {
    const o = item.offer;
    return {
      title: o.subject.title,
      trailing: null,
      description: joined(labels.offer, o.sourceName[localeKey(locale)], o.agent.name),
    };
  }
  if (item.type === "item") {
    const texts = labels.item(item.item);
    return {
      title: localizedText(item.item.title, locale),
      trailing: null,
      description: joined(texts.source, texts.label ?? ""),
    };
  }
  if (item.type === "automation_attention") {
    const a = item.attention;
    return {
      title: a.name,
      trailing: null,
      description: joined(labels.schedule, labels.automationReason(a)),
    };
  }
  if (item.type === "skill_change") {
    const c = item.skillChange;
    return {
      title: c.name,
      trailing: null,
      description: joined(labels.skillChange[c.kind], c.agent.name),
    };
  }
  if (
    (item.type === "catalog_request" || item.type === "catalog_request_decided") &&
    isSetupRequest(item.request)
  ) {
    return setupRowOf(item.type, item.request, labels);
  }
  if (item.type === "catalog_request") {
    const version = requestVersion(item.request);
    return {
      title: displayNameOf(requestSubject(item.request), locale),
      trailing: version === null ? null : versionLabel(version),
      description: labels.request,
    };
  }
  if (hasNotice(item)) {
    return noticeRowOf(item.notice, labels, locale);
  }
  if (item.type === "catalog_request_decided") {
    return {
      title: displayNameOf(requestSubject(item.request), locale),
      trailing: null,
      description: joined(labels.decided, decidedStatusLabel(item.request.status, labels)),
    };
  }
  return {
    title: toolLabelText(approvalToolLabel(item.approval, locale)),
    trailing: null,
    description: item.approval.agent?.name ?? labels.directChat,
  };
}
