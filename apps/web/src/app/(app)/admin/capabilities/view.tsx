"use client";

import { SettingsPage } from "@capybara-hq/design";
import type { ModelsTab } from "../../../../lib/models";
import AdminModelsView, { type ModelsFrameProps } from "../models/view";
import { useCapabilityFrame } from "./CapabilityFrame";

export default function PlatformHubView({ tab = "models" }: { tab?: ModelsTab }) {
  return <AdminModelsView capability tab={tab} frame={HubModelsFrame} />;
}

function HubModelsFrame({ header, loading, actionRow, children }: ModelsFrameProps) {
  const { path, title, ...frame } = useCapabilityFrame("models");
  return (
    <SettingsPage
      {...frame}
      header={{ ...header, path, title }}
      {...(loading ? { loading: {} } : {})}
      {...(actionRow === undefined ? {} : { actionRow })}
    >
      {children}
    </SettingsPage>
  );
}
