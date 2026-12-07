"use client";

import { DetailPage } from "@capybara-hq/design";
import type { ComponentProps } from "react";
import { OrgModelProviderRoute } from "../../../settings/models/[plugin]/view";

function ModelDetailFrame({ header, ...props }: ComponentProps<typeof DetailPage>) {
  return <DetailPage {...props} header={{ ...header, path: header.path }} />;
}

export default function View({ plugin }: { plugin: string }) {
  return <OrgModelProviderRoute plugin={plugin} capability render={ModelDetailFrame} />;
}
