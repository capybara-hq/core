// The capybara-device CLI from source, for end-to-end tests that drive it as a separate process
// against real kernels (the kernel's relogin dual test). Only the OS sandbox checks of `login`
// are answered here: the test is about login, finish and logout, not the sandbox of this host.
import { runCli } from "../../src/cli.js";

process.exitCode = await runCli(process.argv.slice(2), {
  sandboxAvailable: () => ({ ok: true }),
  filesystemProblem: () => undefined,
  sysctl: () => undefined,
});
