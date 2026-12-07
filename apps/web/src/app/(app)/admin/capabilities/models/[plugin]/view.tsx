"use client";

import { DetailPage } from "@capybara-hq/design";
import ModelProviderView, { type ModelDetailFrameProps } from "../../../models/[plugin]/view";

export default function CapabilityModelProviderView({ plugin }: { plugin: string }) {
  return <ModelProviderView capability plugin={plugin} frame={CapabilityModelFrame} />;
}

function CapabilityModelFrame({ header, ...props }: ModelDetailFrameProps) {
  return <DetailPage {...props} header={{ ...header, path: header.path }} />;
}
