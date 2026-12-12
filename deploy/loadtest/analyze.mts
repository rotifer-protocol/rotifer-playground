/**
 * Turns a load test's collected records into the numbers of the plan's §4
 * (T-252), against the budgets of P2P RFC §9.1.
 *
 *   node deploy/loadtest/analyze.mts --results DIR --out DIR [--note TEXT]
 *
 * DIR is what `loadtest.sh fetch` wrote: one directory per machine with
 * received.jsonl, status.jsonl, host.jsonl, published.jsonl, search.jsonl,
 * plus clocks.jsonl. Writes OUT/report.json and OUT/report.md.
 *
 * Times from different machines are put on the orchestrator's clock first:
 * each machine's offset is the median of its clock samples. The node's
 * /received buffer keeps 1024 messages, and collection repeats, so one
 * arrival shows up in many samples: the earliest receivedAtMs per (receiver,
 * gene, publisher) is kept.
 *
 * Clock check: an arrival earlier than its publication is a clock error, not
 * a fast delivery, so it is counted in clockCheck and left out of P90 and
 * max. So are same-machine reading pairs that went backwards (a publish
 * answered before it was sent, a negative search time, a clock sample whose
 * "after" is before its "before"). Any of them makes clockCheck.trusted false.
 *
 * Search: a search run on the node that published the gene is counted apart
 * (search.sameNode) and left out of the success rate and P50. A node does not
 * count itself as a provider (crates/rotifer-core/src/p2p/discover.rs), so
 * such a search finds nothing by design; loadtest.sh no longer picks it, but
 * runs before that fix (b3-0i: 12 of 120) did.
 *
 * Burst: announcements marked "round": "burst" (loadtest.sh run's
 * --burst-*) get their own broadcast row, with how long the burst took
 * beside how long it was set to take (plan.jsonl), and whether it fell
 * behind: it did when it started more than one set gap late or took more
 * than one set gap longer than set.
 *
 * Churn (loadtest.sh run's --churn-*): each machine's churn.jsonl says when
 * each stopped node stopped and when its /status answered again. A node is
 * not expected to receive an announcement published while it was down, or
 * up to the P90 budget (5 s) before it stopped: those pairs are counted as
 * offline, not missing. Its /received buffer is in memory and goes with it,
 * so what arrived after its last answered sample before the stop is never
 * seen: an announcement published from 5 s before that sample on that no
 * sample shows at the node is left out too (churn.unobservedPairs), not
 * counted missing. node-host.sh stop-nodes samples each node just before
 * it stops (sampledAtMs), which closes that gap; runs before 12-12 did not. Recovery: R is when the last stopped node answered
 * again. Over the announcements published from R to R + 20 minutes, the
 * first one from which all the rest, taken together, meet the broadcast
 * criterion (P90 < 5 s, none missing) marks recovery; the report gives its
 * time after R and compares it with the plan's 10 minutes (a draft value).
 * Samples that failed while their node was down on purpose are counted
 * apart, not as failures.
 *
 * Size: collection writes only the announcements a node had not shown
 * before (node-host.sh collect), and the files are read line by line,
 * keeping only the fields used here, so a 24-hour run of 305 nodes fits.
 *
 * Memory: RFC §9.1's 50 MB covers the routing table, message cache and DHT
 * store, so that is what is judged: the `memory` each node reports in
 * /status (the routing table by its reserved capacity, about 1.7 MB even
 * when empty; its GossipSub part estimated, shown on its own row). It is
 * narrower than the "P2P part" (5–9 MB) of the v0.9.5 memory breakdown that
 * plan §6 D-15 cites: connection buffers, the tokio runtime, allocator free
 * space and the V8 heap are not in it. The whole process (RSS, and on Linux
 * RssAnon and PSS) holds all of those; it is reported, not compared with
 * the budget.
 */
