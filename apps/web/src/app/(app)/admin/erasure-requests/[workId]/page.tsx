import ErasureRequestView from "./view";

export default async function ErasureRequestPage({
  params,
}: {
  params: Promise<{ workId: string }>;
}) {
  const { workId } = await params;
  return <ErasureRequestView key={workId} workId={workId} />;
}
