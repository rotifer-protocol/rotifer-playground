/**
 * deploy/loadtest/analyze.mts (T-252): hand-made records in, the plan §4
 * numbers out. Every expected number below is worked out in its comment.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { analyze, cpuSeconds, markdown, percentile, slope, type Records } from "../../deploy/loadtest/analyze.mts";

const ANALYZE = join(__dirname, "..", "..", "deploy", "loadtest", "analyze.mts");
const G1 = `v2:${"1".repeat(64)}`;
const G2 = `v2:${"2".repeat(64)}`;
const MB = 1024 * 1024;

/**
 * Machines m1 (clock right) and m2 (clock 1 s ahead). Nodes m1#1 (P1),
 * m1#2 (P2), m2#1 (P3), all answering at 5 s and 60 s (their own clocks).
 * G1 is published by m1#1 at 10 000; G2 by m2#1 at 20 000 on m2's clock,
 * 19 000 on the orchestrator's.
 */
function records(): Records {
  const up = (machine: string, node: number, peerId: string, skew: number, anns: Records["received"][0]["announcements"][]) =>
    [5_000, 60_000].map((t, i) => ({ machine, node, peerId, t: t + skew, ok: true, announcements: anns[i] }));
  return {
    received: [
      // m1#2 got G1 at 10 300 (delay 300); G2 never reached it.
      ...up("m1", 2, "P2", 0, [[], [{ geneId: G1, publisher: "P1", receivedAtMs: 10_300 }]]),
      // m2#1 got G1 at 11 800 on its clock = 10 800 (delay 800). The later
      // sample shows a later time too: the earliest one counts.
      ...up("m2", 1, "P3", 1_000, [
        [{ geneId: G1, publisher: "P1", receivedAtMs: 11_800 }],
        [{ geneId: G1, publisher: "P1", receivedAtMs: 12_500 }],
      ]),
      // m1#1 got G2 at 19 400 (delay 400). An entry without receivedAtMs
      // (an older addon) is not counted as an arrival.
      ...up("m1", 1, "P1", 0, [[], [{ geneId: G2, publisher: "P3", receivedAtMs: 19_400 }, { geneId: G1, publisher: "PX" }]]),
    ],
    published: [
      { machine: "m1", node: 1, peerId: "P1", gene: "g1", geneId: G1, publishedAtMs: 10_000 },
      { machine: "m2", node: 1, peerId: "P3", gene: "g2", geneId: G2, publishedAtMs: 20_000 },
    ],
    status: [
      // m1#1: RSS 20 MB → 25 MB over one hour (slope 5 MB/h); P2P memory 2 MB
      // → 3 MB (slope 1 MB/h), 0.5 MB of the 3 estimated; RssAnon 15 MB and
      // PSS 18 MB at the end; CPU 3 s in 3600 s (0.083 %).
      {
        machine: "m1", node: 1, t: 0, ok: true, rssKb: 20_480, cpuSeconds: "00:00:01", connections: { inbound: 3, outbound: 4 },
        p2pMemory: { totalBytes: 2 * MB, messageCache: { gossipBytesEstimate: MB } },
      },
      {
        machine: "m1", node: 1, t: 3_600_000, ok: true, rssKb: 25_600, rssAnonKb: 15_360, pssKb: 18_432, cpuSeconds: "00:00:04",
        connections: { inbound: 3, outbound: 4 }, p2pMemory: { totalBytes: 3 * MB, messageCache: { gossipBytesEstimate: MB / 2 } },
      },
      // m1#2: CPU 36 s in 3600 s (1 %); an older node, no P2P memory.
      { machine: "m1", node: 2, t: 0, ok: true, rssKb: 10_240, cpuSeconds: 10, connections: { inbound: 1, outbound: 1 }, p2pMemory: null },
      { machine: "m1", node: 2, t: 3_600_000, ok: true, rssKb: 10_240, cpuSeconds: 46, connections: { inbound: 1, outbound: 1 } },
      // m2#1: 110 connections, then down at its last sample; RSS 30 MB, P2P 1 MB.
      {
        machine: "m2", node: 1, t: 0, ok: true, rssKb: 30_720, cpuSeconds: 0, connections: { inbound: 60, outbound: 50 },
        p2pMemory: { totalBytes: MB, messageCache: { gossipBytesEstimate: 0 } },
      },
      { machine: "m2", node: 1, t: 3_600_000, ok: false },
    ],
    // m1: 200 KB in 10 s over 2 nodes = 10 KB/s per node.
    host: [
      { machine: "m1", t: 0, rxBytes: 0, txBytes: 0, nodes: 2 },
      { machine: "m1", t: 10_000, rxBytes: 102_400, txBytes: 102_400, nodes: 2 },
    ],
    search: [
      { machine: "m1", node: 2, geneId: G2, latencyMs: 500, found: true },
      { machine: "m2", node: 1, geneId: G1, latencyMs: 1_500, found: true },
      { machine: "m1", node: 1, geneId: G2, latencyMs: 3_000, found: false },
    ],
    clocks: [
      { machine: "m1", offsetMs: 0 },
      { machine: "m2", offsetMs: 900 },
      { machine: "m2", offsetMs: 1_000 },
      { machine: "m2", offsetMs: 1_100 },
    ],
  };
}

