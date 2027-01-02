import { notFound } from "next/navigation";
import { connection } from "next/server";
import { WholePageRoot } from "../../../../../../../test/fixtures/whole/page-root";
import { devUiEnabled } from "../../../../../../dev/catalog/routes";
import LiveDirect from "./view";

export default async function LivePage({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  if (!devUiEnabled()) notFound();
  const { id } = await params;
  if (!/^page-direct-(first|new|chat|needs-computer)$/.test(id)) notFound();
  return (
    <WholePageRoot id={id}>
      <LiveDirect id={id} />
    </WholePageRoot>
  );
}
