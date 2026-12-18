import { Inject, Injectable } from "@nestjs/common";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { BackgroundTaskFinisher } from "./finish.js";
import type { BackgroundMachineRevokedData } from "./machine-revoked-job.js";
import { LAST_LINES_UNAVAILABLE } from "./managed.js";
import { BackgroundTaskStore } from "./store.js";

/**
 * Ends the background tasks still running on a revoked machine (`background-machine-revoked`,
 * owed by the revocation's transaction: a logout, an admin's sign-out, the device's deletion, a
 * re-enrollment that replaces the machine, or an account sign-out revoking its credentials): the machine will never report their end, so each
 * finishes `lost` with an unknown outcome (`stop_unconfirmed`, the reason a stop the device never
 * confirmed has). The finish keeps the exact cancellation owed (`cancel-pending`, its intent
 * revoked), so a later machine of the device still settles it. A machine that is only offline is
 * never revoked here: its tasks keep running until it reconnects and reports.
 */
@Injectable()
export class BackgroundMachineRevoked {
  constructor(
    @Inject(BackgroundTaskStore)
    private readonly store: Pick<BackgroundTaskStore, "runningOnRevokedMachine">,
    @Inject(BackgroundTaskFinisher)
    private readonly finisher: Pick<BackgroundTaskFinisher, "finish">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  /**
   * Runs in the machine's org scope; returns how many tasks it finished. One task's failing finish
   * never holds back the others: each failure is logged, and the job throws after the last task
   * (BullMQ retries it; the tasks already finished are no longer running then).
   */
  async finishTasks(data: BackgroundMachineRevokedData): Promise<number> {
    const tasks = await this.store.runningOnRevokedMachine(
      data.orgId,
      data.deviceId,
      data.machineId,
    );
    let n = 0;
    let failed = 0;
    for (const t of tasks) {
      try {
        if (
          await this.finisher.finish(
            t,
            { status: "lost", lostReason: "stop_unconfirmed" },
            LAST_LINES_UNAVAILABLE,
            false,
          )
        )
          n++;
      } catch (err) {
        failed++;
        this.log.warn("cannot end a background task of a revoked machine; the job retries", {
          taskId: t.id,
          machineId: data.machineId,
          err,
        });
      }
    }
    if (failed > 0)
      throw new Error(
        `${failed} of ${tasks.length} background tasks of revoked machine ${data.machineId} could not be ended`,
      );
    return n;
  }
}
