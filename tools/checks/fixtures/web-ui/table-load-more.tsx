import { DataTable, ObjectList, type TablePaging } from "@capybara-hq/design";

const base = { label: "x", columns: [], rows: [], rowKey: () => "" };

export function Cursor({ more }: { more(): void }) {
  return (
    <>
      <DataTable {...base} onLoadMore={more} hasMore loadingMore={false} loadMoreError={null} />
      <DataTable {...base} hasMore />
      <DataTable {...base} loadingMore />
      <DataTable {...base} loadMoreError="x" />
    </>
  );
}

export function Fine({ more, paging }: { more(): void; paging: TablePaging }) {
  return (
    <>
      <DataTable {...base} paging={paging} />
      <DataTable {...base} />
      <ObjectList label="x" onLoadMore={more} hasMore />
    </>
  );
}
