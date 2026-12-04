import { main } from "./cli.js";

// Exit explicitly: test container clients and pools may keep handles open after the run.
process.exit(await main(process.argv.slice(2)));
