/**
 * deploy/loadtest/loadtest.sh and node-host.sh (T-252), run for real with the
 * local provider (directories, no cloud, no nodes): a missing flag stops them
 * and names it, a cloud provider refuses to start without a private token
 * file, and up → count → down leaves nothing billed.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const DIR = join(__dirname, "..", "..", "deploy", "loadtest");
const ROOT = mkdtempSync(join(tmpdir(), "lt-scripts-"));

function sh(script: string, args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync("bash", [join(DIR, script), ...args], {
    env: { ...process.env, LOADTEST_TOKEN_FILE: "", ...env },
    encoding: "utf-8",
    timeout: 30_000,
  });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const cloudUp = (runDir: string, maxMachines: string[] = ["--max-machines", "3"]) => [
  "up", "--run-dir", runDir, "--provider", "hetzner", "--run-id", "t1", "--bootstrap-machines", "2", "--workers", "1",
  "--ttl-minutes", "30", "--regions", "fsn1", "--type", "cx23", "--image", "ubuntu-24.04", "--ssh-key-ref", "k",
  "--ssh-key-file", join(ROOT, "key"), "--operator-ip", "203.0.113.7", "--port-from", "19000", "--port-to", "19100",
  "--bootstrap-port", "19000", ...maxMachines,
];

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("loadtest scripts", () => {
  it("print a --help with an example", () => {
    for (const script of ["loadtest.sh", "node-host.sh"]) {
      const r = sh(script, ["--help"]);
      expect(r.code, script).toBe(0);
      expect(r.out).toContain("Example");
    }
  });

  it("show in loadtest.sh --help the commands the dry-run workflow runs, so CI runs the example", () => {
    // Join `\` continuations, then drop the flags whose values differ by
    // place (directory, run ID, CLI path); everything else must be the same.
    const join1 = (s: string) => s.replace(/\\\n\s*/g, " ");
    const strip = (l: string) =>
      l.replace(/--(run-dir|run-id|cli) ("[^"]*"|\S+)/g, "").replace(/\s+/g, " ").trim();
    const help = join1(sh("loadtest.sh", ["--help"]).out);
    const example = help.slice(help.indexOf("Example"));
    const commands = example
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("deploy/loadtest/loadtest.sh "))
      .map(strip);
    expect(commands.map((c) => c.split(" ")[1])).toEqual(["up", "install", "start", "run", "down"]);
    const workflow = join1(readFileSync(join(DIR, "..", "..", ".github", "workflows", "loadtest-dryrun.yml"), "utf-8"))
      .split("\n")
      .map((l) => strip(l.trim().replace(/^run: /, "")));
    for (const c of commands) expect(workflow, c).toContain(c);
  });

  it("stop at a missing flag and name it", () => {
    const run = join(ROOT, "missing");
    expect(sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local"])).toMatchObject({ code: 1 });
    expect(sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local"]).err).toContain("missing --run-id");
    expect(sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "hetzner", "--run-id", "x", "--bootstrap-machines", "1",
      "--workers", "1", "--ttl-minutes", "30"]).err).toContain("missing --regions");
    expect(existsSync(join(run, "machines.tsv")), "nothing is created").toBe(false);
    expect(sh("node-host.sh", ["start", "--root", run]).err).toContain("missing --cli");
    const host = sh("node-host.sh", ["start", "--cli", "/bin/sh", "--root", run, "--machine", "m", "--count", "2",
      "--host", "127.0.0.1", "--first-port", "19000", "--batch-size", "1", "--batch-pause", "0"]);
    expect(host.code).toBe(1);
    expect(host.err).toContain("missing --bootstrap");
  });

  it("refuse more than 10 nodes on one machine", () => {
    const r = sh("node-host.sh", ["start", "--cli", "/bin/sh", "--root", join(ROOT, "eleven"), "--machine", "m", "--count", "11",
      "--host", "127.0.0.1", "--first-port", "19000", "--batch-size", "1", "--batch-pause", "0", "--no-bootstrap"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--count must be between 1 and 10");
  });

  it("refuse a cloud run without a token file, or with one others can read, before creating anything", () => {
    writeFileSync(join(ROOT, "key"), "not a key\n");
    const none = sh("loadtest.sh", cloudUp(join(ROOT, "c1")));
    expect(none.code).toBe(1);
    expect(none.err).toContain("set LOADTEST_TOKEN_FILE");
    const token = join(ROOT, "token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o644);
    const open = sh("loadtest.sh", cloudUp(join(ROOT, "c2")), { LOADTEST_TOKEN_FILE: token });
    expect(open.code).toBe(1);
    expect(open.err).toContain("make it 600");
    expect(open.err + open.out).not.toContain("dummy-not-a-token");
    expect(existsSync(join(ROOT, "c2", "machines.tsv"))).toBe(false);
  });

  it("refuse a Hetzner run without --max-machines, or over it, before renting any (account vCPU limit)", () => {
    writeFileSync(join(ROOT, "key"), "not a key\n");
    const token = join(ROOT, "hetzner-token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    // A dead local port: had a check failed, no request could leave.
    const env = { LOADTEST_TOKEN_FILE: token, HETZNER_API: "http://127.0.0.1:9" };
    const none = sh("loadtest.sh", cloudUp(join(ROOT, "h-none"), []), env);
    expect(none.code).toBe(1);
    expect(none.err).toContain("missing --max-machines");
    expect(existsSync(join(ROOT, "h-none", "machines.tsv"))).toBe(false);
    // 2 bootstrap + 1 worker = 3 machines; the account has room for 2.
    const over = sh("loadtest.sh", cloudUp(join(ROOT, "h-over"), ["--max-machines", "2"]), env);
    expect(over.code).toBe(1);
    expect(over.err).toContain("hetzner takes at most 2 machines per run");
    expect(over.err).toContain("Limits page");
    expect(over.err).not.toContain("curl");
    expect(existsSync(join(ROOT, "h-over", "machines.tsv")), "nothing rented").toBe(false);
  });

  it("refuse a Vultr run over 49 machines before renting any (50 firewall rules a group)", () => {
    writeFileSync(join(ROOT, "key"), "not a key\n");
    const token = join(ROOT, "vultr-token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    const run = join(ROOT, "vultr-big");
    const r = sh(
      "loadtest.sh",
      ["up", "--run-dir", run, "--provider", "vultr", "--run-id", "big", "--bootstrap-machines", "1", "--workers", "50",
        "--ttl-minutes", "30", "--regions", "fra", "--type", "vc2-1c-1gb", "--image", "2284", "--ssh-key-ref", "k",
        "--ssh-key-file", join(ROOT, "key"), "--operator-ip", "203.0.113.7", "--port-from", "19000", "--port-to", "19100",
        "--bootstrap-port", "19000"],
      // A dead local port: had the check failed, no request could leave.
      { LOADTEST_TOKEN_FILE: token, VULTR_API: "http://127.0.0.1:9" },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("vultr takes at most 49 machines per run");
    expect(r.err).toContain("--provider hetzner");
    expect(existsSync(join(run, "machines.tsv")), "nothing rented").toBe(false);
  });

  it("read the wall clock without date, whose %3N reads ahead on uutils coreutils", () => {
    // uutils' date (0.10.0 on the CI runners) drops the leading zeros of
    // %N before cutting it to 3 digits: .022 s comes out as .224. A date on
    // PATH that answers a wrong 13-digit time stands in for it; every time
    // the scripts record must still fall between two reads of this clock.
    const fake = join(ROOT, "fake-date");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, "date"), "#!/bin/sh\necho 1000000000224\n");
    chmodSync(join(fake, "date"), 0o755);
    const env = { ...process.env, PATH: `${fake}:${process.env.PATH}` };
    const reads: Record<string, () => string> = {
      "node-host.sh clock": () => spawnSync("bash", [join(DIR, "node-host.sh"), "clock"], { env, encoding: "utf-8" }).stdout,
      // loadtest.sh has no command that prints the time: run its now_ms.
      "loadtest.sh now_ms": () =>
        spawnSync("bash", ["-c", `eval "$(sed -n '/^now_ms() {/,/^}/p' "$0")"; now_ms`, join(DIR, "loadtest.sh")], {
          env,
          encoding: "utf-8",
        }).stdout,
    };
    for (const [name, read] of Object.entries(reads)) {
      const before = Date.now();
      const out = read().trim();
      const after = Date.now();
      expect(out, name).toMatch(/^\d{13}$/);
      expect(Number(out), name).toBeGreaterThanOrEqual(before - 1);
      expect(Number(out), name).toBeLessThanOrEqual(after + 1);
    }
  });

  it("up, count and down with the local provider leave 0 machines billed", () => {
    const run = join(ROOT, "local");
    const up = sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local", "--run-id", "dry", "--bootstrap-machines", "1",
      "--workers", "2", "--ttl-minutes", "10"]);
    expect(up.code, up.err).toBe(0);
    expect(sh("loadtest.sh", ["count", "--run-dir", run]).out.trim()).toBe("3");
    const again = sh("loadtest.sh", ["up", "--run-dir", run, "--provider", "local", "--run-id", "dry", "--bootstrap-machines", "1",
      "--workers", "2", "--ttl-minutes", "10"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("one run per directory");
    expect(existsSync(join(run, "watchdog.pid"))).toBe(true);
    const down = sh("loadtest.sh", ["down", "--run-dir", run]);
    expect(down.code, down.err).toBe(0);
    expect(down.out).toContain("machines still billed for run dry: 0");
    expect(sh("loadtest.sh", ["count", "--run-dir", run]).out.trim()).toBe("0");
    expect(existsSync(join(run, "watchdog.pid")), "down stops the watchdog").toBe(false);
  });
});

/**
 * T-252 b3-1f: fetch packs each machine's results (zstd, or gzip) and unpacks
 * them here. What analyze.mts makes of them must not change: a fixed small
 * sample on two local "machines", fetched three ways, gives the same files and
 * the same report, byte for byte.
 */
describe("fetch: packed results analyze the same as unpacked ones (T-252 b3-1f)", () => {
  const G1 = `v2:${"1".repeat(64)}`;
  const G2 = `v2:${"2".repeat(64)}`;
  const j = (xs: object[]) => xs.map((x) => JSON.stringify(x) + "\n").join("");
  /** Each sample repeats its node's whole list, as the real received.jsonl does. */
  function sample(m: string, peer: string, skew: number): Record<string, string> {
    const got = [{ geneId: G1, publisher: "PA", receivedAtMs: 10_300 + skew }];
    return {
      "received.jsonl": j([1, 2, 3, 4, 5, 6].map((k) => ({
        machine: m, node: 1, peerId: peer, t: k * 5_000 + skew, ok: true, announcements: k < 3 ? [] : k < 5 ? got : [...got, { geneId: G2, publisher: "PB", receivedAtMs: 21_000 + skew }],
      }))),
      "status.jsonl": j([0, 3_600_000].map((t, i) => ({
        machine: m, node: 1, t, ok: true, rssKb: 20_480 + i * 1024, cpuSeconds: i * 30, connections: { inbound: 3, outbound: 4 },
        p2pMemory: { totalBytes: 2_097_152 + i * 1024, messageCache: { gossipBytesEstimate: 1024 } },
      }))),
      "host.jsonl": j([{ machine: m, t: 0, rxBytes: 0, txBytes: 0, nodes: 1 }, { machine: m, t: 10_000, rxBytes: 51_200, txBytes: 40_960, nodes: 1 }]),
      "published.jsonl": m.endsWith("w1")
        ? j([{ machine: m, node: 1, peerId: peer, gene: "g1", geneId: G1, publishedAtMs: 10_000 }])
        : j([{ machine: m, node: 1, peerId: peer, gene: "g2", geneId: G2, publishedAtMs: 20_000 }]),
      "search.jsonl": j([{ machine: m, node: 1, geneId: m.endsWith("w1") ? G2 : G1, latencyMs: 700, found: true }]),
    };
  }
  /** Every file under DIR but diag/ (its firewall.txt carries the time it was written), with its bytes. */
  function tree(dir: string, base = dir): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "diag") Object.assign(out, tree(p, base));
      } else out[p.slice(base.length + 1)] = readFileSync(p).toString("base64");
    }
    return out;
  }

  it("zstd, gzip and unpacked fetches give the same files and the same analyze report, byte for byte", () => {
    const run = join(ROOT, "pack-local");
    rmSync(run, { recursive: true, force: true });
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "run.env"), "PROVIDER=local\nRUN_ID=pk\n");
    writeFileSync(
      join(run, "machines.tsv"),
      "name\tid\tip\trole\tregion\npk-b1\tlocal-pk-b1\t127.0.0.1\tbootstrap\tlocal\n" +
        "pk-w1\tlocal-pk-w1\t127.0.0.1\tworker\tlocal\npk-w2\tlocal-pk-w2\t127.0.0.1\tworker\tlocal\n",
    );
    mkdirSync(join(run, "machines", "pk-b1"), { recursive: true });
    for (const [m, peer, skew] of [["pk-w1", "PA", 0], ["pk-w2", "PB", 1_000]] as const) {
      const out = join(run, "machines", m, "lt-out");
      mkdirSync(out, { recursive: true });
      for (const [f, body] of Object.entries(sample(m, peer, skew))) writeFileSync(join(out, f), body);
    }
    writeFileSync(join(run, "clocks.jsonl"), j([{ machine: "pk-w1", offsetMs: 0 }, { machine: "pk-w2", offsetMs: 1_000 }]));
    const hasZstd = spawnSync("bash", ["-c", "command -v zstd"]).status === 0;
    const ways: Array<[string, Record<string, string>, string]> = [
      ["unpacked", { LOADTEST_FETCH_PACK: "0" }, "unpacked: "],
      ["gzip", { LOADTEST_FETCH_KIND: "gz" }, "packed (gz)"],
      ...(hasZstd ? [["zstd", {}, "packed (zst)"] as [string, Record<string, string>, string]] : []),
    ];
    const trees: Record<string, Record<string, string>> = {};
    const reports: Record<string, string> = {};
    for (const [way, env, says] of ways) {
      rmSync(join(run, "results"), { recursive: true, force: true });
      const r = sh("loadtest.sh", ["fetch", "--run-dir", run], env);
      expect(r.code, `${way}: ${r.err}`).toBe(0);
      expect(r.err, way).toMatch(new RegExp(`fetched pk-w1 in [0-9.]+ s(: [0-9.]+ MB )?[,:]? ?${says.replace(/[()]/g, "\\$&")}`));
      expect(r.err, way).toContain("fetch: 3 of 3 machine(s) fetched");
      const copy = join(ROOT, `pack-local-${way}`);
      rmSync(copy, { recursive: true, force: true });
      cpSync(join(run, "results"), copy, { recursive: true });
      trees[way] = tree(copy);
      const a = spawnSync("node", [join(DIR, "analyze.mts"), "--results", copy, "--out", join(copy, "report")], { encoding: "utf-8" });
      expect(a.status, `${way}: ${a.stderr}`).toBe(0);
      reports[way] = readFileSync(join(copy, "report", "report.json"), "utf-8") + readFileSync(join(copy, "report", "report.md"), "utf-8");
      delete trees[way]["report/report.json"];
      delete trees[way]["report/report.md"];
    }
    // The sample is what analyze reads: both workers' five files and the clocks.
    expect(Object.keys(trees.unpacked).filter((f) => f.endsWith(".jsonl")).length).toBe(11);
    expect(reports.unpacked).toContain("Broadcast");
    for (const [way] of ways.slice(1)) {
      expect(trees[way], `${way}: the same files as unpacked`).toEqual(trees.unpacked);
      expect(reports[way], `${way}: the same report as unpacked`).toBe(reports.unpacked);
    }
  }, 60_000);
});

/**
 * `down` and `count` are what tells you nothing is billed any more. When the
 * cloud API cannot answer, the count is unknown: they must fail, name the
 * provider and the step, and never print 0. A fake API on loopback plays each
 * failure; "ok" is the control (an empty run really is 0).
 */
/**
 * Cloud runs past `up`, with ssh and scp replaced by fakes on PATH: each call
 * is logged (arguments, and the script on stdin), the first FAKE_SSH_FAIL
 * calls fail the way a machine whose sshd is not up yet does, and a script
 * asking for rotifer-node-status gets a bootstrap address on FAKE_BOOT_PORT.
 * No machine, no API call.
 */
// `nft list ruleset` on a bootstrap machine: deploy/p2p-server's table as
// b3-0g-b1 listed it (results/b3-0g-b1/diag/bootstrap.txt), sets left out.
const ROTIFER_TABLE = `table inet rotifer {
	chain input {
		type filter hook input priority filter; policy drop;
		iif "lo" accept
		ct state invalid drop
		ct state established,related accept
		ip protocol icmp accept
		meta l4proto ipv6-icmp accept
		tcp dport 22 accept
		ip saddr 209.250.255.177 tcp dport 19000 counter packets 575 bytes 34500 accept comment "rotifer-loadtest-workers"
		tcp dport 19000 ct state new add @p2p_conn { ip saddr ct count over 20 } update @p2p_dropped { ip saddr } counter name "p2p_conn_drops" drop
		tcp dport 19000 ct state new update @p2p_rate { ip saddr limit rate over 30/minute burst 20 packets } update @p2p_dropped { ip saddr } counter name "p2p_rate_drops" drop
		meta nfproto ipv4 tcp dport 19000 accept
	}
	chain output {
		type filter hook output priority filter; policy accept;
		oif "lo" accept
	}
}
`;
// ufw enabled with its defaults (deny incoming, SSH allowed), as iptables-nft
// shows it to nft: one table per family, policy drop on INPUT. Hand-written
// from ufw's chain layout, not captured from a machine.
const ufwTable = (family: "ip" | "ip6", userRules: string[] = []) => `table ${family} filter {
	chain INPUT {
		type filter hook input priority filter; policy drop;
		counter packets 1203 bytes 98123 jump ufw-before-logging-input
		counter packets 1203 bytes 98123 jump ufw-before-input
		counter packets 575 bytes 34500 jump ufw-after-input
		counter packets 575 bytes 34500 jump ufw-after-logging-input
		counter packets 575 bytes 34500 jump ufw-reject-input
		counter packets 575 bytes 34500 jump ufw-track-input
	}
	chain FORWARD {
		type filter hook forward priority filter; policy drop;
		counter packets 0 bytes 0 jump ufw-before-forward
	}
	chain OUTPUT {
		type filter hook output priority filter; policy accept;
		counter packets 900 bytes 80000 jump ufw-before-output
	}
	chain ufw-before-input {
		iifname "lo" counter packets 0 bytes 0 accept
		ct state related,established counter packets 1100 bytes 90000 accept
		ct state invalid counter packets 0 bytes 0 jump ufw-logging-deny
		ct state invalid counter packets 0 bytes 0 drop
		counter packets 590 bytes 35400 jump ufw-user-input
	}
	chain ufw-user-input {
		meta l4proto tcp tcp dport 22 counter packets 15 bytes 900 accept
${userRules.map((r) => `\t\t${r}\n`).join("")}	}
	chain ufw-reject-input {
	}
}
`;
const UFW = ROTIFER_TABLE + ufwTable("ip") + ufwTable("ip6");

