"use client";

import { DetailPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath } from "../../../../components/shell/path";
import { useAdmin } from "../../../../lib/query/workspace";
import { PlatformProviderContents } from "../capabilities/[section]/view";

export default function PushView() {
  const t = useTranslations("platformCapability");
  const entry = useTranslations("capabilityEntry");
  const title = entry("push");
  const path = usePagePath("admin", { label: title });
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <DetailPage header={{ path, title, description: t("description.push") }}>
      <PlatformProviderContents section="push" me={gate.me} />
    </DetailPage>
  );
}
