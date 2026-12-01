import { parseModelsTab } from "../../../../lib/models";
import OrgModels from "./view";

export default async function OrgModelsPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  const tab = (await searchParams)?.tab;
  return <OrgModels tab={parseModelsTab(Array.isArray(tab) ? tab[0] : tab)} />;
}
