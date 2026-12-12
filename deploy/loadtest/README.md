# P2P load test (B3/B4)

Tools to start many Rotifer P2P nodes on rented machines (or on one
computer), publish announcements, sample every node, and compute the numbers
the B3/B4 acceptance asks for against the budgets of RFC §9.1. Made for
T-252; the plan is in the team drafts (`T-252-b3-b4-loadtest-plan.md`).

The tools rent nothing by themselves until you run `up` with a cloud
provider **and** a token file. Renting machines costs money: a cloud run needs
the owner's approval first.

| File | What it does |
|---|---|
| `loadtest.sh` | The orchestrator: `up`, `install`, `start`, `run`, `fetch`, `down`, `count` |
| `node-host.sh` | Runs on each machine: starts ≤ 10 nodes (own HOME, own port), samples them, announces, searches, stops |
| `analyze.mts` | Reads the collected records, writes `report.json` and `report.md` |
| `providers/local.sh` | "Machines" are directories on this computer, every address 127.0.0.1 |
| `providers/hetzner.sh`, `providers/vultr.sh` | Cloud providers (Vultr run against the real API from 11-30; Hetzner not yet) |
| `providers/common-cloud.sh` | Token-file check, API calls, SSH, the power-off timer |

`--help` on each script lists every command and flag; every flag that opens
machines or starts nodes is required, and a missing one stops the script
with its name. Nothing asks for confirmation.

## Dry run on one computer

