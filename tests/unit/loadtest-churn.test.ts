/**
 * deploy/loadtest/analyze.mts, T-252 step 2: the burst round's own row, and
 * churn (nodes stopped and started again): an announcement a stopped node
 * could not get is not counted missing, and recovery is the time from the
 * restart to the first announcement from which the broadcast criterion holds.
 * Every expected number is worked out in its comment.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { analyze, markdown, readResults, RECOVERY, type Records } from "../../deploy/loadtest/analyze.mts";

const g = (n: number) => `v2:${String(n).padStart(64, "0")}`;

/**
 * Three nodes: m1#1 (P1), m1#2 (P2) on m1 (clock right), m2#1 (P3) on m2,
 * whose clock is 1 s ahead (every m2 time below is +1 000). All answer at 0
 * and at 900 000; P3 fails a sample at 40 000 while it is stopped.
 * P3 stops at 30 000 and answers again at 52 000 (restart R = 52 000).
 *
 *   G1 by P1 at 10 000: P2 at 10 200, P3 at 10 300   both arrive
 *   G2 by P1 at 40 000: P2 at 40 100, P3 down         P3 offline, not missing
 *   G3 by P1 at 60 000: P2 at 60 100, P3 never         missing (after R)
 *   G4 by P2 at 70 000: P1 at 70 100, P3 at 70 200
 *   G5 by P1 at 80 000: P2 at 80 100, P3 at 80 300
 *
 * Recovery: from G3 on, G3 has a missing pair, so no; from G4 on, every
 * pair arrives within 5 s: recovery at G4, 70 000 − 52 000 = 18 s.
 */
function churned(): Records {
  const sample = (machine: string, node: number, peerId: string, skew: number, t: number, anns: [number, string, number][]) => ({
    machine, node, peerId, t: t + skew, ok: true,
    announcements: anns.map(([gene, publisher, at]) => ({ geneId: g(gene), publisher, receivedAtMs: at + skew })),
  });
  return {
    received: [
      sample("m1", 1, "P1", 0, 0, []),
      sample("m1", 1, "P1", 0, 900_000, [[4, "P2", 70_100]]),
      sample("m1", 2, "P2", 0, 0, []),
      sample("m1", 2, "P2", 0, 900_000, [[1, "P1", 10_200], [2, "P1", 40_100], [3, "P1", 60_100], [5, "P1", 80_100]]),
      sample("m2", 1, "P3", 1_000, 0, [[1, "P1", 10_300]]),
      { machine: "m2", node: 1, peerId: "P3", t: 41_000, ok: false },
      sample("m2", 1, "P3", 1_000, 900_000, [[4, "P2", 70_200], [5, "P1", 80_300]]),
    ],
    published: [
      { machine: "m1", node: 1, peerId: "P1", gene: "g1", geneId: g(1), publishedAtMs: 10_000, round: "regular" },
      { machine: "m1", node: 1, peerId: "P1", gene: "g2", geneId: g(2), publishedAtMs: 40_000, round: "regular" },
      { machine: "m1", node: 1, peerId: "P1", gene: "g3", geneId: g(3), publishedAtMs: 60_000, round: "regular" },
      { machine: "m1", node: 2, peerId: "P2", gene: "g4", geneId: g(4), publishedAtMs: 70_000, round: "regular" },
      { machine: "m1", node: 1, peerId: "P1", gene: "g5", geneId: g(5), publishedAtMs: 80_000, round: "regular" },
    ],
    // P3's status: failed while stopped, answered after.
    status: [
      { machine: "m2", node: 1, t: 41_000, ok: false },
      { machine: "m2", node: 1, t: 901_000, ok: true },
    ],
    host: [],
    search: [],
    clocks: [
      { machine: "m1", offsetMs: 0 },
      { machine: "m2", offsetMs: 1_000 },
    ],
    churn: [
      { machine: "m2", node: 1, peerId: "P3", event: "stop", atMs: 31_000, doneAtMs: 31_500 },
      { machine: "m2", node: 1, peerId: "P3", event: "start", atMs: 51_000, readyAtMs: 53_000 },
    ],
  };
}

