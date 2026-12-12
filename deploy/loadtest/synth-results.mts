/**
 * Writes made-up results shaped like a load test's (T-252 step 2), to
 * measure what analyze.mts needs for a run that has not happened yet: 24
 * hours of 305 nodes. Nothing here is a measurement of the network.
 *
 *   node deploy/loadtest/synth-results.mts --out DIR [--nodes 305] [--hours 24]
 *     [--announcements 2400] [--burst 100] [--collect-seconds 60] [--churn-percent 20]
 *
 * Ten nodes a machine, as on the cloud workers. Every collect-seconds each
 * node gets a /received sample (only new arrivals, as node-host.sh collect
 * writes them) and a /status sample about as long as a real one (b3-1f: 780
 * bytes); each machine a host sample and a clock sample. Each announcement
 * reaches every other node 0.2 to 2 s later. The burst is published over 10
 * minutes at hour 6; churn stops the given share of nodes at hour 12 for 5
 * minutes. Then:
 *
 *   /usr/bin/time -l node deploy/loadtest/analyze.mts --results DIR/results --out DIR/report
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";

const flags: Record<string, string> = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  if (argv[i] === "-h" || argv[i] === "--help") {
    console.log("usage: node deploy/loadtest/synth-results.mts --out DIR [--nodes 305] [--hours 24] [--announcements 2400] [--burst 100] [--collect-seconds 60] [--churn-percent 20]");
    process.exit(0);
  }
  flags[argv[i].replace(/^--/, "")] = argv[i + 1];
}
if (!flags.out) throw new Error("missing --out DIR (see --help)");
const NODES = Number(flags.nodes ?? 305);
const HOURS = Number(flags.hours ?? 24);
const ANN = Number(flags.announcements ?? 2400);
const BURST = Number(flags.burst ?? 100);
const COLLECT_MS = Number(flags["collect-seconds"] ?? 60) * 1000;
const CHURN = Number(flags["churn-percent"] ?? 20);
const T0 = 1_765_000_000_000;
const END = T0 + HOURS * 3_600_000;

// A fixed pseudo-random sequence, so two runs write the same files.
let seed = 42;
const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);

const nodes = Array.from({ length: NODES }, (_, i) => ({
  machine: `syn-w${Math.floor(i / 10) + 1}`,
  node: (i % 10) + 1,
  peerId: `12D3KooWSynth${String(i).padStart(40, "0")}`,
}));
const machines = [...new Set(nodes.map((n) => n.machine))];

type Pub = { at: number; by: number; geneId: string; gene: string; round: string };
const pubs: Pub[] = [];
const gid = (k: number) => `v2:${k.toString(16).padStart(64, "0")}`;
for (let k = 0; k < ANN; k++) pubs.push({ at: T0 + 60_000 + Math.floor((k * (END - T0 - 120_000)) / ANN), by: 0, geneId: gid(k + 1), gene: `lt-syn-${k + 1}`, round: "regular" });
for (let k = 0; k < BURST; k++) pubs.push({ at: T0 + 6 * 3_600_000 + Math.floor((k * 600_000) / BURST), by: 0, geneId: gid(ANN + k + 1), gene: `lt-syn-burst-${k + 1}`, round: "burst" });
for (const p of pubs) p.by = Math.floor(rnd() * NODES);
pubs.sort((a, b) => a.at - b.at);

const churnFrom = T0 + 12 * 3_600_000;
const churnTo = churnFrom + 300_000;
const churned = new Set<number>();
while (churned.size < Math.round((NODES * CHURN) / 100)) churned.add(Math.floor(rnd() * NODES));
const isDown = (i: number, t: number) => churned.has(i) && t >= churnFrom && t <= churnTo;

// Per node, its arrivals in time order: [time, publication index].
const arrivals: [number, number][][] = nodes.map(() => []);
pubs.forEach((p, j) => {
  for (let i = 0; i < NODES; i++) {
    if (i === p.by || isDown(i, p.at)) continue;
    arrivals[i].push([p.at + 200 + Math.floor(rnd() * 1_800), j]);
  }
});
for (const a of arrivals) a.sort((x, y) => x[0] - y[0]);

const results = join(flags.out, "results");
const fds = new Map<string, number>();
const bufs = new Map<string, string[]>();
const out = (file: string, line: string) => {
  const b = bufs.get(file) ?? [];
  b.push(line);
  bufs.set(file, b);
  if (b.length >= 2_000) flush(file);
};
const flush = (file: string) => {
  if (!fds.has(file)) fds.set(file, openSync(file, "a"));
  writeSync(fds.get(file)!, bufs.get(file)!.join("\n") + "\n");
  bufs.set(file, []);
};
for (const m of machines) mkdirSync(join(results, m), { recursive: true });

const filler = { limits: { maxInbound: 50, maxOutbound: 50, perIp: 10 }, denials: { blocked: 0, rateLimited: 0, quota: 0 }, gossip: { mesh: 6, fanout: 0, topics: 1, published: 0 }, dht: { buckets: 18, records: 40, providers: 12 } };
const next = nodes.map(() => 0);
const rss = nodes.map(() => 60_000 + Math.floor(rnd() * 20_000));
let bytes = 0;
for (let t = T0; t <= END; t += COLLECT_MS) {
  for (let i = 0; i < NODES; i++) {
    const n = nodes[i];
    const dir = join(results, n.machine);
    if (isDown(i, t)) {
      out(join(dir, "received.jsonl"), JSON.stringify({ machine: n.machine, node: n.node, peerId: n.peerId, t, ok: false }));
      out(join(dir, "status.jsonl"), JSON.stringify({ machine: n.machine, node: n.node, t, ok: false }));
      continue;
    }
    const fresh: object[] = [];
    while (next[i] < arrivals[i].length && arrivals[i][next[i]][0] <= t) {
      const [at, j] = arrivals[i][next[i]++];
      fresh.push({ geneId: pubs[j].geneId, publisher: nodes[pubs[j].by].peerId, receivedAtMs: at });
    }
    out(join(dir, "received.jsonl"), JSON.stringify({ machine: n.machine, node: n.node, peerId: n.peerId, t, ok: true, bufferCount: Math.min(1024, next[i]), announcements: fresh }));
    rss[i] += Math.floor(rnd() * 3) - 1;
    out(
      join(dir, "status.jsonl"),
      JSON.stringify({
        machine: n.machine, node: n.node, t, ok: true, rssKb: rss[i], rssAnonKb: rss[i] - 20_000, pssKb: rss[i] - 5_000,
        cpuSeconds: ((t - T0) / 1000) * 0.01, connections: { inbound: 20, outbound: 30 }, ...filler,
        p2pMemory: { totalBytes: 2_200_000, messageCache: { gossipBytesEstimate: 100_000 } },
      }),
    );
  }
  for (const m of machines) {
    bytes += 80_000;
    out(join(results, m, "host.jsonl"), JSON.stringify({ machine: m, t, rxBytes: bytes, txBytes: bytes, nodes: 10 }));
    out(join(results, "clocks.jsonl"), JSON.stringify({ machine: m, localBeforeMs: t, localAfterMs: t + 40, remoteMs: t + 20, offsetMs: 0 }));
  }
}
for (const p of pubs) {
  const n = nodes[p.by];
  out(join(results, n.machine, "published.jsonl"), JSON.stringify({ machine: n.machine, node: n.node, peerId: n.peerId, gene: p.gene, round: p.round, geneId: p.geneId, publishedAtMs: p.at, answeredAtMs: p.at + 30, report: null }));
  if (p.round === "regular") {
    const s = nodes[(p.by + 17) % NODES];
    out(join(results, s.machine, "search.jsonl"), JSON.stringify({ machine: s.machine, node: s.node, geneId: p.geneId, startedAtMs: p.at + 2_000, latencyMs: 300, found: true }));
  }
}
for (const i of churned) {
  const n = nodes[i];
  out(join(results, n.machine, "churn.jsonl"), JSON.stringify({ machine: n.machine, node: n.node, peerId: n.peerId, event: "stop", atMs: churnFrom, doneAtMs: churnFrom + 500 }));
  out(join(results, n.machine, "churn.jsonl"), JSON.stringify({ machine: n.machine, node: n.node, peerId: n.peerId, event: "start", atMs: churnTo - 3_000, readyAtMs: churnTo }));
}
for (const f of bufs.keys()) if (bufs.get(f)!.length) flush(f);
for (const fd of fds.values()) closeSync(fd);
console.log(`wrote ${NODES} nodes, ${pubs.length} announcements, ${HOURS} h every ${COLLECT_MS / 1000} s into ${results}`);
