/**
 * The background P2P daemon's own entry, spawned by `rotifer network start`.
 *
 * It loads only what the daemon runs on, not the CLI (commander, every
 * command, the update check): on a measured idle node that was about 8 MB of
 * resident memory (T-252 ③, .agent-team/drafts/T-252-memory-report.md). Same
 * arguments as the hidden `network __daemon` command, which stays for
 * anything that still calls it.
 */
import { parseDaemonArgv } from "./utils/daemon-argv.js";
import { runDaemon } from "./utils/p2p-daemon.js";

async function main(): Promise<void> {
  const call = parseDaemonArgv(process.argv.slice(2));
  if ("error" in call) {
    process.stderr.write(`${call.error}\n`);
    process.exit(1);
  }
  const args = [call.host, call.port, call.bootstrap, call.mdns] as const;
  // Without node options the daemon is started exactly as `__daemon` starts it.
  if (Object.keys(call.node).length === 0) await runDaemon(...args);
  else await runDaemon(...args, { node: call.node });
}

void main();