import { closeSync, mkdirSync, openSync, readSync, readdirSync, existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

/** P2P RFC §9.1 budgets. */
export const BUDGETS = {
  broadcastP90Ms: 5_000,
  searchP50Ms: 2_000,
  bandwidthKBps: 10,
  memoryMB: 50,
  idleCpuPercent: 2,
  connections: 100,
} as const;

/** The /received buffer size (node.rs MAX_RECEIVED_MESSAGES). */
export const RECEIVED_BUFFER = 1024;

/**
 * Churn recovery: the plan's §4 ④ "within 10 minutes" (a draft value), and
 * how far after the restart announcements are looked at.
 */
export const RECOVERY = { deadlineMs: 600_000, horizonMs: 1_200_000 } as const;

export interface ReceivedSample {
  machine: string;
  node: number;
  peerId: string;
  t: number;
  ok: boolean;
  /** How many entries /received held; absent from collections before T-252 step 2, which wrote them all. */
  bufferCount?: number;
  /** How many of those an earlier sample showed; absent before T-252 step 2. */
  seenBefore?: number;
  announcements?: { geneId: string; publisher: string; receivedAtMs?: number }[];
}
export interface StatusSample {
  machine: string;
  node: number;
  t: number;
  ok: boolean;
  rssKb?: number | null;
  /** Linux only (/proc/PID/status, /proc/PID/smaps_rollup); null elsewhere. */
  rssAnonKb?: number | null;
  pssKb?: number | null;
  /** The node's own `memory` from /status; absent or null from older nodes. */
  p2pMemory?: { totalBytes: number; messageCache: { gossipBytesEstimate: number } } | null;
  cpuSeconds?: number | string | null;
  connections?: { inbound: number; outbound: number } | null;
}
export interface HostSample {
  machine: string;
  t: number;
  rxBytes: number;
  txBytes: number;
  nodes: number;
}
export interface Published {
  machine: string;
  node: number;
  peerId: string;
  gene: string;
  geneId: string;
  publishedAtMs: number;
  /** When the publish call returned, on the same machine's clock. */
  answeredAtMs?: number;
  /** "regular" or "burst"; absent before T-252 step 2 (regular). */
  round?: string;
}
/** One line of a machine's churn.jsonl (node-host.sh stop-nodes / start-nodes), on that machine's clock. */
export interface Churn {
  machine: string;
  node: number;
  peerId?: string;
  event: "stop" | "start";
  atMs: number;
  doneAtMs?: number;
  /** start: when its /status answered again; null when it did not. */
  readyAtMs?: number | null;
  /** stop: when its /received was sampled just before; null when that failed, absent before 12-12. */
  sampledAtMs?: number | null;
}
/** plan.jsonl: what run was asked for, on the orchestrator's clock. */
export interface Plan {
  burst?: { announcements: number; seconds: number; startAtMs: number };
}
export interface Search {
  machine: string;
  node: number;
  geneId: string;
  latencyMs: number;
  found: boolean;
}
export interface Clock {
  machine: string;
  offsetMs: number;
  localBeforeMs?: number;
  localAfterMs?: number;
}

export interface Records {
  received: ReceivedSample[];
  status: StatusSample[];
  host: HostSample[];
  published: Published[];
  search: Search[];
  clocks: Clock[];
  churn?: Churn[];
  plan?: Plan[];
}

/** Nearest-rank percentile, p in (0, 100]; null for no values. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * Largest and smallest of a list, by a loop: Math.max(...list) overflows the
 * stack past about 100 000 values, and a 24-hour run has about 760 000 delays.
 */
export function maxOf(values: number[]): number {
  let m = -Infinity;
  for (const v of values) if (v > m) m = v;
  return m;
}
export function minOf(values: number[]): number {
  let m = Infinity;
  for (const v of values) if (v < m) m = v;
  return m;
}

function median(values: number[]): number | null {
  return percentile(values, 50);
}

/** Least-squares slope of y over x; null with fewer than two distinct x. */
export function slope(points: [number, number][]): number | null {
  if (points.length < 2) return null;
  const n = points.length;
  const mx = points.reduce((s, [x]) => s + x, 0) / n;
  const my = points.reduce((s, [, y]) => s + y, 0) / n;
  let num = 0;
  let den = 0;
  for (const [x, y] of points) {
    num += (x - mx) * (y - my);
    den += (x - mx) ** 2;
  }
  return den === 0 ? null : num / den;
}

/** `ps -o times=` prints seconds; other ps print [dd-][hh:]mm:ss. */
export function cpuSeconds(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^(?:(\d+)-)?(\d+(?::\d+){1,2})$/.exec(s);
  if (!m) return null;
  let secs = 0;
  for (const part of m[2].split(":")) secs = secs * 60 + Number(part);
  return (m[1] ? Number(m[1]) * 86_400 : 0) + secs;
}

const nodeKey = (machine: string, node: number) => `${machine}#${node}`;

export interface Report {
  note: string | null;
  nodes: number;
  machines: number;
  announcements: number;
  broadcast: {
    pairsExpected: number;
    pairsReceived: number;
    missing: number;
    missingRatio: number | null;
    p90Ms: number | null;
    maxMs: number | null;
    budgetP90Ms: number;
    pass: boolean | null;
    bufferFullSamples: number;
    /** Pairs left out because the node was down on purpose (churn). */
    offlinePairs: number;
  };
  /** The burst round's announcements alone; null when there was none. */
  burst: {
    announcements: number;
    /** First to last publication of the burst. */
    seconds: number;
    /** What run was asked for (plan.jsonl); null for runs before 12-12. */
    setAnnouncements: number | null;
    setSeconds: number | null;
    /** First publication against its set start. */
    startLateSeconds: number | null;
    /** Started more than one set gap late, or took more than one set gap longer than set; null without a plan. */
    behind: boolean | null;
    pairsExpected: number;
    missing: number;
    missingRatio: number | null;
    p90Ms: number | null;
    maxMs: number | null;
    pass: boolean | null;
  } | null;
  /** Nodes stopped and started again; null when none was. */
  churn: {
    nodesStopped: number;
    nodesTotal: number;
    /** Stopped nodes whose /status never answered again. */
    notBack: number;
    /** First stop to the last node answering again. */
    downSeconds: number | null;
    /** From the last node answering again to the first announcement from which the criterion holds. */
    recoverySeconds: number | null;
    /** The first announcement after the restart, for scale: recovery cannot be measured finer. */
    firstAnnouncementAfterSeconds: number | null;
    announcementsAfter: number;
    deadlineSeconds: number;
    pass: boolean | null;
    /** Samples that failed while their node was stopped on purpose: not counted in crashes.failedSamples. */
    plannedDownSamples: number;
    /** Stops whose node was sampled just before (node-host.sh stop-nodes), of all stops. */
    stopsSampled: number;
    stops: number;
    /** Longest time from a node's last answered /received sample to its stop. */
    unobservedMaxSeconds: number | null;
    /** Of broadcast.offlinePairs: left out only because they fell in that gap, not seen either way. */
    unobservedPairs: number;
  } | null;
  memory: {
    /** Routing table + message caches + DHT store, the RFC's 50 MB: max over nodes and samples. */
    p2pMaxMB: number | null;
    /** The GossipSub caches' estimated share of that max sample. */
    p2pEstimatedMB: number | null;
    p2pMaxSlopeMBPerHour: number | null;
    budgetMB: number;
    pass: boolean | null;
    /** The whole daemon process: reported only, not compared with the budget. */
    process: { rssMaxMB: number | null; rssMaxSlopeMBPerHour: number | null; rssAnonMaxMB: number | null; pssMaxMB: number | null };
  };
  cpu: { medianPercent: number | null; maxPercent: number | null; budgetPercent: number; pass: boolean | null };
  bandwidth: { medianKBps: number | null; maxKBps: number | null; budgetKBps: number; pass: boolean | null };
  connections: { max: number | null; budget: number; pass: boolean | null };
  search: {
    /** Searches from a node other than the publisher: what the rate and P50 are over. */
    count: number;
    found: number;
    successRate: number | null;
    p50Ms: number | null;
    budgetP50Ms: number;
    pass: boolean | null;
    /** Searches run on the publishing node itself, left out of the numbers above. */
    sameNode: { count: number; found: number };
  };
  /** failedSamples leaves out those taken while their node was down on purpose (churn.plannedDownSamples). */
  crashes: { nodesDown: string[]; failedSamples: number };
  clocks: Record<string, number>;
  clockCheck: {
    /** Arrivals earlier than their publication: left out of P90 and max. */
    arrivalsBeforePublication: number;
    mostNegativeMs: number | null;
    /** Same-machine reading pairs whose second reading is the earlier one. */
    backwardReadings: number;
    trusted: boolean;
  };
}

export function analyze(r: Records, note: string | null = null): Report {
  // Each machine's clock against the orchestrator's: median of its samples.
  const offsets: Record<string, number> = {};
  const byMachine = new Map<string, number[]>();
  for (const c of r.clocks) byMachine.set(c.machine, [...(byMachine.get(c.machine) ?? []), c.offsetMs]);
  for (const [m, v] of byMachine) offsets[m] = Math.round(median(v) ?? 0);
  const onOrchestrator = (machine: string, t: number) => t - (offsets[machine] ?? 0);

  // Who was there: each node's first and last answered sample.
  const okFrom = new Map<string, number>();
  const okTo = new Map<string, number>();
  for (const s of r.received) {
    if (!s.ok) continue;
    const k = nodeKey(s.machine, s.node);
    const t = onOrchestrator(s.machine, s.t);
    if (!okFrom.has(k) || t < okFrom.get(k)!) okFrom.set(k, t);
    if (!okTo.has(k) || t > okTo.get(k)!) okTo.set(k, t);
  }

  // Earliest arrival per (receiver, gene, publisher).
  const arrival = new Map<string, number>();
  let bufferFullSamples = 0;
  for (const s of r.received) {
    if (!s.ok || !s.announcements) continue;
    // A full buffer may have dropped arrivals between samples, unless it
    // still holds one an earlier sample showed: the node drops its oldest
    // first, so nothing newer than that one was dropped. Collections before
    // step 2 do not say: any full buffer counts.
    if ((s.bufferCount ?? s.announcements.length) >= RECEIVED_BUFFER && (s.seenBefore ?? 0) === 0) bufferFullSamples++;
    for (const a of s.announcements) {
      if (typeof a.receivedAtMs !== "number") continue;
      const k = `${nodeKey(s.machine, s.node)}|${a.geneId}|${a.publisher}`;
      const t = onOrchestrator(s.machine, a.receivedAtMs);
      if (!arrival.has(k) || t < arrival.get(k)!) arrival.set(k, t);
    }
  }

  // Churn: each stopped node's time down, [stop, answered again] on the
  // orchestrator's clock (Infinity when it never answered again), and
  // "seen", its last answered /received sample at or before the stop: what
  // arrived after that went with the node.
  const churnEvents = [...(r.churn ?? [])].map((c) => ({ ...c, at: onOrchestrator(c.machine, c.atMs) })).sort((x, y) => x.at - y.at);
  const churned = new Set(churnEvents.map((c) => nodeKey(c.machine, c.node)));
  const sampleTimes = new Map<string, number[]>();
  for (const s of r.received) {
    if (!s.ok || !churned.has(nodeKey(s.machine, s.node))) continue;
    const k = nodeKey(s.machine, s.node);
    sampleTimes.set(k, [...(sampleTimes.get(k) ?? []), onOrchestrator(s.machine, s.t)]);
  }
  const lastSampleBy = (k: string, at: number) => {
    let last = -Infinity;
    for (const t of sampleTimes.get(k) ?? []) if (t <= at && t > last) last = t;
    return last === -Infinity ? at : last;
  };
  type Window = { seen: number; stop: number; to: number };
  const down = new Map<string, Window[]>();
  const open = new Map<string, Window>();
  let notBack = 0;
  let stops = 0;
  let stopsSampled = 0;
  for (const c of churnEvents) {
    const k = nodeKey(c.machine, c.node);
    if (c.event === "stop") {
      stops++;
      if (typeof c.sampledAtMs === "number") stopsSampled++;
      if (!open.has(k)) open.set(k, { seen: lastSampleBy(k, c.at), stop: c.at, to: Infinity });
    } else if (open.has(k)) {
      const to = typeof c.readyAtMs === "number" ? onOrchestrator(c.machine, c.readyAtMs) : Infinity;
      down.set(k, [...(down.get(k) ?? []), { ...open.get(k)!, to }]);
      open.delete(k);
      if (to === Infinity) notBack++;
    }
  }
  for (const [k, w] of open) {
    down.set(k, [...(down.get(k) ?? []), w]);
    notBack++;
  }
  // Down at a publication, or within the P90 budget after it. Earlier, from
  // the P90 budget before the last sample on, an arrival would have fallen
  // after that sample: not seen either way when no sample shows it.
  const offlineAt = (k: string, published: number) =>
    (down.get(k) ?? []).some((w) => published >= w.stop - BUDGETS.broadcastP90Ms && published <= w.to);
  const unobservedAt = (k: string, published: number) =>
    (down.get(k) ?? []).some((w) => published >= w.seen - BUDGETS.broadcastP90Ms && published < w.stop - BUDGETS.broadcastP90Ms);

  // Each announcement against every other node that was up at the time:
  // answered at or before the publication and again at or after it, and not
  // down on purpose then.
  const pubAt = (p: Published) => onOrchestrator(p.machine, p.publishedAtMs);
  const broadcastOf = (pubs: Published[]) => {
    const delays: number[] = [];
    const negative: number[] = [];
    let expected = 0;
    let missing = 0;
    let offline = 0;
    let unobserved = 0;
    for (const p of pubs) {
      const published = pubAt(p);
      for (const [k, from] of okFrom) {
        if (k === nodeKey(p.machine, p.node)) continue;
        if (!(from <= published && okTo.get(k)! >= published)) continue;
        if (offlineAt(k, published)) {
          offline++;
          continue;
        }
        const at = arrival.get(`${k}|${p.geneId}|${p.peerId}`);
        if (at === undefined && unobservedAt(k, published)) {
          offline++;
          unobserved++;
          continue;
        }
        expected++;
        if (at === undefined) missing++;
        else if (at < published) negative.push(at - published);
        else delays.push(at - published);
      }
    }
    const p90 = percentile(delays, 90);
    return {
      expected,
      missing,
      offline,
      unobserved,
      delays,
      negative,
      p90,
      max: delays.length ? maxOf(delays) : null,
      pass: p90 === null ? null : p90 < BUDGETS.broadcastP90Ms && missing === 0,
    };
  };
  const all = broadcastOf(r.published);
  const { delays, negative, expected, missing } = all;
  const p90 = all.p90;

  const burstPubs = r.published.filter((p) => p.round === "burst");
  const burstTimes = burstPubs.map(pubAt);
  const burstB = burstPubs.length ? broadcastOf(burstPubs) : null;
  const burstPlan = (r.plan ?? []).find((p) => p.burst)?.burst ?? null;
  let burstPace: { startLate: number; behind: boolean } | null = null;
  if (burstPlan && burstTimes.length) {
    const gap = (burstPlan.seconds * 1000) / burstPlan.announcements;
    const startLate = minOf(burstTimes) - burstPlan.startAtMs;
    const took = maxOf(burstTimes) - minOf(burstTimes);
    const setTook = gap * (burstPlan.announcements - 1);
    burstPace = {
      startLate,
      behind: startLate > gap || took > setTook + gap || burstPubs.length < burstPlan.announcements,
    };
  }

  // Recovery after churn.
  let churnReport: Report["churn"] = null;
  if (down.size) {
    const allBack = notBack === 0;
    const windows = [...down.values()].flat();
    const firstStop = minOf(windows.map((w) => w.stop));
    const restart = allBack ? maxOf(windows.map((w) => w.to)) : null;
    let recovery: number | null = null;
    let firstAfter: number | null = null;
    let after: Published[] = [];
    if (restart !== null) {
      after = r.published
        .filter((p) => pubAt(p) >= restart && pubAt(p) <= restart + RECOVERY.horizonMs)
        .sort((x, y) => pubAt(x) - pubAt(y));
      if (after.length) firstAfter = pubAt(after[0]) - restart;
      for (let i = 0; i < after.length; i++) {
        const b = broadcastOf(after.slice(i));
        if (b.expected > 0 && b.pass) {
          recovery = pubAt(after[i]) - restart;
          break;
        }
      }
    }
    const nodesTotal = new Set([...okFrom.keys(), ...down.keys()]).size;
    churnReport = {
      nodesStopped: down.size,
      nodesTotal,
      notBack,
      downSeconds: restart === null ? null : Math.round((restart - firstStop) / 100) / 10,
      recoverySeconds: recovery === null ? null : Math.round(recovery / 100) / 10,
      firstAnnouncementAfterSeconds: firstAfter === null ? null : Math.round(firstAfter / 100) / 10,
      announcementsAfter: after.length,
      deadlineSeconds: RECOVERY.deadlineMs / 1000,
      pass: restart === null ? false : after.length === 0 ? null : recovery !== null && recovery <= RECOVERY.deadlineMs,
      plannedDownSamples: 0,
      stopsSampled,
      stops,
      unobservedMaxSeconds: Math.round(maxOf(windows.map((w) => w.stop - w.seen)) / 100) / 10,
      unobservedPairs: all.unobserved,
    };
  }

  // Memory and CPU per node, from consecutive status samples.
  const perNode = new Map<string, StatusSample[]>();
  for (const s of r.status) perNode.set(nodeKey(s.machine, s.node), [...(perNode.get(nodeKey(s.machine, s.node)) ?? []), s]);
  const MB = 1024 * 1024;
  let p2pMax: number | null = null;
  let p2pEstimated: number | null = null;
  let p2pSlope: number | null = null;
  let rssMax: number | null = null;
  let rssSlope: number | null = null;
  let rssAnonMax: number | null = null;
  let pssMax: number | null = null;
  let maxConn: number | null = null;
  const cpuPercents: number[] = [];
  let failedSamples = 0;
  let plannedDownSamples = 0;
  const nodesDown: string[] = [];
  for (const [k, samples] of perNode) {
    samples.sort((a, b) => a.t - b.t);
    const ok = samples.filter((s) => s.ok);
    for (const s of samples) {
      if (s.ok) continue;
      const t = onOrchestrator(s.machine, s.t);
      if ((down.get(k) ?? []).some((w) => t >= w.stop && t <= w.to)) plannedDownSamples++;
      else failedSamples++;
    }
    if (samples.length > 0 && !samples[samples.length - 1].ok) nodesDown.push(k);
    const mem: [number, number][] = [];
    const p2p: [number, number][] = [];
    for (const s of ok) {
      const hour = s.t / 3_600_000;
      if (typeof s.rssKb === "number") {
        const mb = s.rssKb / 1024;
        rssMax = Math.max(rssMax ?? 0, mb);
        mem.push([hour, mb]);
      }
      if (typeof s.rssAnonKb === "number") rssAnonMax = Math.max(rssAnonMax ?? 0, s.rssAnonKb / 1024);
      if (typeof s.pssKb === "number") pssMax = Math.max(pssMax ?? 0, s.pssKb / 1024);
      if (s.p2pMemory && typeof s.p2pMemory.totalBytes === "number") {
        const mb = s.p2pMemory.totalBytes / MB;
        if (p2pMax === null || mb > p2pMax) {
          p2pMax = mb;
          p2pEstimated = (s.p2pMemory.messageCache?.gossipBytesEstimate ?? 0) / MB;
        }
        p2p.push([hour, mb]);
      }
      if (s.connections) maxConn = Math.max(maxConn ?? 0, s.connections.inbound + s.connections.outbound);
    }
    const sl = slope(mem);
    if (sl !== null) rssSlope = Math.max(rssSlope ?? -Infinity, sl);
    const p2pSl = slope(p2p);
    if (p2pSl !== null) p2pSlope = Math.max(p2pSlope ?? -Infinity, p2pSl);
    // ps counts CPU time in whole seconds: over one sampling interval of a
    // few seconds that is 0 or 20 %+, far coarser than the 2 % budget. So
    // take each node's CPU over its whole run, first to last answered sample.
    const timed = ok.filter((s) => cpuSeconds(s.cpuSeconds) !== null);
    if (timed.length >= 2) {
      const first = timed[0];
      const last = timed[timed.length - 1];
      const dt = (last.t - first.t) / 1000;
      const used = (cpuSeconds(last.cpuSeconds) as number) - (cpuSeconds(first.cpuSeconds) as number);
      if (dt > 0) cpuPercents.push((used / dt) * 100);
    }
  }

  // Bandwidth per node: each machine's byte counters over time, shared by
  // its nodes.
  const kbps: number[] = [];
  const hosts = new Map<string, HostSample[]>();
  for (const h of r.host) hosts.set(h.machine, [...(hosts.get(h.machine) ?? []), h]);
  for (const samples of hosts.values()) {
    samples.sort((a, b) => a.t - b.t);
    for (let i = 1; i < samples.length; i++) {
      const dt = (samples[i].t - samples[i - 1].t) / 1000;
      const bytes = samples[i].rxBytes + samples[i].txBytes - samples[i - 1].rxBytes - samples[i - 1].txBytes;
      if (dt > 0 && samples[i].nodes > 0 && bytes >= 0) kbps.push(bytes / 1024 / dt / samples[i].nodes);
    }
  }

  const backwardReadings =
    r.published.filter((p) => typeof p.answeredAtMs === "number" && p.answeredAtMs < p.publishedAtMs).length +
    r.search.filter((s) => s.latencyMs < 0).length +
    r.clocks.filter((c) => typeof c.localBeforeMs === "number" && typeof c.localAfterMs === "number" && c.localAfterMs < c.localBeforeMs)
      .length;

  const publisher = new Map(r.published.map((p) => [p.geneId, `${p.machine}\t${p.node}`]));
  const isSameNode = (s: Search) => publisher.get(s.geneId) === `${s.machine}\t${s.node}`;
  const sameNode = r.search.filter(isSameNode);
  const searches = r.search.filter((s) => !isSameNode(s));
  const found = searches.filter((s) => s.found);
  const searchP50 = median(found.map((s) => s.latencyMs).filter((ms) => ms >= 0));
  const cpuMedian = median(cpuPercents);
  const bwMedian = median(kbps);
  const round = (v: number | null, d = 2) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

  return {
    note,
    nodes: okFrom.size,
    machines: new Set(r.received.map((s) => s.machine)).size,
    announcements: r.published.length,
    broadcast: {
      pairsExpected: expected,
      pairsReceived: delays.length + negative.length,
      missing,
      missingRatio: expected === 0 ? null : round(missing / expected, 4),
      p90Ms: p90,
      maxMs: delays.length ? maxOf(delays) : null,
      budgetP90Ms: BUDGETS.broadcastP90Ms,
      pass: p90 === null ? null : p90 < BUDGETS.broadcastP90Ms && missing === 0,
      bufferFullSamples,
      offlinePairs: all.offline,
    },
    burst: burstB && {
      announcements: burstPubs.length,
      seconds: Math.round((maxOf(burstTimes) - minOf(burstTimes)) / 100) / 10,
      setAnnouncements: burstPlan?.announcements ?? null,
      setSeconds: burstPlan?.seconds ?? null,
      startLateSeconds: burstPace === null ? null : Math.round(burstPace.startLate / 100) / 10,
      behind: burstPace?.behind ?? null,
      pairsExpected: burstB.expected,
      missing: burstB.missing,
      missingRatio: burstB.expected === 0 ? null : round(burstB.missing / burstB.expected, 4),
      p90Ms: burstB.p90,
      maxMs: burstB.max,
      pass: burstB.pass,
    },
    churn: churnReport && { ...churnReport, plannedDownSamples },
    memory: {
      p2pMaxMB: round(p2pMax),
      p2pEstimatedMB: round(p2pEstimated),
      p2pMaxSlopeMBPerHour: round(p2pSlope),
      budgetMB: BUDGETS.memoryMB,
      pass: p2pMax === null ? null : p2pMax < BUDGETS.memoryMB,
      process: {
        rssMaxMB: round(rssMax),
        rssMaxSlopeMBPerHour: round(rssSlope),
        rssAnonMaxMB: round(rssAnonMax),
        pssMaxMB: round(pssMax),
      },
    },
    cpu: {
      medianPercent: round(cpuMedian),
      maxPercent: round(cpuPercents.length ? maxOf(cpuPercents) : null),
      budgetPercent: BUDGETS.idleCpuPercent,
      pass: cpuMedian === null ? null : cpuMedian < BUDGETS.idleCpuPercent,
    },
    bandwidth: {
      medianKBps: round(bwMedian),
      maxKBps: round(kbps.length ? maxOf(kbps) : null),
      budgetKBps: BUDGETS.bandwidthKBps,
      pass: bwMedian === null ? null : bwMedian < BUDGETS.bandwidthKBps,
    },
    connections: { max: maxConn, budget: BUDGETS.connections, pass: maxConn === null ? null : maxConn <= BUDGETS.connections },
    search: {
      count: searches.length,
      found: found.length,
      successRate: searches.length ? round(found.length / searches.length, 4) : null,
      p50Ms: searchP50,
      budgetP50Ms: BUDGETS.searchP50Ms,
      pass: searchP50 === null ? null : searchP50 < BUDGETS.searchP50Ms,
      sameNode: { count: sameNode.length, found: sameNode.filter((s) => s.found).length },
    },
    crashes: { nodesDown: nodesDown.sort(), failedSamples },
    clocks: offsets,
    clockCheck: {
      arrivalsBeforePublication: negative.length,
      mostNegativeMs: negative.length ? minOf(negative) : null,
      backwardReadings,
      trusted: negative.length === 0 && backwardReadings === 0,
    },
  };
}

/** Each non-empty line of a file, read 1 MB at a time: a whole 24-hour file may not fit in one string. */
function* lines(path: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) {
      const parts = (rest + decoder.write(buf.subarray(0, n))).split("\n");
      rest = parts.pop() ?? "";
      for (const l of parts) if (l.trim() !== "") yield l;
    }
    rest += decoder.end();
    if (rest.trim() !== "") yield rest;
  } finally {
    closeSync(fd);
  }
}

