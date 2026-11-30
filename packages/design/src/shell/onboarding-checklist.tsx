import { type MouseEvent, useId, useState } from "react";
import { Button, IconButton, LinkButton } from "../controls/button";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { Text } from "../layout/index";
import { BottomSheet } from "../overlays/bottom-sheet";
import { inAppHref } from "../overlays/drawer";
import { Popover } from "../overlays/menus";
import { popOverlaysThen } from "../overlays/use-overlay-history";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";

export type OnboardingChecklistProps = {
  title: string;
  /** The localized completed / total count. */
  progress: string;
  /** The localized completion sentence used inside the overlay. */
  summary: string;
  description: string;
  dismissLabel: string;
  closeLabel: string;
  assistLabel: string;
  selfLabel: string;
  items: readonly {
    id: string;
    label: string;
    done: boolean;
    icon?: IconName;
    selfHref?: string;
    assistHref?: string;
  }[];
  /** Called each time the checklist is opened. */
  onOpen?(): void;
  onDismiss(): void;
  dismissing?: boolean;
};

type ControlProps = {
  data: OnboardingChecklistProps;
  onOpen?: () => void;
  rail?: boolean;
  expanded?: boolean;
};

export function OnboardingChecklistEntry({ data, onOpen, ...props }: ControlProps) {
  return checklistTrigger({
    ...props,
    data,
    onOpen: () => {
      onOpen?.();
      data.onOpen?.();
    },
  });
}

function checklistTrigger({ data, onOpen, rail, expanded }: ControlProps) {
  const label = `${data.title} ${data.progress}`;
  const completed = data.items.filter((item) => item.done).length;
  return rail ? (
    <IconButton
      part="onboarding-checklist-entry"
      className="cb-onboarding-rail"
      label={label}
      title={label}
      icon={<Icon name="list-checks" size={16} />}
    />
  ) : (
    <button
      type="button"
      className="cb-onboarding-entry"
      data-part="onboarding-checklist-entry"
      aria-label={label}
      aria-haspopup="dialog"
      {...(expanded !== undefined ? { "aria-expanded": expanded } : {})}
      {...(onOpen ? { onClick: onOpen } : {})}
    >
      <span className="cb-onboarding-entry-label">
        <Icon name="list-checks" size={16} />
        <span>{data.title}</span>
        <span className="cb-onboarding-count">{data.progress}</span>
      </span>
      <progress
        data-part="onboarding-checklist-progress"
        aria-hidden="true"
        max={data.items.length || 1}
        value={completed}
      />
    </button>
  );
}

function ChecklistRow({
  item,
  assistLabel,
  selfLabel,
  doneLabel,
  stacked,
}: {
  item: OnboardingChecklistProps["items"][number];
  assistLabel: string;
  selfLabel: string;
  doneLabel: string;
  stacked: boolean;
}) {
  const Link = useDesignLink();
  const labelId = useId();
  return (
    <li
      className="cb-onboarding-row"
      data-part="onboarding-checklist-item"
      data-state={item.done ? "done" : undefined}
    >
      <span className="cb-onboarding-row-label">
        <Icon name={item.done ? "check" : (item.icon ?? "circle")} size={16} />
        {item.done ? <s id={labelId}>{item.label}</s> : <span id={labelId}>{item.label}</span>}
      </span>
      {item.done ? (
        <span className="cb-onboarding-done">{doneLabel}</span>
      ) : (
        <div className="cb-onboarding-row-actions" data-part="onboarding-checklist-item-actions">
          {item.assistHref ? (
            <LinkButton
              href={item.assistHref}
              variant="secondary"
              density="dense"
              aria-describedby={labelId}
            >
              <Icon name="agent" size={14} />
              <span>{assistLabel}</span>
            </LinkButton>
          ) : null}
          {item.selfHref &&
            (stacked ? (
              <LinkButton href={item.selfHref} density="dense" aria-describedby={labelId}>
                <span>{selfLabel}</span>
              </LinkButton>
            ) : (
              <Link className="cb-onboarding-link" href={item.selfHref} aria-describedby={labelId}>
                <span>{selfLabel}</span>
                <Icon name="chevron-right" size={14} />
                <LinkPendingMark />
              </Link>
            ))}
        </div>
      )}
    </li>
  );
}

