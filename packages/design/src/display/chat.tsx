import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Button } from "../controls/button";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { useInBox } from "../layout/box";
import { useDesignT } from "../provider";
import { StatusMark } from "./basic";
import { DetailViewport, type DetailViewportLabels } from "./detail-viewport";
import { useScrollbarRelayout } from "./scrollbar-relayout";

/* 对话时间线与渲染 schema 积木（spec §6.9）。只接收普通 props，不依赖 SDK 类型。 */

export type TimelineProps = {
  /** 列表的可访问名称（如「本轮步骤」）。 */
  label?: string;
  children?: ReactNode;
};

/**
 * 时间线容器：竖线串起各步，每步左侧一个标记。
 * @deprecated Superseded by the conversation components (spec §6.16); removed when the page moves over.
 */
export function Timeline({ label, children }: TimelineProps) {
  return (
    <ol className="cb-timeline" aria-label={label}>
      {children}
    </ol>
  );
}

export type TimelineMark = "dot" | "hollow" | "running" | "error";

export type TimelineItemProps = {
  /** dot：已完成步骤；hollow：思考 / 次要步骤；running：进行中（主色）；error：出错（fail）。 */
  mark: TimelineMark;
  children?: ReactNode;
};

/** @deprecated Superseded by the conversation components (spec §6.16). */
export function TimelineItem({ mark, children }: TimelineItemProps) {
  return (
    <li className="cb-timeline-item" data-mark={mark}>
      <span className="cb-timeline-mark" aria-hidden="true" />
      <div className="cb-timeline-body">{children}</div>
    </li>
  );
}

export type ToolCallStatus = "running" | "done" | "error" | "cancelled";

export type ToolCallRowLabels = {
  /** 状态文字，默认取 design 的 status.running / status.failed / status.cancelled。 */
  running?: string;
  error?: string;
  cancelled?: string;
  /** 输出被截断时的提示。 */
  truncated?: string;
  /** 「查看全部输出」按钮。 */
  showAll?: string;
  /** 传给 IN / OUT 块的展开 / 收起文案。 */
  io?: IoBlockLabels;
};

export type ToolCallRowProps = {
  /** 工具名（等宽、ink）。 */
  name: string;
  /** 一句说明（muted）；缺省时只显示工具名。 */
  summary?: string;
  status: ToolCallStatus;
  /** 输入原文（通常是格式化后的 JSON）。 */
  input: string;
  /** 输出原文；运行中可缺省。出错时放错误详情。 */
  output?: string;
  /** 输出已截断（全文在存档里）。与 onShowAll 一起出现「查看全部输出」。 */
  outputTruncated?: boolean;
  onShowAll?(): void;
  /** 初始是否展开（默认折叠，只显示一行）。 */
  defaultExpanded?: boolean;
  labels?: ToolCallRowLabels;
};

const STATUS_MARK = { running: "running", error: "failed", cancelled: "cancelled" } as const;