/** A JSONL file's records, each cut down by keep to the fields used here. */
function readJsonl<T>(path: string, keep: (v: any) => T = (v) => v as T): T[] {
  if (!existsSync(path)) return [];
  const out: T[] = [];
  for (const l of lines(path)) out.push(keep(JSON.parse(l)));
  return out;
}

const keepReceived = (v: any): ReceivedSample => ({
  machine: v.machine,
  node: v.node,
  peerId: v.peerId,
  t: v.t,
  ok: v.ok,
  ...(typeof v.bufferCount === "number" ? { bufferCount: v.bufferCount } : {}),
  ...(typeof v.seenBefore === "number" ? { seenBefore: v.seenBefore } : {}),
  ...(Array.isArray(v.announcements)
    ? { announcements: v.announcements.map((a: any) => ({ geneId: a.geneId, publisher: a.publisher, receivedAtMs: a.receivedAtMs })) }
    : {}),
});
const keepStatus = (v: any): StatusSample => ({
  machine: v.machine,
  node: v.node,
  t: v.t,
  ok: v.ok,
  rssKb: v.rssKb,
  rssAnonKb: v.rssAnonKb,
  pssKb: v.pssKb,
  p2pMemory:
    v.p2pMemory && typeof v.p2pMemory.totalBytes === "number"
      ? { totalBytes: v.p2pMemory.totalBytes, messageCache: { gossipBytesEstimate: v.p2pMemory.messageCache?.gossipBytesEstimate ?? 0 } }
      : null,
  cpuSeconds: v.cpuSeconds,
  connections: v.connections ? { inbound: v.connections.inbound, outbound: v.connections.outbound } : null,
});

