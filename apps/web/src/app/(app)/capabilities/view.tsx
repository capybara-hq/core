"use client";

import { SettingsPage } from "@capybara-hq/design";
import { useEffect } from "react";
import { NoAccess } from "../../../components/NoAccess";
import { useOrgCapabilityFrame } from "../../../components/org-capabilities/frame";
import { useRouter } from "../../../i18n/navigation";
import { useWorkspace } from "../../../lib/query/workspace";

export default function OrgCapabilitiesView() {
  const ws = useWorkspace({ min: "member" });
  const router = useRouter();
  const frame = useOrgCapabilityFrame("channels");
  const href = ws.kind === "ok" ? "/channels" : null;
  useEffect(() => {
    if (href !== null) router.replace(href);
  }, [href, router]);
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return href === null ? null : (
    <SettingsPage
      nav={frame.nav}
      activeNav={frame.activeNav}
      header={{ ...frame.header, path: frame.header.path }}
      loading={{ sections: [] }}
    />
  );
}