/** Writes records the way `loadtest.sh fetch` lays them out. */
function writeResults(results: string, r: Records): void {
  for (const m of ["m1", "m2"]) {
    mkdirSync(join(results, m), { recursive: true });
    const lines = <T extends { machine: string }>(xs: T[]) =>
      xs.filter((x) => x.machine === m).map((x) => JSON.stringify(x) + "\n").join("");
    writeFileSync(join(results, m, "received.jsonl"), lines(r.received));
    writeFileSync(join(results, m, "status.jsonl"), lines(r.status));
    writeFileSync(join(results, m, "host.jsonl"), lines(r.host));
    writeFileSync(join(results, m, "published.jsonl"), lines(r.published));
    writeFileSync(join(results, m, "search.jsonl"), lines(r.search));
  }
  writeFileSync(join(results, "clocks.jsonl"), r.clocks.map((c) => JSON.stringify(c) + "\n").join(""));
}

describe("loadtest analyze", () => {
  it("nearest-rank percentiles, slopes and ps CPU times", () => {
    expect(percentile([], 90)).toBeNull();
    expect(percentile([300, 800, 400], 90)).toBe(800); // rank ceil(2.7) = 3
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9); // rank 9
    expect(percentile([500, 1_500], 50)).toBe(500); // rank 1
    expect(slope([[0, 20], [1, 25]])).toBe(5);
    expect(slope([[0, 1]])).toBeNull();
    expect(cpuSeconds("12")).toBe(12);
    expect(cpuSeconds("01:02:03")).toBe(3_723);
    expect(cpuSeconds("2-00:00:01")).toBe(172_801);
    expect(cpuSeconds("junk")).toBeNull();
  });

  it("computes every §4 number from the records", () => {
    const rep = analyze(records(), "dry run");
    expect(rep.note).toBe("dry run");
    expect(rep.clocks).toEqual({ m1: 0, m2: 1_000 });
    expect(rep.nodes).toBe(3);
    expect(rep.announcements).toBe(2);
    // 2 announcements × 2 other nodes = 4 pairs; delays 300, 800, 400; G2 at m1#2 missing.
    expect(rep.broadcast).toMatchObject({
      pairsExpected: 4,
      pairsReceived: 3,
      missing: 1,
      missingRatio: 0.25,
      p90Ms: 800,
      maxMs: 800,
      pass: false,
      bufferFullSamples: 0,
    });
    expect(rep.memory).toEqual({
      p2pMaxMB: 3,
      p2pEstimatedMB: 0.5,
      p2pMaxSlopeMBPerHour: 1,
      budgetMB: 50,
      pass: true,
      process: { rssMaxMB: 30, rssMaxSlopeMBPerHour: 5, rssAnonMaxMB: 15, pssMaxMB: 18 },
    });
    // CPU over each node's run: 0.083 % and 1 % (m2#1 has one ok sample): median rank 1 = 0.08.
    expect(rep.cpu).toMatchObject({ medianPercent: 0.08, maxPercent: 1, pass: true });
    expect(rep.bandwidth).toMatchObject({ medianKBps: 10, maxKBps: 10, pass: false });
    expect(rep.connections).toMatchObject({ max: 110, pass: false });
    expect(rep.search).toMatchObject({ count: 3, found: 2, successRate: 0.6667, p50Ms: 500, pass: true });
    expect(rep.crashes).toEqual({ nodesDown: ["m2#1"], failedSamples: 1 });
  });

  it("counts a search run on the publishing node apart, out of the success rate and P50 (b3-0i)", () => {
    // m1#1 published G1 and searches for it itself: a node does not count
    // itself as a provider, so it finds nothing. The other three searches
    // stay as in "computes every §4 number": 2 found of 3, P50 500.
    const r = records();
    r.search.push({ machine: "m1", node: 1, geneId: G1, latencyMs: 2_500, found: false });
    const rep = analyze(r);
    expect(rep.search).toMatchObject({ count: 3, found: 2, successRate: 0.6667, p50Ms: 500, sameNode: { count: 1, found: 0 } });
    expect(markdown(rep)).toContain("Searches run on the publishing node itself, left out of the search row (a node does not count itself as a provider): 1 (found 0).");
    // The same search on another node of the same machine is an ordinary one.
    const r2 = records();
    r2.search.push({ machine: "m1", node: 2, geneId: G1, latencyMs: 2_500, found: false });
    expect(analyze(r2).search).toMatchObject({ count: 4, found: 2, successRate: 0.5, sameNode: { count: 0, found: 0 } });
  });

  it("judges RFC §9.1's 50 MB on the P2P memory, and only reports the process (T-252 ①)", () => {
    const status = (rssKb: number, p2pBytes?: number) =>
      [0, 60_000].map((t) => ({
        machine: "m1", node: 1, t, ok: true, rssKb, cpuSeconds: 0, connections: { inbound: 1, outbound: 1 },
        ...(p2pBytes === undefined ? {} : { p2pMemory: { totalBytes: p2pBytes, messageCache: { gossipBytesEstimate: MB } } }),
      }));
    const r = records();
    // A process of 80 MB holding 3 MB of P2P state is within the budget.
    r.status = status(81_920, 3 * MB);
    expect(analyze(r).memory).toMatchObject({ p2pMaxMB: 3, pass: true, process: { rssMaxMB: 80 } });
    // 60 MB of P2P state is over it, whatever the process.
    r.status = status(10_240, 60 * MB);
    expect(analyze(r).memory).toMatchObject({ p2pMaxMB: 60, pass: false, process: { rssMaxMB: 10 } });
    // Nodes that report no P2P memory give no verdict, and the RSS is still shown.
    r.status = status(81_920);
    const rep = analyze(r);
    expect(rep.memory).toMatchObject({ p2pMaxMB: null, p2pEstimatedMB: null, pass: null, process: { rssMaxMB: 80, rssAnonMaxMB: null } });
    const md = markdown(rep);
    expect(md).toContain("| P2P memory per node, max (routing table + message caches + DHT store) | – MB (slope – MB/h) | < 50 MB | no data |");
    expect(md).toContain("| Process memory per node, max: RSS / RssAnon / PSS | 80 / unavailable / unavailable MB (RSS slope 0 MB/h) | not budgeted | report only |");
  });

  it("puts the estimated GossipSub part on its own row", () => {
    const md = markdown(analyze(records()));
    expect(md).toContain("| P2P memory per node, max (routing table + message caches + DHT store) | 3 MB (slope 1 MB/h) | < 50 MB | within |");
    expect(md).toContain("| — of which estimated (GossipSub's caches) | 0.5 MB | | |");
    expect(md).toContain("| Process memory per node, max: RSS / RssAnon / PSS | 30 / 15 / 18 MB (RSS slope 5 MB/h) | not budgeted | report only |");
  });

  it("says the P2P memory is narrower than the memory breakdown's P2P part (T-252 ① rework)", () => {
    const md = markdown(analyze(records()));
    expect(md).toContain("the routing table (its reserved buckets, about 1.7 MB, plus addresses)");
    expect(md).toContain(
      'It is narrower than the memory breakdown\'s "P2P part" (5–9 MB): connection buffers, the tokio runtime, allocator free space and the V8 heap are not in it, only in process memory.',
    );
  });

  it("takes CPU over each node's whole run, since ps counts whole seconds", () => {
    // One node sampled every 5 s; ps says 0,0,0,1,1,1,2 s. Per interval that
    // is 0 or 20 % (median 0); over the 30 s it is 2 / 30 = 6.67 %.
    const r = records();
    r.status = [0, 0, 0, 1, 1, 1, 2].map((cpu, i) => ({
      machine: "m1", node: 1, t: i * 5_000, ok: true, rssKb: 10_240, cpuSeconds: cpu, connections: { inbound: 1, outbound: 1 },
    }));
    expect(analyze(r).cpu).toMatchObject({ medianPercent: 6.67, maxPercent: 6.67 });
  });

  it("does not expect an announcement at a node that was not up when it was published", () => {
    const r = records();
    // m2#1 answers only from 30 s on: G1 (10 s) is not expected there.
    r.received = r.received.filter((s) => !(s.machine === "m2" && s.t < 30_000));
    const rep = analyze(r);
    expect(rep.broadcast).toMatchObject({ pairsExpected: 3, pairsReceived: 2, missing: 1, p90Ms: 400 });
  });

  it("counts samples whose /received list is full (1024), where arrivals could be lost", () => {
    const r = records();
    r.received[0].announcements = Array.from({ length: 1024 }, (_, i) => ({ geneId: `v2:${i}`, publisher: "PZ", receivedAtMs: 1 }));
    expect(analyze(r).broadcast.bufferFullSamples).toBe(1);
  });

  it("reads a results directory and writes report.json and report.md, with the note on top", () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-analyze-"));
    try {
      const results = join(dir, "results");
      writeResults(results, records());
      const out = join(dir, "report");
      const run = spawnSync("node", [ANALYZE, "--results", results, "--out", out, "--note", "Dry run: tools only."], {
        encoding: "utf-8",
      });
      expect(run.status, run.stderr).toBe(0);
      const rep = JSON.parse(readFileSync(join(out, "report.json"), "utf-8"));
      expect(rep.broadcast).toMatchObject({ p90Ms: 800, missing: 1, pairsExpected: 4 });
      const md = readFileSync(join(out, "report.md"), "utf-8");
      expect(md.split("\n")[2]).toBe("> Dry run: tools only.");
      expect(md).toContain("| Broadcast, arrival − publication, P90 | 800 ms (max 800 ms) | < 5000 ms, none missing | OVER |");
      expect(md).toContain("Clock check: 0 arrival(s) earlier than their publication");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts arrivals earlier than their publication and leaves them out of P90", () => {
    // Every arrival before its publication (orchestrator's clock): m1#2 got
    // G1 at 9 700 (−300); m2#1 at 10 800 on its clock = 9 800 (−200); m1#1
    // got G2 at 18 600 (−400). Taken as delays they would make P90 −200 and
    // the run look fast; they are clock errors, so there is no P90 at all.
    const r = records();
    r.received[1].announcements = [{ geneId: G1, publisher: "P1", receivedAtMs: 9_700 }];
    r.received[2].announcements = [{ geneId: G1, publisher: "P1", receivedAtMs: 10_800 }];
    r.received[5].announcements = [{ geneId: G2, publisher: "P3", receivedAtMs: 18_600 }];
    const rep = analyze(r);
    expect(rep.broadcast).toMatchObject({ pairsExpected: 4, pairsReceived: 3, missing: 1, p90Ms: null, maxMs: null, pass: null });
    expect(rep.clockCheck).toMatchObject({ arrivalsBeforePublication: 3, mostNegativeMs: -400, trusted: false });
  });

  it("keeps the other arrivals' P90 when one arrival is earlier than its publication", () => {
    // m1#2 now gets G2 too, at 18 700 = −300: one pair more received, none
    // missing, P90 still over 300, 800, 400.
    const r = records();
    r.received[1].announcements = [
      { geneId: G1, publisher: "P1", receivedAtMs: 10_300 },
      { geneId: G2, publisher: "P3", receivedAtMs: 18_700 },
    ];
    const rep = analyze(r);
    expect(rep.broadcast).toMatchObject({ pairsReceived: 4, missing: 0, p90Ms: 800, maxMs: 800 });
    expect(rep.clockCheck).toMatchObject({ arrivalsBeforePublication: 1, mostNegativeMs: -300, trusted: false });
  });

  it("counts same-machine readings that went backwards, and keeps negative search times out of P50", () => {
    // Each pair is two readings of one machine's clock, the second taken
    // after the first: a publish answered 54 ms before it was sent, a search
    // that took −54 ms, a clock sample whose "after" is before its "before".
    const r = records();
    r.published[0].answeredAtMs = 9_946;
    r.published[1].answeredAtMs = 20_100;
    r.search = [
      { machine: "m1", node: 2, geneId: G2, latencyMs: -54, found: true },
      { machine: "m2", node: 1, geneId: G1, latencyMs: 500, found: true },
    ];
    r.clocks.push({ machine: "m1", offsetMs: 0, localBeforeMs: 100, localAfterMs: 50 });
    const rep = analyze(r);
    expect(rep.clockCheck).toMatchObject({ arrivalsBeforePublication: 0, backwardReadings: 3, trusted: false });
    // Found searches: −54 is not a latency, so P50 is over [500] only.
    expect(rep.search).toMatchObject({ count: 2, found: 2, p50Ms: 500 });
    expect(analyze(records()).clockCheck).toEqual({
      arrivalsBeforePublication: 0,
      mostNegativeMs: null,
      backwardReadings: 0,
      trusted: true,
    });
  });

  it("says in report.md when the clock is not trusted", () => {
    const r = records();
    r.received[1].announcements = [
      { geneId: G1, publisher: "P1", receivedAtMs: 10_300 },
      { geneId: G2, publisher: "P3", receivedAtMs: 18_700 },
    ];
    const md = markdown(analyze(r));
    expect(md).toContain("| Broadcast, arrival − publication, P90 | 800 ms (max 800 ms) | < 5000 ms, none missing | within, clock not trusted |");
    expect(md).toContain("Clock check: 1 arrival(s) earlier than their publication (most −300 ms), left out of P90 and max");
  });

  it("writes its reports when called through a symlinked path", () => {
    // macOS /tmp is a symlink to /private/tmp. Node runs the real file, so
    // import.meta.url and argv[1] spell the path differently; the entry
    // check must still see that this file is the one being run.
    const dir = mkdtempSync(join(tmpdir(), "lt-analyze-link-"));
    try {
      const results = join(dir, "results");
      writeResults(results, records());
      const link = join(dir, "link");
      symlinkSync(join(__dirname, "..", "..", "deploy", "loadtest"), link);
      const out = join(dir, "report");
      const run = spawnSync("node", [join(link, "analyze.mts"), "--results", results, "--out", out], { encoding: "utf-8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(out, "report.json"), "utf-8")).broadcast.p90Ms).toBe(800);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to run with a flag missing, naming it", () => {
    const run = spawnSync("node", [ANALYZE, "--out", "/tmp/never-written"], { encoding: "utf-8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("missing --results");
  });
});
