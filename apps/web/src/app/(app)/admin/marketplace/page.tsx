import Catalog from "./view";

export default async function PlatformMarketplacePage({
  searchParams,
}: {
  searchParams: Promise<{ sourceId?: string | string[]; q?: string | string[] }>;
}) {
  const params = await searchParams;
  return (
    <Catalog
      sourceId={typeof params.sourceId === "string" ? params.sourceId : ""}
      q={typeof params.q === "string" ? params.q.trim() : ""}
    />
  );
}
