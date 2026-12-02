import { DataTable } from "@capybara-hq/design";

export function Bad({ more }: { more(): void }) {
  return <DataTable label="x" columns={[]} rows={[]} rowKey={() => ""} onLoadMore={more} />;
}
