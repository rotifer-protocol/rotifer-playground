#!/usr/bin/env bash
# Runs the load-test nodes of one machine and reads them (T-252). The
# orchestrator (loadtest.sh) runs it on every test machine, or locally for the
# dry run. It never reads a cloud token and never touches the official nodes:
# every address it dials is one you pass with --bootstrap.
#
# Usage: node-host.sh <command> [flags]   (node-host.sh --help for all)

set -euo pipefail
umask 077

# No update check, no telemetry, and never the production Cloud.
export ROTIFER_NO_UPDATE_CHECK=1 DO_NOT_TRACK=1 ROTIFER_CLOUD_ENDPOINT=http://127.0.0.1:9

MAX_NODES_PER_MACHINE=10 # same-IP penalty P6 starts above 10 nodes (outbound.rs)

usage() {
	cat <<'EOF'
node-host.sh: start, read and stop the load-test nodes of one machine.

Commands (every flag shown is required unless marked optional):

  start   --cli PATH --root DIR --machine NAME --count N --host ADDR
          --first-port PORT --batch-size K --batch-pause SECS
          (--bootstrap MULTIADDR ... | --no-bootstrap)
      Start N nodes (1..10), node i with its own HOME (DIR/node-i) and port
      PORT+i-1, K at a time with SECS between batches. Each node records
      consent for itself and starts with --no-mdns. Writes DIR/nodes.tsv.

  collect --root DIR --machine NAME --out DIR
      One sample of every node: /received, `status --json`, memory and CPU
      time of its process (RSS, and on Linux RssAnon and PSS), the P2P
      memory the node reports, and this machine's network byte counters.
      Appends to OUT/received.jsonl, OUT/status.jsonl, OUT/host.jsonl.
      From /received only the announcements this node had not shown in an
      earlier sample are written (the earliest receivedAtMs of each gene
      and publisher), with bufferCount, how many /received held, and
      seenBefore, how many of those an earlier sample showed: a 24-hour
      run would otherwise write the whole buffer, up to 1024 entries, every
      sample (T-252 step 2). What was shown is kept in OUT/.seen/.

  announce --root DIR --machine NAME --node I --gene NAME --out DIR [--round R]
      Announce a fresh local gene from node I. Appends the time just before
      the call (publishedAtMs) and the gene ID to OUT/published.jsonl, with
      "round": R (regular when not given; loadtest.sh run's burst: burst).

  stop-nodes --cli PATH --root DIR --machine NAME --nodes I,J,... --out DIR
      Stop those nodes (loadtest.sh run's churn). Each node's /received is
      sampled first, as collect does (it is held in memory and lost with
      the node). Appends one line per node to OUT/churn.jsonl: {"event":
      "stop", "sampledAtMs": that sample's time (null when it failed),
      "atMs": time just before the stop, "doneAtMs": when it returned}.

  start-nodes --cli PATH --root DIR --machine NAME --nodes I,J,... --out DIR
      Start those nodes again, each with its own HOME, port and node key
      (same peer ID) and the bootstrap addresses start was given. Appends
      {"event": "start", "atMs": just before the start, "readyAtMs": when
      its /status answered (null when it did not within 30 s), "peerId"} to
      OUT/churn.jsonl. Exits 1, naming them, when a node did not come back.

  search  --root DIR --machine NAME --node I --gene-id V2ID --out DIR
      Look V2ID up in the network from node I (DHT and gossip). Appends the
      latency and whether it was found to OUT/search.jsonl.

  connected --root DIR
      Print "CONNECTED TOTAL": the started nodes with at least one
      connection, and all of them.

  probe   --bootstrap MULTIADDR ...
      One TCP connection to each /ip4/IP/tcp/PORT address: prints
      "ADDR<TAB>open", "refused" or "no-answer" (nothing back in 5 s).

  diag    --root DIR --out DIR [--bootstrap MULTIADDR ...]
      Why nodes did not connect, into OUT/diag: each node's start.log,
      daemon.log and /status counters, a TCP probe of each bootstrap
      address, this machine's TCP connections to it, listening sockets.

  stop    --cli PATH --root DIR
      Stop every node started under DIR.

  clock
      Print this machine's clock, Unix ms.

Example (two nodes on loopback that dial no one, as the first nodes of a
network; later nodes pass --bootstrap with an address from nodes.tsv):

  deploy/loadtest/node-host.sh start --cli "$(command -v rotifer)" --root /tmp/lt --machine m1 \
    --count 2 --host 127.0.0.1 --first-port 19100 --batch-size 2 --batch-pause 0 \
    --no-bootstrap
  deploy/loadtest/node-host.sh collect --root /tmp/lt --machine m1 --out /tmp/lt-results
  deploy/loadtest/node-host.sh stop --cli "$(command -v rotifer)" --root /tmp/lt

Needs bash, curl, jq and ps. Exits non-zero, saying what is missing, on any
missing flag, missing tool or node that does not come up.
EOF
}

die() {
	printf 'node-host.sh: %s\n' "$*" >&2
	exit 1
}

need_tools() {
	local t
	for t in curl jq ps; do
		command -v "$t" >/dev/null 2>&1 || die "needs $t on PATH"
	done
}

now_ms() {
	# Wall clock in ms, read in this shell: bash 5's EPOCHREALTIME, else node.
	# Not `date +%s%3N`: uutils coreutils' date (0.10.0 on the CI runners)
	# drops the leading zeros of %N before cutting it to
	# 3 digits, so in the first 100 ms of each second it reads 100-900 ms
	# ahead (.022 s comes out as .224). That made a quarter of the dry run's
	# arrivals look earlier than their publication (T-252).
	if [[ -n "${EPOCHREALTIME:-}" ]]; then
		local s="${EPOCHREALTIME%[.,]*}" f="${EPOCHREALTIME#*[.,]}000"
		printf '%s%s\n' "$s" "${f:0:3}"
	else
		node -e 'console.log(Date.now())'
	fi
}

# Flags: parsed into FLAG_<name> variables; repeated --bootstrap into BOOTSTRAP.
BOOTSTRAP=()
NO_BOOTSTRAP=0
parse_flags() {
	while (($#)); do
		case "$1" in
		--bootstrap)
			[[ $# -ge 2 ]] || die "--bootstrap needs a multiaddr"
			BOOTSTRAP+=("$2")
			shift 2
			;;
		--no-bootstrap)
			NO_BOOTSTRAP=1
			shift
			;;
		--cli | --root | --machine | --count | --host | --first-port | --batch-size | --batch-pause | --out | --node | --gene | --gene-id | \
			--round | --nodes)
			[[ $# -ge 2 && "$2" != --* ]] || die "$1 needs a value"
			local name="${1#--}"
			name="${name//-/_}"
			printf -v "FLAG_${name}" '%s' "$2"
			shift 2
			;;
		-h | --help)
			usage
			exit 0
			;;
		*) die "unknown flag $1 (see --help)" ;;
		esac
	done
}

# require <flag> ...: each must have been passed.
require() {
	local f v
	for f in "$@"; do
		v="FLAG_${f//-/_}"
		[[ -n "${!v:-}" ]] || die "missing --$f (see --help)"
	done
}

require_int() { # require_int <flag> <min> <max>
	local v="FLAG_${1//-/_}"
	[[ "${!v}" =~ ^[0-9]+$ ]] || die "--$1 must be a whole number, got '${!v}'"
	((${!v} >= $2 && ${!v} <= $3)) || die "--$1 must be between $2 and $3, got ${!v}"
}

node_home() { printf '%s/node-%s\n' "$FLAG_root" "$1"; }

# daemon_get <home> <path>: GET from that node's control API.
daemon_call() { # daemon_call <home> <method> <path> [json body]
	local state="$1/.rotifer/daemon.json" port token
	[[ -f "$state" ]] || return 1
	port="$(jq -r '.port' "$state")"
	token="$(jq -r '.token' "$state")"
	if [[ $# -ge 4 ]]; then
		curl -sS --max-time 30 -X "$2" -H "x-rotifer-token: $token" -H 'content-type: application/json' \
			--data "$4" "http://127.0.0.1:${port}$3"
	else
		curl -sS --max-time 30 -X "$2" -H "x-rotifer-token: $token" "http://127.0.0.1:${port}$3"
	fi
}

# wait_status HOME: print the node's peer ID once its /status answers;
# fail after 30 s.
wait_status() {
	local peer
	for _ in $(seq 1 60); do
		if peer="$(daemon_call "$1" GET /status 2>/dev/null | jq -er '.peerId' 2>/dev/null)"; then
			printf '%s\n' "$peer"
			return 0
		fi
		sleep 0.5
	done
	return 1
}

cmd_start() {
	parse_flags "$@"
	require cli root machine count host first-port batch-size batch-pause
	require_int count 1 "$MAX_NODES_PER_MACHINE"
	require_int first-port 1024 65000
	require_int batch-size 1 "$MAX_NODES_PER_MACHINE"
	require_int batch-pause 0 3600
	if ((NO_BOOTSTRAP)); then
		((${#BOOTSTRAP[@]} == 0)) || die "pass --bootstrap or --no-bootstrap, not both"
	else
		((${#BOOTSTRAP[@]} > 0)) || die "missing --bootstrap MULTIADDR (or --no-bootstrap for the first node of a network)"
	fi
	[[ -x "$FLAG_cli" ]] || die "--cli $FLAG_cli is not an executable file"
	need_tools
	mkdir -p "$FLAG_root"
	local tsv="$FLAG_root/nodes.tsv"
	[[ ! -e "$tsv" ]] || die "$tsv exists: nodes were already started under --root $FLAG_root (stop them first)"

	local i home port bargs=() peer addr
	if ((${#BOOTSTRAP[@]})); then bargs=(--bootstrap "${BOOTSTRAP[@]}"); fi
	printf 'machine\tnode\thome\tport\tpeerId\taddr\n' >"$tsv.tmp"
	# What start-nodes needs to start a node again as it was.
	printf '%s\n' "$FLAG_host" >"$FLAG_root/host"
	printf '%s\n' ${BOOTSTRAP[@]+"${BOOTSTRAP[@]}"} >"$FLAG_root/bootstrap.list"
	for ((i = 1; i <= FLAG_count; i++)); do
		home="$(node_home "$i")"
		port=$((FLAG_first_port + i - 1))
		mkdir -p "$home"
		HOME="$home" "$FLAG_cli" network consent --accept >/dev/null ||
			die "node $i: recording consent failed"
		HOME="$home" "$FLAG_cli" network start --host "$FLAG_host" --port "$port" --no-mdns ${bargs[@]+"${bargs[@]}"} \
			>"$home/start.log" 2>&1 || die "node $i: network start failed (see $home/start.log)"
		peer="$(wait_status "$home")" || die "node $i: its daemon did not answer /status within 30 s (see $home/.rotifer/daemon.log)"
		addr="/ip4/${FLAG_host}/tcp/${port}/p2p/${peer}"
		printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$FLAG_machine" "$i" "$home" "$port" "$peer" "$addr" >>"$tsv.tmp"
		if ((i % FLAG_batch_size == 0 && i < FLAG_count)); then sleep "$FLAG_batch_pause"; fi
	done
	mv "$tsv.tmp" "$tsv"
	printf 'started %s node(s) on %s; addresses in %s\n' "$FLAG_count" "$FLAG_machine" "$tsv"
}

# The jq program collect turns /received into one sample with: the entries
# whose "geneId|publisher" is not a line of $seen, one per key, the one
# with the earliest receivedAtMs (an entry without one, from an older addon,
# sorts last); bufferCount, every entry /received held; and seenBefore, how
# many of them an earlier sample showed. The node drops its oldest entries
# first (node.rs push_bounded), so while one shown entry is still there,
# nothing newer was dropped unseen; a full buffer with seenBefore 0 may have
# lost arrivals between samples.
NEW_ARRIVALS='($seen | split("\n") | map(select(. != "") | {key: ., value: true}) | from_entries) as $s
	| (.announcements | length) as $count
	| ([.announcements[] | select($s["\(.geneId)|\(.publisher)"] // false)] | length) as $before
	| [.announcements[] | select(($s["\(.geneId)|\(.publisher)"] // false) | not)]
	| group_by("\(.geneId)|\(.publisher)")
	| map(sort_by(.receivedAtMs // 9e15) | .[0])
	| {machine: $m, node: $n, peerId: $p, t: $t, ok: true, bufferCount: $count, seenBefore: $before, announcements: .}'

# The started nodes, one "node<TAB>home<TAB>peerId" per line.
# proc_mem_kb <pid>: "RSSANON PSS" in kB from /proc (Linux), each "null"
# where it cannot be read (macOS, a process that has gone, an old kernel
# without smaps_rollup). PROC_ROOT is for tests.
proc_mem_kb() {
	local proc="${PROC_ROOT:-/proc}/$1" anon pss
	anon="$(awk '$1 == "RssAnon:" { print $2; exit }' "$proc/status" 2>/dev/null || true)"
	pss="$(awk '$1 == "Pss:" { print $2; exit }' "$proc/smaps_rollup" 2>/dev/null || true)"
	printf '%s %s\n' "${anon:-null}" "${pss:-null}"
}

started_nodes() {
	local tsv="$FLAG_root/nodes.tsv"
	[[ -f "$tsv" ]] || die "no $tsv: start nodes under --root $FLAG_root first"
	awk -F'\t' 'NR > 1 { print $2 "\t" $3 "\t" $5 }' "$tsv"
}

# sample_received NODE HOME PEER: one /received sample of that node into
# OUT/received.jsonl, only what it has not shown before; SAMPLE_T is when.
# Fails when the node did not answer (a failed sample is recorded).
sample_received() {
	local node="$1" home="$2" peer="$3" body seen line
	mkdir -p "$FLAG_out/.seen"
	SAMPLE_T="$(now_ms)"
	if body="$(daemon_call "$home" GET /received 2>/dev/null)" && jq -e '.announcements' >/dev/null 2>&1 <<<"$body"; then
		# Only what this node has not shown before; then remember it.
		seen="$FLAG_out/.seen/node-$node"
		[[ -f "$seen" ]] || : >"$seen"
		line="$(jq -c --arg m "$FLAG_machine" --argjson n "$node" --arg p "$peer" --argjson t "$SAMPLE_T" --rawfile seen "$seen" \
			"$NEW_ARRIVALS" <<<"$body")" || die "node $node: could not read its /received"
		printf '%s\n' "$line" >>"$FLAG_out/received.jsonl"
		jq -r '.announcements[] | "\(.geneId)|\(.publisher)"' <<<"$line" >>"$seen"
		return 0
	fi
	jq -nc --arg m "$FLAG_machine" --argjson n "$node" --arg p "$peer" --argjson t "$SAMPLE_T" \
		'{machine: $m, node: $n, peerId: $p, t: $t, ok: false}' >>"$FLAG_out/received.jsonl"
	return 1
}

cmd_collect() {
	parse_flags "$@"
	require root machine out
	need_tools
	[[ -f "$FLAG_root/nodes.tsv" ]] || die "no $FLAG_root/nodes.tsv: start nodes under --root $FLAG_root first"
	mkdir -p "$FLAG_out"
	local node home peer t body pid ps_line rss cpu anon pss
	while IFS=$'\t' read -r node home peer; do
		sample_received "$node" "$home" "$peer" || true
		t="$SAMPLE_T"
		pid="$(jq -r '.pid // empty' "$home/.rotifer/daemon.json" 2>/dev/null || true)"
		rss=null
		cpu=null
		anon=null
		pss=null
		[[ -n "$pid" ]] && read -r anon pss < <(proc_mem_kb "$pid")
		if [[ -n "$pid" ]] && ps_line="$(ps -o rss=,times= -p "$pid" 2>/dev/null)"; then
			read -r rss cpu <<<"$ps_line"
			# ps counts whole seconds; on Linux /proc counts clock ticks
			# (utime + stime, fields 14 and 15, after the parenthesised name).
			if [[ -r "/proc/$pid/stat" ]]; then
				cpu="$(awk -v hz="$(getconf CLK_TCK)" '{ sub(/^.*\) /, ""); printf "%.2f", ($12 + $13) / hz }' "/proc/$pid/stat")"
			fi
		fi
		if body="$(daemon_call "$home" GET /status 2>/dev/null)" && jq -e '.peerId' >/dev/null 2>&1 <<<"$body"; then
			jq -c --arg m "$FLAG_machine" --argjson n "$node" --argjson t "$t" --argjson rss "${rss:-null}" --argjson cpu "${cpu:-null}" \
				--argjson anon "$anon" --argjson pss "$pss" \
				'{machine: $m, node: $n, t: $t, ok: true, rssKb: $rss, rssAnonKb: $anon, pssKb: $pss, cpuSeconds: $cpu,
				  connections: .connections, limits: .limits, denials: .denials, gossip: .gossip, dht: .dht,
				  p2pMemory: .memory}' <<<"$body" \
				>>"$FLAG_out/status.jsonl"
		else
			jq -nc --arg m "$FLAG_machine" --argjson n "$node" --argjson t "$t" \
				'{machine: $m, node: $n, t: $t, ok: false}' >>"$FLAG_out/status.jsonl"
		fi
	done < <(started_nodes)
	# This machine's network bytes (all interfaces but loopback), for the
	# per-node bandwidth: divided by the nodes on it in the analysis.
	local rx=0 tx=0
	if [[ -r /proc/net/dev ]]; then
		read -r rx tx < <(awk -F'[: ]+' 'NR > 2 && $2 != "lo" { rx += $3; tx += $11 } END { print rx + 0, tx + 0 }' /proc/net/dev)
	fi
	jq -nc --arg m "$FLAG_machine" --argjson t "$(now_ms)" --argjson rx "$rx" --argjson tx "$tx" \
		--argjson nodes "$(started_nodes | wc -l | tr -d ' ')" \
		'{machine: $m, t: $t, rxBytes: $rx, txBytes: $tx, nodes: $nodes}' >>"$FLAG_out/host.jsonl"
}

node_line() { # node_line <i>: "home<TAB>peerId" of node i
	local line
	line="$(started_nodes | awk -F'\t' -v i="$1" '$1 == i { print $2 "\t" $3 }')"
	[[ -n "$line" ]] || die "no node $1 under --root $FLAG_root"
	printf '%s\n' "$line"
}

cmd_announce() {
	parse_flags "$@"
	require root machine node gene out
	FLAG_round="${FLAG_round:-regular}"
	[[ "$FLAG_round" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || die "--round must be lowercase letters, digits and dashes, got '$FLAG_round'"
	[[ "$FLAG_gene" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || die "--gene must be lowercase letters, digits and dashes, got '$FLAG_gene'"
	need_tools
	mkdir -p "$FLAG_out"
	local line home peer genes="$FLAG_root/genes" t0 t1 body
	# Already recorded: an ssh call that dropped after it ran is tried again
	# (loadtest.sh cloud_retry); publish once.
	if [[ -f "$FLAG_out/published.jsonl" ]] &&
		jq -se --arg g "$FLAG_gene" 'any(.[]; .gene == $g)' "$FLAG_out/published.jsonl" >/dev/null 2>&1; then
		printf 'node-host.sh: %s is already in published.jsonl; not announcing it again\n' "$FLAG_gene" >&2
		return 0
	fi
	line="$(node_line "$FLAG_node")"
	IFS=$'\t' read -r home peer <<<"$line"
	mkdir -p "$genes/$FLAG_gene"
	jq -nc --arg n "$FLAG_gene" '{name: $n, domain: "loadtest", version: "0.1.0", fidelity: "Wrapped"}' \
		>"$genes/$FLAG_gene/phenotype.json"
	printf '# %s\n\nA load-test gene: no code.\n' "$FLAG_gene" >"$genes/$FLAG_gene/SKILL.md"
	t0="$(now_ms)"
	body="$(daemon_call "$home" POST /announce "$(jq -nc --arg r "$genes" --arg n "$FLAG_gene" '{genesRoot: $r, name: $n}')")" ||
		die "node $FLAG_node: /announce did not answer"
	t1="$(now_ms)"
	jq -e '.geneId' >/dev/null 2>&1 <<<"$body" || die "node $FLAG_node: announce failed: $(jq -r '.error // .' <<<"$body")"
	jq -c --arg m "$FLAG_machine" --argjson n "$FLAG_node" --arg p "$peer" --arg g "$FLAG_gene" --argjson t0 "$t0" --argjson t1 "$t1" \
		--arg r "$FLAG_round" \
		'{machine: $m, node: $n, peerId: $p, gene: $g, round: $r, geneId: .geneId, publishedAtMs: $t0, answeredAtMs: $t1, report: (.report // null)}' \
		<<<"$body" >>"$FLAG_out/published.jsonl"
}

cmd_search() {
	parse_flags "$@"
	require root machine node gene-id out
	[[ "$FLAG_gene_id" =~ ^v2:[0-9a-f]{64}$ ]] || die "--gene-id must be v2:<64 hex>, got '$FLAG_gene_id'"
	need_tools
	mkdir -p "$FLAG_out"
	local line home peer t0 t1 body found=false
	# One search per gene ID: a retried ssh call does not search twice.
	if [[ -f "$FLAG_out/search.jsonl" ]] &&
		jq -se --arg g "$FLAG_gene_id" 'any(.[]; .geneId == $g)' "$FLAG_out/search.jsonl" >/dev/null 2>&1; then
		printf 'node-host.sh: %s is already in search.jsonl; not searching again\n' "$FLAG_gene_id" >&2
		return 0
	fi
	line="$(node_line "$FLAG_node")"
	IFS=$'\t' read -r home peer <<<"$line"
	t0="$(now_ms)"
	body="$(daemon_call "$home" POST /search "$(jq -nc --arg g "$FLAG_gene_id" '{geneId: $g}')" || true)"
	t1="$(now_ms)"
	if jq -e --arg g "$FLAG_gene_id" '[.hits[]? | select(.geneId == $g)] | length > 0' >/dev/null 2>&1 <<<"$body"; then found=true; fi
	jq -nc --arg m "$FLAG_machine" --argjson n "$FLAG_node" --arg g "$FLAG_gene_id" --argjson t0 "$t0" --argjson t1 "$t1" --argjson f "$found" \
		'{machine: $m, node: $n, geneId: $g, startedAtMs: $t0, latencyMs: ($t1 - $t0), found: $f}' >>"$FLAG_out/search.jsonl"
}

cmd_stop() {
	parse_flags "$@"
	require cli root
	[[ -f "$FLAG_root/nodes.tsv" ]] || die "no $FLAG_root/nodes.tsv: nothing was started under --root $FLAG_root"
	local node home peer
	while IFS=$'\t' read -r node home peer; do
		HOME="$home" "$FLAG_cli" network stop >/dev/null 2>&1 || true
	done < <(started_nodes)
	printf 'stopped the nodes under %s\n' "$FLAG_root"
}

# node_list: FLAG_nodes ("1,4,7") as lines, each a started node.
node_list() {
	[[ "$FLAG_nodes" =~ ^[0-9]+(,[0-9]+)*$ ]] || die "--nodes must be node numbers separated by commas, got '$FLAG_nodes'"
	local i
	for i in ${FLAG_nodes//,/ }; do
		node_line "$i" >/dev/null
		printf '%s\n' "$i"
	done
}

cmd_stop_nodes() {
	parse_flags "$@"
	require cli root machine nodes out
	need_tools
	mkdir -p "$FLAG_out"
	local i home peer t0 t1 list sampled
	list="$(node_list)" || exit 1
	for i in $list; do
		IFS=$'\t' read -r home peer <<<"$(node_line "$i")"
		# Its /received lives in memory and goes with it: sample it first,
		# or what arrived since the last collection is lost and counted
		# missing (rehearsal 12-12: 9 pairs, up to 20 s of arrivals).
		sampled=null
		if sample_received "$i" "$home" "$peer"; then sampled="$SAMPLE_T"; fi
		t0="$(now_ms)"
		HOME="$home" "$FLAG_cli" network stop >/dev/null 2>&1 || true
		t1="$(now_ms)"
		jq -nc --arg m "$FLAG_machine" --argjson n "$i" --arg p "$peer" --argjson s "$sampled" --argjson t0 "$t0" --argjson t1 "$t1" \
			'{machine: $m, node: $n, peerId: $p, event: "stop", sampledAtMs: $s, atMs: $t0, doneAtMs: $t1}' >>"$FLAG_out/churn.jsonl"
	done
	printf 'stopped node(s) %s on %s\n' "$FLAG_nodes" "$FLAG_machine"
}

cmd_start_nodes() {
	parse_flags "$@"
	require cli root machine nodes out
	need_tools
	[[ -x "$FLAG_cli" ]] || die "--cli $FLAG_cli is not an executable file"
	[[ -f "$FLAG_root/host" && -f "$FLAG_root/bootstrap.list" ]] ||
		die "no $FLAG_root/host or bootstrap.list: these nodes were started by an older node-host.sh"
	mkdir -p "$FLAG_out"
	local i home peer port t0 ready now_peer host list bargs=() b failed=()
	host="$(cat "$FLAG_root/host")"
	while IFS= read -r b; do if [[ -n "$b" ]]; then bargs+=("$b"); fi; done <"$FLAG_root/bootstrap.list"
	if ((${#bargs[@]})); then bargs=(--bootstrap "${bargs[@]}"); fi
	list="$(node_list)" || exit 1
	for i in $list; do
		IFS=$'\t' read -r home peer <<<"$(node_line "$i")"
		port="$(awk -F'\t' -v i="$i" 'NR > 1 && $2 == i { print $4 }' "$FLAG_root/nodes.tsv")"
		t0="$(now_ms)"
		ready=null now_peer=""
		if HOME="$home" "$FLAG_cli" network start --host "$host" --port "$port" --no-mdns ${bargs[@]+"${bargs[@]}"} \
			>>"$home/start.log" 2>&1 && now_peer="$(wait_status "$home")"; then
			ready="$(now_ms)"
		else
			failed+=("$i")
		fi
		jq -nc --arg m "$FLAG_machine" --argjson n "$i" --arg p "${now_peer:-$peer}" --argjson t0 "$t0" --argjson r "$ready" \
			'{machine: $m, node: $n, peerId: $p, event: "start", atMs: $t0, readyAtMs: $r}' >>"$FLAG_out/churn.jsonl"
		if [[ -n "$now_peer" && "$now_peer" != "$peer" ]]; then
			printf 'node-host.sh: node %s came back as %s, not %s (its node key changed)\n' "$i" "$now_peer" "$peer" >&2
		fi
	done
	((${#failed[@]} == 0)) || die "node(s) ${failed[*]} on $FLAG_machine did not come back within 30 s (see their start.log and .rotifer/daemon.log)"
	printf 'started node(s) %s on %s again\n' "$FLAG_nodes" "$FLAG_machine"
}

# connected: "CONNECTED TOTAL": how many started nodes have at least one
# connection, of how many. A node that does not answer counts as not
# connected. With --no-mdns and a fresh peer store a node meets no one but
# through its bootstrap node, so one connection means it reached it.
cmd_connected() {
	parse_flags "$@"
	require root
	[[ -f "$FLAG_root/nodes.tsv" ]] || die "no $FLAG_root/nodes.tsv: start nodes under --root $FLAG_root first"
	local node home peer n=0 c=0 body
	while IFS=$'\t' read -r node home peer; do
		n=$((n + 1))
		if body="$(daemon_call "$home" GET /status 2>/dev/null)" &&
			jq -e '((.connections.inbound // 0) + (.connections.outbound // 0)) > 0' >/dev/null 2>&1 <<<"$body"; then
			c=$((c + 1))
		fi
	done < <(started_nodes)
	printf '%s %s\n' "$c" "$n"
}

# tcp_state IP PORT: "open", "refused" (the host answered: nothing accepts
# there, or a firewall rejects) or "no-answer" (dropped on the way, 5 s).
# Plain bash, no timeout(1): macOS has none.
tcp_state() {
	local rc=0 pid killer
	# Both in the background with their output away from ours: under $(...)
	# a left-over sleep holding stdout would hold the caller for 5 s.
	(exec 3<>"/dev/tcp/$1/$2") >/dev/null 2>&1 &
	pid=$!
	(sleep 5 && kill "$pid") >/dev/null 2>&1 &
	killer=$!
	wait "$pid" 2>/dev/null || rc=$?
	kill "$killer" 2>/dev/null || true
	wait "$killer" 2>/dev/null || true
	if ((rc == 0)); then echo open; elif ((rc > 128)); then echo no-answer; else echo refused; fi
}

# probe --bootstrap ADDR ...: "ADDR<TAB>STATE" for each, STATE as tcp_state.
cmd_probe() {
	parse_flags "$@"
	((${#BOOTSTRAP[@]})) || die "missing --bootstrap MULTIADDR"
	probe_addrs "${BOOTSTRAP[@]}"
}
probe_addrs() {
	local a ip port
	for a in "$@"; do
		[[ "$a" =~ ^/ip4/([0-9.]+)/tcp/([0-9]+)(/|$) ]] || {
			printf '%s\tnot-ip4-tcp\n' "$a"
			continue
		}
		ip="${BASH_REMATCH[1]}" port="${BASH_REMATCH[2]}"
		printf '%s\t%s\n' "$a" "$(tcp_state "$ip" "$port")"
	done
}

# diag --root DIR --out DIR [--bootstrap ADDR ...]: what is needed to tell
# why nodes did not connect, into OUT/diag: each node's start.log and
# daemon.log, its /status counters, this machine's TCP state towards each
# bootstrap address, and a TCP probe of each. Writes what it can; never fails
# on a node that is gone.
cmd_diag() {
	parse_flags "$@"
	require root out
	local d="$FLAG_out/diag" node home peer body a
	mkdir -p "$d"
	{
		printf '# diag of %s, %s\n' "${FLAG_machine:-this machine}" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
		if [[ ! -f "$FLAG_root/nodes.tsv" ]]; then printf 'no %s/nodes.tsv: no node was started here\n' "$FLAG_root"; fi
		if ((${#BOOTSTRAP[@]})); then
			printf '\n## TCP probe of each bootstrap address (open / refused / no-answer in 5 s)\n'
			probe_addrs "${BOOTSTRAP[@]}"
			printf '\n## TCP connections from here to each bootstrap address, by state\n'
			for a in "${BOOTSTRAP[@]}"; do
				[[ "$a" =~ ^/ip4/([0-9.]+)/tcp/([0-9]+)(/|$) ]] || continue
				printf '%s:%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
				if command -v ss >/dev/null 2>&1; then
					ss -tan "( dst ${BASH_REMATCH[1]} and dport = :${BASH_REMATCH[2]} )" 2>&1 | awk 'NR > 1 { print "  " $1 }' | sort | uniq -c
				else
					echo "  (no ss on this machine)"
				fi
			done
		fi
		printf '\n## listening TCP sockets\n'
		if command -v ss >/dev/null 2>&1; then ss -ltn 2>&1; else echo "(no ss on this machine)"; fi
	} >"$d/machine.txt" 2>&1
	[[ -f "$FLAG_root/nodes.tsv" ]] || return 0
	while IFS=$'\t' read -r node home peer; do
		cp "$home/start.log" "$d/node-$node.start.log" 2>/dev/null || true
		# The last 2 MB: a node that loops on an error writes a lot.
		tail -c 2000000 "$home/.rotifer/daemon.log" >"$d/node-$node.daemon.log" 2>/dev/null || true
		if body="$(daemon_call "$home" GET /status 2>/dev/null)" && jq -e '.peerId' >/dev/null 2>&1 <<<"$body"; then
			jq -c '{peerId, connections, limits, denials, roles, announcedAddrs, nat}' <<<"$body" >"$d/node-$node.status.json" 2>/dev/null || true
		else
			echo '{"answered": false}' >"$d/node-$node.status.json"
		fi
	done < <(started_nodes)
}

case "${1:-}" in
start | collect | announce | search | stop | connected | probe | diag | stop-nodes | start-nodes)
	c="${1//-/_}"
	shift
	"cmd_$c" "$@"
	;;
clock) now_ms ;;
-h | --help | help) usage ;;
"") die "missing command (see --help)" ;;
*) die "unknown command $1 (see --help)" ;;
esac
