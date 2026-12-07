"use client";

import { ListPage } from "@capybara-hq/design";
import SourcesView, { type SourcesFrameProps } from "../../plugins/sources/view";

export default function PlatformMarketplaceSourcesView() {
  return <SourcesView standalone frame={MarketplaceSourcesFrame} />;
}

function MarketplaceSourcesFrame({ header, ...props }: SourcesFrameProps) {
  return <ListPage {...props} header={{ ...header, path: header.path }} />;
}
