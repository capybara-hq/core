/** Let inline fields handle Escape, including composition, before dismissing their overlay. */
export function keepSidebarEdit(event: KeyboardEvent) {
  if (
    event.target instanceof Element &&
    event.target.closest('[data-part="rename"], [data-part="filter"] input')
  )
    event.preventDefault();
}
