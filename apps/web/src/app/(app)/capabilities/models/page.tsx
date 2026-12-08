import { parseModelsTab } from "../../../../lib/models";
import OrgModelsView from "./view";

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  const tab = (await searchParams)?.tab;
  return <OrgModelsView capability tab={parseModelsTab(typeof tab === "string" ? tab : null)} />;
}
