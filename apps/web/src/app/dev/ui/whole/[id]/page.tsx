import { notFound } from "next/navigation";
import { connection } from "next/server";
import { WholePageRoot } from "../../../../../../test/fixtures/whole/page-root";
import { devUiEnabled } from "../../../../../dev/catalog/routes";
import { WHOLE_PAGES } from "../../../../../dev/catalog/whole-pages";

// Each entry owns the viewport, including its data-ref-block root and fixed overlays.
// Do not wrap it in the component catalog, its title or a ReferenceBlock.
export default async function WholePage({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  if (!devUiEnabled()) notFound();
  const { id } = await params;
  const Screen = WHOLE_PAGES.get(id);
  if (!Screen) notFound();
  return (
    <WholePageRoot id={id}>
      <Screen />
    </WholePageRoot>
  );
}
