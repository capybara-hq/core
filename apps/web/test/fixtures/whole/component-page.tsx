"use client";

import {
  Button,
  Checkbox,
  ComposerBox,
  DataTable,
  Dialog,
  Input,
  Menu,
  ObjectCard,
  RadioGroup,
  Select,
  Sidebar,
  Slider,
  Tabs,
  Textarea,
  Tooltip,
} from "@capybara-hq/design";
import { useState } from "react";
import { sidebarProps } from "../../../src/dev/catalog/shell-fixture";

const noop = () => {};
const choices = [
  { value: "one", label: "第一组" },
  { value: "two", label: "第二组" },
];

// A test-only composition. Both renders use the real design package, including portals.
export function ComponentPage() {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ display: "flex", height: "100%" }}>
      <aside style={{ width: 256, flexShrink: 0 }} className="test-sidebar">
        <Sidebar {...sidebarProps({ level: "guest" }, (id) => `#${id}`)} mode="full" />
      </aside>
      <style>{"@media(max-width:599px){.test-sidebar{display:none}}"}</style>
      <section data-part="panel" style={{ flex: 1, minWidth: 0, overflow: "auto", padding: 16 }}>
        <header
          data-part="title-bar"
          style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}
        >
          <Button variant="secondary">取消</Button>
          <Button variant="primary" onClick={() => setOpen(true)}>
            确认
          </Button>
          <Menu trigger={<Button>更多</Button>} items={[{ label: "查看", onSelect: noop }]} />
          <Tooltip content="操作提示">
            <Button variant="ghost">帮助</Button>
          </Tooltip>
        </header>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,380px),1fr))",
            gap: 20,
          }}
        >
          <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
            <Input aria-label="名称" defaultValue="草稿" />
            <Textarea aria-label="内容" rows={2} defaultValue="摘要" />
            <Select aria-label="范围" value="one" options={choices} onChange={noop} />
            <Checkbox label="已读" checked={false} onChange={noop} />
            <RadioGroup label="分组" options={choices} value="one" onChange={noop} />
            <Slider label="数量" value={2} min={0} max={5} onChange={noop} />
            <ComposerBox
              segments={[]}
              placeholder="输入消息"
              onChange={noop}
              onSubmit={noop}
              onAttach={noop}
              pickers={{}}
              send={{ mode: "send", onClick: noop }}
            />
          </div>
          <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
            <Tabs
              label="视图"
              items={[
                { id: "a", label: "记录" },
                { id: "b", label: "详情" },
              ]}
              value="a"
              onChange={noop}
            />
            <ObjectCard title="收件箱" href="#inbox" />
            <DataTable
              label="记录"
              columns={[{ key: "title", header: "标题", sortable: true, cell: (r) => r.title }]}
              rows={[{ title: "草稿" }]}
              rowKey={(r) => r.title}
              sort={{ key: "title", dir: "asc", onChange: noop }}
            />
            <iframe
              title="嵌入内容"
              srcDoc="<button>甲</button><button>乙</button>"
              style={{ height: 60, width: "100%" }}
            />
            <div style={{ overflow: "auto", height: 40 }}>
              <div style={{ height: 100 }}>滚动内容</div>
            </div>
            <Button part="after-frame">继续</Button>
          </div>
        </div>
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title="确认"
          footer={
            <Button variant="primary" onClick={() => setOpen(false)}>
              完成
            </Button>
          }
        >
          <Input aria-label="说明" defaultValue="内容" />
        </Dialog>
      </section>
    </div>
  );
}
