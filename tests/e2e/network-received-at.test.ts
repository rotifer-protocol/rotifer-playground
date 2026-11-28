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
 * The daemons need a native addon with a P2P node and v2 gene IDs. An addon
 * older than T-252 returns no `receivedAtMs`: the test is then skipped and
 * says so, unless ROTIFER_REQUIRE_NATIVE_P2P=1 or
 * ROTIFER_REQUIRE_NATIVE_MEMORY=1 (set by CI's "freshly built napi" step),
 * which makes it fail instead. `ROTIFER_E2E_CLI` points it at another CLI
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

async function until(secs: number, check: () => Promise<boolean>): Promise<boolean> {
  for (const end = Date.now() + secs * 1000; Date.now() < end; ) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** Whether the CLI's addon has a P2P node and v2 gene IDs (decided before collection). */
function addonCanAnnounce(): boolean {
  const binding = pathToFileURL(join(dirname(CLI), "utils", "binding.js")).href;
  const probe = [
    `const { loadP2pNode, hasNativeGeneIdV2 } = await import(${JSON.stringify(binding)});`,
    `const node = loadP2pNode("127.0.0.1", 0, [], false);`,
    `console.log(typeof node?.receivedAnnouncements === "function" && hasNativeGeneIdV2() ? "yes" : "no");`,
    `process.exit(0);`,
  ].join("\n");
  try {
    const out = execFileSync("node", ["--input-type=module", "-e", probe], {
      env: { ...process.env, HOME: join(ROOT, "probe") },
      timeout: 20_000,
      encoding: "utf-8",
    });
    return out.trim().endsWith("yes");
  } catch {
    return false;
  }
}

const CAN_ANNOUNCE = addonCanAnnounce();
if (!CAN_ANNOUNCE) {
  if (REQUIRED) throw new Error("the native addon has no P2P node or no v2 gene IDs");
  console.warn("skipped: no native addon with a P2P node and v2 gene IDs");
}

const homeA = join(ROOT, "a");
const homeB = join(ROOT, "b");
const workspace = join(ROOT, "workspace");
const GENE = "received-at-e2e";

describe.skipIf(!CAN_ANNOUNCE)("network /received arrival time on real daemons", () => {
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

  afterAll(() => {
    cli(homeA, ["network", "stop"]);
    cli(homeB, ["network", "stop"]);
    rmSync(ROOT, { recursive: true, force: true });
  });

  it("lists a received announcement with receivedAtMs between its publication and its arrival", async (ctx) => {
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
    if (receivedAtMs === undefined && !REQUIRED) {
      console.warn("skipped: the native addon predates receivedAtMs (T-252)");
      ctx.skip();
    }
    expect(typeof receivedAtMs, JSON.stringify(found.entry)).toBe("number");
    expect(receivedAtMs).toBeGreaterThanOrEqual(before);
    expect(receivedAtMs).toBeLessThanOrEqual(after);
  }, 90_000);
});
