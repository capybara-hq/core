import { notFound } from "next/navigation";
import { parseModelsTab } from "../../../../../lib/models";
import { platformCapabilitySection } from "../../../../../lib/platform-capability-sections";
import PlatformCapabilitySectionView from "./view";

export default async function PlatformCapabilitySectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ section: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const [{ section: slug }, { tab }] = await Promise.all([params, searchParams]);
  const section = platformCapabilitySection(slug);
  if (section === undefined) notFound();
  return (
    <PlatformCapabilitySectionView
      section={section}
      modelsTab={parseModelsTab(Array.isArray(tab) ? tab[0] : tab)}
      webTab={tab === "fetch" ? "fetch" : "search"}
    />
  );
}
