import { useEffect, useState } from "react";
import { Drawer } from "../overlays/drawer";
import { popOverlaysThen } from "../overlays/use-overlay-history";
import { useDesignT } from "../provider";
import { NavDrawer, type NavDrawerProps } from "./nav-drawer";
import { OnboardingChecklistEntry, OnboardingChecklistSheet } from "./onboarding-checklist";
import { SidebarPanel, type SidebarProps } from "./sidebar";
import { keepSidebarEdit } from "./sidebar-overlay";

export function CompactDrawer({
  native,
  sidebar,
  ...props
}: NavDrawerProps & { native: boolean; sidebar: Omit<SidebarProps, "onOpenCommands"> }) {
  const t = useDesignT();

  const { open, onOpenChange, onNavigate, data, onboardingChecklist } = props;
  const [checklistOpen, setChecklistOpen] = useState(false);
  const available = !native && open && !!onboardingChecklist;
  useEffect(() => {
    if (!available) setChecklistOpen(false);
  }, [available]);
  if (native) return <NavDrawer {...props} />;
  const checklist = onboardingChecklist ? (
    <OnboardingChecklistEntry
      data={onboardingChecklist}
      expanded={checklistOpen}
      onOpen={() => setChecklistOpen(true)}
    />
  ) : null;
  const close = () => onOpenChange(false);
  const { context, conversations } = sidebar;
  const visible = (item: { compact?: string }) => item.compact !== "hidden";
  const compactContext =
    context.kind === "work"
      ? {
          ...context,
          primaryExtensions: (context.primaryExtensions ?? []).filter(visible),
          moreExtensions: (context.moreExtensions ?? []).filter(visible),
        }
      : context;
  const groups = conversations?.groups.map((group) => {
    const start = group.onNew;
    if (!start) return group;
    return {
      ...group,
      onNew: () => {
        if (!popOverlaysThen(start)) start();
      },
    };
  });
  return (
    <>
      <Drawer
        open={open}
        onOpenChange={onOpenChange}
        label={t("drawer.label")}
        onEscapeKeyDown={keepSidebarEdit}
        {...(onNavigate ? { onNavigate } : {})}
      >
        <SidebarPanel
          variant="full"
          compactDrawer={{ checklist }}
          inDrawer={close}
          p={{
            ...sidebar,
            context: compactContext,
            ...(conversations && groups ? { conversations: { ...conversations, groups } } : {}),
            onOpenCommands: () => {
              close();
              data.onSearch?.();
            },
          }}
        />
      </Drawer>
      {onboardingChecklist ? (
        <OnboardingChecklistSheet
          data={onboardingChecklist}
          open={available && checklistOpen}
          onOpenChange={setChecklistOpen}
          onLeave={close}
          onNavigate={onNavigate}
        />
      ) : null}
    </>
  );
}