/** Every machine directory's records, plus clocks.jsonl at the top. */
export function readResults(dir: string): Records {
  const r: Records = { received: [], status: [], host: [], published: [], search: [], clocks: [], churn: [], plan: [] };
  // push(...big) overflows the stack past about 100 000 items: concat.
  const add = <T,>(to: T[], from: T[]) => {
    for (const x of from) to.push(x);
  };
  for (const entry of readdirSync(dir)) {
    const sub = join(dir, entry);
    if (!statSync(sub).isDirectory()) continue;
    add(r.received, readJsonl(join(sub, "received.jsonl"), keepReceived));
    add(r.status, readJsonl(join(sub, "status.jsonl"), keepStatus));
    add(r.host, readJsonl<HostSample>(join(sub, "host.jsonl")));
    add(r.published, readJsonl<Published>(join(sub, "published.jsonl")));
    add(r.search, readJsonl<Search>(join(sub, "search.jsonl")));
    add(r.churn!, readJsonl<Churn>(join(sub, "churn.jsonl")));
  }
  add(r.clocks, readJsonl<Clock>(join(dir, "clocks.jsonl")));
  add(r.plan!, readJsonl<Plan>(join(dir, "plan.jsonl")));
  return r;
}

/** The burst row's label: what was published, and against what was set. */
function burstPaceText(b: NonNullable<Report["burst"]>): string {
  const sent = `${b.announcements} announcements in ${b.seconds} s`;
  if (b.setSeconds === null || b.setAnnouncements === null) return sent;
  const set = `set ${b.setAnnouncements} in ${b.setSeconds} s`;
  if (!b.behind) return `${sent} (${set})`;
  return `${sent} (${set}; **fell behind**, started ${b.startLateSeconds} s late)`;
}

