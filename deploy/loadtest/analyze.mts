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
 */
import { mkdirSync, readFileSync, readdirSync, existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

export interface ReceivedSample {
  machine: string;
  node: number;
  peerId: string;
  t: number;
  ok: boolean;
  announcements?: { geneId: string; publisher: string; receivedAtMs?: number }[];
}
export interface StatusSample {
  machine: string;
  node: number;
  t: number;
  ok: boolean;
  rssKb?: number | null;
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
}

/** Nearest-rank percentile, p in (0, 100]; null for no values. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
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
  };
  memory: { maxMB: number | null; maxSlopeMBPerHour: number | null; budgetMB: number; pass: boolean | null };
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

  // Who was there, and when it answered.
  const okTimes = new Map<string, number[]>();
  const peerOf = new Map<string, string>();
  for (const s of r.received) {
    const k = nodeKey(s.machine, s.node);
    peerOf.set(k, s.peerId);
    if (s.ok) okTimes.set(k, [...(okTimes.get(k) ?? []), onOrchestrator(s.machine, s.t)]);
  }

  // Earliest arrival per (receiver, gene, publisher).
  const arrival = new Map<string, number>();
  let bufferFullSamples = 0;
  for (const s of r.received) {
    if (!s.ok || !s.announcements) continue;
    if (s.announcements.length >= RECEIVED_BUFFER) bufferFullSamples++;
    for (const a of s.announcements) {
      if (typeof a.receivedAtMs !== "number") continue;
      const k = `${nodeKey(s.machine, s.node)}|${a.geneId}|${a.publisher}`;
      const t = onOrchestrator(s.machine, a.receivedAtMs);
      if (!arrival.has(k) || t < arrival.get(k)!) arrival.set(k, t);
    }
  }

  // Each announcement against every other node that was up at the time:
  // answered at or before the publication and again at or after it.
  const delays: number[] = [];
  const negative: number[] = [];
  let expected = 0;
  let missing = 0;
  for (const p of r.published) {
    const published = onOrchestrator(p.machine, p.publishedAtMs);
    for (const [k, times] of okTimes) {
      if (k === nodeKey(p.machine, p.node)) continue;
      if (!(times.some((t) => t <= published) && times.some((t) => t >= published))) continue;
      expected++;
      const at = arrival.get(`${k}|${p.geneId}|${p.peerId}`);
      if (at === undefined) missing++;
      else if (at < published) negative.push(at - published);
      else delays.push(at - published);
    }
  }
  const p90 = percentile(delays, 90);

  // Memory and CPU per node, from consecutive status samples.
  const perNode = new Map<string, StatusSample[]>();
  for (const s of r.status) perNode.set(nodeKey(s.machine, s.node), [...(perNode.get(nodeKey(s.machine, s.node)) ?? []), s]);
  let maxMB: number | null = null;
  let maxSlope: number | null = null;
  let maxConn: number | null = null;
  const cpuPercents: number[] = [];
  let failedSamples = 0;
  const nodesDown: string[] = [];
  for (const [k, samples] of perNode) {
    samples.sort((a, b) => a.t - b.t);
    const ok = samples.filter((s) => s.ok);
    failedSamples += samples.length - ok.length;
    if (samples.length > 0 && !samples[samples.length - 1].ok) nodesDown.push(k);
    const mem: [number, number][] = [];
    for (const s of ok) {
      if (typeof s.rssKb === "number") {
        const mb = s.rssKb / 1024;
        maxMB = Math.max(maxMB ?? 0, mb);
        mem.push([s.t / 3_600_000, mb]);
      }
      if (s.connections) maxConn = Math.max(maxConn ?? 0, s.connections.inbound + s.connections.outbound);
    }
    const sl = slope(mem);
    if (sl !== null) maxSlope = Math.max(maxSlope ?? -Infinity, sl);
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
    nodes: okTimes.size,
    machines: new Set(r.received.map((s) => s.machine)).size,
    announcements: r.published.length,
    broadcast: {
      pairsExpected: expected,
      pairsReceived: delays.length + negative.length,
      missing,
      missingRatio: expected === 0 ? null : round(missing / expected, 4),
      p90Ms: p90,
      maxMs: delays.length ? Math.max(...delays) : null,
      budgetP90Ms: BUDGETS.broadcastP90Ms,
      pass: p90 === null ? null : p90 < BUDGETS.broadcastP90Ms && missing === 0,
      bufferFullSamples,
    },
    memory: {
      maxMB: round(maxMB),
      maxSlopeMBPerHour: round(maxSlope),
      budgetMB: BUDGETS.memoryMB,
      pass: maxMB === null ? null : maxMB < BUDGETS.memoryMB,
    },
    cpu: {
      medianPercent: round(cpuMedian),
      maxPercent: round(cpuPercents.length ? Math.max(...cpuPercents) : null),
      budgetPercent: BUDGETS.idleCpuPercent,
      pass: cpuMedian === null ? null : cpuMedian < BUDGETS.idleCpuPercent,
    },
    bandwidth: {
      medianKBps: round(bwMedian),
      maxKBps: round(kbps.length ? Math.max(...kbps) : null),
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
      mostNegativeMs: negative.length ? Math.min(...negative) : null,
      backwardReadings,
      trusted: negative.length === 0 && backwardReadings === 0,
    },
  };
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as T);
}

/** Every machine directory's records, plus clocks.jsonl at the top. */
export function readResults(dir: string): Records {
  const r: Records = { received: [], status: [], host: [], published: [], search: [], clocks: [] };
  for (const entry of readdirSync(dir)) {
    const sub = join(dir, entry);
    if (!statSync(sub).isDirectory()) continue;
    r.received.push(...readJsonl<ReceivedSample>(join(sub, "received.jsonl")));
    r.status.push(...readJsonl<StatusSample>(join(sub, "status.jsonl")));
    r.host.push(...readJsonl<HostSample>(join(sub, "host.jsonl")));
    r.published.push(...readJsonl<Published>(join(sub, "published.jsonl")));
    r.search.push(...readJsonl<Search>(join(sub, "search.jsonl")));
  }
  r.clocks.push(...readJsonl<Clock>(join(dir, "clocks.jsonl")));
  return r;
}

const verdict = (pass: boolean | null) => (pass === null ? "no data" : pass ? "within" : "OVER");

export function markdown(rep: Report): string {
  const b = rep.broadcast;
  const c = rep.clockCheck;
  const clockNote = c.trusted ? "" : ", clock not trusted";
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
    `| Memory per node, max | ${rep.memory.maxMB ?? "–"} MB (slope ${rep.memory.maxSlopeMBPerHour ?? "–"} MB/h) | < ${rep.memory.budgetMB} MB | ${verdict(rep.memory.pass)} |`,
    `| CPU per node, median (max) | ${rep.cpu.medianPercent ?? "–"} % (${rep.cpu.maxPercent ?? "–"} %) | < ${rep.cpu.budgetPercent} % idle | ${verdict(rep.cpu.pass)} |`,
    `| Bandwidth per node, median (max) | ${rep.bandwidth.medianKBps ?? "–"} KB/s (${rep.bandwidth.maxKBps ?? "–"} KB/s) | < ${rep.bandwidth.budgetKBps} KB/s | ${verdict(rep.bandwidth.pass)} |`,
    `| Connections per node, max | ${rep.connections.max ?? "–"} | ≤ ${rep.connections.budget} | ${verdict(rep.connections.pass)} |`,
    `| Search latency, P50 (found ${rep.search.found} of ${rep.search.count}) | ${rep.search.p50Ms ?? "–"} ms | < ${rep.search.budgetP50Ms} ms | ${verdict(rep.search.pass)} |`,
    "",
    `Searches run on the publishing node itself, left out of the search row (a node does not count itself as a provider): ${rep.search.sameNode.count} (found ${rep.search.sameNode.found}).`,
    `Nodes down at their last sample: ${rep.crashes.nodesDown.length ? rep.crashes.nodesDown.join(", ") : "none"}; failed samples: ${rep.crashes.failedSamples}.`,
    `Samples with a full /received buffer (${RECEIVED_BUFFER}; arrivals may have been lost between samples): ${b.bufferFullSamples}.`,
    `Clock check: ${c.arrivalsBeforePublication} arrival(s) earlier than their publication${
      c.mostNegativeMs === null ? "" : ` (most −${-c.mostNegativeMs} ms)`
    }, left out of P90 and max; ${c.backwardReadings} same-machine reading pair(s) went backwards${
      c.trusted ? "." : ". A clock is not trusted: the broadcast and search times may be off."
    }`,
    `Clock offsets against the orchestrator (ms): ${Object.keys(rep.clocks).length ? Object.entries(rep.clocks).map(([m, o]) => `${m} ${o}`).join(", ") : "none recorded"}.`,
    "",
    "Bandwidth is each machine's network bytes shared by its nodes; CPU is each node's process time over its whole run, not split into idle and busy; memory is the RSS of each node's daemon process (Node.js and the native node together).",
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
