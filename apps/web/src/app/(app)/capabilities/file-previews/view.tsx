"use client";

import { SettingsPage } from "@capybara-hq/design";
import { FilePreviewersSection } from "../../../../components/FilePreviewersSection";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgCapabilityFrame } from "../../../../components/org-capabilities/frame";
import { roleAtLeast } from "../../../../lib/members";
import { useWorkspace } from "../../../../lib/query/workspace";

export default function FilePreviewsView() {
  const frame = useOrgCapabilityFrame("filePreviews");
  const ws = useWorkspace({ min: "member" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <SettingsPage
      nav={frame.nav}
      activeNav={frame.activeNav}
      header={{ ...frame.header, path: frame.header.path }}
    >
      <FilePreviewersSection orgId={ws.orgId} canEdit={roleAtLeast(ws.role, "admin")} />
    </SettingsPage>
  );
}
