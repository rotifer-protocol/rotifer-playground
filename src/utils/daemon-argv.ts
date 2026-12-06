/**
 * The daemon's command line, both ways: `daemonArgs` writes it for the
 * spawned process and `parseDaemonArgv` reads it back in `src/daemon.ts`.
 *
 * Kept free of runtime imports so the lean daemon entry can load it without
 * commander or the rest of the CLI (T-252 ③: loading the whole CLI graph took
 * the idle daemon's dirty memory from about 17 to 31 MB on macOS; see
 * rotifer-playground PR #659).
 */
import { parseArgs } from "node:util";
import type { P2pNodeOptions } from "./binding.js";

/** Arguments for the daemon process that `network start` spawns. */
export function daemonArgs(
  host: string,
  port: number,
  bootstrapPeers: string[],
  shouldUseMdns: boolean,
  node: P2pNodeOptions = {},
): string[] {
  const args = ["network", "__daemon", "--host", host, "--port", String(port)];
  for (const peer of bootstrapPeers) {
    args.push("--bootstrap", peer);
  }
  if (!shouldUseMdns) args.push("--no-mdns");
  for (const relay of node.relays ?? []) args.push("--relay", relay);
  if (node.relayServer) args.push("--relay-server");
  for (const addr of node.announce ?? []) args.push("--announce", addr);
  if (node.maxInbound !== undefined) args.push("--max-inbound", String(node.maxInbound));
  if (node.maxPending !== undefined) args.push("--max-pending", String(node.maxPending));
  return args;
}

/** The relay and connection-limit flags `start` and `__daemon` share (T-231 B2 design §8 PR-②). */
export interface NodeFlags {
  relay?: string[];
  relayServer?: boolean;
  announce?: string[];
  maxInbound?: string;
  maxPending?: string;
}

/** `flags` as node options, or what is wrong with them. Unset flags stay unset. */
export function nodeOptionsFrom(flags: NodeFlags): P2pNodeOptions | { error: string } {
  const count = (v: string | undefined, name: string): number | undefined | string => {
    if (v === undefined) return undefined;
    return /^[1-9][0-9]*$/.test(v) && Number(v) <= 0xffffffff ? Number(v) : `${name} must be a whole number of 1 or more, got "${v}"`;
  };
  const maxInbound = count(flags.maxInbound, "--max-inbound");
  const maxPending = count(flags.maxPending, "--max-pending");
  for (const v of [maxInbound, maxPending]) if (typeof v === "string") return { error: v };
  return {
    ...(flags.relay?.length ? { relays: flags.relay } : {}),
    ...(flags.relayServer ? { relayServer: true } : {}),
    ...(flags.announce?.length ? { announce: flags.announce } : {}),
    ...(maxInbound !== undefined ? { maxInbound: maxInbound as number } : {}),
    ...(maxPending !== undefined ? { maxPending: maxPending as number } : {}),
  };
}

/** What `runDaemon` is called with. */
export interface DaemonCall {
  host: string;
  port: number;
  bootstrap: string[];
  mdns: boolean;
  node: P2pNodeOptions;
}

/**
 * Reads back what `daemonArgs` wrote (after the script path), with the same
 * defaults as the hidden `network __daemon` command: host 127.0.0.1, port
 * 9878, mDNS on. Anything it does not know is an error, not ignored.
 */
export function parseDaemonArgv(argv: string[]): DaemonCall | { error: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        host: { type: "string", short: "H", default: "127.0.0.1" },
        port: { type: "string", short: "p", default: "9878" },
        bootstrap: { type: "string", multiple: true },
        "no-mdns": { type: "boolean" },
        relay: { type: "string", multiple: true },
        "relay-server": { type: "boolean" },
        announce: { type: "string", multiple: true },
        "max-inbound": { type: "string" },
        "max-pending": { type: "string" },
      },
    });
  } catch (err) {
    return { error: (err as Error).message };
  }
  const { values, positionals } = parsed;
  const expected = ["network", "__daemon"];
  if (positionals.length > expected.length || positionals.some((p, i) => p !== expected[i])) {
    return { error: `unexpected argument "${positionals.join(" ")}"` };
  }
  const port = values.port;
  if (!/^[0-9]+$/.test(port) || Number(port) > 65535) return { error: `--port must be 0 to 65535, got "${port}"` };
  const node = nodeOptionsFrom({
    relay: values.relay,
    relayServer: values["relay-server"],
    announce: values.announce,
    maxInbound: values["max-inbound"],
    maxPending: values["max-pending"],
  });
  if ("error" in node) return node;
  return {
    host: values.host,
    port: Number(port),
    bootstrap: values.bootstrap ?? [],
    mdns: values["no-mdns"] !== true,
    node,
  };
}
