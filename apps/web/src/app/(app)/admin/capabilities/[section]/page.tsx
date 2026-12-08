import { notFound } from "next/navigation";
import { parseModelsTab } from "../../../../../lib/models";
import {
  firstPlatformParam,
  platformCapabilitySection,
  platformWebTab,
} from "../../../../../lib/platform-capability-sections";
import PlatformCapabilitySectionView from "./view";

export default async function PlatformCapabilitySectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ section: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const [{ section: slug }, search] = await Promise.all([params, searchParams]);
  const tab = firstPlatformParam(search, "tab");
  const section = platformCapabilitySection(slug);
  if (section === undefined) notFound();
  return (
    <PlatformCapabilitySectionView
      section={section}
      modelsTab={parseModelsTab(tab)}
      webTab={platformWebTab(tab)}
    />
  );
}
