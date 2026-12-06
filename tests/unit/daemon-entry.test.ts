/**
 * The lean daemon entry (T-252 ③): `network start` spawns `dist/daemon.js`,
 * not the whole CLI, and that entry reads back exactly what `daemonArgs`
 * wrote. The memory it saves was measured, not asserted here (PR text).
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

// network.ts fixes ROTIFER_HOME from HOME when it is loaded: point it at a
// scratch directory first, so spawning writes no log into the real ~/.rotifer.
const HOME = vi.hoisted(() => {
  const { mkdtempSync: mk } = require("node:fs") as typeof import("node:fs");
  const { join: j } = require("node:path") as typeof import("node:path");
  const { tmpdir: t } = require("node:os") as typeof import("node:os");
  const home = mk(j(t(), "rotifer-daemon-entry-"));
  process.env.HOME = home;
  return home;
});

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}));
vi.mock("../../src/utils/display.js", () => ({
  header: vi.fn(),
  kv: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  hint: vi.fn(),
  isJsonMode: vi.fn(() => false),
}));
vi.mock("../../src/utils/binding.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/binding.js")>()),
  loadP2pNode: vi.fn(() => ({})),
}));
vi.mock("../../src/utils/p2p-daemon.js", () => ({
  cliVersion: vi.fn(),
  controlRequest: vi.fn(),
  isDaemonRunning: vi.fn(),
  readDaemonState: vi.fn(() => null),
  runDaemon: vi.fn(),
}));

import { spawn } from "node:child_process";
import { DAEMON_ENTRY, daemonArgs, networkCommand } from "../../src/commands/network.js";
import { isDaemonRunning, runDaemon } from "../../src/utils/p2p-daemon.js";
import { parseDaemonArgv } from "../../src/utils/daemon-argv.js";
import { grantP2pConsent } from "../helpers/p2p-consent.js";

const RELAY = "/ip4/203.0.113.7/tcp/9878/p2p/12D3KooWRelay";
const SRC = resolve(__dirname, "..", "..", "src");

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = 0;
});
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

describe("network start spawns the lean entry", () => {
  it("runs daemon.js next to the CLI's index.js, not the CLI itself (T-252 ③)", async () => {
    grantP2pConsent(HOME);
    vi.mocked(isDaemonRunning).mockResolvedValueOnce(false).mockResolvedValue(true);
    await networkCommand.parseAsync(["start", "--port", "19391", "--no-mdns", "--max-pending", "64"], { from: "user" });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [exe, args] = vi.mocked(spawn).mock.calls[0] as unknown as [string, string[]];
    expect(exe).toBe(process.execPath);
    expect(args[0]).toBe(DAEMON_ENTRY);
    expect(args[0]).not.toBe(process.argv[1]);
    expect(DAEMON_ENTRY).toBe(join(SRC, "daemon.js"));
    // The source of that entry is there to be built.
    expect(existsSync(join(SRC, "daemon.ts"))).toBe(true);
    expect(args.slice(1)).toEqual(daemonArgs("127.0.0.1", 19391, [], false, { maxPending: 64 }));
  });
});

describe("parseDaemonArgv", () => {
  it("reads back everything daemonArgs writes", () => {
    const cases: Parameters<typeof daemonArgs>[] = [
      ["127.0.0.1", 9878, [], true],
      ["0.0.0.0", 0, ["/ip4/10.0.0.2/tcp/9878/p2p/12D3KooWA", "/ip4/10.0.0.3/tcp/9878/p2p/12D3KooWB"], false],
      [
        "0.0.0.0",
        19500,
        [],
        false,
        { relays: [RELAY], relayServer: true, announce: ["/ip4/203.0.113.7/tcp/9878"], maxInbound: 500, maxPending: 128 },
      ],
    ];
    for (const c of cases) {
      const [host, port, bootstrap, mdns, node = {}] = c;
      expect(parseDaemonArgv(daemonArgs(...c))).toEqual({ host, port, bootstrap, mdns, node });
    }
  });

  it("starts runDaemon the same way the hidden __daemon command does", async () => {
    const args = daemonArgs("0.0.0.0", 19500, ["/ip4/10.0.0.2/tcp/9878/p2p/12D3KooWA"], false, {
      relays: [RELAY],
      maxInbound: 300,
    });
    await networkCommand.parseAsync(args.slice(1), { from: "user" });
    const viaCli = vi.mocked(runDaemon).mock.calls[0];
    const lean = parseDaemonArgv(args);
    if ("error" in lean) throw new Error(lean.error);
    expect([lean.host, lean.port, lean.bootstrap, lean.mdns, { node: lean.node }]).toEqual(viaCli);
  });

  it("keeps __daemon's defaults", () => {
    expect(parseDaemonArgv(["network", "__daemon"])).toEqual({
      host: "127.0.0.1",
      port: 9878,
      bootstrap: [],
      mdns: true,
      node: {},
    });
  });

  it("refuses what it does not know instead of ignoring it", () => {
    for (const bad of [
      ["network", "__daemon", "--colour"],
      ["network", "__daemon", "--port", "abc"],
      ["network", "__daemon", "--port", "70000"],
      ["network", "__daemon", "--max-inbound", "0"],
      ["network", "start"],
      ["network", "__daemon", "extra"],
    ]) {
      expect(parseDaemonArgv(bad)).toEqual({ error: expect.any(String) });
    }
  });
});

describe("what the lean entry loads", () => {
  /**
   * Every file under src/ that `file` reaches, and every package it names:
   * through `import … from`, bare `import "…"` (side effects only),
   * `export … from`, and `require("…")` / `import("…")` with a literal name.
   * A `require(` or `import(` whose argument is not a literal can load
   * anything, so it is listed in `opaque` (with its argument when that is a
   * plain name) for the test to check against the known ones.
   */
  function reach(entry: string): { files: Set<string>; packages: Set<string>; opaque: string[] } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const opaque: string[] = [];
    const add = (file: string, spec: string): void => {
      if (spec.startsWith(".")) walk(resolve(dirname(file), spec.replace(/\.js$/, ".ts")));
      else packages.add(spec);
    };
    const walk = (file: string): void => {
      if (files.has(file)) return;
      files.add(file);
      const text = readFileSync(file, "utf-8");
      for (const m of text.matchAll(/^\s*(?:import|export)\s+(type\s+)?(?:[^;"']*?from\s+)?["']([^"']+)["']/gms)) {
        if (m[1]) continue; // `import type` is erased from the build
        add(file, m[2]);
      }
      for (const m of text.matchAll(/\b(?:require|import)\s*\(\s*(?:["']([^"']+)["']\s*\)|[\w.]+\s*\))?/g)) {
        if (m[1] === undefined) opaque.push(`${file.slice(SRC.length + 1)}: ${m[0]}`);
        else add(file, m[1]);
      }
    };
    walk(entry);
    return { files, packages, opaque };
  }

  it("reaches no command, no CLI entry and no package beyond Node's own", () => {
    const { files, packages, opaque } = reach(join(SRC, "daemon.ts"));
    // The only loads by a computed name: binding.ts loading the native
    // addon, which the daemon runs on (platform package, then a local file).
    expect(opaque).toEqual(["utils/binding.ts: require(pkgName)", "utils/binding.ts: require(candidate)"]);
    const rel = [...files].map((f) => f.slice(SRC.length + 1)).sort();
    expect(rel).toContain("utils/p2p-daemon.ts");
    expect(rel.filter((f) => f.startsWith("commands/") || f === "index.ts")).toEqual([]);
    expect([...packages].filter((p) => !p.startsWith("node:"))).toEqual([]);
  });
});
