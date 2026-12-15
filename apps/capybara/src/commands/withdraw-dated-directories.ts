import { runDirectoryCutover } from "@capybara-hq/kernel";
import type { CliIo } from "../cli.js";

function line(result: Awaited<ReturnType<typeof runDirectoryCutover>>) {
  return `stage=${result.stage} pages=${result.pages} revoked=${result.revoked}\n`;
}
export async function runWithdrawal(io: CliIo) {
  try {
    const result = await runDirectoryCutover(io.env, (failure) => {
      io.stderr.write(line(failure));
      process.exit(1);
    });
    const ok = result.stage === "complete";
    (ok ? io.stdout : io.stderr).write(line(result));
    return ok ? 0 : 1;
  } catch {
    io.stderr.write("stage=failed\n");
    return 1;
  }
}
