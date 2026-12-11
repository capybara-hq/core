/**
 * How many consent dialogs this machine shows (device model spec §6.1): at most
 * {@link MACHINE_DIALOGS} per {@link DIALOG_WINDOW_MS} in all, and at most {@link PLUGIN_DIALOGS}
 * per plugin in that window. Plugin names come from the deployment, so the per-plugin limit alone
 * could be passed by naming many plugins; the machine-wide limit holds whatever they are called.
 * A dialog past either limit is not shown: the request is refused `rate_limited`.
 */

/** At most this many dialogs per {@link DIALOG_WINDOW_MS}, whatever asks. */
export const MACHINE_DIALOGS = 5;
/** At most this many dialogs per plugin per {@link DIALOG_WINDOW_MS}. */
export const PLUGIN_DIALOGS = 3;
export const DIALOG_WINDOW_MS = 10 * 60_000;

/** This program's memory of the dialogs it showed (a restart may ask a few more). */
export class DialogBudget {
  private all: number[] = [];
  private readonly perPlugin = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Takes one dialog from the budget for `plugin` (none: a machine question such as the
   * outside-sandbox one); false when a limit is reached (nothing is taken).
   */
  take(plugin?: string): boolean {
    const now = this.now();
    const recent = (times: number[]) => times.filter((t) => t > now - DIALOG_WINDOW_MS);
    this.all = recent(this.all);
    for (const [name, times] of this.perPlugin) {
      const kept = recent(times);
      if (kept.length === 0) this.perPlugin.delete(name);
      else this.perPlugin.set(name, kept);
    }
    if (this.all.length >= MACHINE_DIALOGS) return false;
    if (plugin !== undefined && (this.perPlugin.get(plugin)?.length ?? 0) >= PLUGIN_DIALOGS)
      return false;
    this.all.push(now);
    if (plugin !== undefined)
      this.perPlugin.set(plugin, [...(this.perPlugin.get(plugin) ?? []), now]);
    return true;
  }
}