/** @deprecated Use ToolGroup / ToolRow (spec §6.16.8, §6.16.9). */
export function ToolCallRow({
  name,
  summary,
  status,
  input,
  output,
  outputTruncated,
  onShowAll,
  defaultExpanded = false,
  labels,
}: ToolCallRowProps) {
  const t = useDesignT();
  const [open, setOpen] = useState(defaultExpanded);
  const id = useId();
  // 状态文字缺省由 StatusMark 取 design 的 status.* 文案
  const statusLabel = status === "done" ? undefined : labels?.[status];
  return (
    <div className="cb-toolcall" data-status={status}>
      <button
        type="button"
        className="cb-row-toggle cb-toolcall-head"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="cb-toolcall-name">{name}</span>
        {summary ? <span className="cb-toolcall-summary">{summary}</span> : null}
        {status !== "done" ? (
          <span className="cb-toolcall-status">
            <StatusMark
              status={STATUS_MARK[status]}
              {...(statusLabel !== undefined ? { label: statusLabel } : {})}
            />
          </span>
        ) : null}
        <span className="cb-row-caret" aria-hidden="true">
          <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
        </span>
      </button>
      {open ? (
        <div id={id} className="cb-toolcall-detail">
          <IoBlock label="IN" text={input} labels={labels?.io} />
          {output !== undefined ? <IoBlock label="OUT" text={output} labels={labels?.io} /> : null}
          {outputTruncated ? (
            <div className="cb-toolcall-truncated">
              <span>{labels?.truncated ?? t("chat.outputTruncated")}</span>
              {onShowAll ? (
                <button type="button" className="cb-row-link" onClick={onShowAll}>
                  {labels?.showAll ?? t("chat.showAllOutput")}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export type IoBlockLabels = DetailViewportLabels;

export type IoBlockProps = {
  label: "IN" | "OUT";
  text: string;
  /** The expand control's names (default: the design copy, Expand / Collapse). */
  labels?: IoBlockLabels | undefined;
};

/**
 * @deprecated Use ToolRow's expanded detail (spec §6.16.9). The text stands in the tool detail
 * viewport (§6.16.9): `layout.tool-detail` high, scrolling, with the expand control on overflow.
 */
export function IoBlock({ label, text, labels }: IoBlockProps) {
  return (
    <div className="cb-io" data-label={label}>
      <span className="cb-io-label">{label}</span>
      <div className="cb-io-body">
        <DetailViewport
          as="pre"
          className="cb-io-text"
          part="io-text"
          {...(labels ? { labels } : {})}
        >
          {text}
        </DetailViewport>
      </div>
    </div>
  );
}

export type ChecklistStatus = "pending" | "in_progress" | "completed";

export type ChecklistProps = {
  items: {
    text: string;
    status: ChecklistStatus;
    /** The item's id: `data-ui-item`, so a panel can scroll to it. */
    id?: string;
    /** An open target (an extension's right panel scrolled to an item): the text is a link button. */
    onOpen?(): void;
  }[];
  /** 列表的可访问名称。 */
  label?: string;
};

const CHECK_ICON: Record<ChecklistStatus, IconName> = {
  pending: "square",
  in_progress: "spinner",
  completed: "check",
};

/** 任务清单：进行中项主色高亮（aria-current="step"），已完成项划线（<s>）。 */
export function Checklist({ items, label }: ChecklistProps) {
  const t = useDesignT();
  return (
    <ul className="cb-tasklist" aria-label={label}>
      {items.map((it, i) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: 清单顺序由调用方给定，文本可能重复
          key={i}
          className="cb-tasklist-item"
          data-status={it.status}
          aria-current={it.status === "in_progress" ? "step" : undefined}
          data-ui-item={it.id}
        >
          <span className="cb-tasklist-glyph" aria-hidden="true">
            <Icon name={CHECK_ICON[it.status]} size={14} />
          </span>
          <span className="cb-sr-only">{t(`checklist.${it.status}`)}</span>
          {it.onOpen ? (
            <button type="button" className="cb-link-btn cb-tasklist-text" onClick={it.onOpen}>
              {it.status === "completed" ? <s>{it.text}</s> : it.text}
            </button>
          ) : null}
          {!it.onOpen && it.status === "completed" ? (
            <s className="cb-tasklist-text">{it.text}</s>
          ) : null}
          {!it.onOpen && it.status !== "completed" ? (
            <span className="cb-tasklist-text">{it.text}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export type CodeBlockProps = {
  language?: string;
  text: string;
  /**
   * The 1px `line` frame. Default: framed on the page ground and in a pane, borderless inside a
   * box (a Card, a form card, a Dialog or Sheet, an inline card, a property section): a `panel-2`
   * tint with no line, as a DataTable is unframed there (spec §6.9, §1 "One box is enough").
   */
  framed?: boolean;
  /**
   * A title over the code (a file's name or role, "App manifest"); the language label then sits
   * at its right in the same head.
   */
  title?: string;
  /**
   * A 复制 button at the right of the head: copies `text`, reads 已复制 for two seconds; without a
   * usable clipboard the code is selected for a manual copy.
   */
  copyable?: boolean;
  /** Original source when the display spells out invisible characters. */
  copyText?: string;
};

const CODE_COPY_KEY = {
  no: "code.copy",
  yes: "code.copied",
  manual: "code.copyManual",
} as const;

// WebKit does not reliably scroll a focused pre with the arrow keys.
function scrollCode(event: KeyboardEvent<HTMLPreElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const pre = event.currentTarget;
  const end = pre.scrollWidth - pre.clientWidth;
  if (end <= 0) return;
  event.preventDefault();
  const step = event.key === "ArrowRight" ? 40 : -40;
  pre.scrollLeft = Math.max(0, Math.min(end, pre.scrollLeft + step));
}

/** Code block: monospace, preserves whitespace, scrolls horizontally; no syntax highlighting. */
export function CodeBlock({ language, text, framed, title, copyable, copyText }: CodeBlockProps) {
  const inBox = useInBox() !== null;
  const t = useDesignT();
  const pre = useRef<HTMLPreElement>(null);
  useScrollbarRelayout(pre);
  const [overflow, setOverflow] = useState(false);
  const measure = useCallback(() => {
    const el = pre.current;
    if (el) setOverflow(el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new text can change scrollWidth without resizing the pre
  useEffect(() => measure(), [measure, text]);
  useEffect(() => {
    const el = pre.current;
    if (!el) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    const fonts = document.fonts;
    fonts?.addEventListener("loadingdone", measure);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      fonts?.removeEventListener("loadingdone", measure);
      window.removeEventListener("resize", measure);
    };
  }, [measure]);
  const [copied, setCopied] = useState<"no" | "yes" | "manual">("no");
  useEffect(() => {
    if (copied !== "yes") return;
    const timer = setTimeout(() => setCopied("no"), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
        throw new Error("no clipboard");
      }
      await navigator.clipboard.writeText(copyText ?? text);
      setCopied("yes");
    } catch {
      const node = pre.current;
      const selection = typeof window === "undefined" ? null : window.getSelection();
      if (node && selection) {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setCopied("manual");
    }
  };
  const head = title !== undefined || copyable === true;
  const copyLabelKey = CODE_COPY_KEY[copied];
  return (
    <figure
      className="cb-code"
      data-part="code-block"
      data-cap-part="code-block"
      data-framed={(framed ?? !inBox) ? "true" : "false"}
      data-state={copied === "yes" ? "copied" : undefined}
    >
      {head ? (
        <figcaption className="cb-code-head" data-part="code-block-head">
          <span className="cb-code-title">{title}</span>
          {language ? <span className="cb-code-head-lang">{language}</span> : null}
          {copyable ? (
            <Button
              variant="ghost"
              density="dense"
              part="code-block-copy"
              onClick={() => void copy()}
            >
              <Icon name={copied === "yes" ? "check" : "copy"} size={14} />
              {t(copyLabelKey)}
            </Button>
          ) : null}
        </figcaption>
      ) : null}
      {!head && language ? <figcaption className="cb-code-lang">{language}</figcaption> : null}
      <pre
        className="cb-code-pre"
        ref={pre}
        onCopy={
          copyText !== undefined && copied === "manual"
            ? (event) => {
                if (window.getSelection()?.toString() !== text) return;
                event.clipboardData.setData("text/plain", copyText);
                event.preventDefault();
              }
            : undefined
        }
        {...(overflow && {
          role: "group",
          "aria-label": t("code.scroll"),
          tabIndex: 0,
          onKeyDown: scrollCode,
        })}
      >
        <code data-language={language}>{text}</code>
      </pre>
    </figure>
  );
}

export type ImageBlockProps = {
  src: string;
  alt: string;
};

/** 只认 http(s) 绝对地址。 */
function isHttpUrl(src: string): boolean {
  try {
    const u = new URL(src);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 图片（插件视图）：宽度不超出容器、按比例缩放；不带 referrer、懒加载。
 * 只渲染 http(s) 绝对地址，其他（`javascript:`、`data:`、相对路径）什么都不渲染。
 */
export function ImageBlock({ src, alt }: ImageBlockProps) {
  if (!isHttpUrl(src)) return null;
  return (
    <img className="cb-image" src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
  );
}