`.github/workflows/loadtest-dryrun.yml` (manual: Actions → "Load-test dry
run") does this on a runner: 1 bootstrap node and 10 nodes on 127.0.0.1,
dialling only each other; 20 announcements; collection; analysis; the report
in the job summary and as an artifact. **The dry run checks the tools only.
It is not the B3/B4 acceptance run**, and its report says so on top.

By hand, from the repository root, with a `rotifer` built from this
checkout (the addon must have `receivedAtMs`, T-252):

```bash
deploy/loadtest/loadtest.sh up --run-dir /tmp/lt --provider local --run-id dry1 --bootstrap-machines 1 --workers 1 --ttl-minutes 30
deploy/loadtest/loadtest.sh install --run-dir /tmp/lt --cli "$(command -v rotifer)"
deploy/loadtest/loadtest.sh start --run-dir /tmp/lt --nodes-per-machine 10 --first-port 19100 --batch-size 5 --batch-pause 2
deploy/loadtest/loadtest.sh run --run-dir /tmp/lt --announcements 20 --interval-seconds 3 --collect-seconds 5 --settle-seconds 20
deploy/loadtest/loadtest.sh down --run-dir /tmp/lt
node deploy/loadtest/analyze.mts --results /tmp/lt/results --out /tmp/lt/report
```

Needs bash (3.2 is enough), curl, jq, ps and Node 22.18 or later.

## Cloud run

Only after the owner has approved the spend. You need:

- an API token in a file only you can read (`chmod 600`), its path in
  `LOADTEST_TOKEN_FILE`. The scripts read it from there, send it only in the
  `Authorization` header, and never print it. Use a token scoped to this
  project, and revoke it after the run;
- an SSH key the provider knows (`--ssh-key-ref`) and its private file
  (`--ssh-key-file`);
- your public IP (`--operator-ip`): the firewall lets SSH in only from it, and
  the ports `--port-from`..`--port-to` only between the run's machines.

Every node has to listen inside `--port-from`..`--port-to`, or no other node
can reach it: the bootstrap machines on `--bootstrap-port` (not
`deploy/p2p-server`'s default 9878, which the official nodes keep), the
workers on `start --first-port` and the next `--nodes-per-machine − 1`
ports. `up` refuses a bootstrap port outside the range before renting;
`install` checks the port took on each bootstrap machine; `start` refuses
worker ports or a bootstrap address outside it before starting a node.

A whole Vultr run, from the repository root. Set the first three lines; the
rest runs as it is:

```bash
export LOADTEST_TOKEN_FILE=~/.config/rotifer-loadtest/vultr.token
KEY_ID=<your Vultr SSH key id>     # GET /v2/ssh-keys, or the console's SSH Keys page
KEY_FILE=~/.ssh/loadtest           # the private half of that key
RUN=./runs/b3-1
deploy/loadtest/loadtest.sh up --run-dir "$RUN" --provider vultr --run-id b3-1 \
  --bootstrap-machines 1 --workers 1 --ttl-minutes 180 --regions fra,ams --type vc2-1c-1gb \
  --image 2284 --ssh-key-ref "$KEY_ID" --ssh-key-file "$KEY_FILE" \
  --operator-ip "$(curl -4 -fsS https://api.ipify.org)" \
  --port-from 19000 --port-to 19200 --bootstrap-port 19000
deploy/loadtest/loadtest.sh install --run-dir "$RUN" --cli-version 0.40.0 \
  --deploy-commit "$(git rev-parse origin/main)" --bootstrap-quota-bytes 1073741824
deploy/loadtest/loadtest.sh start --run-dir "$RUN" --nodes-per-machine 10 --first-port 19100 \
  --batch-size 5 --batch-pause 2
deploy/loadtest/loadtest.sh run --run-dir "$RUN" --announcements 20 --interval-seconds 3 \
  --collect-seconds 5 --settle-seconds 20
deploy/loadtest/loadtest.sh down --run-dir "$RUN"
node deploy/loadtest/analyze.mts --results "$RUN/results" --out "$RUN/report"
```

`--image 2284` is Vultr's os_id for Ubuntu 24.04 x64 (check `GET /v2/os`).
For Hetzner: `--provider hetzner`, its token file, `--regions fsn1,hel1
--type cx23 --image ubuntu-24.04`, the SSH key's name as `--ssh-key-ref`,
and `--max-machines` (below).

`install` first waits until every machine answers SSH: a new machine has its
address before its sshd is up. It tries every 5 s for up to 5 minutes a
machine (`LOADTEST_SSH_WAIT_SECONDS`, `LOADTEST_SSH_RETRY_SECONDS`; 5 minutes
is an estimate, and install logs how long each machine took). On Vultr, a
machine that has not answered by then is deleted and a new one made in its
place: same role, region and type, named `NAME-r1` (then `-r2`), with the
run's tag, its address in the firewall group instead of the old one, and its
line in `machines.tsv`; a new machine at an address that already failed is
replaced at once (b3-1c, b3-1d: one address never answered through the
proxy, and Vultr gave it to both runs). After 2 replacements, or on Hetzner
at once, install stops, naming the machine, every address that did not
answer and SSH's last error; `down` deletes every machine made on the way. SSH keeps the machines' host keys
in the run's own `known_hosts`, never in `~/.ssh/known_hosts`: providers hand
a deleted machine's address to the next new one, with a new key. Each
machine gets one SSH connection, reused by every call for 2 minutes after
the last (socket in `/tmp/rotifer-lt-<uid>/`).

An ssh or scp call whose connection drops (exit 255) is tried again: 4
tries in all, waiting 3, 6 and 12 s (`LOADTEST_SSH_TRIES`,
`LOADTEST_SSH_RETRY_WAIT`; both estimates), with the machine and the try in
the log. A remote command that fails by itself is not tried again. No try
starts past the machines' deadline, nor, in `run`, past its stop line (the
deadline less the fetch margin). A retried call can run its remote step a
second time: every step allows that (`node-host.sh announce` and `search`
skip a gene they already recorded), except `node-host.sh start`, which
refuses nodes already started.

A Vultr run takes at most
49 machines: its firewall group holds 50 rules, one per machine plus SSH.
`up` refuses a bigger run before renting anything.

A Hetzner account caps its shared vCPUs (console → Limits), and a new
account cannot raise the cap. `--max-machines` is required for Hetzner: the
free shared vCPUs divided by the type's vCPUs (a CX23 has 2). `up` refuses a
bigger run before renting anything. The number changes as servers come and
go, so read it off the console before each run. Workers get Node (pinned by
SHA-256, `../p2p-server/node-version`) and `@rotifer/playground@<version>`;
bootstrap machines get `deploy/p2p-server` at `--deploy-commit`, the way the
official nodes run. The run never dials the official public nodes.

**The bootstrap machines let the run's workers past their per-IP limits.**
`deploy/p2p-server` limits each source IP on the P2P port to 20 connections
at once and 30 new ones a minute (burst 20). A worker's ten nodes share one
IP, and on b3-0f (12-06) that limit dropped 395 of their SYNs: no node
connected. So, after installing, `install` adds one rule to each bootstrap
machine's `table inet rotifer` input chain, just before those limits:
accept the run's worker IPs on the bootstrap port (comment
`rotifer-loadtest-workers`, with a counter). **The per-IP limits are not
part of what a load test measures.** `deploy/p2p-server` itself is
unchanged. `install` stops before installing anything if a worker has no
IPv4 address, and fails if a bootstrap machine does not take the rule,
printing the remote exit status and what the machine wrote to stderr.
Anything that reloads the firewall (`rotifer-quota load`: a restart, a
reboot, a new billing period) removes the rule; run `install` again.
`fetch` shows it, with its counter, in `bootstrap.txt`.

