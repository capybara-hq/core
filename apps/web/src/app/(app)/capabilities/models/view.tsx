"use client";

import { SettingsPage } from "@capybara-hq/design";
import type { ComponentProps } from "react";
import type { ModelsTab } from "../../../../lib/models";
import { OrgModelsRoute } from "../../settings/models/view";

function ModelSettingsFrame({ header, ...props }: ComponentProps<typeof SettingsPage>) {
  return <SettingsPage {...props} header={{ ...header, path: header.path }} />;
}

export default function View({ tab = "models" }: { tab?: ModelsTab }) {
  return <OrgModelsRoute tab={tab} capability render={ModelSettingsFrame} />;
}
