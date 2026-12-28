"use client";

import {
  type ActionRowProps,
  Button,
  DateTime,
  ItemList,
  type ItemListRow,
  LinkButton,
  Stack,
  StatusMark,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { connectionOf, reviewHoldOf } from "../../../lib/automations";
import {
  type AutomationAttention,
  type AutomationOffer,
  localizedText,
  type PersonalInboxItem,
} from "../../../lib/inbox";
import { networkGrantHost } from "../../../lib/network-hosts";
import { automationReason, itemLink, personalItemTexts } from "./inbox-copy";
import { type Detail, localeKey, type Translate } from "./inbox-types";

type PersonalItemAction = PersonalInboxItem["actions"][number];

function personalItemActionRow({
  first,
  second,
  link,
  pending,
  ti,
  locale,
  onAction,
  onDismiss,
  onOpen,
}: {
  first: PersonalItemAction | undefined;
  second: PersonalItemAction | undefined;
  link: string | null;
  pending: boolean;
  ti: Translate;
  locale: string;
  onAction(actionId: string): void;
  onDismiss(): void;
  onOpen(link: string): void;
}): ActionRowProps {
  const lk = localeKey(locale);
  if (first === undefined) {
    return {
      primary: {
        label: ti("dismiss"),
        onSelect: onDismiss,
        loading: pending,
        disabled: pending,
      },
      ...(link !== null ? { secondary: { label: ti("open"), onSelect: () => onOpen(link) } } : {}),
    };
  }
  const button = (a: PersonalItemAction) => ({
    label: a.label[lk],
    onSelect: () => onAction(a.id),
    disabled: pending,
  });
  return {
    cancel: { label: ti("dismiss"), onSelect: onDismiss, disabled: pending },
    ...(second !== undefined ? { secondary: button(second) } : {}),
    primary: { ...button(first), loading: pending },
  };
}

/**
 * One of my personal items (collaboration spec §4.9): its body (the platform's own kinds read with
 * their own copy), a link to open, and its buttons. The first two buttons that are not `danger`
 * stand in the action row (dismiss as its cancel), the others in the content; a `danger` button
 * is a danger button there and asks for confirmation (`onDanger`) before it runs. Without a plain
 * button, dismiss is the primary and open the secondary.
 */
export function personalItemDetail({
  item,
  pending,
  onAction,
  onDanger,
  onDismiss,
  onOpen,
  ti,
  locale,
}: {
  item: PersonalInboxItem;
  pending: boolean;
  onAction(actionId: string): void;
  onDanger(action: PersonalItemAction): void;
  onDismiss(): void;
  onOpen(link: string): void;
  ti: Translate;
  locale: string;
}): Detail {
  const texts = personalItemTexts(item, ti, locale);
  const lk = localeKey(locale);
  const label = (a: PersonalItemAction) => a.label[lk];
  const plain = item.actions.filter((a) => a.style !== "danger");
  const danger = item.actions.filter((a) => a.style === "danger");
  const [first, second, ...rest] = plain;
  const link = itemLink(item);
  const body = texts.hint ?? localizedText(item.body, locale);
  const title = localizedText(item.title, locale);
  return {
    title,
    ...(texts.label !== null
      ? { status: <StatusMark status="waiting" label={texts.label} /> }
      : {}),
    facts: [
      { label: ti("source"), value: texts.source },
      ...(link !== null && first !== undefined
        ? [{ label: ti("open"), value: <TextLink href={link}>{title}</TextLink> }]
        : []),
      { label: ti("expires"), value: <DateTime value={item.expiresAt} /> },
    ],
    actionRow: personalItemActionRow({
      first,
      second,
      link,
      pending,
      ti,
      locale,
      onAction,
      onDismiss,
      onOpen,
    }),
    content: (
      <Stack gap={12}>
        {body !== "" && <Text variant="prose">{body}</Text>}
        {rest.map((a) => (
          <Button key={a.id} density="dense" disabled={pending} onClick={() => onAction(a.id)}>
            {label(a)}
          </Button>
        ))}
        {danger.map((a) => (
          <Button
            key={a.id}
            variant="danger"
            density="dense"
            disabled={pending}
            onClick={() => onDanger(a)}
          >
            {label(a)}
          </Button>
        ))}
      </Stack>
    ),
  };
}

/**
 * Work a source assigned to me and my agent (collaboration spec §4.4): what happened, the source,
 * the agent and when the offer expires. Accept (primary) lets the agent work on it as me through my
 * acceptance automation for the source; decline (secondary) tells whoever assigned it.
 */
export function offerDetail({
  offer,
  pending,
  onDecide,
  to,
  locale,
}: {
  offer: AutomationOffer;
  pending: boolean;
  onDecide(decision: "accept" | "decline"): void;
  to: Translate;
  locale: string;
}): Detail {
  const source = offer.sourceName[localeKey(locale)];
  const agent = offer.agent.name || offer.agent.id;
  const url = offer.subject.url;
  return {
    title: offer.subject.title,
    status: <StatusMark status="waiting" label={to("label")} />,
    facts: [
      { label: to("source"), value: source },
      { label: to("agent"), value: agent },
      ...(url !== undefined && url !== ""
        ? [{ label: to("item"), value: <TextLink href={url}>{offer.subject.title}</TextLink> }]
        : []),
      { label: to("expires"), value: <DateTime value={offer.expiresAt} /> },
    ],
    actionRow: {
      secondary: { label: to("decline"), onSelect: () => onDecide("decline"), disabled: pending },
      primary: {
        label: to("accept"),
        onSelect: () => onDecide("accept"),
        loading: pending,
        disabled: pending,
      },
    },
    content: (
      <Stack gap={12}>
        <Text variant="prose">{to("hint", { source, agent })}</Text>
        {offer.summary !== "" && <Text variant="prose">{offer.summary}</Text>}
      </Stack>
    ),
  };
}

function missingAutomationRow(
  k: string,
  a: AutomationAttention,
  pending: boolean,
  onAdd: (toolKey: string) => void,
  tsa: Translate,
): ItemListRow {
  const host = networkGrantHost(k);
  if (host !== null) {
    if ((a.needsAdmin ?? []).includes(k)) {
      return { id: k, title: host, status: { label: tsa("needsAdmin") } };
    }
    return {
      id: k,
      title: host,
      actions: (
        <Button density="dense" disabled={pending} onClick={() => onAdd(k)}>
          {tsa("addDomain")}
        </Button>
      ),
    };
  }
  const slug = connectionOf(k);
  if (slug !== null) {
    return {
      id: k,
      title: slug,
      actions: (
        <LinkButton href="/account/connections" density="dense">
          {tsa("connect", { slug })}
        </LinkButton>
      ),
    };
  }
  if (a.needsRole.includes(k)) {
    return { id: k, title: k, status: { label: tsa("needsRole") } };
  }
  return {
    id: k,
    title: k,
    actions: (
      <Button density="dense" disabled={pending} onClick={() => onAdd(k)}>
        {tsa("add")}
      </Button>
    ),
  };
}

/**
 * My automation that needs me (automations spec §8): why, and for refused tools each one
 * with what to do: add to pre-approved tools, requires a role you do not have (no action), or
 * connect <slug> for a personal connector. The primary opens the task.
 */
export function automationDetail({
  attention: a,
  createdAt,
  pending,
  onAdd,
  onOpen,
  tsa,
  t,
  departed,
}: {
  attention: AutomationAttention;
  createdAt: string;
  pending: boolean;
  onAdd(toolKey: string): void;
  onOpen(): void;
  tsa: Translate;
  t: Translate;
  /** "Former member": the name of an admin who has left. */
  departed: string;
}): Detail {
  const reason = automationReason(a, tsa, departed);
  // a call the command review held is no grant: the task run shows it, the inbox never offers it
  const missing = a.missing.filter((k) => reviewHoldOf(k) === null);
  return {
    facts: [
      { label: tsa("task"), value: a.name },
      { label: tsa("reasonLabel"), value: reason },
      { label: t("requested"), value: <DateTime value={createdAt} /> },
    ],
    actionRow: { primary: { label: tsa("open"), onSelect: onOpen } },
    title: a.name,
    status: <StatusMark status="waiting" label={tsa("label")} />,
    content: (
      <Stack gap={12}>
        <Text variant="prose">{reason}</Text>
        {a.error !== null && a.error !== undefined && <Text variant="prose">{a.error}</Text>}
        {missing.length > 0 && (
          <ItemList
            label={tsa("missing")}
            rows={missing.map((k) => missingAutomationRow(k, a, pending, onAdd, tsa))}
          />
        )}
      </Stack>
    ),
  };
}