describe("analyze: churn (T-252 step 2)", () => {
  it("an announcement published while a node was stopped is offline for it, not missing", () => {
    const rep = analyze(churned());
    // Pairs: G1 2, G2 1 (P2; P3 offline), G3 2, G4 2, G5 2 = 9; missing: G3 at P3.
    expect(rep.broadcast).toMatchObject({ pairsExpected: 9, pairsReceived: 8, missing: 1, offlinePairs: 1, pass: false });
  });

  it("recovery: 18 s from the restart to G4, the first announcement from which the criterion holds", () => {
    const rep = analyze(churned());
    expect(rep.churn).toEqual({
      nodesStopped: 1,
      nodesTotal: 3,
      notBack: 0,
      // First stop 30 000 to the restart 52 000 (m2's clock put right).
      downSeconds: 22,
      recoverySeconds: 18,
      // G3 at 60 000, 8 s after the restart.
      firstAnnouncementAfterSeconds: 8,
      announcementsAfter: 3,
      deadlineSeconds: 600,
      pass: true,
      // P3's failed sample at 40 000 fell while it was stopped.
      plannedDownSamples: 1,
      // Added 12-12: this stop record has no sampledAtMs (a run before
      // stop-nodes sampled first); P3's last answered sample before its stop
      // at 30 000 was at 0. G1 (10 000) fell in that gap but a sample shows
      // it at P3, so it counts: no pair left out for the gap.
      stops: 1,
      stopsSampled: 0,
      unobservedMaxSeconds: 30,
      unobservedPairs: 0,
    });
    expect(rep.crashes).toEqual({ nodesDown: [], failedSamples: 0 });
  });

  it("recovery later than the 10-minute deadline fails the row", () => {
    const r = churned();
    // G4 and G5 never reach P3 either; G6 by P1 at 52 000 + 650 000 does,
    // at P2 and P3: recovery 650 s, over the deadline of 600 s.
    r.received = r.received.map((s) =>
      s.machine === "m2" && s.t === 901_000 ? { ...s, announcements: [{ geneId: g(6), publisher: "P1", receivedAtMs: 702_500 + 1_000 }] } : s,
    );
    r.received.push({ machine: "m1", node: 2, peerId: "P2", t: 900_000, ok: true, announcements: [{ geneId: g(6), publisher: "P1", receivedAtMs: 702_100 }] });
    r.published.push({ machine: "m1", node: 1, peerId: "P1", gene: "g6", geneId: g(6), publishedAtMs: 702_000, round: "regular" });
    const rep = analyze(r);
    expect(rep.churn).toMatchObject({ recoverySeconds: 650, pass: false });
    expect(markdown(rep)).toMatch(/\| Churn: 1 of 3 nodes stopped for 22 s; .* \| 650 s \(first announcement after restart at 8 s; 4 in the next 20 min\) \| ≤ 600 s \(draft\) \| OVER \|/);
  });

  it("no announcement after the restart within the horizon: no data, not a pass", () => {
    const r = churned();
    r.published = r.published.filter((p) => p.publishedAtMs < 52_000);
    const rep = analyze(r);
    expect(rep.churn).toMatchObject({ recoverySeconds: null, announcementsAfter: 0, pass: null });
    expect(RECOVERY.horizonMs).toBe(1_200_000);
  });

  it("a node that never answered again: named, and the row fails", () => {
    const r = churned();
    r.churn![1] = { ...r.churn![1], readyAtMs: null };
    const rep = analyze(r);
    expect(rep.churn).toMatchObject({ notBack: 1, recoverySeconds: null, downSeconds: null, pass: false });
    expect(markdown(rep)).toContain("1 node(s) never came back");
  });

  it("a stop without a start counts as never back", () => {
    const r = churned();
    r.churn = [r.churn![0]];
    const rep = analyze(r);
    expect(rep.churn).toMatchObject({ notBack: 1, pass: false });
    // G3, G4 and G5 are after the stop: all offline for P3.
    expect(rep.broadcast).toMatchObject({ offlinePairs: 4, missing: 0 });
  });

  it("an announcement within 5 s before a stop is offline too: the node may have stopped before it arrived", () => {
    const r = churned();
    // G7 by P1 at 26 000, 4 s before P3 stops at 30 000; P3 never gets it.
    r.published.push({ machine: "m1", node: 1, peerId: "P1", gene: "g7", geneId: g(7), publishedAtMs: 26_000, round: "regular" });
    r.received.push({ machine: "m1", node: 2, peerId: "P2", t: 900_000, ok: true, announcements: [{ geneId: g(7), publisher: "P1", receivedAtMs: 26_100 }] });
    const rep = analyze(r);
    expect(rep.broadcast).toMatchObject({ offlinePairs: 2, missing: 1 });
  });

  it("no churn: no churn row, and every pair counts as before", () => {
    const r = churned();
    delete r.churn;
    const rep = analyze(r);
    expect(rep.churn).toBeNull();
    // G2 at P3 now counts as missing: P3 answered at 0 and at 900 000.
    expect(rep.broadcast).toMatchObject({ pairsExpected: 10, missing: 2, offlinePairs: 0 });
    expect(markdown(rep)).not.toContain("| Churn:");
  });
});

