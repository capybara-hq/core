import { DataTable, type TablePaging } from "@capybara-hq/design";

export function Paged({ paging }: { paging: TablePaging }) {
  return <DataTable label="x" columns={[]} rows={[]} rowKey={() => ""} paging={paging} />;
}
