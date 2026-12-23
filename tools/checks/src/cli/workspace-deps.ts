import { parseArgs } from "node:util";
import { checkWorkspaceDeps } from "../workspace-deps.js";
import { report, root } from "./report.js";

// `--write` rewrites the generated dependency table in docs/architecture.md.
const { values } = parseArgs({ options: { write: { type: "boolean", default: false } } });

report("Workspace dependencies", checkWorkspaceDeps(root, { write: values.write }));