describe("analyze: the burst round's own row (T-252 step 2)", () => {
  it("burst announcements get their row: count, span, P90 and missing", () => {
    const r = churned();
    delete r.churn;
    // G4 and G5 were the burst, published 10 s apart; P3 got both (200 and 300 ms).
    r.published = r.published.map((p) => (p.gene === "g4" || p.gene === "g5" ? { ...p, round: "burst" } : p));
    const rep = analyze(r);
    // Delays: G4 at P1 100, at P3 200; G5 at P2 100, at P3 300. P90 of four (nearest rank) = 300.
    expect(rep.burst).toEqual({
      announcements: 2, seconds: 10, pairsExpected: 4, missing: 0, missingRatio: 0, p90Ms: 300, maxMs: 300, pass: true,
      // Added 12-12: no plan.jsonl here, so nothing to set the pace against.
      setAnnouncements: null, setSeconds: null, startLateSeconds: null, behind: null,
    });
    expect(markdown(rep)).toContain("| Burst: 2 announcements in 10 s, P90 (missing) | 300 ms (max 300 ms; missing 0 of 4) | < 5000 ms, none missing | within |");
  });

  it("no burst: no burst row", () => {
    const rep = analyze(churned());
    expect(rep.burst).toBeNull();
    expect(markdown(rep)).not.toContain("| Burst:");
  });
});