const verdict = (pass: boolean | null) => (pass === null ? "no data" : pass ? "within" : "OVER");

export function markdown(rep: Report): string {
  const b = rep.broadcast;
  const c = rep.clockCheck;
  const clockNote = c.trusted ? "" : ", clock not trusted";
  const m = rep.memory;
  const unavailable = (v: number | null) => (v === null ? "unavailable" : String(v));
  const lines = [
    "# Rotifer P2P load test report",
    "",
    ...(rep.note ? [`> ${rep.note}`, ""] : []),
    `${rep.nodes} nodes on ${rep.machines} machine(s), ${rep.announcements} announcement(s).`,
    "",
    "| Measure | Value | RFC §9.1 budget | |",
    "|---|---|---|---|",
    `| Broadcast, arrival − publication, P90 | ${b.p90Ms ?? "–"} ms (max ${b.maxMs ?? "–"} ms) | < ${b.budgetP90Ms} ms, none missing | ${verdict(b.pass)}${clockNote} |`,
    `| Broadcast, missing | ${b.missing} of ${b.pairsExpected} (${b.missingRatio ?? "–"}) | 0 | |`,
    ...(rep.burst
      ? [
          `| Burst: ${burstPaceText(rep.burst)}, P90 (missing) | ${rep.burst.p90Ms ?? "–"} ms (max ${rep.burst.maxMs ?? "–"} ms; missing ${rep.burst.missing} of ${rep.burst.pairsExpected}) | < ${b.budgetP90Ms} ms, none missing | ${verdict(rep.burst.pass)}${clockNote} |`,
        ]
      : []),
    ...(rep.churn
      ? [
          `| Churn: ${rep.churn.nodesStopped} of ${rep.churn.nodesTotal} nodes stopped for ${rep.churn.downSeconds ?? "–"} s; broadcast criterion holds again after restart | ${
            rep.churn.notBack
              ? `${rep.churn.notBack} node(s) never came back`
              : rep.churn.recoverySeconds !== null
                ? `${rep.churn.recoverySeconds} s`
                : rep.churn.announcementsAfter
                  ? `not within ${RECOVERY.horizonMs / 60_000} min`
                  : "no announcement after restart"
          } (first announcement after restart at ${rep.churn.firstAnnouncementAfterSeconds ?? "–"} s; ${rep.churn.announcementsAfter} in the next ${RECOVERY.horizonMs / 60_000} min) | ≤ ${rep.churn.deadlineSeconds} s (draft) | ${verdict(rep.churn.pass)} |`,
        ]
      : []),
    `| P2P memory per node, max (routing table + message caches + DHT store) | ${m.p2pMaxMB ?? "–"} MB (slope ${m.p2pMaxSlopeMBPerHour ?? "–"} MB/h) | < ${m.budgetMB} MB | ${verdict(m.pass)} |`,
    `| — of which estimated (GossipSub's caches) | ${m.p2pEstimatedMB ?? "–"} MB | | |`,
    `| Process memory per node, max: RSS / RssAnon / PSS | ${m.process.rssMaxMB ?? "–"} / ${unavailable(m.process.rssAnonMaxMB)} / ${unavailable(m.process.pssMaxMB)} MB (RSS slope ${m.process.rssMaxSlopeMBPerHour ?? "–"} MB/h) | not budgeted | report only |`,
    `| CPU per node, median (max) | ${rep.cpu.medianPercent ?? "–"} % (${rep.cpu.maxPercent ?? "–"} %) | < ${rep.cpu.budgetPercent} % idle | ${verdict(rep.cpu.pass)} |`,
    `| Bandwidth per node, median (max) | ${rep.bandwidth.medianKBps ?? "–"} KB/s (${rep.bandwidth.maxKBps ?? "–"} KB/s) | < ${rep.bandwidth.budgetKBps} KB/s | ${verdict(rep.bandwidth.pass)} |`,
    `| Connections per node, max | ${rep.connections.max ?? "–"} | ≤ ${rep.connections.budget} | ${verdict(rep.connections.pass)} |`,
    `| Search latency, P50 (found ${rep.search.found} of ${rep.search.count}) | ${rep.search.p50Ms ?? "–"} ms | < ${rep.search.budgetP50Ms} ms | ${verdict(rep.search.pass)} |`,
    "",
    `Searches run on the publishing node itself, left out of the search row (a node does not count itself as a provider): ${rep.search.sameNode.count} (found ${rep.search.sameNode.found}).`,
    `Nodes down at their last sample: ${rep.crashes.nodesDown.length ? rep.crashes.nodesDown.join(", ") : "none"}; failed samples: ${rep.crashes.failedSamples}${
      rep.churn?.plannedDownSamples ? ` (and ${rep.churn.plannedDownSamples} while their node was stopped on purpose)` : ""
    }.`,
    ...(rep.churn
      ? [
          `Churn: an announcement is not expected at a node that was stopped when it was published, or within ${b.budgetP90Ms / 1000} s after: ${b.offlinePairs} such pair(s) left out of the broadcast rows${
            rep.churn.unobservedPairs
              ? `, ${rep.churn.unobservedPairs} of them published earlier but not seen: they would have arrived after the node's last /received sample before its stop, and the buffer goes with the node`
              : ""
          }. Stopped nodes sampled just before their stop: ${rep.churn.stopsSampled} of ${rep.churn.stops}; longest gap from the last sample to the stop: ${rep.churn.unobservedMaxSeconds ?? "–"} s. Recovery is the time from the last stopped node answering again to the first announcement from which every later one in the next ${RECOVERY.horizonMs / 60_000} min, taken together, meets the broadcast criterion; it cannot be finer than the gap to the first announcement after the restart.`,
        ]
      : []),
    `Samples with a full /received buffer (${RECEIVED_BUFFER}) holding nothing an earlier sample showed (arrivals may have been lost between samples): ${b.bufferFullSamples}.`,
    `Clock check: ${c.arrivalsBeforePublication} arrival(s) earlier than their publication${
      c.mostNegativeMs === null ? "" : ` (most −${-c.mostNegativeMs} ms)`
    }, left out of P90 and max; ${c.backwardReadings} same-machine reading pair(s) went backwards${
      c.trusted ? "." : ". A clock is not trusted: the broadcast and search times may be off."
    }`,
    `Clock offsets against the orchestrator (ms): ${Object.keys(rep.clocks).length ? Object.entries(rep.clocks).map(([m, o]) => `${m} ${o}`).join(", ") : "none recorded"}.`,
    "",
    "Bandwidth is each machine's network bytes shared by its nodes; CPU is each node's process time over its whole run, not split into idle and busy. P2P memory is what each node reports holding for RFC §9.1's three parts: the routing table (its reserved buckets, about 1.7 MB, plus addresses), DHT store and received buffer counted, GossipSub's caches estimated from recent traffic. It is narrower than the memory breakdown's \"P2P part\" (5–9 MB): connection buffers, the tokio runtime, allocator free space and the V8 heap are not in it, only in process memory. Process memory is the whole daemon (Node.js, the native node, their libraries); RssAnon and PSS come from Linux /proc and are unavailable elsewhere.",
    "",
  ];
  return lines.join("\n");
}

function main(argv: string[]): void {
  const usage =
    "usage: node deploy/loadtest/analyze.mts --results DIR --out DIR [--note TEXT]\n" +
    "  example: node deploy/loadtest/analyze.mts --results /tmp/lt/results --out /tmp/lt/report";
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      console.log(usage);
      return;
    }
    if (!["--results", "--out", "--note"].includes(a)) throw new Error(`unknown flag ${a}\n${usage}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value\n${usage}`);
    flags[a.slice(2)] = v;
    i++;
  }
  for (const f of ["results", "out"]) if (!flags[f]) throw new Error(`missing --${f}\n${usage}`);
  if (!existsSync(flags.results)) throw new Error(`no results directory ${flags.results}`);
  const rep = analyze(readResults(flags.results), flags.note ?? null);
  mkdirSync(flags.out, { recursive: true });
  writeFileSync(join(flags.out, "report.json"), JSON.stringify(rep, null, 2) + "\n");
  writeFileSync(join(flags.out, "report.md"), markdown(rep));
  console.log(markdown(rep));
}

// Node runs the real file, so a path through a symlink (macOS /tmp is one)
// spells argv[1] differently from import.meta.url: compare real paths.
const realOrNull = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
const invoked = process.argv[1] ? realOrNull(process.argv[1]) : null;
if (invoked !== null && invoked === realOrNull(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`analyze.mts: ${(err as Error).message}`);
    process.exit(1);
  }
}
