import { DataTable } from "@capybara-hq/design";

export function Pending({ more }: { more(): void }) {
  return <DataTable label="x" columns={[]} rows={[]} rowKey={() => ""} onLoadMore={more} hasMore />;
}
