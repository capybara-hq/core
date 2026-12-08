"use client";

import { ListPage } from "@capybara-hq/design";
import MarketplaceView, { type MarketplaceFrameProps } from "../plugins/market/view";

export default function PlatformMarketplaceView(props: { sourceId: string; q: string }) {
  return <MarketplaceView {...props} standalone frame={MarketplaceFrame} />;
}

function MarketplaceFrame({ header, ...props }: MarketplaceFrameProps) {
  return <ListPage {...props} header={{ ...header, path: header.path }} />;
}
