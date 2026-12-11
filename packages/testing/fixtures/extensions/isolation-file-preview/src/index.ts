import { defineExtension, type FilePreviewProvider } from "@capybara-hq/plugin-sdk";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest `file-preview@1` provider, an
 * isolatable point since catalog 10. One view previewer `text` for `text/plain` files up to 1 KiB:
 * it reads the file through its read grant and renders one text block `<file text> from process
 * <pid>` (the process that answered, so a test can tell the sandboxed child from the kernel
 * process). No config, no permissions.
 */
export default defineExtension({
  name: "isolation-file-preview",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "file-preview@1",
      purpose: {
        en: "Render small text files so the isolated harness has a previewer to call.",
        zh: "渲染小型文本文件，使隔离测试工具有一个可调用的预览器。",
      },
    },
  ],
  setup(ctx) {
    const preview: FilePreviewProvider = {
      previewers: [
        {
          id: "text",
          title: { en: "Text", zh: "文本" },
          accepts: { mimeTypes: ["text/plain"] },
          maxBytes: 1024,
          async render(args) {
            const text = new TextDecoder().decode(await args.read());
            return { blocks: [{ type: "text", markdown: `${text} from process ${process.pid}` }] };
          },
        },
      ],
    };
    ctx.provide("file-preview@1", preview);
  },
});
