import { parseOrgWebToolsTab } from "../../../../lib/org-capability-tabs";
import WebToolsView from "./view";

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  return <WebToolsView initial={parseOrgWebToolsTab((await searchParams)?.tab)} />;
}