**`install` lets the run's ports through ufw.** On b3-0h (12-06) the
provider's Ubuntu 24.04 image had ufw on, on the bootstrap machine and the
worker alike (deny incoming, only 22/tcp allowed). So, where ufw is
active, `install` runs `ufw allow` on every machine, and nothing else:
ufw stays on and keeps its other rules.

| Machine | Port let through ufw | Why |
|---|---|---|
| bootstrap | `--bootstrap-port` (`19000/tcp`) | the only port its node listens on |
| worker | `--port-from`..`--port-to` (`19000:19200/tcp`) | `start` puts its nodes in that range, listening on every address; other machines dial them (the bootstrap node's identify and AutoNAT dial-backs, nodes that found each other through it). `up`'s provider firewall already lets that range in, from the run's machines only |

Where ufw is missing or inactive, nothing is changed. A ufw that does not
show the rule afterwards stops `install`.

**No other firewall may drop the bootstrap port.** A packet must pass every
nftables table on the input hook; an accept in `table inet rotifer` does not
help against another table's drop. On b3-0g (12-06) the allow rule counted
575 SYNs and none got an answer. So `install` (at its end) and `start`
(before any node starts) read each bootstrap machine's `nft list ruleset`
and stop when another IPv4 table hooked on input drops by policy, or has a
drop or reject rule for the port, and no rule in that table accepts the
port. The message names the machine, the table, the chain and the rule. A
typical source is ufw enabled in the provider's image, which iptables-nft
shows as `table ip filter`, chain `INPUT`, `policy drop`; `install`
lets the port through it first (above), so after `install` the check
passes unless something else drops the port. Anything else is reported,
never changed: let the port through on the machine (or ask), or run
`down`. A table counts as letting the port through when it has any accept
rule naming it, even one limited to some addresses.

**Stopping the bill.** `down` deletes every machine the provider lists under
the run's label or tag, deletes the firewall, then counts what is still
billed and exits 1 unless that is 0. `count` prints that number at any time.
When the provider cannot be asked (no network, the token refused, an answer
that is not a list), both exit 1 without a number and name the provider and
the call: an unknown count is never reported as 0. Vultr's list is fetched
whole and filtered here, by the run's tag or a label `<run-id>-b<N>` /
`<run-id>-w<N>`: its `?tag=` filter found none of a run's machines (11-30).
A machine in `machines.tsv` that the list leaves out is then asked for by
id; if it still exists, or cannot be asked about, the count is unknown too.
A call with no answer, an empty answer, HTTP 429 or 5xx is tried 4 times in
all, waiting 3, 6 and 12 s (`LOADTEST_API_TRIES`,
`LOADTEST_API_RETRY_SECONDS`; both estimates, from 5 of 30 calls failing
through the run's exit on 12-07). A create is never repeated blind: after a
lost answer, or HTTP 429 or 5xx, Vultr's list is checked for the machine (or
firewall rule) first, and if the list cannot be read, `up` stops instead.
A test runs a whole small run (`up` to `down`) with 1 in 5 ssh, scp and API
calls failing, and fails if any step does, if a machine is left, or if a
machine is made twice; the same run with tries turned off must fail.
After adding the firewall rules, `up` on Vultr lists the group and checks
it holds one rule per machine plus SSH; a rule it lacks is added once more,
and if one is still missing, or the list cannot be read, `up` stops before
attaching the group, naming the missing rules and what the group lists
(b3-1a, 12-07: after a rule POST with no answer, one worker of eight never
reached the bootstrap machine).
`up` also starts a local watchdog that runs `down` when `--ttl-minutes` is
over, and every machine powers itself off then. A powered-off machine is
still billed (Vultr bills it in full), so the watchdog and `down` are what
stop the bill, not the power-off: keep the computer that ran `up` awake, or
run `down` yourself. Deleting from the machine itself would need the token
on it, so it is not done.

## When nodes do not connect

After starting the nodes, `start` waits up to `--connect-seconds` (60) for
every node of every worker to have a connection. A node dials its bootstrap
node at most 5 s after it starts and, while that fails, again after 1, 2, 4,
8 and 16 s, so 60 s gives the last node started five tries; on 127.0.0.1
every node connects within 2 s.

- Every node connected: `start: nodes connected: <worker> 10/10`.
- Some connected on every worker: a warning, and the run goes on.
- A worker with no connected node: `start` fetches the diagnostics and
  exits 1, without a 20-minute run of zeros (b3-0e, 11-30). The message
  says, for each bootstrap address, what a TCP connection from that worker
  got:
  - **no answer in 5 s**: something on the way drops it, the provider's
    firewall or the bootstrap machine's nftables;
  - **refused**: the bootstrap machine answers, but nothing listens on that
    port;
  - **gets through**: the network is fine, the nodes' own dial or handshake
    fails.

  On Vultr it also lists the run's firewall group as the API lists it at
  that moment, and names each machine whose address no rule lets in on
  `--port-from`..`--port-to`: the firewall drops that machine's connections
  to every other one. If the API cannot be asked, it says so.

The machines stay up after a failed `start`: run `down`.

`fetch` (and `down`, which fetches first) brings back a `diag/` folder from
every machine, the cloud bootstrap machines included:

| Machine | `diag/` holds |
|---|---|
| every one running `node-host.sh` | `machine.txt` (TCP probe of each bootstrap address, the TCP states towards it, the listening sockets), and per node `node-N.daemon.log` (last 2 MB), `node-N.start.log`, `node-N.status.json` (peer ID, connections, limits, denials, roles, announced addresses, NAT; no token) |
| cloud bootstrap (`deploy/p2p-server`) | `bootstrap.txt`: `rotifer-node-status`, the three services, the workers' allow rule and its counter, listening sockets, TCP states on the bootstrap port, the nftables counters (`p2p_*_drops` are the per-IP limits) and rules, the last 300 lines of the node's journal |
| every one | `firewall.txt`: `nft list ruleset`, `ufw status verbose`, `iptables-save`, `ip6tables-save` (each "not present" when the command is missing), the count of TCP sockets in SYN-RECV, and from `nstat -az` `TcpExtListenDrops`, `TcpExtListenOverflows`, `TcpExtTCPReqQFullDrop`, `TcpExtSyncookiesSent` |

The node-side checks are `node-host.sh connected`, `probe` and `diag`.

**How fetch brings the results back.** On b3-1f (12-08) each worker's
`received.jsonl` was about 190 MB, and fetching one through the run's proxy
took about 7 minutes; one machine after another, `down` fetched for 56
minutes while all 9 machines were billed. Now:

- Each machine packs its results first (tar, then zstd; `install` adds
  zstd), and this computer unpacks them into `results/<machine>/`, the same
  files as before, so `analyze.mts` reads them unchanged. zstd made
  b3-1f-w1's 189 MB into 0.6 MB (gzip: 36 MB), since each line repeats its
  node's whole list. Where zstd is missing, on the machine or here, it is
  gzip (`LOADTEST_FETCH_KIND=gz` forces it); where packing fails, the files
  are fetched as they are (`LOADTEST_FETCH_PACK=0` always does that).
- The machines are diagnosed, packed and fetched 8 at once
  (`LOADTEST_FETCH_JOBS`; an estimate of what the proxy carries), each call
  still tried again when its connection drops. The log gives each machine's
  seconds and sizes, then how many were fetched and which were not.
- Before fetching, the log estimates how long it will take
  (`LOADTEST_FETCH_KBPS`, 450 KB/s a connection, from b3-1f) against the
  time left. Nothing is fetched past the machines' deadline less 2 minutes
  (`LOADTEST_DELETE_MARGIN_SECONDS`, an estimate of what `down` needs to
  delete them): a fetch still running then is stopped, the machines left
  are named, and `down` deletes every machine on time. `fetch` exits 1 when
  any machine was not fetched; `down` deletes anyway.

## How collection works

**Timing.** Every ssh call through the run's proxy took about 1.7 s on
b3-1b (12-07, median of 1840), whatever the command. `run` used to collect
the machines one after another (collect, then clock: 2 calls a machine) and
publish between rounds, so with 8 workers a round took 43 s and an
announcement went out every 43 s instead of every 10 s. At 13:33 the
machines shut down at their 180-minute deadline with 231 of 360
published, and nothing was fetched. Now:

- Collection runs in the background, every machine at once, so a round
  takes about as long as one machine's two calls. A round still running
  when the next is due is skipped. Publishing an announcement still takes
  its own three calls (announce, its gene ID, the search), about 6 s on
  b3-1b: keep `--interval-seconds` above that.
- `run` reads the machines' deadline from `up` (`--ttl-minutes`). It
  refuses to start when the announcements and settle time would end later
  than 15 minutes before it, and stops publishing (exit 1, "fetch now")
  when it gets there anyway. The 15 minutes are an estimate of what fetch
  and down need, not a measurement (`LOADTEST_FETCH_MARGIN_SECONDS`).
- When collect fails on every machine 3 rounds in a row
  (`LOADTEST_RUN_MAX_DEAD_ROUNDS`), `run` stops with exit 1: the machines
  cannot be reached. On b3-1b, after they powered off, `run` went on
  failing for 20 minutes.

Each node keeps the last 1024 accepted announcements in `/received`
(`MAX_RECEIVED_MESSAGES`, `crates/rotifer-core/src/p2p/node.rs`); older ones
are dropped. So `run` samples every node every `--collect-seconds`;
`analyze.mts` takes, for each (receiving node, gene ID, publisher), the
earliest `receivedAtMs` seen in any sample. Keep `announcements per collect
interval` far below 1024; the report counts samples whose list was full
(`bufferFullSamples`, from each sample's `bufferCount`), where an arrival
could have been lost.

A sample writes only the announcements its node had not shown before (the
earliest `receivedAtMs` of each gene ID and publisher), plus `bufferCount`,
how many `/received` held; what was shown is kept in the machine's
`lt-out/.seen/`. Until step 2 every sample wrote the whole list: b3-1f's
1-hour run wrote about 190 MB a worker, which 24 hours of 305 nodes would
have made several GB a worker. `analyze.mts` reads both forms, line by
line, keeping only the fields it uses.

**24-hour scale** (T-252 step 2: 305 nodes, 2 400 announcements and a
burst of 100). `synth-results.mts` writes made-up results of that shape
(only the shape is made up: nothing in them measures the network);
`analyze.mts` over them, on a MacBook (Apple M-series, Node 22), measured
2026-12-12:

```
node deploy/loadtest/synth-results.mts --out /tmp/syn --collect-seconds 60
/usr/bin/time -l node deploy/loadtest/analyze.mts --results /tmp/syn/results --out /tmp/syn/report
```

| `--collect-seconds` | Results on disk | analyze: time | analyze: peak memory |
|---|---|---|---|
| 60 | 421 MB | 7 s | 0.95 GB |
| 10 (about b3-1f's pace) | 1.7 GB | 72 s | 2.5 GB |

At this scale `Math.max(...delays)` overflowed the stack (about 760 000
delays); analyze now takes maxima with a loop.

On disk, one node over 24 hours (status lines at b3-1f's real 780 bytes;
received lines as `synth-results.mts` writes them; `.seen/` about 0.3 MB):

| `--collect-seconds` | received | status | one node | one machine (10 nodes) | 300 nodes |
|---|---|---|---|---|---|
| 60 | 0.6 MB | 1.1 MB | about 2 MB | about 20 MB | about 0.6 GB |
| 10 | 1.7 MB | 6.7 MB | about 9 MB | about 90 MB | about 2.7 GB |

The whole-list form would have written each full buffer (1024 entries,
about 175 KB) every sample: about 250 MB a node at 60 s, 1.5 GB at 10 s.

A full buffer may drop arrivals between two samples. The node drops its
oldest entries first (`push_bounded`), so each sample also records
`seenBefore`, how many of its entries an earlier sample showed: while one
is still there, nothing newer was dropped unseen. `bufferFullSamples`
counts only full samples with `seenBefore` 0 (for collections before step
2, every full sample). A burst of 100 in 10 minutes sampled every minute
leaves 1 014 of 1 024 entries seen before, and loses nothing (tested).

Collect every 60 s for the 24-hour run: 1 440 samples a node is plenty
for the memory slope, and 100 announcements an hour leave about 2 in each
interval, far from 1024.

`receivedAtMs` is the receiving node's clock and `publishedAtMs` the
publishing machine's. `run` reads every machine's clock against the
orchestrator's at each round (`clocks.jsonl`) and the analysis subtracts each
machine's median offset.

An arrival earlier than its publication, after that correction, is a clock
error, not a fast delivery. The report counts these arrivals
(`clockCheck.arrivalsBeforePublication`) and leaves them out of the P90 and
the max. It also counts reading pairs on one machine whose second reading
is the earlier one (`clockCheck.backwardReadings`): a publish answered
before it was sent, a negative search time, a clock sample whose "after" is
before its "before". Negative search times are left out of the search P50.
If either count is above 0, `clockCheck.trusted` is false and the broadcast
verdict in `report.md` reads "clock not trusted". The dry run, where every
node shares one runner's clock, fails on it.

The scripts read the wall clock from bash 5's `EPOCHREALTIME` (or `node`
without it), not from `date +%s%3N`: uutils coreutils' `date` (0.10.0 on the
CI runners) drops the leading zeros of `%N` before cutting it to 3 digits,
so in the first 100 ms of each second it reads 100–900 ms ahead.

An announcement counts as expected at a node only if that node answered a
sample before and after it was published; a node that was down then is not
counted as missing it.

## Burst and churn (T-252 step 2)

Plan §4 asks for a burst (100 announcements in 10 minutes) on top of the
regular load, and for 20 % of the nodes to be stopped and started again,
with the broadcast criterion back within 10 minutes (a draft value). Both
are flags of `run`, so they happen in the same run as the regular load:

```
deploy/loadtest/loadtest.sh run --run-dir /tmp/lt --announcements 2400 --interval-seconds 36 \
  --collect-seconds 60 --settle-seconds 300 \
  --burst-announcements 100 --burst-seconds 600 --burst-after-seconds 21600 \
  --churn-percent 20 --churn-down-seconds 300 --churn-after-seconds 43200
```

- **Burst.** `--burst-after-seconds` after `run` starts, N more
  announcements go out evenly over `--burst-seconds`, beside the regular
  ones, named `lt-<run-id>-burst-<k>` (the regular ones are
  `lt-<run-id>-<k>`) and recorded with `"round": "burst"`. They are not
  looked up: the regular ones measure search, and each lookup costs two more
  ssh calls, which would slow the burst. Each goes out in the background,
  up to `LOADTEST_BURST_JOBS` (8) at once, and so does each regular
  announcement with its search (three ssh calls; one at a time), so
  neither a slow ssh call nor a regular announcement holds the burst back:
  in turn with them, one at a time, the local rehearsal of 12-12 sent 10
  set over 10 s in 40 s. On b3-1f's cloud machines one announce took about 1.5 s through the
  proxy (announce to the search's start: 3.1 s median, two calls), against
  6 s a burst announcement at 100 in 10 minutes. `run` writes the burst's
  set start and length to `plan.jsonl`; the report's burst row gives how
  long the burst actually took beside them, and says **fell behind** when
  it started more than one set gap late, took more than one set gap longer
  than set, or published fewer than set.
- **Churn.** `--churn-after-seconds` after `run` starts, `--churn-percent`
  of the workers' nodes (rounded, at least one) are picked at random
  (`churn.plan` in the run directory), stopped with `node-host.sh
  stop-nodes`, and `--churn-down-seconds` later started again with
  `start-nodes`: same HOME, port, node key (so the same peer ID) and
  bootstrap addresses as `start` gave them. A node's `/received` buffer is
  in memory and goes with it, so `stop-nodes` samples each node just
  before it stops it, as `collect` does. When churn is due, `run` counts
  its nodes as down at once (nothing new is published from or searched on
  them), and starts the stop once what was sent before has ended and no
  collection round runs; no round starts meanwhile. Without that
  sample, the 12-12 rehearsal counted 9 pairs missing that had arrived
  after the last collection, up to 20 s before the stop. Each machine
  records in `churn.jsonl` when each node was sampled (`sampledAtMs`, null
  when the sample failed), stopped, and when its `/status` answered
  again. While nodes are down, no announcement is published from them and
  no search runs on them.
- **What the report does with it.** An announcement published while a node
  was down, or up to 5 s (the P90 budget) before it stopped, is not
  expected at that node: those pairs are counted as offline
  (`broadcast.offlinePairs`), not missing. So is one published from 5 s
  before the node's last answered sample before its stop on that no sample
  shows at the node: it would have arrived after that sample and gone with
  the buffer (`churn.unobservedPairs`, and the longest such gap,
  `churn.unobservedMaxSeconds`; both near 0 when `stop-nodes` sampled the
  node, which `churn.stopsSampled` counts). Recovery starts at R, when the
  last stopped node answered again; over the announcements published in the
  20 minutes after R, the first one from which all the later ones, taken
  together, meet the broadcast criterion (P90 < 5 s, none missing) marks
  recovery, and the churn row gives its time after R against 10 minutes.
  Recovery cannot be measured finer than the gap to the first announcement
  after R, which the row also gives (about 36 s at 100 an hour). A node that
  never answered again fails the row. Samples that failed while a node was
  down on purpose are counted apart (`churn.plannedDownSamples`), not as
  failures.

## What the report computes

| Number | From | Budget (RFC §9.1) |
|---|---|---|
| Broadcast delay P90 and max, missing ratio | arrival − publication, per (node, announcement) | P90 < 5 s, none missing |
| Search P50 and success rate | `search.jsonl` (`POST /search` latency), searches from a node other than the publisher; `run` never searches from the publisher, and a search an older run made there is counted apart (`search.sameNode`): a node does not count itself as a provider | P50 < 2 s |
| P2P memory max and growth (MB/h) | the `memory` each node reports in `/status`: routing table (by its reserved capacity: 256 buckets of 20 entries, about 1.7 MB even when empty, plus addresses), DHT store (by its maps' slots) and received buffer counted, GossipSub's caches estimated from recent traffic (on their own row). Narrower than the "P2P part" (5–9 MB) of the memory breakdown cited in plan §6 D-15: connection buffers, the tokio runtime, allocator free space and the V8 heap are not in it | < 50 MB |
| Process memory max: RSS, RssAnon, PSS | RSS from `ps`; RssAnon (`/proc/<pid>/status`) and PSS (`/proc/<pid>/smaps_rollup`) on Linux, "unavailable" elsewhere. The whole daemon: Node.js, the native node, their libraries | reported only |
| CPU, median and max over nodes | CPU time over each node's whole run, from `/proc/<pid>/stat` on Linux (clock ticks); `ps` elsewhere counts whole seconds only | < 2 % |
| Bandwidth per node | machine byte counters (`/proc/net/dev`) ÷ nodes on it | < 10 KB/s |
| Connections max | `status --json` inbound + outbound | ≤ 100 |
| Burst: P90, max, missing | the same as broadcast, over the `"round": "burst"` announcements only, and how long the burst took against how long it was set to take (`plan.jsonl`; **fell behind** when it did not keep that pace) | P90 < 5 s, none missing |
| Churn: recovery after restart | see "Burst and churn" above | ≤ 10 min (plan §4 ④, draft) |
| Nodes down, failed samples | samples a node did not answer (not counting those while it was stopped on purpose) | — |

On one machine ≤ 10 nodes: each node then sees at most 10 peers on one IP,
the gossipsub P6 threshold (`crates/rotifer-core/src/p2p/outbound.rs`).
Bandwidth from the machine counters includes SSH and everything else on it,
so it is an upper bound. The counters leave out the loopback interface: in
the dry run, where every node talks over 127.0.0.1, the bandwidth number does
not measure the nodes at all (and without `/proc/net/dev`, on macOS, it is 0).

## Adding a provider

A provider is a file in `providers/` that defines the functions listed at the
top of `providers/local.sh` (`provider_check`, `provider_create`,
`provider_firewall`, `provider_list`, `provider_delete`, `provider_cleanup`,
`provider_wait_ready`, `provider_exec`, `provider_fetch`). `provider_list` must find every billed
machine of a run by its label or tag alone, so `down` can delete them even
when `machines.tsv` is lost. Optional: `provider_replace_firewall OLD_IP
NEW_IP NEW_ID` (Vultr has it); with it, `install` replaces a machine whose
SSH never answers.

Tests: `tests/unit/loadtest-analyze.test.ts` (hand-made records in, numbers
out) and `tests/unit/loadtest-scripts.test.ts` (flags, the token check, and
`up` → `count` → `down` with the local provider).