describe("cloud runs past up (fake ssh)", () => {
  const BIN = join(ROOT, "fake-ssh-bin");
  const EXAMPLE = join(DIR, "..", "p2p-server", "rotifer-p2p.env.example");

  beforeAll(() => {
    mkdirSync(BIN, { recursive: true });
    writeFileSync(
      join(BIN, "ssh"),
      [
        "#!/bin/bash",
        // The wall clock in ms (perl: BSD date has no %N).
        'tm() { perl -MTime::HiRes=time -e \'printf "%d", time*1000\'; }',
        // Calls can run in parallel (run's collection, T-252 b3-1b): the counter and ssh.args under a lock.
        // The lock is a file bash itself creates exclusively (set -C); `mkdir` as a lock let two calls in at
        // once on the Linux runners (uutils coreutils), so both took the same number.
        'lock() { until (set -C; : >"$FAKE_LOG/lock") 2>/dev/null; do sleep 0.01; done; }',
        'lock',
        'n=$(( $(cat "$FAKE_LOG/n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE_LOG/n"',
        "printf '%s\\n' \"$*\" >>\"$FAKE_LOG/ssh.args\"",
        'rm -f "$FAKE_LOG/lock"',
        'cat >"$FAKE_LOG/ssh.$n.stdin"',
        // FAKE_DROP_ON: the first FAKE_DROP_TIMES calls (all, if unset) whose script contains it drop their
        // connection (exit 255), as w3's ufw step did in b3-1e.
        'if [ -n "${FAKE_DROP_ON:-}" ] && grep -qF -- "$FAKE_DROP_ON" "$FAKE_LOG/ssh.$n.stdin"; then',
        '  lock; d=$(( $(cat "$FAKE_LOG/drops" 2>/dev/null || echo 0) + 1 )); echo "$d" >"$FAKE_LOG/drops"; rm -f "$FAKE_LOG/lock"',
        '  if (( d <= ${FAKE_DROP_TIMES:-1000000} )); then echo "Connection closed by UNKNOWN port 65535" >&2; exit 255; fi',
        'fi',
        // FAKE_DROP_RATE (percent): a call drops (exit 255) when a hash of FAKE_SEED and its number falls under
        // the rate: the same calls drop on every run with the same seed (12-07: about 1 in 9 through the proxy).
        'if [ -n "${FAKE_DROP_RATE:-}" ] && (( $(printf "ssh-%s-%s" "${FAKE_SEED:-1}" "$n" | cksum | cut -d" " -f1) % 100 < FAKE_DROP_RATE )); then',
        '  echo "Connection closed by UNKNOWN port 65535" >&2; exit 255',
        'fi',
        // FAKE_DEAD_RE: a machine whose address matches never answers, as 45.77.67.69 through the proxy (b3-1c, b3-1d).
        'if [ -n "${FAKE_DEAD_RE:-}" ] && printf "%s\\n" "$*" | grep -qE "root@(${FAKE_DEAD_RE})( |$)"; then echo "Connection closed by UNKNOWN port 65535" >&2; exit 255; fi',
        // FAKE_TIMES: each call's start and end (ms) in ssh.N.time, to see which calls overlapped.
        'if [ -n "${FAKE_TIMES:-}" ]; then t_start=$(tm); trap \'echo "$t_start $(tm)" >"$FAKE_LOG/ssh.$n.time"\' EXIT; fi',
        // FAKE_SSH_DELAY: seconds every call takes, as through the run's proxy (b3-1b: 1.7 s median).
        'if [ -n "${FAKE_SSH_DELAY:-}" ]; then sleep "$FAKE_SSH_DELAY"; fi',
        // FAKE_COLLECT_SECONDS: seconds a collect call takes (other calls are not slowed).
        'if [ -n "${FAKE_COLLECT_SECONDS:-}" ] && grep -qF "\'collect\'" "$FAKE_LOG/ssh.$n.stdin"; then sleep "$FAKE_COLLECT_SECONDS"; fi',
        // FAKE_SLOW_RE: a call whose script matches this extended regular expression takes FAKE_SLOW_SECONDS.
        'if [ -n "${FAKE_SLOW_RE:-}" ] && grep -qE "$FAKE_SLOW_RE" "$FAKE_LOG/ssh.$n.stdin"; then sleep "${FAKE_SLOW_SECONDS:-1}"; fi',
        // FAKE_COLLECT_OK_EVERY=K: a machine's collect works only on its K-th, 2K-th, ... call.
        'if [ -n "${FAKE_COLLECT_OK_EVERY:-}" ] && grep -qF "\'collect\'" "$FAKE_LOG/ssh.$n.stdin"; then',
        '  m=$(grep -oE "\'--machine\' \'[^\']+\'|--machine \'[^\']+\'" "$FAKE_LOG/ssh.$n.stdin" | head -1 | tr -cd "a-z0-9-")',
        '  lock',
        '  c=$(( $(cat "$FAKE_LOG/collects.$m" 2>/dev/null || echo 0) + 1 )); echo "$c" >"$FAKE_LOG/collects.$m"',
        '  rm -f "$FAKE_LOG/lock"',
        '  if (( c % FAKE_COLLECT_OK_EVERY )); then echo "failed here" >&2; exit 1; fi',
        'fi',
        'if (( n <= ${FAKE_SSH_FAIL:-0} )); then echo "Connection closed by UNKNOWN port 65535" >&2; exit 255; fi',
        // firewall_check reads the ruleset: FAKE_RULESET (a file), else rotifer's table alone.
        'if grep -q "^# loadtest firewall check" "$FAKE_LOG/ssh.$n.stdin"; then cat "${FAKE_RULESET:-$(dirname "$0")/ruleset-default}"; fi',
        // A script that contains FAKE_FAIL_ON fails, as a remote command would.
        'if [ -n "${FAKE_FAIL_ON:-}" ] && grep -qF "$FAKE_FAIL_ON" "$FAKE_LOG/ssh.$n.stdin"; then echo "failed here" >&2; exit 1; fi',
        // FAKE_FAIL_RE: the same for an extended regular expression.
        'if [ -n "${FAKE_FAIL_RE:-}" ] && grep -qE "$FAKE_FAIL_RE" "$FAKE_LOG/ssh.$n.stdin"; then echo "failed here" >&2; exit 1; fi',
        // node-host.sh clock answers this machine's wall clock in ms, as on a machine.
        'if grep -qF "node-host.sh\\" clock" "$FAKE_LOG/ssh.$n.stdin"; then tm; echo; fi',
        // The bootstrap diag script also runs rotifer-node-status: only the address lookup is answered.
        'if grep -q "rotifer-node-status | sed" "$FAKE_LOG/ssh.$n.stdin"; then echo "/ip4/198.51.100.1/tcp/${FAKE_BOOT_PORT:-19000}/p2p/12D3KooWFake"; fi',
        // node-host.sh connected / probe on a worker, as FAKE_CONNECTED ("C T") and FAKE_PROBE (a TCP state) say.
        'if grep -q "node-host.sh\\" connected" "$FAKE_LOG/ssh.$n.stdin"; then echo "${FAKE_CONNECTED:-10 10}"; fi',
        'if grep -q "node-host.sh\\" .*probe" "$FAKE_LOG/ssh.$n.stdin"; then printf "/ip4/198.51.100.1/tcp/19000/p2p/12D3KooWFake\\t%s\\n" "${FAKE_PROBE:-open}"; fi',
        // `run` asks a worker how many nodes it started (FAKE_NODES) and an announced gene's id.
        'if grep -qF "END { print NR - 1 }" "$FAKE_LOG/ssh.$n.stdin"; then echo "${FAKE_NODES:-10}"; fi',
        `if grep -qF "select(.gene ==" "$FAKE_LOG/ssh.$n.stdin"; then echo "v2:${"a".repeat(64)}"; fi`,
        // fetch's pack step (T-252 b3-1f): says it made a gzip'd tar of 3 MB from 200 MB; FAKE_PACK_FAIL fails it.
        'if grep -q "^# loadtest pack" "$FAKE_LOG/ssh.$n.stdin"; then',
        '  if [ -n "${FAKE_PACK_FAIL:-}" ]; then echo "tar: failed" >&2; exit 1; fi',
        '  echo "packed gz 3145728 204800"',
        'fi',
        "exit 0",
        "",
      ].join("\n"),
    );
    writeFileSync(join(BIN, "ruleset-default"), ROTIFER_TABLE);
    writeFileSync(
      join(BIN, "scp"),
      [
        "#!/bin/bash",
        "printf '%s\\n' \"$*\" >>\"$FAKE_LOG/scp.args\"",
        // FAKE_SCP_DROPS: the first N calls drop their connection (scp exits 255 then too).
        // fetch runs scp for several machines at once: the counter under the same lock as ssh's.
        'lock() { until (set -C; : >"$FAKE_LOG/lock") 2>/dev/null; do sleep 0.01; done; }',
        'lock; n=$(( $(cat "$FAKE_LOG/scp.n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE_LOG/scp.n"; rm -f "$FAKE_LOG/lock"',
        'if (( n <= ${FAKE_SCP_DROPS:-0} )); then echo "scp: Connection closed" >&2; exit 255; fi',
        'if [ -n "${FAKE_DROP_RATE:-}" ] && (( $(printf "scp-%s-%s" "${FAKE_SEED:-1}" "$n" | cksum | cut -d" " -f1) % 100 < FAKE_DROP_RATE )); then',
        '  echo "scp: Connection closed" >&2; exit 255',
        'fi',
        'ip=$(printf "%s\\n" "$*" | grep -oE "root@[0-9.]+" | head -1 | cut -d@ -f2)',
        // FAKE_SCP_DEAD_RE: every scp to a matching address drops; FAKE_SCP_SLOW_RE: one to it takes
        // FAKE_SCP_SLOW_SECONDS; FAKE_SCP_SECONDS: every scp takes that long. scp.pids: who ran.
        'if [ -n "${FAKE_SCP_DEAD_RE:-}" ] && printf "%s\\n" "$ip" | grep -qE "^(${FAKE_SCP_DEAD_RE})$"; then echo "scp: Connection closed" >&2; exit 255; fi',
        'echo $$ >>"$FAKE_LOG/scp.pids"',
        'if [ -n "${FAKE_SCP_SECONDS:-}" ]; then sleep "$FAKE_SCP_SECONDS"; fi',
        'if [ -n "${FAKE_SCP_SLOW_RE:-}" ] && printf "%s\\n" "$ip" | grep -qE "^(${FAKE_SCP_SLOW_RE})$"; then sleep "${FAKE_SCP_SLOW_SECONDS:-60}"; fi',
        // fetch's packed results: a real gzip'd tar of one line naming the address, into the destination.
        'case "$*" in *"/lt-pack/."*)',
        '  dst="${@: -1}"; t=$(mktemp -d); printf "{\\"from\\":\\"%s\\"}\\n" "$ip" >"$t/received.jsonl"',
        '  tar -C "$t" -cf - . | gzip >"$dst/out.tar.gz"; rm -rf "$t";;',
        'esac',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(join(BIN, "ssh"), 0o755);
    chmodSync(join(BIN, "scp"), 0o755);
  });

  /** A run as `up` leaves it on Vultr: one bootstrap and one worker machine. */
  function cloudRun(tag: string, extraEnv = ""): { dir: string; log: string; env: Record<string, string> } {
    const dir = join(ROOT, `fake-${tag}`);
    const log = join(dir, "fake-log");
    mkdirSync(log, { recursive: true });
    writeFileSync(join(ROOT, "key"), "not a key\n");
    writeFileSync(
      join(dir, "run.env"),
      `PROVIDER=vultr\nRUN_ID=t1\nTTL_MINUTES=30\nIMAGE=2284\nSSH_KEY_REF=k\nSSH_KEY_FILE=${join(ROOT, "key")}\n` +
        `PORT_FROM=19000\nPORT_TO=19200\nBOOTSTRAP_PORT=19000\n${extraEnv}`,
    );
    writeFileSync(
      join(dir, "machines.tsv"),
      "name\tid\tip\trole\tregion\nt1-b1\tid-b1\t198.51.100.1\tbootstrap\tfra\nt1-w1\tid-w1\t198.51.100.2\tworker\tams\n",
    );
    return {
      dir,
      log,
      env: { PATH: `${BIN}:${process.env.PATH}`, FAKE_LOG: log, LOADTEST_SSH_WAIT_SECONDS: "20", LOADTEST_SSH_RETRY_SECONDS: "0.2" },
    };
  }
  const install = (dir: string) => [
    "install", "--run-dir", dir, "--cli-version", "0.40.0", "--deploy-commit", "a".repeat(40), "--bootstrap-quota-bytes", "1000",
  ];
  const start = (dir: string, firstPort: string) => [
    "start", "--run-dir", dir, "--nodes-per-machine", "10", "--first-port", firstPort, "--batch-size", "5", "--batch-pause", "0",
  ];
  const lines = (file: string) => readFileSync(file, "utf-8").trim().split("\n");
  /** The scripts ssh was handed, in call order. */
  const scripts = (log: string) => lines(join(log, "ssh.args")).map((_, i) => readFileSync(join(log, `ssh.${i + 1}.stdin`), "utf-8"));

  it("up refuses a bootstrap port the firewall would not open, before renting (fix 1)", () => {
    writeFileSync(join(ROOT, "key"), "not a key\n");
    const token = join(ROOT, "vultr-token-bp");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    // A dead local port: had the check failed, no request could leave.
    const env = { LOADTEST_TOKEN_FILE: token, VULTR_API: "http://127.0.0.1:9" };
    const args = (dir: string, bootstrapPort: string[]) => [
      "up", "--run-dir", join(ROOT, dir), "--provider", "vultr", "--run-id", "bp", "--bootstrap-machines", "1", "--workers", "1",
      "--ttl-minutes", "30", "--regions", "fra", "--type", "vc2-1c-1gb", "--image", "2284", "--ssh-key-ref", "k",
      "--ssh-key-file", join(ROOT, "key"), "--operator-ip", "203.0.113.7", "--port-from", "19000", "--port-to", "19200",
      ...bootstrapPort,
    ];
    const none = sh("loadtest.sh", args("bp-none", []), env);
    expect(none.code).toBe(1);
    expect(none.err).toContain("missing --bootstrap-port");
    // The deploy package's own default, 9878, is what the 11-29 Vultr run listened on.
    const outside = sh("loadtest.sh", args("bp-out", ["--bootstrap-port", "9878"]), env);
    expect(outside.code).toBe(1);
    expect(outside.err).toContain("--bootstrap-port 9878 is outside --port-from 19000 .. --port-to 19200");
    expect(outside.err).toContain("Nothing was rented");
    expect(existsSync(join(ROOT, "bp-out", "machines.tsv")), "nothing rented").toBe(false);
  });

  it("install sets the bootstrap node's port to --bootstrap-port, not the deploy package's 9878 (fix 1)", () => {
    const { dir, log, env } = cloudRun("install-port");
    const r = sh("loadtest.sh", install(dir), env);
    expect(r.code, r.err).toBe(0);
    const boot = scripts(log).find((x) => x.includes("deploy/p2p-server"));
    expect(boot, "a bootstrap install script").toBeDefined();
    // Apply the script's own edit of p2p.env to the package's example file.
    const sed = boot!.split("\n").find((l) => l.startsWith("sed -i") && l.includes("/etc/rotifer/p2p.env"));
    expect(sed, "the script edits p2p.env").toBeDefined();
    const envFile = join(dir, "p2p.env");
    writeFileSync(envFile, readFileSync(EXAMPLE, "utf-8"));
    // GNU sed takes -i bare, BSD sed wants a suffix: give one either way.
    const applied = spawnSync("bash", ["-c", sed!.replace("/etc/rotifer/p2p.env", envFile).replace(/^sed -i /, "sed -i.bak ")]);
    expect(applied.status, String(applied.stderr)).toBe(0);
    const ports = lines(envFile).filter((l) => l.startsWith("ROTIFER_P2P_PORT="));
    expect(ports).toEqual(["ROTIFER_P2P_PORT=19000"]);
    // And the machine checks the edit took, instead of running on another port.
    expect(boot).toContain('grep -qx "ROTIFER_P2P_PORT=19000" /etc/rotifer/p2p.env');
  });

  // b3-1e (12-07): w3's ufw step exited 255, "Connection closed by UNKNOWN
  // port 65535", after every other call to it had worked, and the run
  // stopped. A call whose connection drops is now tried again.
  describe("an ssh or scp call whose connection drops is tried again (T-252 b3-1e)", () => {
    const UFW = "# loadtest ufw";
    const quick = { LOADTEST_SSH_RETRY_WAIT: "0.05" };
    /** The ufw step's calls, by machine address. */
    const ufwCalls = (log: string) =>
      lines(join(log, "ssh.args"))
        .map((a, i) => [a, readFileSync(join(log, `ssh.${i + 1}.stdin`), "utf-8")] as const)
        .filter(([, x]) => x.startsWith(UFW))
        .map(([a]) => a.match(/root@(\S+)/)?.[1]);

    it("install goes on when a step's connection drops twice, logging the machine and the try", () => {
      const { dir, log, env } = cloudRun("drop-twice");
      const r = sh("loadtest.sh", install(dir), { ...env, ...quick, FAKE_DROP_ON: UFW, FAKE_DROP_TIMES: "2" });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("install: done on every machine");
      expect(r.err).toContain("t1-b1 (198.51.100.1): ssh exited 255 (Connection closed by UNKNOWN port 65535); trying again in 0.05 s (try 2 of 4)");
      expect(r.err).toContain("t1-b1 (198.51.100.1): ssh exited 255 (Connection closed by UNKNOWN port 65535); trying again in 0.1 s (try 3 of 4)");
      expect(ufwCalls(log)).toEqual(["198.51.100.1", "198.51.100.1", "198.51.100.1", "198.51.100.2"]);
    });

    it("stops after 4 tries when every one drops", () => {
      const { dir, log, env } = cloudRun("drop-always");
      const r = sh("loadtest.sh", install(dir), { ...env, ...quick, FAKE_DROP_ON: UFW });
      expect(r.code).toBe(1);
      expect(r.err).toContain("t1-b1 (198.51.100.1): ssh exited 255 on try 4 of 4");
      expect(r.err).toContain("could not let 19000/tcp through ufw on t1-b1: ssh exited 255");
      expect(r.out).not.toContain("install: done");
      expect(ufwCalls(log)).toEqual(["198.51.100.1", "198.51.100.1", "198.51.100.1", "198.51.100.1"]);
    });

    it("does not try again a remote command that fails by itself (exit 1)", () => {
      const { dir, log, env } = cloudRun("remote-fails");
      const r = sh("loadtest.sh", install(dir), { ...env, ...quick, FAKE_FAIL_ON: UFW });
      expect(r.code).toBe(1);
      expect(r.err).toContain("could not let 19000/tcp through ufw on t1-b1: exit 1");
      expect(r.err).not.toContain("trying again");
      expect(ufwCalls(log)).toEqual(["198.51.100.1"]);
    });

    it("does not try again past the machines' deadline, when they have powered off", () => {
      const { dir, log, env } = cloudRun("drop-late", `DEADLINE_MS=${Date.now() - 1000}\n`);
      const r = sh("loadtest.sh", install(dir), { ...env, ...quick, FAKE_DROP_ON: UFW });
      expect(r.code).toBe(1);
      expect(r.err).toContain("t1-b1 (198.51.100.1): ssh exited 255 (Connection closed by UNKNOWN port 65535); not trying again: past the machines' deadline");
      expect(ufwCalls(log)).toEqual(["198.51.100.1"]);
    });

    it("fetch gets every machine's results when scp's connection drops twice", () => {
      const { dir, log, env } = cloudRun("scp-drop");
      // One machine at a time, so which call drops is fixed (fetch runs them at once since b3-1f).
      const r = sh("loadtest.sh", ["fetch", "--run-dir", dir], { ...env, ...quick, FAKE_SCP_DROPS: "2", LOADTEST_FETCH_JOBS: "1" });
      expect(r.code, r.err).toBe(0);
      expect(r.err).not.toContain("fetch failed");
      expect(r.err).toContain("t1-b1 (198.51.100.1): scp exited 255 (scp: Connection closed); trying again in 0.05 s (try 2 of 4)");
      const fetched = lines(join(log, "scp.args")).map((a) => a.match(/root@([^:]+):/)?.[1]);
      expect(fetched).toEqual(["198.51.100.1", "198.51.100.1", "198.51.100.1", "198.51.100.2"]);
    });
  });

  // b3-1f (12-08): down fetched each worker's 190 MB one machine after
  // another, about 7 minutes each through the proxy: 56 minutes, the machines
  // billed all the while. A 300-node run would hold 3 to 4 times as much and
  // run into the deadline. Now each machine packs its results, and the
  // machines are fetched at once, stopping before the deadline.
  describe("fetch packs each machine's results and fetches the machines at once (T-252 b3-1f)", () => {
    const quick = { LOADTEST_SSH_RETRY_WAIT: "0.05" };
    /** cloudRun with one bootstrap machine and N workers, t1-wI at 198.51.100.(I+1). */
    function wideRun(tag: string, workers: number, extraEnv = "") {
      const r = cloudRun(tag, extraEnv);
      const rows = ["name\tid\tip\trole\tregion", "t1-b1\tid-b1\t198.51.100.1\tbootstrap\tfra"];
      for (let i = 1; i <= workers; i++) rows.push(`t1-w${i}\tid-w${i}\t198.51.100.${i + 1}\tworker\tams`);
      writeFileSync(join(r.dir, "machines.tsv"), rows.join("\n") + "\n");
      return r;
    }
    const fetched = (dir: string, m: string) => {
      const f = join(dir, "results", m, "received.jsonl");
      return existsSync(f) ? readFileSync(f, "utf-8") : "";
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it("fetches the machines at once, each packed, logging its seconds and size", () => {
      const { dir, log, env } = wideRun("par", 3);
      const t0 = Date.now();
      const r = sh("loadtest.sh", ["fetch", "--run-dir", dir], { ...env, ...quick, FAKE_SCP_SECONDS: "3" });
      const secs = (Date.now() - t0) / 1000;
      expect(r.code, r.err).toBe(0);
      // One after another, 4 machines of 3 s each would take 12 s.
      expect(secs, "4 machines of 3 s each, at once").toBeLessThan(9);
      ["t1-b1", "t1-w1", "t1-w2", "t1-w3"].forEach((m, i) => {
        expect(r.err).toMatch(new RegExp(`fetched ${m} in [0-9.]+ s: 3\\.0 MB packed \\(gz\\), 200\\.0 MB unpacked`));
        expect(fetched(dir, m), `${m} unpacked from its own archive`).toBe(`{"from":"198.51.100.${i + 1}"}\n`);
      });
      // Only the packed archive went over scp, never the results as they are.
      expect(lines(join(log, "scp.args")).every((a) => a.includes(":/root/lt-pack/.")), "scp fetched lt-pack only").toBe(true);
      expect(r.err).toContain("fetch: 4 machine(s) packed, 12.0 MB in all; about 7 s at 450 KB/s a connection, 8 at once (estimates); no deadline");
      expect(r.err).toMatch(/fetch: 4 of 4 machine\(s\) fetched in [0-9.]+ s\n/);
    }, 60_000);

    it("a machine whose scp keeps dropping is named at the end; the others are fetched", () => {
      const { dir, env } = wideRun("one-dead", 3);
      const r = sh("loadtest.sh", ["fetch", "--run-dir", dir], { ...env, ...quick, FAKE_SCP_DEAD_RE: "198\\.51\\.100\\.3" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("t1-w2 (198.51.100.3): scp exited 255 on try 4 of 4");
      expect(r.err).toContain("fetch failed on t1-w2");
      expect(r.err).toMatch(/fetch: 3 of 4 machine\(s\) fetched in [0-9.]+ s; not fetched: t1-w2 \(failed\)\n/);
      for (const m of ["t1-b1", "t1-w1", "t1-w3"]) expect(fetched(dir, m), m).toContain('"from"');
      expect(fetched(dir, "t1-w2")).toBe("");
      expect(r.out).toContain("fetch: results in");
    });

    it("fetches a machine's results unpacked when packing them fails there", () => {
      const { dir, log, env } = wideRun("pack-fails", 1);
      const r = sh("loadtest.sh", ["fetch", "--run-dir", dir], { ...env, ...quick, FAKE_PACK_FAIL: "1" });
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain("t1-w1: packing the results failed; fetching them unpacked");
      expect(r.err).toMatch(/fetched t1-w1 in [0-9.]+ s, unpacked: /);
      expect(lines(join(log, "scp.args")).every((a) => a.includes(":/root/lt-out/.")), "scp fetched lt-out").toBe(true);
    });

    it("stops before the machines' deadline less the margin, so down deletes them on time, and names what it left", () => {
      // The deadline 126 s away, the margin 120 s: fetch has about 6 s.
      const { dir, log, env } = wideRun("late", 2, `DEADLINE_MS=${Date.now() + 126_000}\n`);
      const t0 = Date.now();
      const r = sh("loadtest.sh", ["fetch", "--run-dir", dir], {
        ...env, ...quick, FAKE_SCP_SLOW_RE: "198\\.51\\.100\\.3", FAKE_SCP_SLOW_SECONDS: "60",
      });
      const secs = (Date.now() - t0) / 1000;
      expect(r.code).toBe(1);
      expect(secs, "stopped near the stop line, not after the slow scp's 60 s").toBeLessThan(20);
      expect(r.err).toMatch(/fetch: 3 machine\(s\) packed, 9\.0 MB in all; about 7 s at 450 KB\/s a connection, 8 at once \(estimates\); [0-9]+ s left before the machines' deadline less 120 s/);
      expect(r.err).toContain("fetch: that may not finish in time: what is not fetched 120 s before the deadline is left, so the machines can be deleted on time");
      expect(r.err).toMatch(/not fetched: t1-w2 \(stopped: the machines' deadline less 120 s\)\n/);
      expect(fetched(dir, "t1-w1")).toContain('"from"');
      // No scp is left running.
      for (const pid of lines(join(log, "scp.pids")).map(Number)) expect(alive(pid), `scp ${pid}`).toBe(false);
    }, 60_000);

    it("past the machines' deadline less the margin, fetches nothing and says so", () => {
      const { dir, log, env } = wideRun("too-late", 2, `DEADLINE_MS=${Date.now() + 60_000}\n`);
      const t0 = Date.now();
      const r = sh("loadtest.sh", ["fetch", "--run-dir", dir], { ...env, ...quick });
      expect(r.code).toBe(1);
      expect((Date.now() - t0) / 1000).toBeLessThan(5);
      expect(r.err).toContain("fetch: past the machines' deadline less 120 s: nothing fetched, so the machines can be deleted on time");
      expect(r.err).toContain("not fetched: t1-b1 (stopped: the machines' deadline less 120 s) t1-w1 (stopped: the machines' deadline less 120 s) t1-w2 (stopped: the machines' deadline less 120 s)");
      expect(existsSync(join(log, "scp.args")), "no scp").toBe(false);
      expect(existsSync(join(log, "ssh.args")), "no ssh").toBe(false);
    });
  });

  // The gate against this kind of failure coming back (T-252, 12-07: through
  // the run's proxy about 1 in 9 SSH connections and 5 of 30 Vultr API calls
  // failed, one at a time; b3-1c, b3-1d and b3-1e each stopped on one). A
  // whole run, up to down, on a fake Vultr API and fake ssh and scp that fail
  // about 1 call in 5, the same calls on every run (fixed seeds). It must get
  // through and leave nothing billed; with retries off, the same run fails.
  describe("a whole run gets through when 1 call in 5 fails (T-252 fault injection)", () => {
    interface Inst { id: string; label: string; tags: string[]; main_ip: string; firewall_group_id: string }
    interface Rule { id: number; protocol: string; port: string; subnet: string; subnet_size: number }
    let instances: Inst[] = [];
    let groups: Array<{ id: string; description: string }> = [];
    let rules: Record<string, Rule[]> = {};
    let next = 0;
    let most = 0; // the most machines the account held at once
    let rand = () => 1;
    let rate = 0;
    const injected = { dropped: 0, droppedAfter: 0, error: 0 };
    let server: Server;
    let api = "";

    /** mulberry32: a small PRNG, so a seed gives the same failures every run. */
    const prng = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    function reset(seed: number, percent: number) {
      instances = [];
      groups = [];
      rules = {};
      next = 0;
      most = 0;
      rand = prng(seed);
      rate = percent / 100;
      injected.dropped = injected.droppedAfter = injected.error = 0;
    }

    beforeAll(async () => {
      server = createServer((req, res) => {
        let raw = "";
        req.on("data", (d) => (raw += d));
        req.on("end", () => {
          const u = new URL(req.url ?? "/", "http://x");
          const m = req.method ?? "GET";
          // Fail: no answer (before or after the call takes effect), or HTTP 503 (no effect).
          let after = false;
          if (rand() < rate) {
            const kind = rand();
            if (kind < 0.4) {
              injected.dropped++;
              req.socket.destroy();
              return;
            }
            if (kind < 0.8) {
              injected.droppedAfter++;
              after = true;
            } else {
              injected.error++;
              res.writeHead(503, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "Service Unavailable", status: 503 }));
              return;
            }
          }
          const send = (code: number, body?: unknown) => {
            if (after) {
              req.socket.destroy();
              return;
            }
            if (body === undefined) {
              res.writeHead(code);
              res.end();
            } else {
              res.writeHead(code, { "content-type": "application/json" });
              res.end(JSON.stringify(body));
            }
          };
          const meta = (n: number) => ({ total: n, links: { next: "", prev: "" } });
          const one = u.pathname.match(/^\/instances\/([^/]+)$/);
          const group = u.pathname.match(/^\/firewalls\/([^/]+)$/);
          const groupRules = u.pathname.match(/^\/firewalls\/([^/]+)\/rules$/);
          const oneRule = u.pathname.match(/^\/firewalls\/([^/]+)\/rules\/(\d+)$/);
          const gone = { error: "Not found.", status: 404 };
          if (m === "GET" && u.pathname === "/instances") send(200, { instances, meta: meta(instances.length) });
          else if (m === "GET" && one) {
            const i = instances.find((x) => x.id === one[1]);
            send(i ? 200 : 404, i ? { instance: i } : gone);
          } else if (m === "POST" && u.pathname === "/instances") {
            const b = JSON.parse(raw);
            const i: Inst = { id: `i-${++next}`, label: b.label, tags: b.tags, main_ip: `198.51.100.${10 + next}`, firewall_group_id: "" };
            instances.push(i);
            most = Math.max(most, instances.length);
            send(202, { instance: { ...i, main_ip: "0.0.0.0" } });
          } else if (m === "DELETE" && one) {
            const n = instances.length;
            instances = instances.filter((x) => x.id !== one[1]);
            send(instances.length < n ? 204 : 404, instances.length < n ? undefined : gone);
          } else if (m === "PATCH" && one) {
            const i = instances.find((x) => x.id === one[1]);
            if (i) i.firewall_group_id = JSON.parse(raw).firewall_group_id;
            send(i ? 204 : 404, i ? undefined : gone);
          } else if (m === "GET" && u.pathname === "/firewalls") send(200, { firewall_groups: groups, meta: meta(groups.length) });
          else if (m === "POST" && u.pathname === "/firewalls") {
            const g = { id: `g-${++next}`, description: JSON.parse(raw).description };
            groups.push(g);
            rules[g.id] = [];
            send(201, { firewall_group: g });
          } else if (m === "DELETE" && group) {
            groups = groups.filter((g) => g.id !== group[1]);
            send(204);
          } else if (m === "GET" && groupRules) {
            const list = rules[groupRules[1]] ?? [];
            send(200, { firewall_rules: list, meta: meta(list.length) });
          } else if (m === "POST" && groupRules) {
            const b = JSON.parse(raw);
            const r: Rule = { id: ++next, protocol: b.protocol, port: b.port, subnet: b.subnet, subnet_size: b.subnet_size };
            (rules[groupRules[1]] ??= []).push(r);
            send(201, { firewall_rule: r });
          } else if (m === "DELETE" && oneRule) {
            rules[oneRule[1]] = (rules[oneRule[1]] ?? []).filter((r) => r.id !== Number(oneRule[2]));
            send(204);
          } else send(404, gone);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    const step = (args: string[], env: Record<string, string>) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) => {
        const child = spawn("bash", [join(DIR, "loadtest.sh"), ...args], { env: { ...process.env, ...env } });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? -1, out, err });
        });
      });

    /** up → install → start → run → down; stops at the first step that fails. */
    async function wholeRun(tag: string, extra: Record<string, string>) {
      const dir = join(ROOT, `chaos-${tag}`);
      const log = join(dir, "fake-log");
      mkdirSync(log, { recursive: true });
      writeFileSync(join(ROOT, "key"), "not a key\n");
      const token = join(ROOT, "vultr-token-chaos");
      writeFileSync(token, "dummy-not-a-token\n");
      chmodSync(token, 0o600);
      const env = {
        PATH: `${BIN}:${process.env.PATH}`, FAKE_LOG: log, LOADTEST_TOKEN_FILE: token, VULTR_API: api,
        LOADTEST_SSH_WAIT_SECONDS: "20", LOADTEST_SSH_RETRY_SECONDS: "0.1",
        LOADTEST_SSH_RETRY_WAIT: "0.05", LOADTEST_API_RETRY_SECONDS: "0.05", LOADTEST_FETCH_MARGIN_SECONDS: "60",
        FAKE_DROP_RATE: "20", FAKE_SEED: "7", ...extra,
      };
      const steps: Array<[string, string[]]> = [
        ["up", [
          "up", "--run-dir", dir, "--provider", "vultr", "--run-id", tag, "--bootstrap-machines", "1", "--workers", "2",
          "--ttl-minutes", "10", "--regions", "fra,ams", "--type", "vc2-1c-1gb", "--image", "2284", "--ssh-key-ref", "k",
          "--ssh-key-file", join(ROOT, "key"), "--operator-ip", "203.0.113.7", "--port-from", "19000", "--port-to", "19200",
          "--bootstrap-port", "19000",
        ]],
        ["install", install(dir)],
        ["start", start(dir, "19100")],
        ["run", ["run", "--run-dir", dir, "--announcements", "3", "--interval-seconds", "1", "--collect-seconds", "1", "--settle-seconds", "0"]],
        ["down", ["down", "--run-dir", dir]],
      ];
      const done: string[] = [];
      let last = { code: 0, out: "", err: "" };
      let errs = "";
      for (const [name, args] of steps) {
        last = await step(args, env);
        errs += last.err;
        if (last.code !== 0) return { dir, log, done, failed: name, last, errs };
        done.push(name);
      }
      return { dir, log, done, failed: "", last, errs };
    }

    it("gets through up, install, start, run and down, and leaves nothing billed", async () => {
      reset(11, 20);
      const r = await wholeRun("ff", {});
      expect(r.failed, `${r.failed}: ${r.last.err.slice(-1500)}`).toBe("");
      expect(r.done).toEqual(["up", "install", "start", "run", "down"]);
      expect(r.last.out).toContain("machines still billed for run ff: 0");
      expect(instances).toEqual([]);
      expect(groups).toEqual([]);
      expect(most, "never a machine created twice").toBe(3);
      // Failures were injected on both sides and taken by retries.
      expect(injected.dropped + injected.droppedAfter + injected.error, `API failures injected: ${JSON.stringify(injected)}`).toBeGreaterThanOrEqual(3);
      expect(r.errs).toMatch(/retrying in|no answer, and nothing was created; trying again|no answer, but it was created/);
      expect(r.errs).toMatch(/ssh exited 255 \(Connection closed by UNKNOWN port 65535\); trying again/);
    }, 400_000);

    it("fails with the same failures and retries off (the control)", async () => {
      reset(11, 20);
      const r = await wholeRun("fc", { LOADTEST_SSH_TRIES: "1", LOADTEST_API_TRIES: "1" });
      expect(r.failed, "a step fails without retries").not.toBe("");
      // Clean up as an operator would: down with retries and no failures.
      reset(1, 0);
      const env = {
        PATH: `${BIN}:${process.env.PATH}`, FAKE_LOG: r.log, LOADTEST_TOKEN_FILE: join(ROOT, "vultr-token-chaos"), VULTR_API: api,
        LOADTEST_API_RETRY_SECONDS: "0.05", LOADTEST_SSH_RETRY_WAIT: "0.05",
      };
      if (existsSync(join(r.dir, "run.env"))) await step(["down", "--run-dir", r.dir], env);
    }, 400_000);
  });

  // b3-1c and b3-1d (12-07): 45.77.67.69 never answered SSH through the
  // run's proxy, in both runs (Vultr gave the same address), so install
  // stopped and the whole run with it. install now deletes such a machine
  // and makes another in its place, up to 2 times.
  describe("install replaces a machine whose SSH never answers (T-252 b3-1c, b3-1d)", () => {
    interface Inst { id: string; label: string; tags: string[]; main_ip: string; region: string; plan: string; user_data: string; firewall_group_id: string }
    interface Rule { id: number; ip_type: string; action: string; protocol: string; port: string; subnet: string; subnet_size: number; source: string; notes: string }
    const G = "fw-group-t1";
    let instances: Inst[] = [];
    let rules: Rule[] = [];
    let addresses: string[] = []; // handed to new machines, in order
    let created = 0;
    let ruleId = 0;
    let server: Server;
    let api = "";

    const rule = (subnet: string, port: string): Rule => ({
      id: ++ruleId, ip_type: "v4", action: "accept", protocol: "tcp", port, subnet, subnet_size: 32, source: "", notes: "",
    });
    const machine = (id: string, label: string, ip: string, region: string): Inst => ({
      id, label, tags: ["rotifer-loadtest-t1"], main_ip: ip, region, plan: "vc2-1c-1gb", user_data: "", firewall_group_id: G,
    });
    function reset(next: string[]) {
      instances = [machine("id-b1", "t1-b1", "198.51.100.1", "fra"), machine("id-w1", "t1-w1", "198.51.100.2", "ams")];
      rules = [rule("198.51.100.1", "19000:19200"), rule("198.51.100.2", "19000:19200"), rule("203.0.113.7", "22")];
      addresses = [...next];
      created = 0;
    }

    beforeAll(async () => {
      server = createServer((req, res) => {
        let raw = "";
        req.on("data", (d) => (raw += d));
        req.on("end", () => {
          const u = new URL(req.url ?? "/", "http://x");
          const m = req.method ?? "GET";
          const send = (code: number, body?: unknown) => {
            if (body === undefined) {
              res.writeHead(code);
              res.end();
            } else {
              res.writeHead(code, { "content-type": "application/json" });
              res.end(JSON.stringify(body));
            }
          };
          const meta = (n: number) => ({ total: n, links: { next: "", prev: "" } });
          const one = u.pathname.match(/^\/instances\/([^/]+)$/);
          const oneRule = u.pathname.match(new RegExp(`^/firewalls/${G}/rules/(\\d+)$`));
          if (m === "GET" && u.pathname === "/instances") send(200, { instances, meta: meta(instances.length) });
          else if (m === "GET" && one) {
            const i = instances.find((x) => x.id === one[1]);
            if (i) send(200, { instance: i });
            else send(404, { error: "Invalid instance-id.", status: 404 });
          } else if (m === "POST" && u.pathname === "/instances") {
            const b = JSON.parse(raw);
            const ip = addresses.shift() ?? "198.51.100.250";
            const i: Inst = { id: `new-${++created}`, label: b.label, tags: b.tags, main_ip: ip, region: b.region, plan: b.plan, user_data: b.user_data, firewall_group_id: "" };
            instances.push(i);
            send(202, { instance: { ...i, main_ip: "0.0.0.0" } });
          } else if (m === "DELETE" && one) {
            const n = instances.length;
            instances = instances.filter((x) => x.id !== one[1]);
            send(instances.length < n ? 204 : 404, instances.length < n ? undefined : { error: "Invalid instance-id.", status: 404 });
          } else if (m === "PATCH" && one) {
            const i = instances.find((x) => x.id === one[1]);
            if (i) i.firewall_group_id = JSON.parse(raw).firewall_group_id;
            send(i ? 204 : 404, i ? undefined : { error: "Invalid instance-id.", status: 404 });
          } else if (m === "GET" && u.pathname === "/firewalls") {
            send(200, { firewall_groups: [{ id: G, description: "rotifer-loadtest-t1" }], meta: meta(1) });
          } else if (m === "GET" && u.pathname === `/firewalls/${G}/rules`) send(200, { firewall_rules: rules, meta: meta(rules.length) });
          else if (m === "POST" && u.pathname === `/firewalls/${G}/rules`) {
            const b = JSON.parse(raw);
            const r = rule(b.subnet, b.port);
            rules.push(r);
            send(201, { firewall_rule: r });
          } else if (m === "DELETE" && oneRule) {
            rules = rules.filter((r) => r.id !== Number(oneRule[1]));
            send(204);
          } else send(204);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    /** loadtest.sh, not blocking: the fake API answers from this process. */
    const shAsync = (args: string[], env: Record<string, string>) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) => {
        const child = spawn("bash", [join(DIR, "loadtest.sh"), ...args], { env: { ...process.env, ...env } });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? -1, out, err });
        });
      });

    /** cloudRun on the fake API, with machines at the addresses DEAD matches never answering SSH. */
    function deadRun(tag: string, dead: string) {
      const c = cloudRun(tag, `TYPE=vc2-1c-1gb\nDEADLINE_MS=${Date.now() + 20 * 60_000}\n`);
      const token = join(ROOT, "vultr-token-reroll");
      writeFileSync(token, "dummy-not-a-token\n");
      chmodSync(token, 0o600);
      const env = {
        ...c.env, LOADTEST_TOKEN_FILE: token, VULTR_API: api, LOADTEST_API_RETRY_SECONDS: "0.05",
        LOADTEST_SSH_WAIT_SECONDS: "2", FAKE_DEAD_RE: dead,
        // down calls the dead machine too: every call there is tried again (cloud_retry), quickly here.
        LOADTEST_SSH_RETRY_WAIT: "0.05",
      };
      return { ...c, env };
    }
    const keys = () => rules.map((r) => `${r.subnet}/${r.subnet_size} ${r.protocol} ${r.port}`).sort();
    /** The addresses install scripts (not the SSH waits) went to. */
    const installedOn = (log: string) =>
      lines(join(log, "ssh.args"))
        .map((a, i) => [a, readFileSync(join(log, `ssh.${i + 1}.stdin`), "utf-8")] as const)
        .filter(([, s]) => s.includes("apt-get install"))
        .map(([a]) => a.match(/root@(\S+)/)?.[1]);

    it("a worker that never answers is replaced; the same address again is replaced at once; install goes on", async () => {
      reset(["198.51.100.2", "198.51.100.3"]);
      const { dir, log, env } = deadRun("reroll-worker", "198\\.51\\.100\\.2");
      const r = await shAsync(install(dir), env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("install: done on every machine");
      expect(r.err).toContain("t1-w1 (198.51.100.2): SSH did not answer within 2 s: Connection closed by UNKNOWN port 65535; replacing it with t1-w1-r1 (1 of 2)");
      expect(r.err).toContain("created t1-w1-r1 (worker, ams) at 198.51.100.2 in place of t1-w1 (198.51.100.2)");
      expect(r.err).toContain("t1-w1-r1 (198.51.100.2): it got 198.51.100.2 again, which did not answer; replacing it with t1-w1-r2 (2 of 2)");
      expect(r.err).toContain("created t1-w1-r2 (worker, ams) at 198.51.100.3 in place of t1-w1-r1 (198.51.100.2)");
      expect(r.err).toContain("t1-w1-r2 (198.51.100.3): SSH answered after");
      // machines.tsv names the machine that answered, in the old one's place.
      expect(lines(join(dir, "machines.tsv"))).toEqual([
        "name\tid\tip\trole\tregion", "t1-b1\tid-b1\t198.51.100.1\tbootstrap\tfra", "t1-w1-r2\tnew-2\t198.51.100.3\tworker\tams",
      ]);
      // The two that did not answer are deleted; the new one has the run's tag, region, type and firewall group.
      expect(instances.map((i) => i.id)).toEqual(["id-b1", "new-2"]);
      const w = instances[1];
      expect([w.label, w.region, w.plan, w.firewall_group_id, w.tags]).toEqual(["t1-w1-r2", "ams", "vc2-1c-1gb", G, ["rotifer-loadtest-t1"]]);
      // It powers off at the run's deadline (20 minutes away), not 30 minutes after it was made.
      expect(Buffer.from(w.user_data, "base64").toString()).toMatch(/shutdown, -h, "\+(20|21)"/);
      expect(keys()).toEqual(["198.51.100.1/32 tcp 19000:19200", "198.51.100.3/32 tcp 19000:19200", "203.0.113.7/32 tcp 22"]);
      // Nothing was installed on the address that did not answer.
      expect(installedOn(log)).toEqual(["198.51.100.1", "198.51.100.3"]);
      const down = await shAsync(["down", "--run-dir", dir], env);
      expect(down.code, down.err).toBe(0);
      expect(down.out).toContain("machines still billed for run t1: 0");
      expect(instances).toEqual([]);
    }, 60_000);

    it("a bootstrap machine that never answers is replaced, and installs with its new address", async () => {
      reset(["198.51.100.5"]);
      const { dir, log, env } = deadRun("reroll-boot", "198\\.51\\.100\\.1");
      const r = await shAsync(install(dir), env);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain("created t1-b1-r1 (bootstrap, fra) at 198.51.100.5 in place of t1-b1 (198.51.100.1)");
      expect(lines(join(dir, "machines.tsv"))[1]).toBe("t1-b1-r1\tnew-1\t198.51.100.5\tbootstrap\tfra");
      const boot = scripts(log).find((x) => x.includes("deploy/p2p-server"));
      expect(boot).toContain("ROTIFER_P2P_PUBLIC_IP=198.51.100.5");
      expect(keys()).toEqual(["198.51.100.2/32 tcp 19000:19200", "198.51.100.5/32 tcp 19000:19200", "203.0.113.7/32 tcp 22"]);
      const down = await shAsync(["down", "--run-dir", dir], env);
      expect(down.out).toContain("machines still billed for run t1: 0");
    }, 60_000);

    it("stops after 2 replacements that do not answer either, naming every address, and down leaves 0 billed", async () => {
      reset(["198.51.100.3", "198.51.100.4"]);
      const { dir, log, env } = deadRun("reroll-fail", "198\\.51\\.100\\.[234]");
      const r = await shAsync(install(dir), env);
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "t1-w1-r2 (198.51.100.4): SSH did not answer within 2 s: Connection closed by UNKNOWN port 65535. Replaced 2 times already; " +
          "addresses that did not answer: 198.51.100.2, 198.51.100.3, 198.51.100.4. Not going on (the machines are still billed: run down)",
      );
      expect(r.out).not.toContain("install: done");
      expect(installedOn(log)).toEqual([]);
      expect(instances.map((i) => i.id)).toEqual(["id-b1", "new-2"]);
      expect(lines(join(dir, "machines.tsv"))[2]).toBe("t1-w1-r2\tnew-2\t198.51.100.4\tworker\tams");
      const down = await shAsync(["down", "--run-dir", dir], env);
      expect(down.code, down.err).toBe(0);
      expect(down.out).toContain("machines still billed for run t1: 0");
      expect(instances).toEqual([]);
      const count = await shAsync(["count", "--run-dir", dir], env);
      expect(count.out.trim()).toBe("0");
    }, 60_000);

    it("lists a replacement by its label too, when the run's tag is missing (as on 11-30), so down deletes it", async () => {
      reset([]);
      instances = [{ ...machine("new-9", "t1-w1-r2", "198.51.100.9", "ams"), tags: [] }, machine("x", "t1-w1-old", "198.51.100.8", "ams")];
      instances[1].tags = [];
      const { dir, env } = deadRun("reroll-label", "none");
      const count = await shAsync(["count", "--run-dir", dir], env);
      expect(count.out.trim()).toBe("1");
    }, 60_000);
  });

  // b3-0f (12-06): the bootstrap machine's per-IP limit (30 new connections
  // a minute, burst 20) dropped 395 SYNs from the one worker IP its ten
  // nodes share; 0 connections. install now lets the run's workers past it.
  describe("install lets the run's workers past the bootstrap machines' per-IP limits (T-252 b3-0f)", () => {
    const NFT_BIN = join(ROOT, "fake-nft-bin");
    // The input chain as `nft -a list chain inet rotifer input` printed it on
    // b3-0f-b1 (results/b3-0f-b1/diag/bootstrap.txt), with handles.
    const CHAIN = [
      "table inet rotifer { # handle 1",
      "\tchain input { # handle 2",
      "\t\ttype filter hook input priority filter; policy drop;",
      '\t\tiif "lo" accept # handle 10',
      "\t\tct state invalid drop # handle 11",
      "\t\tct state established,related accept # handle 12",
      "\t\tip protocol icmp accept # handle 13",
      "\t\tmeta l4proto ipv6-icmp accept # handle 14",
      "\t\ttcp dport 22 accept # handle 15",
      '\t\ttcp dport 19000 ct state new add @p2p_conn { ip saddr ct count over 20 } update @p2p_dropped { ip saddr } counter name "p2p_conn_drops" drop # handle 16',
      '\t\ttcp dport 19000 ct state new update @p2p_rate { ip saddr limit rate over 30/minute burst 20 packets } update @p2p_dropped { ip saddr } counter name "p2p_rate_drops" drop # handle 17',
      "\t\tmeta nfproto ipv4 tcp dport 19000 accept # handle 18",
      "\t}",
      "}",
      "",
    ].join("\n");
    const WORKERS = ["198.51.100.2", "198.51.100.4", "198.51.100.5"];

    beforeAll(() => {
      mkdirSync(NFT_BIN, { recursive: true });
      // nft over one chain kept in $NFT_CHAIN: list it, delete a rule by
      // handle, insert a rule before a handle (`insert ... position H`).
      writeFileSync(
        join(NFT_BIN, "nft"),
        [
          "#!/bin/bash",
          'f="$NFT_CHAIN"',
          'case "$*" in',
          '"-a list chain inet rotifer input") cat "$f" ;;',
          '"delete rule inet rotifer input handle "*) h="${!#}"; grep -v " # handle $h\\$" "$f" >"$f.new"; mv "$f.new" "$f" ;;',
          '"-f -") while IFS= read -r line; do',
          '  [[ "$line" =~ ^insert\\ rule\\ inet\\ rotifer\\ input\\ position\\ ([0-9]+)\\ (.*)$ ]] || { echo "fake nft: cannot parse: $line" >&2; exit 1; }',
          '  h="${BASH_REMATCH[1]}" rule="${BASH_REMATCH[2]}"',
          '  grep -q " # handle $h\\$" "$f" || { echo "Error: Could not process rule: No such file or directory" >&2; exit 1; }',
          '  n=$(( $(cat "$f.next" 2>/dev/null || echo 100) + 1 )); echo "$n" >"$f.next"',
          '  awk -v h=" # handle $h" -v r="\t\t$rule # handle $n" \'substr($0, length($0) - length(h) + 1) == h { print r } { print }\' "$f" >"$f.new"; mv "$f.new" "$f"',
          "done ;;",
          '*) echo "fake nft: unexpected: $*" >&2; exit 1 ;;',
          "esac",
          "",
        ].join("\n"),
      );
      chmodSync(join(NFT_BIN, "nft"), 0o755);
    });

    /** A run with two bootstrap machines and three workers. */
    function bigRun(tag: string, workerIp = WORKERS[0]) {
      const c = cloudRun(tag);
      writeFileSync(
        join(c.dir, "machines.tsv"),
        "name\tid\tip\trole\tregion\n" +
          "t1-b1\tid-b1\t198.51.100.1\tbootstrap\tfra\n" +
          `t1-w1\tid-w1\t${workerIp}\tworker\tams\n` +
          "t1-b2\tid-b2\t198.51.100.3\tbootstrap\tfra\n" +
          `t1-w2\tid-w2\t${WORKERS[1]}\tworker\tams\n` +
          `t1-w3\tid-w3\t${WORKERS[2]}\tworker\tams\n`,
      );
      return c;
    }
    /** Runs an allow script on a chain like b3-0f-b1's; the chain after it. */
    function onChain(script: string, chainFile: string, chain = CHAIN) {
      if (!existsSync(chainFile)) writeFileSync(chainFile, chain);
      const r = spawnSync("bash", ["-c", script], {
        env: { ...process.env, PATH: `${NFT_BIN}:${process.env.PATH}`, NFT_CHAIN: chainFile },
        encoding: "utf-8",
      });
      return { code: r.status, err: r.stderr, rules: readFileSync(chainFile, "utf-8").trim().split("\n") };
    }

    it("each bootstrap machine gets one rule accepting every worker on the bootstrap port, before the per-IP limits", () => {
      const { dir, log, env } = bigRun("allow");
      const r = sh("loadtest.sh", install(dir), env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("install: t1-b1 lets 3 worker(s) past its per-IP limits on port 19000");
      expect(r.out).toContain("install: t1-b2 lets 3 worker(s) past its per-IP limits on port 19000");
      const args = lines(join(log, "ssh.args"));
      const all = scripts(log);
      const allows = all.map((s, i) => ({ s, to: args[i] })).filter((x) => x.s.includes("insert rule inet rotifer input"));
      expect(allows.map((x) => x.to.match(/root@([0-9.]+)/)?.[1])).toEqual(["198.51.100.1", "198.51.100.3"]);
      // After the deploy package's install, which rebuilds the table.
      const lastInstall = all.map((s) => s.includes("./install.sh")).lastIndexOf(true);
      expect(all.indexOf(allows[0].s)).toBeGreaterThan(lastInstall);
      const { code, err, rules } = onChain(allows[0].s, join(dir, "chain"));
      expect(code, err).toBe(0);
      const at = (re: RegExp) => rules.findIndex((l) => re.test(l));
      const allow = at(/rotifer-loadtest-workers/);
      expect(allow, "the allow rule is in the chain").toBeGreaterThan(0);
      expect(allow).toBeLessThan(at(/p2p_conn_drops/));
      expect(allow).toBeLessThan(at(/p2p_rate_drops/));
      expect(allow, "after SSH and the invalid-state drop").toBeGreaterThan(at(/tcp dport 22 accept/));
      for (const ip of WORKERS) expect(rules[allow]).toContain(ip);
      expect(rules[allow]).not.toContain("198.51.100.1");
      expect(rules[allow]).toMatch(/ip saddr \{ [^}]+ \} tcp dport 19000 counter accept comment "rotifer-loadtest-workers"/);
    });

    it("install again replaces the rule instead of adding a second", () => {
      const { dir, log, env } = bigRun("allow-twice");
      expect(sh("loadtest.sh", install(dir), env).code).toBe(0);
      const allow = scripts(log).find((s) => s.includes("insert rule inet rotifer input"))!;
      const chain = join(dir, "chain");
      expect(onChain(allow, chain).code).toBe(0);
      const again = onChain(allow, chain);
      expect(again.code, again.err).toBe(0);
      expect(again.rules.filter((l) => l.includes("rotifer-loadtest-workers"))).toHaveLength(1);
    });

    it("the rule fails, and says so, on a chain without the per-IP limit rules", () => {
      const { dir, log, env } = bigRun("allow-nolimit");
      expect(sh("loadtest.sh", install(dir), env).code).toBe(0);
      const allow = scripts(log).find((s) => s.includes("insert rule inet rotifer input"))!;
      const plain = CHAIN.split("\n").filter((l) => !l.includes("p2p_")).join("\n");
      const r = onChain(allow, join(dir, "chain"), plain);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("no per-IP limit rule (p2p_conn_drops)");
    });

    it("install stops before installing anything when a worker has no IPv4 address", () => {
      const { dir, log, env } = bigRun("allow-noip", "");
      const r = sh("loadtest.sh", install(dir), env);
      expect(r.code).toBe(1);
      expect(r.err).toContain("worker t1-w1 has no IPv4 address in machines.tsv");
      expect(scripts(log).some((s) => s.includes("apt-get")), "nothing installed").toBe(false);
    });

    it("install fails, naming the machine, when a bootstrap machine refuses the rule", () => {
      const { dir, env } = bigRun("allow-fail");
      const r = sh("loadtest.sh", install(dir), { ...env, FAKE_FAIL_ON: "insert rule inet rotifer input" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("could not let the workers past the per-IP limits on t1-b1");
      expect(r.out).not.toContain("install: done on every machine");
    });
  });

  // b3-0g (12-06): the allow rule counted 575 SYNs and none got an answer:
  // past table inet rotifer, something else on the input hook dropped them.
  describe("another firewall on a bootstrap machine's input hook (T-252 b3-0g)", () => {
    const ruleset = (tag: string, text: string) => {
      const f = join(ROOT, `ruleset-${tag}`);
      writeFileSync(f, text);
      return f;
    };
    const nodeStarted = (log: string) =>
      existsSync(join(log, "ssh.args")) && scripts(log).some((x) => /node-host\.sh" start/.test(x));

    it("start fails on ufw's default deny, naming the table, the chain and the policy, and starts no node", () => {
      const c = cloudRun("fw-ufw", "CLI=/usr/local/bin/rotifer\n");
      const r = sh("loadtest.sh", start(c.dir, "19100"), { ...c.env, FAKE_RULESET: ruleset("ufw", UFW) });
      expect(r.code).toBe(1);
      expect(r.err).toContain("start: another firewall on a bootstrap machine drops TCP port 19000 before any node can connect");
      expect(r.err).toContain("t1-b1:\n    table ip filter, chain INPUT: policy drop");
      expect(r.err).toContain("(no rule in table ip filter accepts tcp dport 19000)");
      expect(r.err).toContain("Nothing was changed");
      expect(r.err, "IPv6 tables cannot drop the IPv4 port").not.toContain("table ip6 filter");
      expect(r.err, "deploy/p2p-server's own table is not reported").not.toContain("inet rotifer,");
      expect(nodeStarted(c.log), "no node started").toBe(false);
    });

    it("install fails on it too, after installing and adding the allow rule", () => {
      const c = cloudRun("fw-install");
      const r = sh("loadtest.sh", install(c.dir), { ...c.env, FAKE_RULESET: ruleset("ufw-i", UFW) });
      expect(r.code).toBe(1);
      expect(r.err).toContain("install: another firewall on a bootstrap machine drops TCP port 19000");
      expect(r.out).toContain("install: t1-b1 lets 1 worker(s) past its per-IP limits on port 19000");
      expect(r.out).not.toContain("install: done on every machine");
      // ufw's own rules aside (install lets the port through ufw since b3-0h),
      // nothing sent to the machine disables ufw or touches that table.
      expect(scripts(c.log).some((x) => /ufw disable|delete table ip filter|flush/.test(x))).toBe(false);
    });

    for (const [what, text, says] of [
      ["a distribution's inet filter table with policy drop",
        `${ROTIFER_TABLE}table inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n\t\ttcp dport 22 accept\n\t}\n}\n`,
        "table inet filter, chain input: policy drop"],
      ["a reject rule for the port in a policy-accept chain",
        `${ROTIFER_TABLE}table ip extra {\n\tchain in {\n\t\ttype filter hook input priority 10; policy accept;\n\t\ttcp dport { 19000, 19001 } counter packets 3 bytes 180 reject with tcp reset\n\t}\n}\n`,
        "table ip extra, chain in: tcp dport { 19000, 19001 } counter packets 3 bytes 180 reject with tcp reset"],
    ] as const) {
      it(`start fails on ${what}`, () => {
        const c = cloudRun(`fw-${what.length}`, "CLI=/usr/local/bin/rotifer\n");
        const r = sh("loadtest.sh", start(c.dir, "19100"), { ...c.env, FAKE_RULESET: ruleset(`bad-${what.length}`, text) });
        expect(r.code).toBe(1);
        expect(r.err).toContain(says);
        expect(nodeStarted(c.log)).toBe(false);
      });
    }

    for (const [what, text] of [
      ["only deploy/p2p-server's table", ROTIFER_TABLE],
      ["ufw with the port allowed", ROTIFER_TABLE + ufwTable("ip", ["meta l4proto tcp tcp dport 19000 counter packets 0 bytes 0 accept"])],
      ["ufw with a port range allowed", ROTIFER_TABLE + ufwTable("ip", ["meta l4proto tcp tcp dport 19000-19200 counter packets 0 bytes 0 accept"])],
      ["ufw with a port set allowed", ROTIFER_TABLE + ufwTable("ip", ["tcp dport { 22, 19000 } accept"])],
      ["ufw with the port allowed to one address", ROTIFER_TABLE + ufwTable("ip", ["ip daddr 45.76.93.21 tcp dport 19000 counter packets 0 bytes 0 accept"])],
      ["ufw on IPv6 only", ROTIFER_TABLE + ufwTable("ip6")],
      ["Ubuntu's default inet filter table (no policy)", `${ROTIFER_TABLE}table inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter;\n\t}\n}\n`],
      ["a drop rule limited to another port", `${ROTIFER_TABLE}table ip extra {\n\tchain in {\n\t\ttype filter hook input priority 10; policy accept;\n\t\ttcp dport 25 drop\n\t\tct state invalid drop\n\t}\n}\n`],
    ] as const) {
      it(`start goes on with ${what}`, () => {
        const c = cloudRun(`fw-ok-${what.length}`, "CLI=/usr/local/bin/rotifer\n");
        const r = sh("loadtest.sh", start(c.dir, "19100"), { ...c.env, FAKE_RULESET: ruleset(`ok-${what.length}`, text) });
        expect(r.code, r.err).toBe(0);
        expect(r.out).toContain("start: nodes connected: t1-w1 10/10");
      });
    }

    it("start fails when deploy/p2p-server's own table is not loaded", () => {
      const c = cloudRun("fw-none", "CLI=/usr/local/bin/rotifer\n");
      const r = sh("loadtest.sh", start(c.dir, "19100"), { ...c.env, FAKE_RULESET: ruleset("empty", "") });
      expect(r.code).toBe(1);
      expect(r.err).toContain("t1-b1 has no 'table inet rotifer'");
    });

    it("fetch brings back firewall.txt from every machine, and it reads differently with and without ufw", () => {
      const c = cloudRun("fw-diag");
      expect(sh("loadtest.sh", ["fetch", "--run-dir", c.dir], c.env).code).toBe(0);
      const args = lines(join(c.log, "ssh.args"));
      const fw = scripts(c.log).map((s, i) => ({ s, to: args[i] })).filter((x) => x.s.includes("## ufw status verbose"));
      expect(fw.map((x) => x.to.match(/root@([0-9.]+)/)?.[1]).sort()).toEqual(["198.51.100.1", "198.51.100.2"]);
      // Run that script on two machines, with stand-ins for the commands.
      const machine = (tag: string, tools: Record<string, string>) => {
        const home = join(ROOT, `fw-home-${tag}`);
        const bin = join(home, "bin");
        mkdirSync(bin, { recursive: true });
        for (const [cmd, out] of Object.entries(tools)) {
          writeFileSync(join(bin, cmd), `#!/bin/bash\ncat <<'OUT'\n${out}OUT\n`);
          chmodSync(join(bin, cmd), 0o755);
        }
        const r = spawnSync("bash", ["-c", fw[0].s], { env: { PATH: `${bin}:/usr/bin:/bin`, MACHINE_HOME: home }, encoding: "utf-8" });
        expect(r.status, r.stderr).toBe(0);
        return readFileSync(join(home, "lt-out", "diag", "firewall.txt"), "utf-8");
      };
      const nstat = "IpInReceives 1200 0.0\nTcpExtListenDrops 0 0.0\nTcpExtListenOverflows 0 0.0\nTcpExtTCPReqQFullDrop 0 0.0\nTcpExtSyncookiesSent 0 0.0\n";
      const withUfw = machine("ufw", {
        nft: UFW,
        ufw: "Status: active\nLogging: on (low)\nDefault: deny (incoming), allow (outgoing), deny (routed)\n\nTo Action From\n22/tcp ALLOW IN Anywhere\n",
        "iptables-save": "*filter\n:INPUT DROP [0:0]\n-A INPUT -j ufw-before-input\nCOMMIT\n",
        "ip6tables-save": "*filter\n:INPUT DROP [0:0]\nCOMMIT\n",
        ss: "",
        nstat,
      });
      const without = machine("plain", { nft: ROTIFER_TABLE, ss: "", nstat });
      expect(withUfw).toContain("Status: active");
      expect(withUfw).toContain("table ip filter {");
      expect(withUfw).toContain(":INPUT DROP [0:0]");
      expect(without).toContain("(ufw: not present on this machine)");
      expect(without).toContain("(iptables-save: not present on this machine)");
      expect(without).toContain("(ip6tables-save: not present on this machine)");
      expect(without).not.toContain("table ip filter");
      for (const out of [withUfw, without]) {
        expect(out).toContain("table inet rotifer {");
        expect(out).toMatch(/## TCP sockets in SYN-RECV[^\n]*\n *0\n/);
        for (const k of ["TcpExtListenDrops 0", "TcpExtListenOverflows 0", "TcpExtTCPReqQFullDrop 0", "TcpExtSyncookiesSent 0"]) {
          expect(out).toContain(k);
        }
        expect(out, "only the four counters").not.toContain("IpInReceives");
      }
      expect(withUfw).not.toEqual(without);
    });
  });

  // b3-0h (12-06): ufw on (deny incoming, only 22/tcp), on the bootstrap
  // machine and the worker; and the allow rule failed with no reason shown.
  describe("install lets the run's ports through ufw, and says why a remote step failed (T-252 b3-0h)", () => {
    // Stand-in machines: this ssh runs the ufw step, the allow rule and the
    // firewall check for real, on stand-in ufw and nft that keep each
    // machine's state under FAKE_LOG/m-<ip>. Every other script is logged
    // and succeeds, as with the fake ssh above.
    const MBIN = join(ROOT, "fake-machine-ssh");
    const NFT_DIR = join(ROOT, "fake-machine-nft");
    const UFW_DIR = join(ROOT, "fake-machine-ufw");
    const CHAIN = [
      "table inet rotifer { # handle 1",
      "\tchain input { # handle 2",
      "\t\ttype filter hook input priority filter; policy drop;",
      '\t\tiif "lo" accept # handle 10',
      "\t\tct state invalid drop # handle 11",
      "\t\tct state established,related accept # handle 12",
      "\t\ttcp dport 22 accept # handle 15",
      '\t\ttcp dport 19000 ct state new add @p2p_conn { ip saddr ct count over 20 } update @p2p_dropped { ip saddr } counter name "p2p_conn_drops" drop # handle 16',
      '\t\ttcp dport 19000 ct state new update @p2p_rate { ip saddr limit rate over 30/minute burst 20 packets } update @p2p_dropped { ip saddr } counter name "p2p_rate_drops" drop # handle 17',
      "\t\tmeta nfproto ipv4 tcp dport 19000 accept # handle 18",
      "\t}",
      "}",
      "",
    ].join("\n");

    beforeAll(() => {
      for (const d of [MBIN, NFT_DIR, UFW_DIR]) mkdirSync(d, { recursive: true });
      const file = (path: string, body: string[]) => {
        writeFileSync(path, [...body, ""].join("\n"));
        chmodSync(path, 0o755);
      };
      file(join(MBIN, "ssh"), [
        "#!/bin/bash",
        'n=$(( $(cat "$FAKE_LOG/n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE_LOG/n"',
        "printf '%s\\n' \"$*\" >>\"$FAKE_LOG/ssh.args\"",
        'cat >"$FAKE_LOG/ssh.$n.stdin"',
        'for a in "$@"; do case "$a" in root@*) ip="${a#root@}" ;; esac; done',
        'm="$FAKE_LOG/m-$ip"; mkdir -p "$m"',
        'if grep -qE "^# loadtest (ufw|firewall check)|insert rule inet rotifer input" "$FAKE_LOG/ssh.$n.stdin"; then',
        `  p="${NFT_DIR}"; [ -f "$m/ufw-status" ] && p="$p:${UFW_DIR}"`,
        '  M="$m" PATH="$p:/usr/bin:/bin" bash "$FAKE_LOG/ssh.$n.stdin"; exit $?',
        "fi",
        "exit 0",
      ]);
      file(join(MBIN, "scp"), ["#!/bin/bash", "exit 0"]);
      // ufw: status, and allow PORT/tcp or A:B/tcp; every call goes to $M/ufw.calls.
      // $M/ufw-ignore: allow says "Rule added" but keeps nothing.
      file(join(UFW_DIR, "ufw"), [
        "#!/bin/bash",
        'echo "$*" >>"$M/ufw.calls"',
        'case "$1" in',
        "status)",
        '  [ "$(cat "$M/ufw-status")" = active ] || { echo "Status: inactive"; exit 0; }',
        "  printf 'Status: active\\n\\nTo                         Action      From\\n--                         ------      ----\\n'",
        "  while read -r r; do printf '%-26s ALLOW       Anywhere\\n' \"$r\"; done <\"$M/ufw-rules\" ;;",
        "allow)",
        '  [ -f "$M/ufw-ignore" ] || grep -qxF "$2" "$M/ufw-rules" || echo "$2" >>"$M/ufw-rules"',
        '  echo "Rule added"; echo "Rule added (v6)" ;;',
        '*) echo "fake ufw: unexpected: $*" >&2; exit 1 ;;',
        "esac",
      ]);
      // nft over $M/chain; `list ruleset` adds ufw's ip filter table, built
      // from $M/ufw-rules, while ufw is active. $M/split: `list chain`
      // stops for 0.5 s after the per-IP limit rule, as a writer still
      // writing would. $M/kill-pipe: `list chain` dies of SIGPIPE.
      file(join(NFT_DIR, "nft"), [
        "#!/bin/bash",
        'f="$M/chain"',
        'case "$*" in',
        '"list ruleset")',
        '  cat "$f"',
        '  if [ "$(cat "$M/ufw-status" 2>/dev/null)" = active ]; then',
        "    printf 'table ip filter {\\n\\tchain INPUT {\\n\\t\\ttype filter hook input priority filter; policy drop;\\n\\t\\tcounter packets 0 bytes 0 jump ufw-user-input\\n\\t}\\n\\tchain ufw-user-input {\\n'",
        "    while read -r r; do r=\"${r%/tcp}\"; printf '\\t\\tmeta l4proto tcp tcp dport %s counter packets 0 bytes 0 accept\\n' \"${r/:/-}\"; done <\"$M/ufw-rules\"",
        "    printf '\\t}\\n}\\n'",
        "  fi ;;",
        '"-a list chain inet rotifer input")',
        '  [ -f "$M/kill-pipe" ] && kill -PIPE $$',
        '  if [ -f "$M/split" ]; then',
        "    n=$(grep -n p2p_conn_drops \"$f\" | cut -d: -f1)",
        '    printf "%s\\n" "$(head -n "$n" "$f")"; sleep 0.5; printf "%s\\n" "$(tail -n +"$((n + 1))" "$f")"',
        '  else cat "$f"; fi ;;',
        '"delete rule inet rotifer input handle "*) h="${!#}"; grep -v " # handle $h\\$" "$f" >"$f.new"; mv "$f.new" "$f" ;;',
        '"-f -") while IFS= read -r line; do',
        '  [[ "$line" =~ ^insert\\ rule\\ inet\\ rotifer\\ input\\ position\\ ([0-9]+)\\ (.*)$ ]] || { echo "fake nft: cannot parse: $line" >&2; exit 1; }',
        '  h="${BASH_REMATCH[1]}" rule="${BASH_REMATCH[2]}"',
        '  grep -q " # handle $h\\$" "$f" || { echo "Error: Could not process rule: No such file or directory" >&2; exit 1; }',
        "  awk -v h=\" # handle $h\" -v r=\"\\t\\t$rule # handle 100\" 'substr($0, length($0) - length(h) + 1) == h { print r } { print }' \"$f\" >\"$f.new\"; mv \"$f.new\" \"$f\"",
        "done ;;",
        '*) echo "fake nft: unexpected: $*" >&2; exit 1 ;;',
        "esac",
      ]);
    });

    type Machine = { ufw?: "active" | "inactive"; rules?: string[]; flags?: string[] };
    /** cloudRun's two machines on the stand-in ssh, ufw and nft. */
    function standIn(tag: string, boot: Machine, worker: Machine) {
      const c = cloudRun(tag);
      const m = (ip: string) => join(c.log, `m-${ip}`);
      for (const [ip, s] of [["198.51.100.1", boot], ["198.51.100.2", worker]] as const) {
        mkdirSync(m(ip), { recursive: true });
        if (s.ufw) {
          writeFileSync(join(m(ip), "ufw-status"), s.ufw);
          writeFileSync(join(m(ip), "ufw-rules"), (s.rules ?? []).map((r) => `${r}\n`).join(""));
        }
        for (const f of s.flags ?? []) writeFileSync(join(m(ip), f), "");
      }
      writeFileSync(join(m("198.51.100.1"), "chain"), CHAIN);
      const read = (ip: string, f: string) => (existsSync(join(m(ip), f)) ? lines(join(m(ip), f)) : []);
      return { ...c, env: { ...c.env, PATH: `${MBIN}:${process.env.PATH}` }, read };
    }
    const SSH_ONLY: Machine = { ufw: "active", rules: ["22/tcp"] };

    it("with ufw on and only SSH allowed, install lets the bootstrap port through ufw, and the firewall check passes", () => {
      const c = standIn("ufw-open", { ...SSH_ONLY }, { ...SSH_ONLY });
      const r = sh("loadtest.sh", install(c.dir), c.env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("install: t1-b1: ufw lets 19000/tcp in");
      expect(r.out).toContain("install: done on every machine");
      // Only that port: ufw stays on, SSH stays, nothing else is asked of ufw.
      expect(c.read("198.51.100.1", "ufw-rules")).toEqual(["22/tcp", "19000/tcp"]);
      expect(c.read("198.51.100.1", "ufw.calls").filter((x) => x !== "status")).toEqual(["allow 19000/tcp"]);
      expect(c.read("198.51.100.1", "ufw-status")).toEqual(["active"]);
      // The allow rule went in too, before the per-IP limits.
      const chain = c.read("198.51.100.1", "chain");
      const at = (re: RegExp) => chain.findIndex((l) => re.test(l));
      expect(at(/rotifer-loadtest-workers/)).toBeGreaterThan(0);
      expect(at(/rotifer-loadtest-workers/)).toBeLessThan(at(/p2p_conn_drops/));
    });

    it("a worker gets the range its nodes listen in, PORT_FROM..PORT_TO, and nothing else", () => {
      const c = standIn("ufw-worker", { ...SSH_ONLY }, { ...SSH_ONLY });
      const r = sh("loadtest.sh", install(c.dir), c.env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("install: t1-w1: ufw lets 19000:19200/tcp in");
      expect(c.read("198.51.100.2", "ufw-rules")).toEqual(["22/tcp", "19000:19200/tcp"]);
      expect(c.read("198.51.100.2", "ufw.calls").filter((x) => x !== "status")).toEqual(["allow 19000:19200/tcp"]);
    });

    it("where ufw is missing or inactive, install asks nothing of it", () => {
      const c = standIn("ufw-off", {}, { ufw: "inactive", rules: [] });
      const r = sh("loadtest.sh", install(c.dir), c.env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("install: t1-b1: ufw not present, nothing to open");
      expect(r.out).toContain("install: t1-w1: ufw not active, nothing to open");
      expect(c.read("198.51.100.2", "ufw.calls")).toEqual(["status"]);
      expect(readFileSync(join(c.log, "m-198.51.100.2", "ufw-rules"), "utf-8"), "no rule added").toBe("");
    });

    it("a ufw that does not keep the rule stops install, with the machine's own words", () => {
      const c = standIn("ufw-ignore", { ...SSH_ONLY, flags: ["ufw-ignore"] }, { ...SSH_ONLY });
      const r = sh("loadtest.sh", install(c.dir), c.env);
      expect(r.code).toBe(1);
      expect(r.err).toContain("could not let 19000/tcp through ufw on t1-b1: exit 1");
      expect(r.err).toContain("what t1-b1 wrote to stderr:\n    ufw status shows no ALLOW for 19000/tcp after ufw allow");
      expect(r.out).not.toContain("install: done on every machine");
    });

    it("a failed allow rule shows its exit status and what the machine wrote to stderr", () => {
      // The plain fake ssh: the allow rule's script exits 1, writing "failed here".
      const c = cloudRun("allow-err");
      const r = sh("loadtest.sh", install(c.dir), { ...c.env, FAKE_FAIL_ON: "insert rule inet rotifer input" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("could not let the workers past the per-IP limits on t1-b1: exit 1\n  what t1-b1 wrote to stderr:\n    failed here");
    });

    it("an allow rule whose nft dies of SIGPIPE says so, with the line and the command", () => {
      const c = standIn("allow-sigpipe", { flags: ["kill-pipe"] }, {});
      const r = sh("loadtest.sh", install(c.dir), c.env);
      expect(r.code).toBe(1);
      expect(r.err).toContain("could not let the workers past the per-IP limits on t1-b1: exit 141: a command was killed by SIGPIPE");
      expect(r.err).toMatch(/allow rule, line \d+: h="\$\(list \| awk [^\n]*\(exit 141\)/);
    });

    it("the allow rule goes in when nft is still writing after awk has the line it needs (b3-0h)", () => {
      const c = standIn("allow-split", { flags: ["split"] }, {});
      const r = sh("loadtest.sh", install(c.dir), c.env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("install: t1-b1 lets 1 worker(s) past its per-IP limits on port 19000");
      expect(c.read("198.51.100.1", "chain").some((l) => l.includes("rotifer-loadtest-workers"))).toBe(true);
    });
  });

  it("start refuses a bootstrap address or worker ports outside the firewall's range (fix 1)", () => {
    const a = cloudRun("start-boot", "CLI=/usr/local/bin/rotifer\n");
    const boot = sh("loadtest.sh", start(a.dir, "19100"), { ...a.env, FAKE_BOOT_PORT: "9878" });
    expect(boot.code).toBe(1);
    expect(boot.err).toContain("t1-b1 listens on port 9878, outside the firewall's 19000..19200");
    expect(scripts(a.log).some((x) => x.includes("node-host.sh\" start")), "no node started").toBe(false);
    const b = cloudRun("start-workers", "CLI=/usr/local/bin/rotifer\n");
    // 19195..19204: the last 4 are not opened.
    const workers = sh("loadtest.sh", start(b.dir, "19195"), b.env);
    expect(workers.code).toBe(1);
    expect(workers.err).toContain("19195..19204, outside the firewall's 19000..19200");
    expect(existsSync(join(b.log, "ssh.args")), "nothing started").toBe(false);
    const c = cloudRun("start-ok", "CLI=/usr/local/bin/rotifer\n");
    const ok = sh("loadtest.sh", start(c.dir, "19100"), c.env);
    expect(ok.code, ok.err).toBe(0);
  });

  it("run never searches from the node that published the gene (T-252 b3-0i: 12 of 120 did)", () => {
    // One worker with two nodes: every search is on the publisher's machine,
    // so a pick that may land on the publisher does so half the time and
    // twelve announcements catch it (chance of missing it: 1 in 4096).
    const { dir, log, env } = cloudRun("run-pick");
    const r = sh("loadtest.sh", ["run", "--run-dir", dir, "--announcements", "12", "--interval-seconds", "1",
      "--collect-seconds", "30", "--settle-seconds", "0"], { ...env, FAKE_NODES: "2" });
    expect(r.code, r.err).toBe(0);
    const nodeOf = (s: string, cmd: string) => s.match(new RegExp(`'${cmd}' '--node' '(\\d+)'`))?.[1];
    const pairs: [string, string][] = [];
    let pub: string | undefined;
    for (const s of scripts(log)) {
      pub = nodeOf(s, "announce") ?? pub;
      const searched = nodeOf(s, "search");
      if (searched) pairs.push([pub!, searched]);
    }
    expect(pairs).toHaveLength(12);
    for (const [p, s] of pairs) expect(s, `announced on node ${p}, searched on node ${s}`).not.toBe(p);
  }, 60_000);

  describe("run's burst and churn (T-252 step 2)", () => {
    const burstChurn = [
      "--burst-announcements", "5", "--burst-seconds", "2", "--burst-after-seconds", "1",
      "--churn-percent", "20", "--churn-down-seconds", "3", "--churn-after-seconds", "1",
    ];
    const runArgs = (dir: string, extra: string[]) => [
      "run", "--run-dir", dir, "--announcements", "6", "--interval-seconds", "1", "--collect-seconds", "30", "--settle-seconds", "0", ...extra,
    ];
    const arg = (s: string, name: string) => s.match(new RegExp(`'--${name}' '([^']*)'`))?.[1];

    it("publishes the burst beside the regular ones, stops 20 % of the nodes and starts them again, and uses none while down", () => {
      const { dir, log, env } = cloudRun("run-burst-churn", "CLI=/usr/local/bin/rotifer\n");
      const r = sh("loadtest.sh", runArgs(dir, burstChurn), { ...env, FAKE_NODES: "10" });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("run: 6 announcement(s) published");
      expect(r.out).toContain("run: burst: 5 announcement(s) published");
      const all = scripts(log);
      const announces = all.filter((x) => /'announce'/.test(x));
      // 6 regular, 5 burst, each marked; burst genes numbered apart, so none is published twice.
      expect(announces.filter((x) => arg(x, "round") === "regular").map((x) => arg(x, "gene"))).toEqual(
        [1, 2, 3, 4, 5, 6].map((k) => `lt-t1-${k}`),
      );
      expect(announces.filter((x) => arg(x, "round") === "burst").map((x) => arg(x, "gene"))).toEqual(
        [1, 2, 3, 4, 5].map((k) => `lt-t1-burst-${k}`),
      );
      // Only the regular ones are looked up.
      expect(all.filter((x) => /'search'/.test(x))).toHaveLength(6);
      // 20 % of 10 nodes: 2, stopped and then started again, the same ones, with the run's CLI.
      const stops = all.filter((x) => /'stop-nodes'/.test(x));
      const starts = all.filter((x) => /'start-nodes'/.test(x));
      expect(stops).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(arg(stops[0], "cli")).toBe("/usr/local/bin/rotifer");
      const churned = arg(stops[0], "nodes")!.split(",");
      expect(churned).toHaveLength(2);
      expect(arg(starts[0], "nodes")).toBe(arg(stops[0], "nodes"));
      expect(readFileSync(join(dir, "churn.plan"), "utf-8")).toBe(`t1-w1\t198.51.100.2\t${churned.join(",")}\n`);
      // Between the stop and the start no announcement or search is on a stopped node.
      const iStop = all.indexOf(stops[0]);
      const iStart = all.indexOf(starts[0]);
      expect(iStop).toBeLessThan(iStart);
      for (const x of all.slice(iStop, iStart)) {
        if (/'announce'|'search'/.test(x)) expect(churned, x).not.toContain(arg(x, "node"));
      }
    }, 60_000);

    /** ssh call i's [start, end] in ms (FAKE_TIMES). */
    const span = (log: string, i: number) => readFileSync(join(log, `ssh.${i + 1}.time`), "utf-8").trim().split(" ").map(Number);
    const burstStarts = (log: string) =>
      scripts(log)
        .map((x, i) => [x, i] as const)
        .filter(([x]) => /'announce'/.test(x) && arg(x, "round") === "burst")
        .map(([, i]) => span(log, i)[0]);
    const paceArgs = (dir: string) => [
      "run", "--run-dir", dir, "--announcements", "1", "--interval-seconds", "1", "--collect-seconds", "60", "--settle-seconds", "0",
      "--burst-announcements", "6", "--burst-seconds", "3", "--burst-after-seconds", "1",
    ];

    it("publishes the burst in the background, so it keeps its pace though each call takes 1 s; plan.jsonl says what was set (rehearsal 12-12)", () => {
      // Set: 6 in 3 s, one every 0.5 s, 2.5 s first to last. One at a time,
      // each ssh call 1 s, they would take at least 5 s.
      const { dir, log, env } = cloudRun("run-burst-pace");
      const r = sh("loadtest.sh", paceArgs(dir), { ...env, FAKE_SSH_DELAY: "1", FAKE_TIMES: "1" });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("run: burst: 6 announcement(s) published");
      const starts = burstStarts(log);
      expect(starts).toHaveLength(6);
      expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(4000);
      const plan = readFileSync(join(dir, "plan.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
      expect(plan).toHaveLength(1);
      expect(plan[0].burst).toMatchObject({ announcements: 6, seconds: 3 });
      expect(plan[0].burst.startAtMs).toBeGreaterThan(Date.now() - 120_000);
      // The regular announcement (three calls, 3 s from the start) runs in
      // the background too: the burst, due 1 s in, is not held back by it.
      expect(Math.min(...starts) - plan[0].burst.startAtMs).toBeLessThan(1500);
    }, 60_000);

    it("LOADTEST_BURST_JOBS caps the burst publications at once: with 1 it falls behind as before", () => {
      const { dir, log, env } = cloudRun("run-burst-one");
      const r = sh("loadtest.sh", paceArgs(dir), { ...env, FAKE_SSH_DELAY: "1", FAKE_TIMES: "1", LOADTEST_BURST_JOBS: "1" });
      expect(r.code, r.err).toBe(0);
      const starts = burstStarts(log);
      expect(starts).toHaveLength(6);
      expect(Math.max(...starts) - Math.min(...starts)).toBeGreaterThanOrEqual(5000);
      const bad = sh("loadtest.sh", paceArgs(dir), { ...env, LOADTEST_BURST_JOBS: "0" });
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("LOADTEST_BURST_JOBS must be a whole number of 1 or more");
    }, 60_000);

    it("stops the churned nodes only when no collection round runs, and starts none meanwhile: the stop samples them (rehearsal 12-12)", () => {
      // Each collect call takes 3 s; churn is due 1 s in, inside the first round.
      const { dir, log, env } = cloudRun("run-churn-round", "CLI=/usr/local/bin/rotifer\n");
      const r = sh(
        "loadtest.sh",
        [
          "run", "--run-dir", dir, "--announcements", "1", "--interval-seconds", "1", "--collect-seconds", "1", "--settle-seconds", "0",
          "--churn-percent", "20", "--churn-down-seconds", "2", "--churn-after-seconds", "1",
        ],
        { ...env, FAKE_NODES: "10", FAKE_COLLECT_SECONDS: "3", FAKE_TIMES: "1" },
      );
      expect(r.code, r.err).toBe(0);
      const all = scripts(log);
      const of = (re: RegExp) => all.map((x, i) => [x, i] as const).filter(([x]) => re.test(x)).map(([, i]) => span(log, i));
      const stops = of(/'stop-nodes'/);
      const collects = of(/'collect'/);
      expect(stops).toHaveLength(1);
      expect(collects.length).toBeGreaterThanOrEqual(2);
      const [s0, s1] = stops[0];
      for (const [a, b] of collects) expect(b <= s0 || a >= s1, `collect ${a}–${b} overlaps the stop ${s0}–${s1}`).toBe(true);
    }, 60_000);

    // The two below are deterministic: what they guard happens every run,
    // not by chance (acceptance of #671, N6 and N13: undoing either fix left
    // every test green).
    const churnArgs = (dir: string, collectSeconds: string) => [
      "run", "--run-dir", dir, "--announcements", "1", "--interval-seconds", "1", "--collect-seconds", collectSeconds, "--settle-seconds", "0",
      "--churn-percent", "20", "--churn-down-seconds", "1", "--churn-after-seconds", "1",
    ];
    const callsOf = (log: string) => {
      const all = scripts(log);
      return (re: RegExp) => all.map((x, i) => [x, i] as const).filter(([x]) => re.test(x)).map(([, i]) => span(log, i));
    };

    it("starts the churn stop only once the publications sent before churn was due have ended (#671 N6)", () => {
      // The one regular announcement goes out at the start and its announce
      // call takes 4 s; churn is due 1 s in. Stopping then would stop nodes
      // under a publication still running (publishing is in the background).
      const { dir, log, env } = cloudRun("run-churn-inflight", "CLI=/usr/local/bin/rotifer\n");
      const r = sh("loadtest.sh", churnArgs(dir, "60"), {
        ...env, HOME: join(dir, "home"), FAKE_NODES: "10", FAKE_TIMES: "1", FAKE_SLOW_RE: "'announce'", FAKE_SLOW_SECONDS: "4",
      });
      expect(r.code, r.err).toBe(0);
      const of = callsOf(log);
      const stops = of(/'stop-nodes'/);
      // The announcement's three calls: announce, its gene ID looked up, the search.
      const publication = of(/'announce'|'search'|select\(\.gene ==/);
      expect(stops).toHaveLength(1);
      expect(publication).toHaveLength(3);
      const [s0] = stops[0];
      for (const [a, b] of publication) expect(b, `publication call ${a}–${b} still ran when the stop began at ${s0}`).toBeLessThanOrEqual(s0);
    }, 60_000);

    it("starts no collection round while the churn stop is pending or running (#671 N13)", () => {
      // Rounds are due every 1 s and quick. The announce and the stop each
      // take 3 s, so the stop is pending (waiting for the announcement) from
      // 1 s to about 3 s in, then runs about 3 s: a round started in that
      // time would write the nodes' received.jsonl beside the stop's sample.
      const { dir, log, env } = cloudRun("run-churn-norounds", "CLI=/usr/local/bin/rotifer\n");
      const r = sh("loadtest.sh", churnArgs(dir, "1"), {
        ...env, HOME: join(dir, "home"), FAKE_NODES: "10", FAKE_TIMES: "1", FAKE_SLOW_RE: "'announce'|'stop-nodes'", FAKE_SLOW_SECONDS: "3",
      });
      expect(r.code, r.err).toBe(0);
      const of = callsOf(log);
      const [announce] = of(/'announce'/);
      const stops = of(/'stop-nodes'/);
      expect(stops).toHaveLength(1);
      // Churn is due 1 s after run starts, and run starts before the announce call.
      const due = announce[0] + 1000;
      const [s0, s1] = stops[0];
      // Pending a while: the stop began after the announce call ended.
      expect(s0).toBeGreaterThanOrEqual(announce[1]);
      const inside = of(/'collect'/).filter(([a]) => a >= due && a <= s1);
      expect(inside, `collect calls started between churn due (${due}) and the stop's end (${s1})`).toEqual([]);
      // Rounds did run before and after.
      expect(of(/'collect'/).length).toBeGreaterThanOrEqual(2);
    }, 60_000);

    it("refuses a burst or churn asked for by halves, before publishing", () => {
      const { dir, log, env } = cloudRun("run-burst-half", "CLI=/usr/local/bin/rotifer\n");
      const r = sh("loadtest.sh", runArgs(dir, ["--burst-announcements", "5"]), env);
      expect(r.code).toBe(1);
      expect(r.err).toContain("pass all of --burst-announcements --burst-seconds --burst-after-seconds or none of them");
      const c = sh("loadtest.sh", runArgs(dir, ["--churn-percent", "20", "--churn-after-seconds", "1"]), env);
      expect(c.code).toBe(1);
      expect(c.err).toContain("pass all of --churn-percent --churn-down-seconds --churn-after-seconds or none of them");
      expect(existsSync(join(log, "ssh.args")) ? scripts(log).filter((x) => /'announce'/.test(x)) : []).toHaveLength(0);
    });

    it("refuses a run whose churn would end inside the fetch margin, though the regular announcements fit", () => {
      // 20 minutes to the deadline, 15 of them the fetch margin: 5 left. The
      // regular announcements take 5 s; churn after 400 s for 10 s does not fit.
      const deadline = Date.now() + 20 * 60_000;
      const { dir, log, env } = cloudRun("run-churn-late", `CLI=/usr/local/bin/rotifer\nDEADLINE_MS=${deadline}\n`);
      const r = sh("loadtest.sh", runArgs(dir, ["--churn-percent", "20", "--churn-down-seconds", "10", "--churn-after-seconds", "400"]), env);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Nothing was published");
      expect(existsSync(join(log, "ssh.args")) ? scripts(log).filter((x) => /'announce'|'stop-nodes'/.test(x)) : []).toHaveLength(0);
    });
  });

  it("publish_one in a background subshell tries a new random search node each time (#671 N7)", () => {
    // run publishes in the background. In a background subshell that has read
    // $RANDOM itself (publish_one picks the search machine with it), bash 3.2
    // gives "$RANDOM" written inside a command substitution the same value
    // every time: all 50 tries picked one node, stopped or not. The node
    // picker is stubbed to record what it is handed and always name a node
    // that is down, so all 50 tries run; deterministic, not by chance.
    const dir = mkdtempSync(join(ROOT, "random-"));
    const got = join(dir, "picks");
    const body = [
      `eval "$(sed -n '/^publish_one() {/,/^}/p' "$0")"`,
      `pick_live() { printf 'w1\\t198.51.100.2\\t1\\n'; }`,
      "host_cmd() { :; }",
      `on() { printf 'v2:%064d\\n' 0; }`,
      "log() { :; }",
      `pick_search_node() { printf '%s\\n' "$4" >>"$PICKS"; echo 2; }`,
      `workers=($'w1\\tid-w1\\t198.51.100.2\\tworker'); nodes=10; DOWN=" w1#2 "; RUN_ID=t; REMOTE_OUT=out`,
      "publish_one regular g yes & wait",
    ].join("\n");
    const r = spawnSync("bash", ["-c", body, join(DIR, "loadtest.sh")], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, PICKS: got },
    });
    expect(r.status, r.stderr).toBe(0);
    const picks = readFileSync(got, "utf-8").trim().split("\n");
    expect(picks).toHaveLength(50);
    // 50 draws of $RANDOM (0..32767): all equal only if it did not move.
    expect(new Set(picks).size).toBeGreaterThan(1);
  });

  it("pick_search_node: any node but the publisher on its machine, any node elsewhere, none when it is alone", () => {
    const run = (body: string) =>
      spawnSync("bash", ["-c", `eval "$(sed -n '/^pick_search_node() {/,/^}/p' "$0")"; ${body}`, join(DIR, "loadtest.sh")], {
        encoding: "utf-8",
      });
    const pick = (args: string) => run(`pick_search_node ${args}`);
    // Every publisher 1..10, R 0..39, on the same machine and on another: one line "pub where node" each.
    const out = run(`for p in $(seq 10); do for r in $(seq 0 39); do for w in same other; do
      echo "$p $w $(pick_search_node "$p" 10 "$w" "$r")"; done; done; done`).stdout.trim().split("\n");
    expect(out).toHaveLength(800);
    for (let pub = 1; pub <= 10; pub++) {
      const picked = (where: string) => new Set(out.filter((l) => l.startsWith(`${pub} ${where} `)).map((l) => l.split(" ")[2]));
      const same = picked("same");
      const other = picked("other");
      const all = Array.from({ length: 10 }, (_, i) => String(i + 1));
      expect([...same].sort(), `publisher ${pub}, same machine`).toEqual(all.filter((n) => n !== String(pub)).sort());
      expect([...other].sort(), `publisher ${pub}, another machine`).toEqual(all.sort());
    }
    const alone = pick("1 1 same 7");
    expect(alone.status).not.toBe(0);
    expect(alone.stdout).toBe("");
    expect(pick("1 1 other 7").stdout.trim()).toBe("1");
  });

  it("install waits for ssh on every machine before using it (fix 2)", () => {
    const { dir, log, env } = cloudRun("wait");
    // The first 3 connections fail, as on 11-29 when sshd was not up yet.
    const r = sh("loadtest.sh", install(dir), { ...env, FAKE_SSH_FAIL: "3" });
    expect(r.code, r.err).toBe(0);
    const all = scripts(log);
    // Probes until ssh answers, then the install scripts run, each once.
    expect(all.filter((x) => x.includes("deploy/p2p-server"))).toHaveLength(1);
    expect(all.filter((x) => x.includes("@rotifer/playground@0.40.0"))).toHaveLength(1);
    expect(all.findIndex((x) => x.includes("apt-get")), "nothing is installed before ssh answers").toBeGreaterThan(3);
  });

  it("install gives up on ssh at the limit, naming the machine and the last error (fix 2)", () => {
    const { dir, log, env } = cloudRun("wait-never");
    const t0 = Date.now();
    const r = sh("loadtest.sh", install(dir), { ...env, FAKE_SSH_FAIL: "100000", LOADTEST_SSH_WAIT_SECONDS: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("t1-b1 (198.51.100.1): SSH did not answer within 1 s");
    expect(r.err).toContain("Connection closed by UNKNOWN port 65535");
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(scripts(log).some((x) => x.includes("apt-get")), "nothing installed").toBe(false);
  });

  it("ssh and scp use the run's own known_hosts, never the global one (fix 3)", () => {
    const { dir, log, env } = cloudRun("known-hosts");
    expect(sh("loadtest.sh", install(dir), env).code).toBe(0);
    expect(sh("loadtest.sh", ["fetch", "--run-dir", dir], env).code).toBe(0);
    const calls = [...lines(join(log, "ssh.args")), ...lines(join(log, "scp.args"))];
    expect(calls.length).toBeGreaterThan(2);
    for (const c of calls) {
      expect(c).toContain(`UserKnownHostsFile=${dir}/known_hosts`);
      expect(c).toContain("GlobalKnownHostsFile=/dev/null");
      expect(c).toContain("StrictHostKeyChecking=accept-new");
    }
  });

  it("ssh and scp reuse one connection per machine (optional 5)", () => {
    const { dir, log, env } = cloudRun("control");
    expect(sh("loadtest.sh", install(dir), env).code).toBe(0);
    expect(sh("loadtest.sh", ["fetch", "--run-dir", dir], env).code).toBe(0);
    for (const c of [...lines(join(log, "ssh.args")), ...lines(join(log, "scp.args"))]) {
      expect(c).toContain("ControlMaster=auto");
      expect(c).toMatch(/ControlPath=\/tmp\/rotifer-lt-\d+\/t1-%C/);
      expect(c).toContain("ControlPersist=");
    }
  });

  // 11-30, b3-0e: 0 connections all run long, and nothing came back from the
  // bootstrap machine to tell why. Fetch now runs diag everywhere and copies
  // from the bootstrap machine too (this replaces "fetch copies only from
  // workers", optional 4, which asserted the opposite).
  it("fetch brings back diagnostics from every machine, the bootstrap one included (T-252 b3-0e)", () => {
    const { dir, log, env } = cloudRun("fetch");
    writeFileSync(join(dir, "bootstrap.addrs"), "/ip4/198.51.100.1/tcp/19000/p2p/12D3KooWFake\n");
    const r = sh("loadtest.sh", ["fetch", "--run-dir", dir], env);
    expect(r.code, r.err).toBe(0);
    const scps = lines(join(log, "scp.args"));
    expect(scps.some((s) => s.includes("root@198.51.100.1:")), "from the bootstrap machine").toBe(true);
    expect(scps.some((s) => s.includes("root@198.51.100.2:")), "from the worker").toBe(true);
    const all = scripts(log);
    const boot = all.find((x) => x.includes("bootstrap.txt"));
    expect(boot, "a diag script on the bootstrap machine").toBeDefined();
    for (const what of ["rotifer-node-status", "nft list counters table inet rotifer", "nft list chain inet rotifer input",
      "ss -ltn", "sport = :19000", "journalctl -u rotifer-p2p", "grep -F 'rotifer-loadtest-workers'"]) {
      expect(boot, what).toContain(what);
    }
    const worker = all.find((x) => /node-host\.sh" +'diag'/.test(x));
    expect(worker, "node-host diag on the worker").toBeDefined();
    expect(worker).toContain("'--bootstrap' '/ip4/198.51.100.1/tcp/19000/p2p/12D3KooWFake'");
    expect(r.err).not.toContain("fetch failed");
  });

  it("start passes once every worker's nodes are connected, and says so (T-252 b3-0e)", () => {
    const c = cloudRun("connect-ok", "CLI=/usr/local/bin/rotifer\n");
    const r = sh("loadtest.sh", start(c.dir, "19100"), { ...c.env, LOADTEST_CONNECT_POLL_SECONDS: "0.2" });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("start: nodes connected: t1-w1 10/10");
    expect(existsSync(join(c.log, "scp.args")), "nothing fetched").toBe(false);
  });

  it("start goes on with a warning when only some nodes connected (T-252 b3-0e)", () => {
    const c = cloudRun("connect-some", "CLI=/usr/local/bin/rotifer\n");
    const r = sh("loadtest.sh", [...start(c.dir, "19100"), "--connect-seconds", "1"], {
      ...c.env, FAKE_CONNECTED: "4 10", LOADTEST_CONNECT_POLL_SECONDS: "0.2",
    });
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("not every node connected within 1 s: t1-w1 4/10");
  });

  for (const [probe, says] of [
    ["no-answer", "TCP from t1-w1 to 198.51.100.1:19000 gets no answer in 5 s: something on the way drops it"],
    ["refused", "TCP from t1-w1 to 198.51.100.1:19000 is refused: the machine answers, but nothing accepts on that port"],
    ["open", "TCP from t1-w1 to 198.51.100.1:19000 gets through, so the nodes' own dial or handshake fails"],
  ] as const) {
    it(`start fails when no node connects in time, and tells why: TCP ${probe} (T-252 b3-0e)`, () => {
      const c = cloudRun(`connect-none-${probe}`, "CLI=/usr/local/bin/rotifer\n");
      const t0 = Date.now();
      const r = sh("loadtest.sh", [...start(c.dir, "19100"), "--connect-seconds", "2"], {
        ...c.env, FAKE_CONNECTED: "0 10", FAKE_PROBE: probe, LOADTEST_CONNECT_POLL_SECONDS: "0.2",
      });
      expect(r.code).toBe(1);
      expect(Date.now() - t0, "within the connect check, not a 20-minute run").toBeLessThan(20_000);
      expect(r.err).toContain("no node connected within 2 s on: t1-w1 (connected of started: t1-w1 0/10)");
      expect(r.err).toContain(says);
      expect(r.err).toContain("run down");
      // It fetched the diagnostics before failing, the bootstrap machine's too.
      const scps = lines(join(c.log, "scp.args"));
      expect(scps.some((s) => s.includes("root@198.51.100.1:"))).toBe(true);
      expect(scripts(c.log).some((x) => x.includes("nft list counters table inet rotifer"))).toBe(true);
    });
  }

  describe("run with many workers keeps its schedule and stops before the machines' deadline (T-252 b3-1b)", () => {
    // b3-1b (12-07): 8 workers, each ssh call about 1.7 s through the run's
    // proxy. run collected every machine one after another (collect, then
    // clock: 16 calls, 43 s a round) and published at most one announcement
    // a round, so 10 s became 43 s; at 13:33 the machines shut down at their
    // 180-minute deadline with 231 of 360 published, before any fetch.
    const runAsync = (args: string[], env: Record<string, string>) =>
      new Promise<{ code: number; out: string; err: string; secs: number }>((resolve) => {
        const t0 = Date.now();
        const child = spawn("bash", [join(DIR, "loadtest.sh"), ...args], { env: { ...process.env, LOADTEST_TOKEN_FILE: "", ...env } });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? -1, out, err, secs: (Date.now() - t0) / 1000 });
        });
      });
    /** cloudRun with 8 workers instead of 1. */
    function eightWorkers(tag: string, extraEnv = "") {
      const c = cloudRun(tag, extraEnv);
      let tsv = "name\tid\tip\trole\tregion\nt1-b1\tid-b1\t198.51.100.1\tbootstrap\tfra\n";
      for (let i = 1; i <= 8; i++) tsv += `t1-w${i}\tid-w${i}\t198.51.100.${i + 1}\tworker\tams\n`;
      writeFileSync(join(c.dir, "machines.tsv"), tsv);
      return c;
    }
    const runArgs = (dir: string, announcements: number, interval: number, collect: number) => [
      "run", "--run-dir", dir, "--announcements", String(announcements), "--interval-seconds", String(interval),
      "--collect-seconds", String(collect), "--settle-seconds", "0",
    ];
    const count = (log: string, what: RegExp) => scripts(log).filter((x) => what.test(x)).length;
    /** Each call (FAKE_TIMES): what it ran (C collect, K clock, A announce, - other), on which machine, start and end in ms. */
    const calls = (log: string) =>
      scripts(log).map((x, i) => {
        const [start, end] = readFileSync(join(log, `ssh.${i + 1}.time`), "utf-8").trim().split(" ").map(Number);
        const kind = /'collect'/.test(x) ? "C" : /node-host\.sh" clock/.test(x) ? "K" : /'announce'/.test(x) ? "A" : "-";
        return { kind, machine: /--machine '([^']+)'/.exec(x)?.[1] ?? "", start, end };
      });
    /** What is there right after run exits; compared again later, nothing may have changed. */
    const snapshot = (c: { dir: string; log: string }) =>
      [join(c.log, "ssh.args"), join(c.dir, "clocks.jsonl")].map((f) => (existsSync(f) ? readFileSync(f, "utf-8") : "")).join("\n--\n");

    it("8 workers whose ssh calls take 0.5 s each: announcements keep the interval, every machine is collected", async () => {
      const c = eightWorkers("run-many");
      // As in b3-1b, an announcement's three calls (announce, its id,
      // search) fit in the interval; a round of all machines does not.
      const r = await runAsync(runArgs(c.dir, 4, 4, 2), { ...c.env, FAKE_SSH_DELAY: "0.5" });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("run: 4 announcement(s) published");
      // 4 announcements 4 s apart, plus a last round: about 18 s here. One
      // machine after another, a round is 16 calls of 0.5 s and more, and
      // each announcement waits for one: over 90 s.
      expect(r.secs, "the run's length").toBeLessThan(45);
      expect(count(c.log, /'announce'/)).toBe(4);
      // The machines of a round are collected at once: 8 collects in a row,
      // never collect-clock-collect one machine after another.
      const kinds = scripts(c.log).map((x) => (/'collect'/.test(x) ? "C" : /node-host\.sh" clock/.test(x) ? "K" : "-")).join("");
      expect(kinds, "calls in order: C collect, K clock").toContain("CCCCCCCC");
      for (let i = 1; i <= 8; i++) {
        expect(count(c.log, new RegExp(`'collect' .*--machine 't1-w${i}'`)), `t1-w${i} collected`).toBeGreaterThanOrEqual(2);
      }
      expect(r.err).not.toContain("collect failed");
      // Each round reads every machine's clock into clocks.jsonl.
      const clocks = readFileSync(join(c.dir, "clocks.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
      for (let i = 1; i <= 8; i++) {
        const mine = clocks.filter((x) => x.machine === `t1-w${i}`);
        expect(mine.length, `t1-w${i} clocks`).toBeGreaterThanOrEqual(2);
        for (const x of mine) expect(Math.abs(x.offsetMs), "same machine here: offset near 0").toBeLessThan(5000);
      }
    }, 90_000);

    it("collect failing on every machine 3 rounds in a row stops run with an error, not a silent run to the deadline", async () => {
      const c = eightWorkers("run-dead");
      const r = await runAsync(runArgs(c.dir, 40, 1, 1), { ...c.env, FAKE_FAIL_ON: "'collect'" });
      // Every call run made has finished by the time it exits: none starts,
      // or writes clocks.jsonl, afterwards. (Linux CI, 12-07: ssh.113.stdin
      // was missing because two fake ssh calls took the same number under
      // a mkdir lock, not because a call outlived run; see the fake's lock.)
      const atExit = snapshot(c);
      await new Promise((res) => setTimeout(res, 2000));
      expect(snapshot(c), "ssh calls and clocks.jsonl 2 s after run exited").toBe(atExit);
      expect(r.code).toBe(1);
      expect(r.err).toContain("collect failed on all 8 machines 3 rounds in a row");
      expect(r.err).toContain("run down");
      expect(r.secs, "stopped early, not after 40 announcements").toBeLessThan(25);
      expect(count(c.log, /'announce'/)).toBeLessThan(40);
    }, 90_000);

    it("a slow round does not hold back publishing, and the next round waits until it is done", async () => {
      const c = eightWorkers("run-slow");
      // Collect takes 3 s; announcements are due every second and a round every second.
      const r = await runAsync(runArgs(c.dir, 6, 1, 1), { ...c.env, FAKE_COLLECT_SECONDS: "3", FAKE_TIMES: "1" });
      expect(r.code, r.err).toBe(0);
      const all = calls(c.log);
      const collects = all.filter((x) => x.kind === "C");
      const announces = all.filter((x) => x.kind === "A");
      expect(announces.length).toBe(6);
      // Publishing went on while a round was out.
      const during = announces.filter((a) => collects.some((col) => a.start > col.start && a.start < col.end));
      expect(during.length, "announcements sent while a collect was running").toBeGreaterThan(0);
      // Never two collects of one machine at once: a round still running when the next is due is skipped.
      for (let i = 1; i <= 8; i++) {
        const mine = collects.filter((x) => x.machine === `t1-w${i}`).sort((a, b) => a.start - b.start);
        expect(mine.length, `t1-w${i} collected`).toBeGreaterThanOrEqual(2);
        for (let j = 1; j < mine.length; j++) expect(mine[j].start, `t1-w${i} collect ${j + 1} starts after ${j} ended`).toBeGreaterThanOrEqual(mine[j - 1].end);
      }
    }, 90_000);

    it("a round that works resets the count: failing two rounds in three never stops run", async () => {
      const c = eightWorkers("run-flaky");
      // Every machine's collect works on its 3rd, 6th, ... call: rounds fail, fail, work, fail, fail, work.
      const r = await runAsync(runArgs(c.dir, 8, 1, 1), { ...c.env, FAKE_COLLECT_OK_EVERY: "3" });
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain("collect failed on t1-w1");
      expect(r.err).not.toContain("rounds in a row");
      // At least 4 rounds, so a count that is not reset would have reached 3.
      expect(count(c.log, /'collect'/)).toBeGreaterThanOrEqual(4 * 8);
    }, 90_000);

    it("collect failing on one machine only does not stop run", async () => {
      const c = eightWorkers("run-one-down");
      const r = await runAsync(runArgs(c.dir, 6, 1, 1), { ...c.env, FAKE_FAIL_RE: "'collect'.*--machine 't1-w1'" });
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain("collect failed on t1-w1");
      expect(r.err).not.toContain("collect failed on t1-w2");
      expect(r.err).not.toContain("rounds in a row");
      // At least 3 rounds: counting that machine alone would have stopped run.
      expect(count(c.log, /'collect'.*--machine 't1-w1'/)).toBeGreaterThanOrEqual(3);
    }, 90_000);

    it("a run stopped by a signal leaves no ssh call running", async () => {
      const c = eightWorkers("run-term");
      const t0 = Date.now();
      const r = await new Promise<{ code: number | null; signal: string | null; closeAfterKill: number }>((resolve) => {
        const child = spawn("bash", [join(DIR, "loadtest.sh"), ...runArgs(c.dir, 20, 1, 1)], {
          env: { ...process.env, LOADTEST_TOKEN_FILE: "", ...c.env, FAKE_COLLECT_SECONDS: "8" },
        });
        child.stdout.on("data", () => {});
        child.stderr.on("data", () => {});
        let killedAt = 0;
        // 3 s in, a round's collects are out (they take 8 s).
        setTimeout(() => {
          killedAt = Date.now();
          child.kill("SIGTERM");
        }, 3000);
        setTimeout(() => child.kill("SIGKILL"), 60_000);
        // close: run and everything holding its output have ended.
        child.on("close", (code, signal) => resolve({ code, signal, closeAfterKill: Date.now() - killedAt }));
      });
      expect(Date.now() - t0).toBeGreaterThan(3000);
      expect(count(c.log, /'collect'/), "a round was out").toBeGreaterThanOrEqual(1);
      expect(r.closeAfterKill, "ms from SIGTERM until nothing of run is left").toBeLessThan(3000);
      const atExit = snapshot(c);
      await new Promise((res) => setTimeout(res, 2000));
      expect(snapshot(c), "ssh calls and clocks.jsonl 2 s after run ended").toBe(atExit);
    }, 90_000);

    it("refuses a run whose settle time alone would run into the fetch margin", async () => {
      // 3 announcements fit (2 s); with 120 s to settle they end 2 min out, past the margin 60 s away.
      const c = eightWorkers("run-settle", `DEADLINE_MS=${Date.now() + 120_000}\n`);
      const args = runArgs(c.dir, 3, 1, 1);
      args[args.indexOf("--settle-seconds") + 1] = "120";
      const r = await runAsync(args, { ...c.env, LOADTEST_FETCH_MARGIN_SECONDS: "60" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("would end after the machines' deadline less 1 min for fetch");
      expect(count(c.log, /'announce'/)).toBe(0);
      expect(r.secs).toBeLessThan(20);
    }, 90_000);

    it("refuses, before publishing anything, a run that would end inside the fetch margin before the deadline", async () => {
      const deadline = Date.now() + 10 * 60_000;
      const c = eightWorkers("run-late", `DEADLINE_MS=${deadline}\n`);
      // 120 announcements 10 s apart: 20 minutes, past a deadline 10 minutes away.
      const r = await runAsync(runArgs(c.dir, 120, 10, 10), { ...c.env });
      expect(r.code).toBe(1);
      expect(r.err).toContain("would end after the machines' deadline less 15 min for fetch");
      expect(count(c.log, /'announce'/)).toBe(0);
    }, 90_000);

    it("stops publishing once the fetch margin before the deadline is reached, and says so", async () => {
      // Fits when it starts (19 s of announcements, 30 s left before the
      // margin), but every call takes 1 s, so publishing falls behind
      // (20 announcements of 3 calls: over 60 s). It stops at the margin,
      // 30 s in, not at the deadline 75 s in.
      const c = eightWorkers("run-margin", `DEADLINE_MS=${Date.now() + 75_000}\n`);
      const r = await runAsync(runArgs(c.dir, 20, 1, 5), { ...c.env, FAKE_SSH_DELAY: "1", LOADTEST_FETCH_MARGIN_SECONDS: "45" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("stopped publishing at the machines' deadline less 45 s for fetch");
      expect(r.err).toContain("fetch now");
      expect(count(c.log, /'announce'/)).toBeLessThan(20);
      expect(r.secs, "stopped at the margin, 30 s in").toBeLessThan(50);
    }, 90_000);

    it("tries a dropped call again, but never past the stop line (T-252 b3-1e)", async () => {
      // The stop line is 30 s in (deadline 75 s, margin 45 s). Every announce
      // drops, and tries wait 20 s, then 40 s. The first announcement's
      // second try starts 20 s in; a third would start past the stop line, so
      // there is none, and the four later announcements get one try each.
      // Against the deadline alone, the first would try again at 60 s.
      const c = eightWorkers("run-retry-stop", `DEADLINE_MS=${Date.now() + 75_000}\n`);
      const r = await runAsync(runArgs(c.dir, 5, 5, 5), {
        ...c.env, LOADTEST_FETCH_MARGIN_SECONDS: "45", FAKE_DROP_ON: "'announce'", LOADTEST_SSH_RETRY_WAIT: "20",
      });
      expect(r.err).toMatch(/ssh exited 255 \(Connection closed by UNKNOWN port 65535\); trying again in 20 s \(try 2 of 4\)/);
      expect(r.err).toMatch(/ssh exited 255 \(Connection closed by UNKNOWN port 65535\); not trying again: past the run's stop line/);
      expect(count(c.log, /'announce'/)).toBe(6);
      expect(r.secs, "no try past the stop line, 30 s in").toBeLessThan(45);
    }, 120_000);
  });

  describe("start lists the cloud firewall's rules when no node connects (T-252 b3-1a)", () => {
    // b3-1a (12-07): one worker of eight never connected, TCP to the
    // bootstrap port unanswered, while nftables and ufw on the bootstrap
    // machine let it in. What the provider's firewall held could no longer
    // be read: the machines and the group were deleted.
    const startAsync = (args: string[], env: Record<string, string>) =>
      new Promise<{ code: number; err: string }>((resolve) => {
        const child = spawn("bash", [join(DIR, "loadtest.sh"), ...args], { env: { ...process.env, LOADTEST_TOKEN_FILE: "", ...env } });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.stdout.resume();
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? -1, err });
        });
      });
    const G = "cc7ffaaf-bba2-408d-ae16-0287e88473e3";
    const rule = (id: number, subnet: string, port: string) => ({
      id, type: "v4", ip_type: "v4", action: "accept", protocol: "tcp", port, subnet, subnet_size: 32, source: "", notes: "",
    });

    it("names the machine whose address no rule lets in, under the rules the provider lists now", async () => {
      const server = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://x");
        const meta = (n: number) => ({ total: n, links: { next: "", prev: "" } });
        res.writeHead(200, { "content-type": "application/json" });
        if (u.pathname === "/firewalls") {
          res.end(JSON.stringify({ firewall_groups: [{ id: G, description: "rotifer-loadtest-t1" }], meta: meta(1) }));
        } else if (u.pathname === `/firewalls/${G}/rules`) {
          // The worker t1-w1 (198.51.100.2) has no rule.
          const rules = [rule(1, "198.51.100.1", "19000:19200"), rule(2, "203.0.113.7", "22")];
          res.end(JSON.stringify({ firewall_rules: rules, meta: meta(rules.length) }));
        } else res.end("{}");
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      try {
        const keyFile = join(ROOT, "vultr-diag-key");
        writeFileSync(keyFile, "dummy-not-a-real-one\n");
        chmodSync(keyFile, 0o600);
        const c = cloudRun("connect-none-fw", "CLI=/usr/local/bin/rotifer\n");
        const r = await startAsync([...start(c.dir, "19100"), "--connect-seconds", "1"], {
          ...c.env, FAKE_CONNECTED: "0 10", FAKE_PROBE: "no-answer", LOADTEST_CONNECT_POLL_SECONDS: "0.2",
          LOADTEST_TOKEN_FILE: keyFile, VULTR_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        });
        expect(r.code).toBe(1);
        expect(r.err).toContain("no node connected within 1 s on: t1-w1");
        expect(r.err).toContain("Cloud firewall rules now (2):\n    198.51.100.1/32 tcp 19000:19200\n    203.0.113.7/32 tcp 22");
        expect(r.err).toContain("No cloud firewall rule lets t1-w1 (198.51.100.2) in on 19000:19200");
        expect(r.err).not.toContain("t1-b1 (198.51.100.1) in on");
        expect(r.err).toContain("run down");
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it("says so when the provider cannot be asked, and still fails with the probe's answer", async () => {
      const c = cloudRun("connect-none-fw-unknown", "CLI=/usr/local/bin/rotifer\n");
      const r = await startAsync([...start(c.dir, "19100"), "--connect-seconds", "1"], {
        ...c.env, FAKE_CONNECTED: "0 10", FAKE_PROBE: "no-answer", LOADTEST_CONNECT_POLL_SECONDS: "0.2",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("The cloud firewall rules could not be listed: ");
      expect(r.err).toContain("TCP from t1-w1 to 198.51.100.1:19000 gets no answer in 5 s");
      expect(r.err).toContain("run down");
    });
  });
});

describe("node-host.sh connected, probe and diag (T-252 b3-0e)", () => {
  const servers: Server[] = [];
  afterAll(() => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))));

  /** A node home whose control API answers /status with these connections. */
  async function node(root: string, i: number, connections: { inbound: number; outbound: number } | null) {
    const home = join(root, `node-${i}`);
    mkdirSync(join(home, ".rotifer"), { recursive: true });
    const server = createServer((req, res) => {
      if (connections === null) return void req.socket.destroy();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ peerId: `12D3KooWNode${i}`, connections, limits: {}, denials: { blocked: 0 }, secret: "x" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    writeFileSync(join(home, ".rotifer", "daemon.json"), JSON.stringify({ port, token: "control-token-not-shown", pid: 1 }));
    writeFileSync(join(home, ".rotifer", "daemon.log"), `daemon of node ${i}\n`);
    writeFileSync(join(home, "start.log"), `start of node ${i}\n`);
    return `m\t${i}\t${home}\t${19100 + i}\t12D3KooWNode${i}\t/ip4/127.0.0.1/tcp/${19100 + i}/p2p/12D3KooWNode${i}\n`;
  }
  async function root(tag: string, conns: Array<{ inbound: number; outbound: number } | null>) {
    const dir = join(ROOT, `nh-${tag}`);
    mkdirSync(dir, { recursive: true });
    let tsv = "machine\tnode\thome\tport\tpeerId\taddr\n";
    for (let i = 0; i < conns.length; i++) tsv += await node(dir, i + 1, conns[i]);
    writeFileSync(join(dir, "nodes.tsv"), tsv);
    return dir;
  }
  const run = (args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const child = spawn("bash", [join(DIR, "node-host.sh"), ...args]);
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    });

  it("connected counts the nodes with a connection; one that does not answer is not connected", async () => {
    const dir = await root("connected", [{ inbound: 0, outbound: 1 }, { inbound: 0, outbound: 0 }, null, { inbound: 3, outbound: 0 }]);
    const r = await run(["connected", "--root", dir]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toBe("2 4");
  });

  it("probe tells an open port from a refused one", async () => {
    const open = createServer();
    await new Promise<void>((r) => open.listen(0, "127.0.0.1", () => r()));
    servers.push(open);
    const port = (open.address() as AddressInfo).port;
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
    const dead = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const r = await run(["probe", "--bootstrap", `/ip4/127.0.0.1/tcp/${port}/p2p/12D3KooWA`, "--bootstrap", `/ip4/127.0.0.1/tcp/${dead}/p2p/12D3KooWB`]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim().split("\n")).toEqual([
      `/ip4/127.0.0.1/tcp/${port}/p2p/12D3KooWA\topen`,
      `/ip4/127.0.0.1/tcp/${dead}/p2p/12D3KooWB\trefused`,
    ]);
  });

  it("diag copies each node's logs and counters, and no control token", async () => {
    const dir = await root("diag", [{ inbound: 0, outbound: 0 }, null]);
    const out = join(ROOT, "nh-diag-out");
    const r = await run(["diag", "--root", dir, "--machine", "m", "--out", out, "--bootstrap", "/ip4/127.0.0.1/tcp/9/p2p/12D3KooWB"]);
    expect(r.code, r.err).toBe(0);
    const d = join(out, "diag");
    expect(readFileSync(join(d, "node-1.daemon.log"), "utf-8")).toBe("daemon of node 1\n");
    expect(readFileSync(join(d, "node-2.start.log"), "utf-8")).toBe("start of node 2\n");
    expect(JSON.parse(readFileSync(join(d, "node-1.status.json"), "utf-8")).connections).toEqual({ inbound: 0, outbound: 0 });
    expect(JSON.parse(readFileSync(join(d, "node-2.status.json"), "utf-8"))).toEqual({ answered: false });
    const machine = readFileSync(join(d, "machine.txt"), "utf-8");
    expect(machine).toContain("/ip4/127.0.0.1/tcp/9/p2p/12D3KooWB\trefused");
    const every = ["machine.txt", "node-1.status.json", "node-2.status.json", "node-1.daemon.log", "node-1.start.log"]
      .map((f) => readFileSync(join(d, f), "utf-8")).join("\n");
    expect(every).not.toContain("control-token-not-shown");
    expect(every, "only the named /status fields").not.toContain('"secret"');
  });

  it("diag on a machine where no node was started still writes what it can", async () => {
    const out = join(ROOT, "nh-diag-none-out");
    const r = await run(["diag", "--root", join(ROOT, "nh-nothing"), "--machine", "m", "--out", out]);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(out, "diag", "machine.txt"), "utf-8")).toContain("no node was started here");
  });
});

describe("down and count when the cloud API fails", () => {
  type Mode = "ok" | "401" | "garbage" | "nolist";
  let mode: Mode = "ok";
  let server: Server;
  let api = "";

  /** Like sh(), but async: the fake API lives in this process and must keep answering. */
  function shAsync(args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
    return new Promise((resolve) => {
      const child = spawn("bash", [join(DIR, "loadtest.sh"), ...args], { env: { ...process.env, ...env } });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, out, err });
      });
    });
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = req.url ?? "";
      if (mode === "401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"error":{"message":"unable to authenticate"}}');
      } else if (mode === "garbage") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>maintenance</html>");
      } else if (mode === "nolist") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"meta":{}}');
      } else if (url.startsWith("/servers")) {
        res.end('{"servers":[],"meta":{"pagination":{"next_page":null}}}');
      } else if (url.startsWith("/instances")) {
        res.end('{"instances":[],"meta":{"links":{"next":""}}}');
      } else if (url.startsWith("/firewalls")) {
        res.end('{"firewalls":[],"firewall_groups":[]}');
      } else {
        res.end("{}");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function runDir(provider: string, tag: string): { dir: string; env: Record<string, string> } {
    const dir = join(ROOT, `api-${provider}-${tag}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.env"), `PROVIDER=${provider}\nRUN_ID=t1\n`);
    const token = join(ROOT, "api-token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    // Calls are retried with backoff; a short wait keeps the failure cases quick.
    return { dir, env: { LOADTEST_TOKEN_FILE: token, LOADTEST_API_RETRY_SECONDS: "0.05" } };
  }

  const PROVIDERS: Array<[string, string]> = [["hetzner", "HETZNER_API"], ["vultr", "VULTR_API"]];
  const FAILURES: Array<[string, Mode | "network"]> = [
    ["the API cannot be reached", "network"],
    ["the token is refused (HTTP 401)", "401"],
    ["the answer is not JSON", "garbage"],
    ["the answer has no machine list", "nolist"],
  ];

  for (const [provider, apiVar] of PROVIDERS) {
    it(`${provider}: an empty run counts 0 and down succeeds (control)`, async () => {
      mode = "ok";
      const { dir, env } = runDir(provider, "ok");
      const count = await shAsync(["count", "--run-dir", dir], { ...env, [apiVar]: api });
      expect(count.code, count.err).toBe(0);
      expect(count.out.trim()).toBe("0");
      const down = await shAsync(["down", "--run-dir", dir], { ...env, [apiVar]: api });
      expect(down.code, down.err).toBe(0);
      expect(down.out).toContain("machines still billed for run t1: 0");
    });

    for (const [what, m] of FAILURES) {
      it(`${provider}: count and down fail, naming the provider, when ${what}`, async () => {
        mode = m === "network" ? "ok" : m;
        const { dir, env } = runDir(provider, m);
        const target = m === "network" ? "http://127.0.0.1:9" : api;
        for (const cmd of ["count", "down"]) {
          const r = await shAsync([cmd, "--run-dir", dir], { ...env, [apiVar]: target });
          expect(r.code, `${cmd}: ${r.out}${r.err}`).not.toBe(0);
          expect(r.out, `${cmd} printed a count`).not.toMatch(/^\s*0\s*$|billed for run t1: 0/m);
          expect(r.err, cmd).toContain(provider);
          expect(r.err, cmd).toContain("unknown");
          expect(r.err + r.out, "the token never shows").not.toContain("dummy-not-a-token");
        }
      }, 120_000);
    }
  }
});

/**
 * Vultr list, retries and create against a fake API that answers the way the
 * real one did on 2026-11-30 (read-only probe through the run's fixed exit):
 * every instance carries all 46 fields the real answer had, including the old
 * single `tag` (empty) next to `tags`; `?tag=` filters on that old field, so it
 * finds none of the run's machines (the b3-0d run: `?tag=rotifer-loadtest-b3-0d`
 * gave 0 while the machine was active); lists come in pages linked by
 * `meta.links.next`, with `meta.total`. Failures are injected per request: the
 * connection is dropped with no answer, as curl 35 on 11-30.
 */
describe("vultr: list, retries and create on the real answer's shape", () => {
  type Inst = Record<string, unknown> & { id: string; label: string; tags: string[]; tag: string };
  const RECORDED_KEYS = [
    "allowed_bandwidth", "app_id", "boot_method", "date_created", "disk", "enable_memorybacking", "features",
    "firewall_group_id", "gateway_v4", "hostname", "id", "image_id", "internal_ip", "is_app_eol", "is_os_eol", "kvm",
    "label", "lock_reason", "main_ip", "max_extra_ipv4", "netmask_v4", "os", "os_id", "plan", "power_status",
    "preempted", "preemptible", "preemptible_date_terminate", "preemptible_sec_terminate", "ram", "region",
    "script_id", "server_status", "snapshot_id", "status", "tag", "tags", "user_scheme", "v6_main_ip", "v6_network",
    "v6_network_size", "vcpu_count", "vke_cluster_id", "vke_cluster_label", "vpc_only", "vpcs",
  ];
  function inst(id: string, label: string, tags: string[], ip: string): Inst {
    const o: Record<string, unknown> = Object.fromEntries(RECORDED_KEYS.map((k) => [k, ""]));
    Object.assign(o, {
      id, label, hostname: label, tags, tag: "", main_ip: ip, status: "active", power_status: "running",
      server_status: "ok", region: "fra", plan: "vc2-2c-4gb", os: "Ubuntu 24.04 LTS x64", os_id: 2284, ram: 4096,
      disk: 80, vcpu_count: 2, allowed_bandwidth: 4, features: [], vpcs: [], is_app_eol: false, is_os_eol: false,
      preempted: false, preemptible: false, vpc_only: false, date_created: "2026-11-30T00:21:00+00:00",
    });
    return o as Inst;
  }
  const RUN = "dbbeee32-1174-486f-8fc5-0238fe4bedba";
  const OFFICIAL = "0f0f0f0f-0000-4000-8000-000000000002";

  interface Fail { method: string; path: RegExp; times: number; after?: "apply"; code?: number }
  let instances: Inst[] = [];
  let fails: Fail[] = [];
  let hide = new Set<string>();
  let calls: string[] = [];
  let server: Server;
  let api = "";
  const PAGE = 2;

  function reset(list: Inst[]) {
    instances = list;
    fails = [];
    hide = new Set();
    calls = [];
  }
  const json = (res: import("node:http").ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://x");
        const m = req.method ?? "GET";
        calls.push(`${m} ${u.pathname}${u.search}`);
        const f = fails.find((x) => x.method === m && x.path.test(u.pathname) && x.times > 0);
        if (f) {
          f.times--;
          if (f.code) return json(res, f.code, { error: "Service Unavailable", status: f.code }); // answered, no effect
          if (f.after === "apply") handle(m, u, raw, null); // the call takes effect; no answer is sent
          req.socket.destroy();
          return;
        }
        handle(m, u, raw, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function handle(m: string, u: URL, raw: string, res: import("node:http").ServerResponse | null) {
    const send = (code: number, body?: unknown) => {
      if (!res || res.destroyed) return;
      if (body === undefined) {
        res.writeHead(code);
        res.end();
      } else json(res, code, body);
    };
    const one = u.pathname.match(/^\/instances\/([^/]+)$/);
    if (m === "GET" && u.pathname === "/instances") {
      const tag = u.searchParams.get("tag");
      const all = instances.filter((i) => !hide.has(i.id) && (tag === null || i.tag === tag));
      const per = Math.min(PAGE, Number(u.searchParams.get("per_page") ?? PAGE));
      const off = u.searchParams.get("cursor") ? Number(Buffer.from(u.searchParams.get("cursor")!, "base64").toString().split(":")[1]) : 0;
      const next = off + per < all.length ? Buffer.from(`next:${off + per}`).toString("base64") : "";
      send(200, { instances: all.slice(off, off + per), meta: { total: all.length, links: { next, prev: "" } } });
    } else if (m === "GET" && one) {
      const i = instances.find((x) => x.id === one[1]);
      if (i) send(200, { instance: i });
      else send(404, { error: "Invalid instance-id.", status: 404 });
    } else if (m === "DELETE" && one) {
      const n = instances.length;
      instances = instances.filter((x) => x.id !== one[1]);
      send(instances.length < n ? 204 : 404, instances.length < n ? undefined : { error: "Invalid instance-id.", status: 404 });
    } else if (m === "POST" && u.pathname === "/instances") {
      const b = JSON.parse(raw);
      const i = inst(`new-${instances.length + 1}-0000-4000-8000-000000000000`, b.label, b.tags ?? [], "198.51.100.9");
      instances.push(i);
      send(202, { instance: { ...i, main_ip: "0.0.0.0" } });
    } else if (m === "GET" && u.pathname === "/firewalls") {
      send(200, { firewall_groups: [], meta: { total: 0, links: { next: "", prev: "" } } });
    } else send(204);
  }

  function runDir(tag: string, withMachines = false): { dir: string; env: Record<string, string> } {
    const dir = join(ROOT, `vultr-${tag}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.env"), "PROVIDER=vultr\nRUN_ID=t1\n");
    if (withMachines) {
      writeFileSync(join(dir, "machines.tsv"), `name\tid\tip\trole\tregion\nt1-b1\t${RUN}\t198.51.100.1\tbootstrap\tfra\n`);
    }
    const token = join(ROOT, "vultr-api-token");
    writeFileSync(token, "dummy-not-a-token\n");
    chmodSync(token, 0o600);
    return { dir, env: { LOADTEST_TOKEN_FILE: token, VULTR_API: api, LOADTEST_API_RETRY_SECONDS: "0.05" } };
  }
  function shAsync(args: string[], env: Record<string, string>, script = join(DIR, "loadtest.sh")) {
    return new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const child = spawn("bash", [script, ...args], { env: { ...process.env, ...env } });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, out, err });
      });
    });
  }
  /** The run's machine last, on the third page; an official node and another run's machine before it. */
  const account = () => [
    inst(OFFICIAL, "rotifer-node-2", [], "203.0.113.2"),
    inst("aaaaaaaa-0000-4000-8000-000000000010", "t10-w1", ["rotifer-loadtest-t10"], "203.0.113.10"),
    inst("aaaaaaaa-0000-4000-8000-000000000011", "t1x-b1", [], "203.0.113.11"),
    inst("aaaaaaaa-0000-4000-8000-000000000012", "t1-b1-old", [], "203.0.113.12"),
    inst(RUN, "t1-b1", ["rotifer-loadtest-t1"], "198.51.100.1"),
  ];

  it("count finds the run's machine although ?tag= finds none, and down deletes only it (fix 1)", async () => {
    reset(account());
    const { dir, env } = runDir("list");
    const count = await shAsync(["count", "--run-dir", dir], env);
    expect(count.code, count.err).toBe(0);
    expect(count.out.trim()).toBe("1");
    expect(calls.some((c) => c.includes("tag=")), "no server-side tag filter").toBe(false);
    const down = await shAsync(["down", "--run-dir", dir], env);
    expect(down.code, down.err).toBe(0);
    expect(down.out).toContain("machines still billed for run t1: 0");
    expect(calls.filter((c) => c.startsWith("DELETE /instances/"))).toEqual([`DELETE /instances/${RUN}`]);
    expect(instances.map((i) => i.label)).toEqual(["rotifer-node-2", "t10-w1", "t1x-b1", "t1-b1-old"]);
  });

  it("count retries a dropped connection, and fails without a number when it keeps failing (fix 3, 4)", async () => {
    reset(account());
    const { dir, env } = runDir("retry");
    fails = [{ method: "GET", path: /^\/instances$/, times: 2 }];
    const ok = await shAsync(["count", "--run-dir", dir], env);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out.trim()).toBe("1");
    expect(ok.err).toContain("retrying");
    fails = [{ method: "GET", path: /^\/instances$/, times: 1000 }];
    const bad = await shAsync(["count", "--run-dir", dir], env);
    expect(bad.code).not.toBe(0);
    expect(bad.out.trim()).toBe("");
    expect(bad.err).toContain("unknown");
  });

  it("count refuses a list that misses a machine machines.tsv names and that still exists (fix 4)", async () => {
    reset(account());
    hide.add(RUN); // a list that does not show it, as ?tag= did on 11-30
    const { dir, env } = runDir("hidden", true);
    const count = await shAsync(["count", "--run-dir", dir], env);
    expect(count.code).not.toBe(0);
    expect(count.out.trim()).toBe("");
    expect(count.err).toContain(`t1-b1 (${RUN}) still exists`);
    hide.clear();
    instances = instances.filter((i) => i.id !== RUN); // really gone: the 404 is believed
    const gone = await shAsync(["count", "--run-dir", dir], env);
    expect(gone.code, gone.err).toBe(0);
    expect(gone.out.trim()).toBe("0");
  });

  it("down survives a dropped DELETE: a retry that finds the machine gone counts as deleted (fix 3)", async () => {
    reset(account());
    const { dir, env } = runDir("del-lost");
    fails = [{ method: "DELETE", path: /^\/instances\//, times: 1, after: "apply" }];
    const down = await shAsync(["down", "--run-dir", dir], env);
    expect(down.code, down.err).toBe(0);
    expect(down.out).toContain("machines still billed for run t1: 0");
    expect(down.err).toContain("deleted t1-b1");
    expect(down.err).not.toContain("deleting t1-b1");
    expect(instances.some((i) => i.id === RUN)).toBe(false);
  });

  it("down that cannot delete still lists again and exits non-zero, naming what is left (fix 4)", async () => {
    reset(account());
    const { dir, env } = runDir("del-never");
    fails = [{ method: "DELETE", path: /^\/instances\//, times: 1000 }];
    const down = await shAsync(["down", "--run-dir", dir], env);
    expect(down.code).not.toBe(0);
    expect(down.out).toContain("machines still billed for run t1: 1");
    expect(down.err).toContain("still billed");
    expect(calls.filter((c) => c === "GET /instances?per_page=100").length, "listed again after deleting").toBeGreaterThanOrEqual(2);
  });

  /** provider_create alone, sourced the way loadtest.sh sources a provider. */
  function create(env: Record<string, string>) {
    const harness = join(ROOT, "vultr-create.sh");
    writeFileSync(
      harness,
      [
        "set -uo pipefail",
        `PROVIDERS_DIR=${JSON.stringify(join(DIR, "providers"))}`,
        "log() { printf 'loadtest.sh: %s\\n' \"$*\" >&2; }",
        "die() { log \"$@\"; exit 1; }",
        "RUN_ID=t1 IMAGE=2284 SSH_KEY_REF=k TTL_MINUTES=30",
        'source "$PROVIDERS_DIR/vultr.sh"',
        "provider_create t1-b1 fra vc2-2c-4gb",
        "",
      ].join("\n"),
    );
    return shAsync([], env, harness);
  }
  const posts = () => calls.filter((c) => c === "POST /instances").length;

  it("create whose answer is lost after the machine was made does not make a second one (fix 3)", async () => {
    reset([inst(OFFICIAL, "rotifer-node-2", [], "203.0.113.2")]);
    fails = [{ method: "POST", path: /^\/instances$/, times: 1, after: "apply" }];
    const r = await create(runDir("create-lost").env);
    expect(r.code, r.err).toBe(0);
    expect(posts()).toBe(1);
    expect(instances.filter((i) => i.label === "t1-b1")).toHaveLength(1);
    expect(r.out.trim()).toBe(`${instances[1].id}\t198.51.100.9`);
  });

  it("create that never reached the API is tried again, once the list shows no such machine (fix 3)", async () => {
    reset([inst(OFFICIAL, "rotifer-node-2", [], "203.0.113.2")]);
    fails = [{ method: "POST", path: /^\/instances$/, times: 1 }];
    const r = await create(runDir("create-retry").env);
    expect(r.code, r.err).toBe(0);
    expect(posts()).toBe(2);
    expect(instances.filter((i) => i.label === "t1-b1")).toHaveLength(1);
  });

  it("create answered HTTP 503 looks for the machine, finds none and posts again, making one (T-252)", async () => {
    reset([inst(OFFICIAL, "rotifer-node-2", [], "203.0.113.2")]);
    fails = [{ method: "POST", path: /^\/instances$/, times: 1, code: 503 }];
    const r = await create(runDir("create-503").env);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("HTTP 503");
    expect(posts()).toBe(2);
    expect(instances.filter((i) => i.label === "t1-b1")).toHaveLength(1);
  });

  it("create does not try again when it cannot tell whether the machine was made (fix 3)", async () => {
    reset([inst(OFFICIAL, "rotifer-node-2", [], "203.0.113.2")]);
    fails = [
      { method: "POST", path: /^\/instances$/, times: 1 },
      { method: "GET", path: /^\/instances$/, times: 1000 },
    ];
    const r = await create(runDir("create-unknown").env);
    expect(r.code).not.toBe(0);
    expect(posts()).toBe(1);
    expect(r.err).toContain("cannot tell whether");
  });
});


describe("vultr: up checks every firewall rule it added (T-252 b3-1a)", () => {
  // b3-1a (12-07): a rule POST got no answer, the list showed no such rule,
  // the POST was sent again and answered; up went on. One worker's nodes
  // then never reached the bootstrap machine. These tests take the group's
  // list after adding as the truth, not the answers to the POSTs.
  interface Rule {
    id: number; type: string; ip_type: string; action: string; protocol: string; port: string;
    subnet: string; subnet_size: number; source: string; notes: string;
  }
  const G = "cc7ffaaf-bba2-408d-ae16-0287e88473e3";
  let groups: Array<{ id: string; description: string; date_created: string }> = [];
  let rules: Rule[] = [];
  /** Per subnet, what its next rule POSTs do: "drop" (no answer, nothing made), "lose" (answered 201, not kept). */
  let plan: Record<string, Array<"drop" | "lose">> = {};
  let failRuleLists = 0;
  let calls: string[] = [];
  let server: Server;
  let api = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://x");
        const m = req.method ?? "GET";
        calls.push(`${m} ${u.pathname}`);
        const send = (code: number, body: unknown) => {
          res.writeHead(code, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        const meta = (n: number) => ({ total: n, links: { next: "", prev: "" } });
        if (m === "POST" && u.pathname === "/firewalls") {
          const g = { id: G, description: JSON.parse(raw).description, date_created: "2026-12-07T01:17:30+00:00" };
          groups.push(g);
          send(201, { firewall_group: g });
        } else if (m === "GET" && u.pathname === "/firewalls") {
          send(200, { firewall_groups: groups, meta: meta(groups.length) });
        } else if (m === "POST" && u.pathname === `/firewalls/${G}/rules`) {
          const b = JSON.parse(raw);
          const step = plan[b.subnet]?.shift();
          if (step === "drop") {
            req.socket.destroy();
            return;
          }
          const r: Rule = {
            id: rules.length + 1, type: b.ip_type, ip_type: b.ip_type, action: "accept", protocol: b.protocol,
            port: b.port, subnet: b.subnet, subnet_size: b.subnet_size, source: "", notes: "",
          };
          if (step !== "lose") rules.push(r);
          send(201, { firewall_rule: r });
        } else if (m === "GET" && u.pathname === `/firewalls/${G}/rules`) {
          if (failRuleLists > 0) {
            failRuleLists--;
            send(500, { error: "Internal error", status: 500 });
          } else send(200, { firewall_rules: rules, meta: meta(rules.length) });
        } else if (m === "GET" && u.pathname === "/instances") {
          send(200, { instances: [], meta: meta(0) });
        } else send(404, { error: "not in this fake", status: 404 });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function reset() {
    groups = [];
    rules = [];
    plan = {};
    failRuleLists = 0;
    calls = [];
  }
  /** provider_firewall alone, for a bootstrap machine and two workers, sourced the way loadtest.sh sources a provider. */
  function firewall() {
    const harness = join(ROOT, "vultr-firewall.sh");
    writeFileSync(
      harness,
      [
        "set -uo pipefail",
        `PROVIDERS_DIR=${JSON.stringify(join(DIR, "providers"))}`,
        "log() { printf 'loadtest.sh: %s\\n' \"$*\" >&2; }",
        "die() { log \"$@\"; exit 1; }",
        "RUN_ID=t1 IMAGE=2284 SSH_KEY_REF=k TTL_MINUTES=30",
        'source "$PROVIDERS_DIR/vultr.sh"',
        "provider_firewall t1 19000 19200 203.0.113.7 198.51.100.1 198.51.100.2 198.51.100.3",
        "",
      ].join("\n"),
    );
    const keyFile = join(ROOT, "vultr-fw-key");
    writeFileSync(keyFile, "dummy-not-a-real-one\n");
    chmodSync(keyFile, 0o600);
    return new Promise<{ code: number; err: string }>((resolve) => {
      const child = spawn("bash", [harness], {
        env: { ...process.env, LOADTEST_TOKEN_FILE: keyFile, VULTR_API: api, LOADTEST_API_RETRY_SECONDS: "0.05" },
      });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      child.stdout.resume();
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, err });
      });
    });
  }
  const keys = () => rules.map((r) => `${r.subnet}/${r.subnet_size} ${r.protocol} ${r.port}`).sort();
  const ALL = [
    "198.51.100.1/32 tcp 19000:19200", "198.51.100.2/32 tcp 19000:19200", "198.51.100.3/32 tcp 19000:19200",
    "203.0.113.7/32 tcp 22",
  ];
  const rulePosts = () => calls.filter((c) => c === `POST /firewalls/${G}/rules`).length;

  it("a rule POST that got no answer and made nothing is posted again (so before b3-1a too)", async () => {
    reset();
    plan = { "198.51.100.2": ["drop"] };
    const r = await firewall();
    expect(r.code, r.err).toBe(0);
    expect(keys()).toEqual(ALL);
    expect(r.err).toContain("no answer, and nothing was created; trying again (2 of 4)");
    expect(r.err).not.toContain("lacks");
  });

  it("a rule whose POST got no answer and whose second POST was answered but not kept is added again (b3-1a)", async () => {
    reset();
    plan = { "198.51.100.2": ["drop", "lose"] };
    const r = await firewall();
    expect(r.code, r.err).toBe(0);
    expect(keys(), "every machine's rule and SSH, once each").toEqual(ALL);
    expect(r.err).toContain("vultr: the firewall group lacks 1 rule just added: 198.51.100.2/32 tcp 19000:19200; adding it again");
    expect(rulePosts(), "4 rules, the dropped POST, the one added again").toBe(6);
    // Checked, then attached: the run's instances are listed only after the rules hold.
    expect(calls.lastIndexOf(`GET /firewalls/${G}/rules`)).toBeLessThan(calls.indexOf("GET /instances"));
  });

  it("a rule still missing after adding it again stops up, naming it, before the group is attached to any machine", async () => {
    reset();
    plan = { "198.51.100.3": ["lose", "lose"] };
    const r = await firewall();
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("vultr: the firewall group still lacks 1 rule after adding it again: 198.51.100.3/32 tcp 19000:19200");
    expect(r.err).toContain("The group lists 3 rules: 198.51.100.1/32 tcp 19000:19200, 198.51.100.2/32 tcp 19000:19200, 203.0.113.7/32 tcp 22");
    expect(r.err).toContain("run down");
    expect(calls).not.toContain("GET /instances");
    expect(calls.some((c) => c.startsWith("PATCH "))).toBe(false);
  });

  it("rules that cannot be listed after adding them stop up: an unchecked group is never taken as complete", async () => {
    reset();
    failRuleLists = 1000;
    const r = await firewall();
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("the rules just added cannot be checked");
    expect(calls).not.toContain("GET /instances");
  });
});

describe("node-host.sh collect: memory (T-252 ①)", () => {
  const servers: Server[] = [];
  afterAll(() => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))));

  const MEMORY = {
    routingTable: { entries: 12, bytes: 4_000 },
    dhtStore: { records: 3, providers: 5, bytes: 9_000 },
    messageCache: { receivedMessages: 40, receivedBytes: 30_000, gossipMessagesEstimate: 50, gossipBytesEstimate: 70_000 },
    totalBytes: 113_000,
  };

  /** Node `i` under `dir`: its control API answers /status (with `memory` unless null) and /received; its pid is `pid`. */
  async function node(dir: string, i: number, pid: number, memory: typeof MEMORY | null): Promise<string> {
    const home = join(dir, `node-${i}`);
    mkdirSync(join(home, ".rotifer"), { recursive: true });
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/received") return void res.end(JSON.stringify({ announcements: [] }));
      res.end(JSON.stringify({ peerId: `12D3KooWNode${i}`, connections: { inbound: 1, outbound: 1 }, ...(memory ? { memory } : {}) }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    writeFileSync(join(home, ".rotifer", "daemon.json"), JSON.stringify({ port, token: "t", pid }));
    return `m\t${i}\t${home}\t${19100 + i}\t12D3KooWNode${i}\t/ip4/127.0.0.1/tcp/${19100 + i}/p2p/12D3KooWNode${i}\n`;
  }

  it("records the node's P2P memory, and RssAnon and PSS from /proc, null where /proc has none", async () => {
    const dir = join(ROOT, "nh-collect-mem");
    const proc = join(dir, "proc");
    // Linux /proc files of pid 4242 as the kernel writes them (trimmed); pid 4343 has none (macOS, or gone).
    mkdirSync(join(proc, "4242"), { recursive: true });
    writeFileSync(join(proc, "4242", "status"), "Name:\tnode\nVmRSS:\t   41000 kB\nRssAnon:\t   25000 kB\nRssFile:\t   16000 kB\n");
    writeFileSync(join(proc, "4242", "smaps_rollup"), "00400000-7ffd [rollup]\nRss:               41000 kB\nPss:               33000 kB\nPss_Anon:          25000 kB\n");
    const tsv = "machine\tnode\thome\tport\tpeerId\taddr\n" + (await node(dir, 1, 4242, MEMORY)) + (await node(dir, 2, 4343, null));
    writeFileSync(join(dir, "nodes.tsv"), tsv);
    const out = join(dir, "out");
    // Not spawnSync: the fake nodes answer from this process's event loop.
    const r = await new Promise<{ code: number; err: string }>((resolve) => {
      const child = spawn("bash", [join(DIR, "node-host.sh"), "collect", "--root", dir, "--machine", "m", "--out", out], {
        env: { ...process.env, PROC_ROOT: proc },
      });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => resolve({ code: code ?? -1, err }));
    });
    expect(r.code, r.err).toBe(0);
    const lines = readFileSync(join(out, "status.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    // Pss_Anon is not Pss: only the "Pss:" line counts.
    expect(lines[0]).toMatchObject({ node: 1, ok: true, rssAnonKb: 25_000, pssKb: 33_000, p2pMemory: MEMORY });
    expect(lines[1]).toMatchObject({ node: 2, ok: true, rssAnonKb: null, pssKb: null, p2pMemory: null });
  });
});


describe("node-host.sh announce and search run once per gene, though ssh tries them again (T-252 b3-1e)", () => {
  const nh = (args: string[]) => sh("node-host.sh", args);
  it("announce skips a gene already in published.jsonl", () => {
    const out = join(ROOT, "nh-once-out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "published.jsonl"), `${JSON.stringify({ machine: "m", node: 1, gene: "lt-t1-1", geneId: `v2:${"a".repeat(64)}` })}\n`);
    // No nodes.tsv under --root: announcing for real would stop at "no node 1".
    const root = join(ROOT, "nh-once-root");
    mkdirSync(root, { recursive: true });
    const again = nh(["announce", "--root", root, "--machine", "m", "--node", "1", "--gene", "lt-t1-1", "--out", out]);
    expect(again.code, again.err).toBe(0);
    expect(again.err).toContain("lt-t1-1 is already in published.jsonl; not announcing it again");
    expect(readFileSync(join(out, "published.jsonl"), "utf-8").trim().split("\n")).toHaveLength(1);
    const other = nh(["announce", "--root", root, "--machine", "m", "--node", "1", "--gene", "lt-t1-2", "--out", out]);
    expect(other.code).not.toBe(0);
  });

  it("search skips a gene ID already in search.jsonl", () => {
    const out = join(ROOT, "nh-once-search");
    mkdirSync(out, { recursive: true });
    const id = `v2:${"b".repeat(64)}`;
    writeFileSync(join(out, "search.jsonl"), `${JSON.stringify({ machine: "m", node: 2, geneId: id, found: true })}\n`);
    const root = join(ROOT, "nh-once-root");
    mkdirSync(root, { recursive: true });
    const again = nh(["search", "--root", root, "--machine", "m", "--node", "2", "--gene-id", id, "--out", out]);
    expect(again.code, again.err).toBe(0);
    expect(again.err).toContain(`${id} is already in search.jsonl; not searching again`);
    expect(readFileSync(join(out, "search.jsonl"), "utf-8").trim().split("\n")).toHaveLength(1);
    const other = nh(["search", "--root", root, "--machine", "m", "--node", "2", "--gene-id", `v2:${"c".repeat(64)}`, "--out", out]);
    expect(other.code).not.toBe(0);
  });
});

describe("node-host.sh collect writes only new arrivals; stop-nodes and start-nodes (T-252 step 2)", () => {
  const servers: Server[] = [];
  afterAll(() => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))));
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const child = spawn("bash", [join(DIR, "node-host.sh"), ...args], { env: { ...process.env, ...env } });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    });
  /** A control API whose /received answers what received() holds now, and /status with its peer ID. */
  async function daemon(peerId: string, received: () => unknown[]) {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/received") res.end(JSON.stringify({ announcements: received() }));
      else res.end(JSON.stringify({ peerId, connections: { inbound: 1, outbound: 1 } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    return (server.address() as AddressInfo).port;
  }
  const G = (n: number) => `v2:${String(n).repeat(64)}`;
  const nodesTsv = (rows: [number, string, string][]) =>
    "machine\tnode\thome\tport\tpeerId\taddr\n" +
    rows.map(([i, home, peer]) => `m\t${i}\t${home}\t${19100 + i}\t${peer}\t/ip4/127.0.0.1/tcp/${19100 + i}/p2p/${peer}\n`).join("");

  it("collect writes each gene and publisher once per node, the earliest arrival, with how many /received held", async () => {
    const root = join(ROOT, "nh-new-arrivals");
    const out = join(root, "out");
    const home = join(root, "node-1");
    mkdirSync(join(home, ".rotifer"), { recursive: true });
    let buffer: unknown[] = [{ geneId: G(1), publisher: "P2", receivedAtMs: 100 }];
    const port = await daemon("P1", () => buffer);
    writeFileSync(join(home, ".rotifer", "daemon.json"), JSON.stringify({ port, token: "t", pid: 1 }));
    writeFileSync(join(root, "nodes.tsv"), nodesTsv([[1, home, "P1"]]));
    const collect = () => run(["collect", "--root", root, "--machine", "m", "--out", out]);
    expect((await collect()).code).toBe(0);
    // G1 again, G2 twice (the earlier one counts), and G3 from another publisher.
    buffer = [
      { geneId: G(1), publisher: "P2", receivedAtMs: 100 },
      { geneId: G(2), publisher: "P2", receivedAtMs: 250 },
      { geneId: G(2), publisher: "P2", receivedAtMs: 200 },
      { geneId: G(3), publisher: "P3", receivedAtMs: 300 },
    ];
    expect((await collect()).code).toBe(0);
    expect((await collect()).code).toBe(0);
    const samples = readFileSync(join(out, "received.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(samples.map((s) => [s.bufferCount, s.announcements])).toEqual([
      [1, [{ geneId: G(1), publisher: "P2", receivedAtMs: 100 }]],
      [4, [
        { geneId: G(2), publisher: "P2", receivedAtMs: 200 },
        { geneId: G(3), publisher: "P3", receivedAtMs: 300 },
      ]],
      [4, []],
    ]);
    expect(samples.every((s) => s.ok === true && s.machine === "m" && s.node === 1 && s.peerId === "P1")).toBe(true);
  });

  it("a burst into a full buffer loses nothing and is not flagged; an overflow between two samples is (T-252 step 2)", async () => {
    // The node's buffer: 1024 entries, oldest dropped first (node.rs push_bounded).
    const root = join(ROOT, "nh-evict");
    const out = join(root, "out");
    const home = join(root, "node-1");
    mkdirSync(join(home, ".rotifer"), { recursive: true });
    let buffer: { geneId: string; publisher: string; receivedAtMs: number }[] = [];
    let at = 0;
    const arrive = (n: number, prefix: string) => {
      for (let i = 0; i < n; i++) {
        at++;
        buffer.push({ geneId: `v2:${prefix}${String(at).padStart(63, "0")}`, publisher: "P2", receivedAtMs: at });
      }
      buffer = buffer.slice(-1024);
    };
    const port = await daemon("P1", () => buffer);
    writeFileSync(join(home, ".rotifer", "daemon.json"), JSON.stringify({ port, token: "t", pid: 1 }));
    writeFileSync(join(root, "nodes.tsv"), nodesTsv([[1, home, "P1"]]));
    const collect = async () => expect((await run(["collect", "--root", root, "--machine", "m", "--out", out])).code).toBe(0);
    // Ten hours of regular load: the buffer is full before the burst.
    arrive(1024, "a");
    await collect();
    // The burst: 100 in 10 minutes, collected every minute, 10 between samples.
    for (let k = 0; k < 10; k++) {
      arrive(10, "b");
      await collect();
    }
    // Then 1 100 arrive between two samples: more than the buffer holds.
    arrive(1_100, "c");
    await collect();
    const samples = readFileSync(join(out, "received.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    const burst = samples.flatMap((s) => s.announcements).filter((a: { geneId: string }) => a.geneId.startsWith("v2:b"));
    expect(burst, "every burst arrival collected, once").toHaveLength(100);
    expect(new Set(burst.map((a: { geneId: string }) => a.geneId)).size).toBe(100);
    // Each burst sample still holds 1 014 entries shown before: nothing was dropped unseen.
    expect(samples.map((s) => [s.bufferCount, s.seenBefore, s.announcements.length])).toEqual([
      [1024, 0, 1024],
      ...Array.from({ length: 10 }, () => [1024, 1014, 10]),
      [1024, 0, 1024],
    ]);
    // analyze flags the first sample (full, nothing shown before: it cannot
    // tell) and the overflow, not the burst.
    const { analyze } = await import("../../deploy/loadtest/analyze.mts");
    const rep = analyze({ received: samples, status: [], host: [], published: [], search: [], clocks: [] });
    expect(rep.broadcast.bufferFullSamples).toBe(2);
  });

  it("stop-nodes and start-nodes stop and start the named nodes as start did, and record when", async () => {
    const root = join(ROOT, "nh-churn");
    const out = join(root, "out");
    const cli = join(root, "rotifer");
    mkdirSync(root, { recursive: true });
    // A fake CLI: `network start` writes daemon.json pointing at the node's
    // control API (its port in HOME/api-port), `network stop` removes it;
    // every call is logged with its HOME.
    writeFileSync(
      cli,
      [
        "#!/bin/bash",
        'echo "$HOME $*" >>"$CLI_LOG"',
        'case "$1 $2" in',
        '  "network start") printf \'{"port": %s, "token": "t", "pid": 1}\' "$(cat "$HOME/api-port")" >"$HOME/.rotifer/daemon.json" ;;',
        '  "network stop") rm -f "$HOME/.rotifer/daemon.json" ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(cli, 0o755);
    const rows: [number, string, string][] = [];
    for (let i = 1; i <= 3; i++) {
      const home = join(root, `node-${i}`);
      mkdirSync(join(home, ".rotifer"), { recursive: true });
      writeFileSync(join(home, "api-port"), String(await daemon(`P${i}`, () => [])));
      rows.push([i, home, `P${i}`]);
    }
    writeFileSync(join(root, "nodes.tsv"), nodesTsv(rows));
    writeFileSync(join(root, "host"), "127.0.0.1\n");
    writeFileSync(join(root, "bootstrap.list"), "/ip4/127.0.0.1/tcp/19000/p2p/B1\n");
    const env = { CLI_LOG: join(root, "cli.log") };
    const stop = await run(["stop-nodes", "--cli", cli, "--root", root, "--machine", "m", "--nodes", "1,3", "--out", out], env);
    expect(stop.code, stop.err).toBe(0);
    const start = await run(["start-nodes", "--cli", cli, "--root", root, "--machine", "m", "--nodes", "1,3", "--out", out], env);
    expect(start.code, start.err).toBe(0);
    expect(readFileSync(env.CLI_LOG, "utf-8").trim().split("\n")).toEqual([
      `${join(root, "node-1")} network stop`,
      `${join(root, "node-3")} network stop`,
      `${join(root, "node-1")} network start --host 127.0.0.1 --port 19101 --no-mdns --bootstrap /ip4/127.0.0.1/tcp/19000/p2p/B1`,
      `${join(root, "node-3")} network start --host 127.0.0.1 --port 19103 --no-mdns --bootstrap /ip4/127.0.0.1/tcp/19000/p2p/B1`,
    ]);
    const churn = readFileSync(join(out, "churn.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(churn.map((c) => [c.event, c.node, c.peerId])).toEqual([
      ["stop", 1, "P1"], ["stop", 3, "P3"], ["start", 1, "P1"], ["start", 3, "P3"],
    ]);
    for (const c of churn) {
      expect(c.machine).toBe("m");
      if (c.event === "stop") expect(c.doneAtMs).toBeGreaterThanOrEqual(c.atMs);
      else expect(c.readyAtMs).toBeGreaterThanOrEqual(c.atMs);
    }
  });

  it("stop-nodes samples each node's /received just before stopping it, and records when (rehearsal 12-12)", async () => {
    // The buffer is in memory and goes with the node: without this sample,
    // what arrived since the last collection was lost and counted missing.
    const root = join(ROOT, "nh-churn-sample");
    const out = join(root, "out");
    const cli = join(root, "rotifer");
    mkdirSync(root, { recursive: true });
    // A fake CLI: `network stop` removes daemon.json and logs when.
    writeFileSync(
      cli,
      [
        "#!/bin/bash",
        'echo "$HOME $* $(perl -MTime::HiRes=time -e \'printf "%d", time*1000\')" >>"$CLI_LOG"',
        '[ "$1 $2" = "network stop" ] && rm -f "$HOME/.rotifer/daemon.json"',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(cli, 0o755);
    const h1 = join(root, "node-1");
    const h2 = join(root, "node-2");
    mkdirSync(join(h1, ".rotifer"), { recursive: true });
    mkdirSync(join(h2, ".rotifer"), { recursive: true });
    let buffer: unknown[] = [{ geneId: G(1), publisher: "P9", receivedAtMs: 100 }];
    writeFileSync(join(h1, ".rotifer", "daemon.json"), JSON.stringify({ port: await daemon("P1", () => buffer), token: "t", pid: 1 }));
    // Node 2 does not answer: no daemon.json.
    writeFileSync(join(root, "nodes.tsv"), nodesTsv([[1, h1, "P1"], [2, h2, "P2"]]));
    const env = { CLI_LOG: join(root, "cli.log") };
    expect((await run(["collect", "--root", root, "--machine", "m", "--out", out])).code).toBe(0);
    // G2 arrives after that collection, then the nodes are stopped.
    buffer = [...buffer, { geneId: G(2), publisher: "P9", receivedAtMs: 200 }];
    const stop = await run(["stop-nodes", "--cli", cli, "--root", root, "--machine", "m", "--nodes", "1,2", "--out", out], env);
    expect(stop.code, stop.err).toBe(0);
    const samples = readFileSync(join(out, "received.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    const n1 = samples.filter((x) => x.node === 1);
    const n2 = samples.filter((x) => x.node === 2);
    // Node 1: the collection, then the sample before the stop, holding G2 alone (new).
    expect(n1).toHaveLength(2);
    expect(n1[1]).toMatchObject({ ok: true, announcements: [{ geneId: G(2), publisher: "P9", receivedAtMs: 200 }] });
    // Node 2: failed in the collection and again before its stop, and stopped all the same.
    expect(n2.map((x) => x.ok)).toEqual([false, false]);
    const churn = readFileSync(join(out, "churn.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(churn.map((c) => [c.event, c.node])).toEqual([["stop", 1], ["stop", 2]]);
    expect(churn[0].sampledAtMs).toBe(n1[1].t);
    expect(churn[0].sampledAtMs).toBeLessThanOrEqual(churn[0].atMs);
    expect(churn[1].sampledAtMs).toBeNull();
    const stopped = readFileSync(env.CLI_LOG, "utf-8").trim().split("\n");
    expect(stopped.map((l) => l.split(" ").slice(0, 3).join(" "))).toEqual([`${h1} network stop`, `${h2} network stop`]);
    // The sample was taken before node 1 was stopped.
    expect(Number(stopped[0].split(" ")[3])).toBeGreaterThanOrEqual(churn[0].sampledAtMs);
  });

  it("start-nodes records a node that does not come back, and fails naming it", async () => {
    const root = join(ROOT, "nh-churn-dead");
    const out = join(root, "out");
    const cli = join(root, "rotifer");
    const home = join(root, "node-1");
    mkdirSync(join(home, ".rotifer"), { recursive: true });
    writeFileSync(cli, "#!/bin/bash\n[ \"$1 $2\" = 'network start' ] && exit 1\nexit 0\n");
    chmodSync(cli, 0o755);
    writeFileSync(join(root, "nodes.tsv"), nodesTsv([[1, home, "P1"]]));
    writeFileSync(join(root, "host"), "127.0.0.1\n");
    writeFileSync(join(root, "bootstrap.list"), "\n");
    const r = await run(["start-nodes", "--cli", cli, "--root", root, "--machine", "m", "--nodes", "1", "--out", out]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("node(s) 1 on m did not come back");
    expect(JSON.parse(readFileSync(join(out, "churn.jsonl"), "utf-8"))).toMatchObject({ event: "start", node: 1, readyAtMs: null });
  });

  it("stop-nodes refuses a node that was never started, before stopping any", async () => {
    const root = join(ROOT, "nh-churn");
    const r = await run(["stop-nodes", "--cli", join(root, "rotifer"), "--root", root, "--machine", "m", "--nodes", "1,7", "--out", join(root, "out2")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no node 7");
    expect(existsSync(join(root, "out2", "churn.jsonl"))).toBe(false);
  });
});
