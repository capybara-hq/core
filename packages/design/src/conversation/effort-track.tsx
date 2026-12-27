import { type KeyboardEvent, useLayoutEffect, useRef } from "react";
import { Segmented } from "../display/tabs";
import type { PickerProps } from "./composer";

/** Scroll only the choices. Moving the sheet or the chat would lose the reading position. */
export function useEffortTrack(selected: string | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const track = ref.current?.querySelector<HTMLElement>(".cb-segmented, .cb-cmenu-segment-row");
    if (!track) return;
    const update = () => {
      track.toggleAttribute("data-before", track.scrollLeft > 1);
      track.toggleAttribute(
        "data-after",
        track.scrollWidth - track.clientWidth - track.scrollLeft > 1,
      );
    };
    const reveal = () => {
      const current =
        track.querySelector<HTMLElement>(":focus") ??
        (selected ? track.querySelector<HTMLElement>('[aria-checked="true"]') : null);
      if (current) {
        const box = track.getBoundingClientRect();
        const item = current.getBoundingClientRect();
        const gap = 16;
        if (item.left < box.left + gap) track.scrollLeft += item.left - box.left - gap;
        else if (item.right > box.right - gap) track.scrollLeft += item.right - box.right + gap;
      }
      update();
    };
    reveal();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reveal);
    observer?.observe(track);
    for (const option of track.children) observer?.observe(option);
    track.addEventListener("scroll", update);
    track.addEventListener("focusin", reveal);
    return () => {
      observer?.disconnect();
      track.removeEventListener("scroll", update);
      track.removeEventListener("focusin", reveal);
    };
  }, [selected]);
  return ref;
}

export function moveEffortFocus(ev: KeyboardEvent<HTMLDivElement>) {
  if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
  const row = ev.currentTarget.parentElement;
  if (!row) return;
  const all = [...row.querySelectorAll<HTMLElement>('[role="menuitemradio"]:not([data-disabled])')];
  const at = all.indexOf(ev.currentTarget);
  const next = all[at + (ev.key === "ArrowRight" ? 1 : -1)];
  ev.preventDefault();
  ev.stopPropagation();
  next?.focus();
}

export function SegmentedItems({ title, picker }: { title: string; picker: PickerProps }) {
  const items = picker.groups.flatMap((g) => g.items);
  const checked = items.find((i) => i.checked)?.id ?? "";
  const ref = useEffortTrack(checked);
  return (
    <div className="cb-effort-track" ref={ref}>
      <Segmented
        fill
        aria-disabled={!!picker.disabled}
        label={title}
        value={checked}
        options={items.map((i) => ({ value: i.id, label: i.label }))}
        onChange={picker.onPick}
      />
    </div>
  );
}
