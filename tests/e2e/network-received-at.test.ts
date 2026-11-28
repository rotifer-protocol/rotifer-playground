/**
 * `/received` says when each announcement arrived (T-252): `receivedAtMs`,
 * this node's clock, read-only. It is a field of this node's local control
 * API, not of the wire format (the frozen announcement record is unchanged).
 *
 * Two real daemons on loopback: B dials A, B announces a local gene, and A's
 * `/received` must list it with a `receivedAtMs` between the moment B started
 * announcing and the moment A was seen to have it (both on this machine's
 * clock, the one the node stamps with).
 *
 * The daemons need a native addon with a P2P node and v2 gene IDs, built
 * from T-252 or later: an older one has no `receivedAtMs` (the field name is
 * looked for in the loaded `.node` file before the tests are collected).
 * Without such an addon the test is skipped and says so, unless
 * ROTIFER_REQUIRE_NATIVE_P2P=1 or ROTIFER_REQUIRE_NATIVE_MEMORY=1 (set by
 * CI's "freshly built napi" step), which makes it fail instead. `ROTIFER_E2E_CLI` points it at another CLI
 * build.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { grantP2pConsent } from "../helpers/p2p-consent.js";

const CLI = process.env.ROTIFER_E2E_CLI ?? join(__dirname, "..", "..", "dist", "index.js");
const ROOT = mkdtempSync(join(tmpdir(), "rotifer-received-at-"));
const REQUIRED =
  process.env.ROTIFER_REQUIRE_NATIVE_P2P === "1" || process.env.ROTIFER_REQUIRE_NATIVE_MEMORY === "1";

interface Status {
  peerId: string;
  listenAddrs: string[];
  connectedPeers?: number;
}

interface Received {
  name: string;
  publisher: string;
  receivedAtMs?: number;
}

function cli(home: string, args: string[], cwd = ROOT): { code: number; out: string } {
  const r = spawnSync("node", [CLI, ...args], {
    cwd,
    env: { ...process.env, HOME: home, ROTIFER_CLOUD_ENDPOINT: "http://127.0.0.1:9", ROTIFER_NO_UPDATE_CHECK: "1" },
    timeout: 20_000,
    encoding: "utf-8",
  });
  return { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** GET `path` from the daemon whose state lives under `home`. */