function ChecklistBody({
  data,
  descriptionId,
  stacked = false,
  onPick,
}: {
  data: OnboardingChecklistProps;
  descriptionId: string;
  stacked?: boolean;
  onPick(href: string, event: MouseEvent<HTMLUListElement>): void;
}) {
  const t = useDesignT();
  return (
    <div className="cb-onboarding-body">
      <span className="cb-onboarding-count">{data.summary}</span>
      <p id={descriptionId}>
        <Text variant="prose" tone="muted">
          {data.description}
        </Text>
      </p>
      <ul
        className="cb-onboarding-list"
        data-layout={stacked ? "stacked" : "inline"}
        onClickCapture={(event) => {
          const href = inAppHref(event);
          if (href !== null) onPick(href, event);
        }}
      >
        {data.items.map((item) => (
          <ChecklistRow
            key={item.id}
            item={item}
            assistLabel={data.assistLabel}
            selfLabel={data.selfLabel}
            doneLabel={t("checklist.completed")}
            stacked={stacked}
          />
        ))}
      </ul>
    </div>
  );
}

function ChecklistActions({ data, onClose }: { data: OnboardingChecklistProps; onClose(): void }) {
  return (
    <div className="cb-onboarding-actions">
      <Button
        variant="ghost"
        part="onboarding-checklist-dismiss"
        loading={data.dismissing === true}
        onClick={data.onDismiss}
      >
        {data.dismissLabel}
      </Button>
      <Button part="onboarding-checklist-close" onClick={onClose}>
        {data.closeLabel}
      </Button>
    </div>
  );
}

export function OnboardingChecklistPopover({
  data,
  rail,
}: {
  data: OnboardingChecklistProps;
  rail: boolean;
}) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const descriptionId = useId();
  // Radix needs a direct anchor node so it can pass the trigger attributes and ref.
  const trigger = checklistTrigger({ data, rail });
  return (
    <Popover
      trigger={trigger}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) data.onOpen?.();
      }}
      side="right"
      align="end"
      labelledBy={titleId}
      describedBy={descriptionId}
      part="onboarding-checklist-popover"
      flush
    >
      <header className="cb-onboarding-head">
        <h2 id={titleId}>{data.title}</h2>
      </header>
      <ChecklistBody data={data} descriptionId={descriptionId} onPick={() => setOpen(false)} />
      <footer className="cb-onboarding-foot">
        <ChecklistActions data={data} onClose={() => setOpen(false)} />
      </footer>
    </Popover>
  );
}

export function OnboardingChecklistSheet({
  data,
  open,
  onOpenChange,
  onLeave,
  onNavigate,
}: {
  data: OnboardingChecklistProps;
  open: boolean;
  onOpenChange(open: boolean): void;
  onLeave(): void;
  onNavigate: ((href: string) => void) | undefined;
}) {
  const descriptionId = useId();
  const pick = (href: string, event: MouseEvent<HTMLUListElement>) => {
    const navigate = () => {
      if (onNavigate) onNavigate(href);
      else window.location.assign(href);
    };
    // Traverse back past both sheets before the pick. A router push made first would race Back.
    if (popOverlaysThen(navigate)) event.preventDefault();
    else if (onNavigate) {
      event.preventDefault();
      navigate();
    }
    onOpenChange(false);
    onLeave();
  };
  return (
    <BottomSheet
      title={data.title}
      describedBy={descriptionId}
      part="onboarding-checklist-sheet"
      open={open}
      onOpenChange={onOpenChange}
      footer={<ChecklistActions data={data} onClose={() => onOpenChange(false)} />}
    >
      <ChecklistBody data={data} descriptionId={descriptionId} onPick={pick} stacked />
    </BottomSheet>
  );
}
