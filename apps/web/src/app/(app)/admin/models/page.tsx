import { parseModelsTab } from "../../../../lib/models";
import AdminModelsView from "./view";

/** The layout prefetches the model services and purpose defaults for the platform. */
export default async function AdminModelsPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  const tab = (await searchParams)?.tab;
  return <AdminModelsView tab={parseModelsTab(Array.isArray(tab) ? tab[0] : tab)} />;
}