async function daemon<T>(home: string, path: string): Promise<T> {
  const state = JSON.parse(readFileSync(join(home, ".rotifer", "daemon.json"), "utf-8")) as {
    port: number;
    token: string;
  };
  const res = await fetch(`http://127.0.0.1:${state.port}${path}`, { headers: { "x-rotifer-token": state.token } });
  return (await res.json()) as T;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(secs: number, check: () => Promise<boolean>): Promise<boolean> {
  for (const end = Date.now() + secs * 1000; Date.now() < end; ) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/**
 * What the CLI's addon can do, decided before collection: "none" (no P2P node
 * or no v2 gene IDs), "old" (it can announce but predates `receivedAtMs`),
 * "ok". The field name is a string napi compiles into the `.node` file.
 */
function addonSupport(): "none" | "old" | "ok" {
  const binding = pathToFileURL(join(dirname(CLI), "utils", "binding.js")).href;
  const probe = [
    `const { loadP2pNode, hasNativeGeneIdV2 } = await import(${JSON.stringify(binding)});`,
    `const { createRequire } = await import("node:module");`,
    `const { readFileSync } = await import("node:fs");`,
    `const node = loadP2pNode("127.0.0.1", 0, [], false);`,
    `if (typeof node?.receivedAnnouncements !== "function" || !hasNativeGeneIdV2()) { console.log("none"); process.exit(0); }`,
    `const addons = Object.keys(createRequire(import.meta.url).cache).filter((f) => f.endsWith(".node"));`,
    `console.log(addons.some((f) => readFileSync(f).includes("receivedAtMs")) ? "ok" : "old");`,
    `process.exit(0);`,
  ].join("\n");
  try {
    const out = execFileSync("node", ["--input-type=module", "-e", probe], {
      env: { ...process.env, HOME: join(ROOT, "probe") },
      timeout: 20_000,
      encoding: "utf-8",
    });
    const last = out.trim().split("\n").pop();
    return last === "ok" || last === "old" ? last : "none";
  } catch {
    return "none";
  }
}

const SUPPORT = addonSupport();
if (SUPPORT === "none") {
  if (REQUIRED) throw new Error("the native addon has no P2P node or no v2 gene IDs");
  console.warn("skipped: no native addon with a P2P node and v2 gene IDs");
} else if (SUPPORT === "old") {
  if (REQUIRED) throw new Error("the native addon predates receivedAtMs (T-252): rebuild it from this checkout");
  console.warn("skipped: the native addon predates receivedAtMs (T-252)");
}

const homeA = join(ROOT, "a");
const homeB = join(ROOT, "b");
const workspace = join(ROOT, "workspace");
const GENE = "received-at-e2e";

describe.skipIf(SUPPORT !== "ok")("network /received arrival time on real daemons", () => {
  beforeAll(() => {
    grantP2pConsent(homeA);
    grantP2pConsent(homeB);
    const geneDir = join(workspace, "genes", GENE);
    mkdirSync(geneDir, { recursive: true });
    writeFileSync(
      join(geneDir, "phenotype.json"),
      JSON.stringify({ name: GENE, domain: "test", version: "0.1.0", fidelity: "Wrapped" }),
    );
    writeFileSync(join(geneDir, "SKILL.md"), "# received-at e2e gene\n");
  }, 30_000);

  // `network stop` can return while the daemon is still writing under
  // ~/.rotifer (seen on macOS: ENOTEMPTY on rmdir), so wait for its process.
  afterAll(async () => {
    for (const home of [homeA, homeB]) {
      let pid: number | undefined;
      try {
        pid = (JSON.parse(readFileSync(join(home, ".rotifer", "daemon.json"), "utf-8")) as { pid?: number }).pid;
      } catch {
        // never started
      }
      cli(home, ["network", "stop"]);
      if (pid) await until(10, async () => !alive(pid));
    }
    rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }, 40_000);

  it("lists a received announcement with receivedAtMs between its publication and its arrival", async () => {
    expect(cli(homeA, ["network", "start", "--port", "0", "--no-mdns"]).code).toBe(0);
    const a = await daemon<Status>(homeA, "/status");
    const addr = `${a.listenAddrs.find((x) => x.startsWith("/ip4/127.0.0.1/"))}/p2p/${a.peerId}`;
    expect(cli(homeB, ["network", "start", "--port", "0", "--no-mdns", "--bootstrap", addr]).code).toBe(0);
    const b = await daemon<Status>(homeB, "/status");
    expect(await until(15, async () => (await daemon<Status>(homeA, "/status")).connectedPeers === 1)).toBe(true);

    // GossipSub drops a publish made before B has seen A subscribe, so B
    // announces every 2 s until A has it.
    const before = Date.now();
    const found: { entry?: Received } = {};
    let nextAnnounce = 0;
    const arrived = await until(20, async () => {
      if (Date.now() >= nextAnnounce) {
        cli(homeB, ["network", "announce", GENE], workspace);
        nextAnnounce = Date.now() + 2_000;
      }
      const { announcements } = await daemon<{ announcements: Received[] }>(homeA, "/received");
      found.entry = announcements.find((x) => x.name === GENE && x.publisher === b.peerId);
      return found.entry !== undefined;
    });
    const after = Date.now();
    expect(arrived, "A never listed B's announcement").toBe(true);

    const receivedAtMs = found.entry?.receivedAtMs;
    expect(typeof receivedAtMs, JSON.stringify(found.entry)).toBe("number");
    expect(receivedAtMs).toBeGreaterThanOrEqual(before);
    expect(receivedAtMs).toBeLessThanOrEqual(after);
  }, 90_000);
});