describe("readResults (T-252 step 2)", () => {
  it("reads churn.jsonl, collections of new arrivals only, and files larger than its 1 MB reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-churn-"));
    try {
      mkdirSync(join(dir, "m1"));
      // 30 000 samples of node 1, 60 bytes and more each: about 2 MB, so lines cross the 1 MB reads.
      const lines: string[] = [];
      for (let i = 0; i < 30_000; i++) {
        lines.push(JSON.stringify({ machine: "m1", node: 1, peerId: "Pé", t: i, ok: true, bufferCount: 1024, announcements: i === 29_999 ? [{ geneId: g(1), publisher: "P2", receivedAtMs: 5 }] : [] }));
      }
      writeFileSync(join(dir, "m1", "received.jsonl"), lines.join("\n") + "\n");
      writeFileSync(join(dir, "m1", "churn.jsonl"), JSON.stringify({ machine: "m1", node: 1, event: "stop", atMs: 7 }) + "\n");
      writeFileSync(join(dir, "m1", "status.jsonl"), JSON.stringify({ machine: "m1", node: 1, t: 1, ok: true, rssKb: 1, limits: { big: "x".repeat(100) }, p2pMemory: { totalBytes: 9, messageCache: { gossipBytesEstimate: 3 } } }) + "\n");
      const r = readResults(dir);
      expect(r.received).toHaveLength(30_000);
      expect(r.received.every((s) => s.peerId === "Pé")).toBe(true);
      expect(r.received[29_999].announcements).toEqual([{ geneId: g(1), publisher: "P2", receivedAtMs: 5 }]);
      expect(r.churn).toEqual([{ machine: "m1", node: 1, event: "stop", atMs: 7 }]);
      // Only the fields analyze uses are kept.
      expect(Object.keys(r.status[0])).not.toContain("limits");
      expect(r.status[0].p2pMemory).toEqual({ totalBytes: 9, messageCache: { gossipBytesEstimate: 3 } });
      // A full buffer is told by bufferCount, not by how many new arrivals a sample has.
      expect(analyze(r).broadcast.bufferFullSamples).toBe(30_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("analyze at 24-hour scale (T-252 step 2)", () => {
  it("takes 250 000 delays without overflowing the stack (Math.max(...delays) did, past about 100 000)", () => {
    // 500 nodes on one machine, each publishing one announcement at 1 000 · i
    // that every other node gets 100 ms later: 500 × 499 pairs.
    const N = 500;
    const peer = (i: number) => `P${i}`;
    const r: Records = { received: [], status: [], host: [], published: [], search: [], clocks: [] };
    for (let i = 1; i <= N; i++) {
      r.published.push({ machine: "m", node: i, peerId: peer(i), gene: `g${i}`, geneId: g(i), publishedAtMs: 1_000 * i });
      r.received.push({ machine: "m", node: i, peerId: peer(i), t: 0, ok: true, announcements: [] });
      const anns = [];
      for (let j = 1; j <= N; j++) if (j !== i) anns.push({ geneId: g(j), publisher: peer(j), receivedAtMs: 1_000 * j + 100 });
      r.received.push({ machine: "m", node: i, peerId: peer(i), t: 10_000_000, ok: true, announcements: anns });
    }
    const rep = analyze(r);
    expect(rep.broadcast).toMatchObject({ pairsExpected: N * (N - 1), missing: 0, p90Ms: 100, maxMs: 100 });
  });
});

describe("analyze: the gap from a stopped node's last sample to its stop (rehearsal 12-12)", () => {
  // The /received buffer is in memory and goes with the node: what arrived
  // after its last sample before the stop is never seen. churned(): P3's last
  // answered sample before its stop at 30 000 is at 0. G8 by P1 at 20 000
  // reaches P2 at 20 100; no sample shows it at P3.
  const withG8 = () => {
    const r = churned();
    r.published.push({ machine: "m1", node: 1, peerId: "P1", gene: "g8", geneId: g(8), publishedAtMs: 20_000, round: "regular" });
    r.received.push({ machine: "m1", node: 2, peerId: "P2", t: 900_000, ok: true, announcements: [{ geneId: g(8), publisher: "P1", receivedAtMs: 20_100 }] });
    return r;
  };

  it("a pair no sample shows, published from 5 s before the node's last sample before its stop on, is left out, not missing", () => {
    const rep = analyze(withG8());
    // Pairs: the 9 of churned() plus G8 at P2 = 10. G8 at P3 falls in the
    // gap (published at or after 0 − 5 000, before 30 000 − 5 000) and no
    // sample shows it: left out with G2 at P3, so offline 2. G1 (10 000) is
    // in the gap too, but a sample shows it at P3: it counts. Missing: G3 only.
    expect(rep.broadcast).toMatchObject({ pairsExpected: 10, missing: 1, offlinePairs: 2 });
    expect(rep.churn).toMatchObject({ stops: 1, stopsSampled: 0, unobservedMaxSeconds: 30, unobservedPairs: 1 });
    expect(markdown(rep)).toContain("2 such pair(s) left out of the broadcast rows, 1 of them published earlier but not seen");
    expect(markdown(rep)).toContain("Stopped nodes sampled just before their stop: 0 of 1; longest gap from the last sample to the stop: 30 s.");
  });

  it("a sample just before the stop closes the gap: a pair it does not show counts missing", () => {
    const r = withG8();
    // stop-nodes sampled P3 at 29 900 (m2's clock: 30 900); G8 is not in it.
    r.received.push({ machine: "m2", node: 1, peerId: "P3", t: 30_900, ok: true, bufferCount: 1, seenBefore: 1, announcements: [] });
    r.churn![0] = { ...r.churn![0], sampledAtMs: 30_900 };
    const rep = analyze(r);
    // G8 at 20 000 is before 29 900 − 5 000: expected at P3 and missing.
    // Pairs 11 (G8 at P2 and P3), missing G3 and G8 at P3; offline: G2 at P3.
    expect(rep.broadcast).toMatchObject({ pairsExpected: 11, missing: 2, offlinePairs: 1 });
    expect(rep.churn).toMatchObject({ stopsSampled: 1, unobservedMaxSeconds: 0.1, unobservedPairs: 0 });
  });
});

describe("analyze: the burst's pace against what was set (rehearsal 12-12)", () => {
  // G4 and G5 the burst, published at 70 000 and 80 000: 10 s first to last.
  const burst = (plan: Records["plan"]) => {
    const r = churned();
    delete r.churn;
    r.published = r.published.map((p) => (p.gene === "g4" || p.gene === "g5" ? { ...p, round: "burst" } : p));
    r.plan = plan;
    return r;
  };

  it("a burst that took longer than set is marked as fallen behind, with both lengths", () => {
    // Set: 2 in 2 s from 70 000, one every 1 s. It took 10 s, more than 1 s and one gap.
    const rep = analyze(burst([{ burst: { announcements: 2, seconds: 2, startAtMs: 70_000 } }]));
    expect(rep.burst).toMatchObject({ seconds: 10, setAnnouncements: 2, setSeconds: 2, startLateSeconds: 0, behind: true });
    expect(markdown(rep)).toContain("| Burst: 2 announcements in 10 s (set 2 in 2 s; **fell behind**, started 0 s late), P90 (missing) |");
  });

  it("a burst on its pace shows the set length beside its own", () => {
    // Set: 2 in 20 s from 69 500, one every 10 s: first 0.5 s late, 10 s first to last as set.
    const rep = analyze(burst([{ burst: { announcements: 2, seconds: 20, startAtMs: 69_500 } }]));
    expect(rep.burst).toMatchObject({ startLateSeconds: 0.5, behind: false });
    expect(markdown(rep)).toContain("| Burst: 2 announcements in 10 s (set 2 in 20 s), P90 (missing) |");
  });

  it("a burst that started more than one set gap late fell behind, though its length kept", () => {
    // Set: 2 in 20 s from 50 000, one every 10 s; it started 20 s late.
    const rep = analyze(burst([{ burst: { announcements: 2, seconds: 20, startAtMs: 50_000 } }]));
    expect(rep.burst).toMatchObject({ startLateSeconds: 20, behind: true });
  });

  it("fewer published than set fell behind", () => {
    const rep = analyze(burst([{ burst: { announcements: 3, seconds: 30, startAtMs: 70_000 } }]));
    expect(rep.burst).toMatchObject({ announcements: 2, setAnnouncements: 3, behind: true });
  });

  it("readResults reads plan.jsonl at the top of the results", () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-plan-"));
    try {
      writeFileSync(join(dir, "plan.jsonl"), JSON.stringify({ burst: { announcements: 100, seconds: 600, startAtMs: 5 } }) + "\n");
      expect(readResults(dir).plan).toEqual([{ burst: { announcements: 100, seconds: 600, startAtMs: 5 } }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
