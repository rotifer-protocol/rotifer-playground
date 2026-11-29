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
      time of its process, and this machine's network byte counters.
      Appends to OUT/received.jsonl, OUT/status.jsonl, OUT/host.jsonl.

  announce --root DIR --machine NAME --node I --gene NAME --out DIR
      Announce a fresh local gene from node I. Appends the time just before
      the call (publishedAtMs) and the gene ID to OUT/published.jsonl.

  search  --root DIR --machine NAME --node I --gene-id V2ID --out DIR
      Look V2ID up in the network from node I (DHT and gossip). Appends the
      latency and whether it was found to OUT/search.jsonl.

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
	# Not `date +%s%3N`: uutils coreutils' date (Ubuntu's date since 25.10,
	# and the CI runners') drops the leading zeros of %N before cutting it to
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
		--cli | --root | --machine | --count | --host | --first-port | --batch-size | --batch-pause | --out | --node | --gene | --gene-id)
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

	local i home port bargs=() peer addr ok
	if ((${#BOOTSTRAP[@]})); then bargs=(--bootstrap "${BOOTSTRAP[@]}"); fi
	printf 'machine\tnode\thome\tport\tpeerId\taddr\n' >"$tsv.tmp"
	for ((i = 1; i <= FLAG_count; i++)); do
		home="$(node_home "$i")"
		port=$((FLAG_first_port + i - 1))
		mkdir -p "$home"
		HOME="$home" "$FLAG_cli" network consent --accept >/dev/null ||
			die "node $i: recording consent failed"
		HOME="$home" "$FLAG_cli" network start --host "$FLAG_host" --port "$port" --no-mdns ${bargs[@]+"${bargs[@]}"} \
			>"$home/start.log" 2>&1 || die "node $i: network start failed (see $home/start.log)"
		ok=0
		for _ in $(seq 1 60); do
			if peer="$(daemon_call "$home" GET /status 2>/dev/null | jq -er '.peerId' 2>/dev/null)"; then
				ok=1
				break
			fi
			sleep 0.5
		done
		((ok)) || die "node $i: its daemon did not answer /status within 30 s (see $home/.rotifer/daemon.log)"
		addr="/ip4/${FLAG_host}/tcp/${port}/p2p/${peer}"
		printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$FLAG_machine" "$i" "$home" "$port" "$peer" "$addr" >>"$tsv.tmp"
		if ((i % FLAG_batch_size == 0 && i < FLAG_count)); then sleep "$FLAG_batch_pause"; fi
	done
	mv "$tsv.tmp" "$tsv"
	printf 'started %s node(s) on %s; addresses in %s\n' "$FLAG_count" "$FLAG_machine" "$tsv"
}

# The started nodes, one "node<TAB>home<TAB>peerId" per line.
started_nodes() {
	local tsv="$FLAG_root/nodes.tsv"
	[[ -f "$tsv" ]] || die "no $tsv: start nodes under --root $FLAG_root first"
	awk -F'\t' 'NR > 1 { print $2 "\t" $3 "\t" $5 }' "$tsv"
}

cmd_collect() {
	parse_flags "$@"
	require root machine out
	need_tools
	[[ -f "$FLAG_root/nodes.tsv" ]] || die "no $FLAG_root/nodes.tsv: start nodes under --root $FLAG_root first"
	mkdir -p "$FLAG_out"
	local node home peer t body pid ps_line rss cpu
	while IFS=$'\t' read -r node home peer; do
		t="$(now_ms)"
		if body="$(daemon_call "$home" GET /received 2>/dev/null)" && jq -e '.announcements' >/dev/null 2>&1 <<<"$body"; then
			jq -c --arg m "$FLAG_machine" --argjson n "$node" --arg p "$peer" --argjson t "$t" \
				'{machine: $m, node: $n, peerId: $p, t: $t, ok: true, announcements: .announcements}' <<<"$body" \
				>>"$FLAG_out/received.jsonl"
		else
			jq -nc --arg m "$FLAG_machine" --argjson n "$node" --arg p "$peer" --argjson t "$t" \
				'{machine: $m, node: $n, peerId: $p, t: $t, ok: false}' >>"$FLAG_out/received.jsonl"
		fi
		pid="$(jq -r '.pid // empty' "$home/.rotifer/daemon.json" 2>/dev/null || true)"
		rss=null
		cpu=null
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
				'{machine: $m, node: $n, t: $t, ok: true, rssKb: $rss, cpuSeconds: $cpu,
				  connections: .connections, limits: .limits, denials: .denials, gossip: .gossip, dht: .dht}' <<<"$body" \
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
	[[ "$FLAG_gene" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || die "--gene must be lowercase letters, digits and dashes, got '$FLAG_gene'"
	need_tools
	mkdir -p "$FLAG_out"
	local line home peer genes="$FLAG_root/genes" t0 t1 body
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
		'{machine: $m, node: $n, peerId: $p, gene: $g, geneId: .geneId, publishedAtMs: $t0, answeredAtMs: $t1, report: (.report // null)}' \
		<<<"$body" >>"$FLAG_out/published.jsonl"
}

cmd_search() {
	parse_flags "$@"
	require root machine node gene-id out
	[[ "$FLAG_gene_id" =~ ^v2:[0-9a-f]{64}$ ]] || die "--gene-id must be v2:<64 hex>, got '$FLAG_gene_id'"
	need_tools
	mkdir -p "$FLAG_out"
	local line home peer t0 t1 body found=false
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

case "${1:-}" in
start | collect | announce | search | stop)
	c="$1"
	shift
	"cmd_$c" "$@"
	;;
clock) now_ms ;;
-h | --help | help) usage ;;
"") die "missing command (see --help)" ;;
*) die "unknown command $1 (see --help)" ;;
esac
