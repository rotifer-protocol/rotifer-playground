#!/usr/bin/env bash
# Orchestrates a B3/B4 load test (T-252): machines up, firewall, CLI, nodes,
# publications, collection, machines down. One run lives in one directory
# (--run-dir); every step reads it, so a step can be rerun after a failure.
#
# Usage: loadtest.sh <command> --run-dir DIR [flags]   (loadtest.sh --help)

set -euo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROVIDERS_DIR="$HERE/providers"
NODE_HOST="$HERE/node-host.sh"
NODES_MAX=10      # per machine: same-IP penalty P6 starts above 10 (outbound.rs)
REMOTE_ROOT=lt    # under the machine's home: the nodes and node-host.sh
REMOTE_OUT=lt-out # under the machine's home: what collection wrote

usage() {
	cat <<'EOF'
loadtest.sh: run a Rotifer P2P load test on machines you rent, or locally.

Every flag shown is required: nothing that opens machines has a default.
Cloud providers read their API token from the file in LOADTEST_TOKEN_FILE
(mode 600); nothing here prints it.

  up      --run-dir DIR --provider local|hetzner|vultr --run-id ID
          --bootstrap-machines B --workers W --ttl-minutes M
          cloud only: --regions R1,R2,... --type T --image I --ssh-key-ref K
                      --ssh-key-file PATH --operator-ip IP --port-from P --port-to Q
                      --bootstrap-port N (inside P..Q: the port the bootstrap
                      machines' node listens on)
          hetzner only: --max-machines N (what the account's shared vCPU
                      limit leaves free, from the console's Limits page)
      Refuses, before renting anything, a run bigger than the provider
      allows (vultr: 49 machines; hetzner: --max-machines), or a bootstrap
      port outside P..Q. Create B bootstrap and W worker machines (spread
      over the regions in turn), then the firewall: ports P..Q only between
      these machines, SSH only from your IP (vultr: then lists the group,
      adds again any rule it lacks, and stops if one is still missing).
      Starts a watchdog that runs `down` after M minutes; each cloud machine
      also powers itself off then.

  install --run-dir DIR (--cli PATH | --cli-version V --deploy-commit SHA --bootstrap-quota-bytes N)
      local: use the CLI at PATH. cloud: first waits until every machine
      answers SSH (up to 5 minutes each); on vultr, a machine that does not
      is deleted and replaced, up to 2 times. Workers get Node (pinned SHA-256) and
      @rotifer/playground@V; bootstrap machines get deploy/p2p-server at
      commit SHA, as the official nodes run it, listening on --bootstrap-port;
      then each lets this run's workers past its per-IP connection limits
      on that port (a rule before them), so the run measures the network,
      not those limits. Where ufw is active, it lets the run's ports
      through ufw (bootstrap machines: that port; workers: P..Q, where
      their nodes listen) and changes nothing else in it. Then fails if
      another firewall on a bootstrap machine still drops that port,
      naming the table and rule; start checks the same before any node
      starts. A remote step that fails is named with its exit status and
      what the machine wrote to stderr.

  start   --run-dir DIR --nodes-per-machine N --first-port P --batch-size K --batch-pause S
          [--connect-seconds T]
      Start N nodes (1..10) on every worker, K at a time, S seconds apart,
      each bootstrapping from the bootstrap machines only. cloud: the ports
      P..P+N-1 and the bootstrap addresses must be inside up's P..Q.
      Then wait up to T seconds (60) for the nodes to connect: if a worker
      has no connected node by then, start fetches the diagnostics, says
      whether TCP to the bootstrap port gets through, and exits 1.

  run     --run-dir DIR --announcements A --interval-seconds S
          --collect-seconds C --settle-seconds X
          [--burst-announcements N --burst-seconds M --burst-after-seconds T]
          [--churn-percent P --churn-down-seconds D --churn-after-seconds U]
      Publish A announcements, one every S seconds from a random node, look
      each one up from a node on another machine, and collect every node
      every C seconds; keep collecting X seconds after the last one.
      Collection runs beside publishing, all machines at once. Refuses to
      start when the run would end later than 15 minutes before the
      machines' deadline (up's --ttl-minutes), so fetch still has time;
      stops when publishing falls behind to that point, or when collect
      fails on every machine 3 rounds in a row.
      Burst (all three flags or none): T seconds after run starts, publish N
      more announcements evenly over M seconds, beside the regular ones,
      named lt-<run-id>-burst-<k> and marked "round": "burst" (no search:
      the regular ones measure search, and the burst keeps its pace). Each
      is published in the background, up to LOADTEST_BURST_JOBS (8) at
      once, and each regular one with its search too (one at a time), so a
      slow ssh call or a regular announcement does not hold it back; the burst's set start and length go to plan.jsonl, and the
      report gives its actual length beside them.
      Churn (all three flags or none): U seconds after run starts, stop P %
      of the workers' nodes (rounded, at least 1), picked at random, and
      start them again D seconds later, each with its own node key. Once
      due, its nodes are used for nothing new; the stop waits for what was
      sent before and for a collection round to end, and samples each node
      just before it stops it (its received buffer is lost with it). Each machine records
      when each node was sampled, stopped and was back in churn.jsonl.
      No announcement or search comes from a node while it is down. The run
      ends X seconds after the last announcement of both kinds and the
      churned nodes are back. analyze.mts reports both on their own rows.

  fetch   --run-dir DIR
      Copy every machine's results into DIR/results/<machine>/, with a
      diag/ folder from each: node logs, /status counters, a TCP probe of
      the bootstrap port; from a cloud bootstrap machine its node status,
      nftables counters and rules, listening sockets and node log.

  down    --run-dir DIR
      fetch, stop the nodes, delete every machine of the run, then count
      what is still billed. Exits 1 unless that count is 0, and exits 1
      without a count when the provider cannot be asked.

  count   --run-dir DIR
      Print how many machines of the run the provider still bills. When the
      provider cannot be asked (network, token, an answer that is not a
      list), print no number and exit 1, naming the provider and the call.

Example, the dry run on one computer (as .github/workflows/loadtest-dryrun.yml):

  deploy/loadtest/loadtest.sh up --run-dir /tmp/lt --provider local --run-id dry1 \
    --bootstrap-machines 1 --workers 1 --ttl-minutes 30
  deploy/loadtest/loadtest.sh install --run-dir /tmp/lt --cli "$(command -v rotifer)"
  deploy/loadtest/loadtest.sh start --run-dir /tmp/lt --nodes-per-machine 10 --first-port 19100 \
    --batch-size 5 --batch-pause 2
  deploy/loadtest/loadtest.sh run --run-dir /tmp/lt --announcements 20 --interval-seconds 3 \
    --collect-seconds 5 --settle-seconds 20
  deploy/loadtest/loadtest.sh down --run-dir /tmp/lt
  node deploy/loadtest/analyze.mts --results /tmp/lt/results --out /tmp/lt/report

Needs bash, curl, jq; cloud providers also ssh and scp. SSH uses the run's
own DIR/known_hosts (cloud addresses get reused by new machines) and one
connection per machine.
EOF
}

log() { printf 'loadtest.sh: %s\n' "$*" >&2; }
die() {
	printf 'loadtest.sh: %s\n' "$*" >&2
	exit 1
}

# pick_search_node PUB_NODE NODES same|other R: the node (1..NODES) a search
# runs on, from the random number R. On the publisher's machine ("same") it is
# any node but PUB_NODE; on another machine any node. Fails when the publisher
# is the only node on its machine.
pick_search_node() {
	local pub="$1" nodes="$2" where="$3" r="$4"
	if [[ "$where" == same ]]; then
		((nodes > 1)) || return 1
		printf '%s\n' $(((pub + r % (nodes - 1)) % nodes + 1))
	else
		printf '%s\n' $((r % nodes + 1))
	fi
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

parse_flags() {
	while (($#)); do
		case "$1" in
		-h | --help)
			usage
			exit 0
			;;
		--run-dir | --provider | --run-id | --bootstrap-machines | --workers | --ttl-minutes | --regions | --type | \
			--image | --ssh-key-ref | --ssh-key-file | --operator-ip | --port-from | --port-to | --cli | --cli-version | \
			--deploy-commit | --bootstrap-quota-bytes | --nodes-per-machine | --first-port | --batch-size | --batch-pause | \
			--announcements | --interval-seconds | --collect-seconds | --settle-seconds | --at | --max-machines | \
			--bootstrap-port | --connect-seconds | --burst-announcements | --burst-seconds | --burst-after-seconds | \
			--churn-percent | --churn-down-seconds | --churn-after-seconds)
			[[ $# -ge 2 && "$2" != --* ]] || die "$1 needs a value"
			local name="${1#--}"
			printf -v "FLAG_${name//-/_}" '%s' "$2"
			shift 2
			;;
		*) die "unknown flag $1 (see --help)" ;;
		esac
	done
}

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

need_tools() {
	local t
	for t in curl jq "$@"; do command -v "$t" >/dev/null 2>&1 || die "needs $t on PATH"; done
}

# The run's saved settings (DIR/run.env) and machines (DIR/machines.tsv).
load_run() {
	require run-dir
	RUN_DIR="$(cd "$FLAG_run_dir" 2>/dev/null && pwd)" || die "no run directory $FLAG_run_dir (run up first)"
	[[ -f "$RUN_DIR/run.env" ]] || die "$RUN_DIR has no run.env (run up first)"
	# shellcheck source=/dev/null
	source "$RUN_DIR/run.env"
	load_provider "$PROVIDER"
}

load_provider() {
	[[ "$1" =~ ^(local|hetzner|vultr)$ ]] || die "--provider must be local, hetzner or vultr, got '$1'"
	# shellcheck source=/dev/null
	source "$PROVIDERS_DIR/$1.sh"
}

machines() { # machines [role]: "name<TAB>id<TAB>ip<TAB>role" lines
	[[ -f "$RUN_DIR/machines.tsv" ]] || die "$RUN_DIR has no machines.tsv (run up first)"
	awk -F'\t' -v r="${1:-}" 'NR > 1 && (r == "" || $4 == r)' "$RUN_DIR/machines.tsv"
}

on() { # on <name> <ip> <script>
	provider_exec "$2" "$1" "$3"
}

cmd_up() {
	parse_flags "$@"
	require run-dir provider run-id bootstrap-machines workers ttl-minutes
	[[ "$FLAG_run_id" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "--run-id must be lowercase letters, digits and dashes (up to 31), got '$FLAG_run_id'"
	require_int bootstrap-machines 1 2
	require_int workers 1 100
	require_int ttl-minutes 10 2880
	load_provider "$FLAG_provider"
	if [[ "$FLAG_provider" != local ]]; then
		require regions type image ssh-key-ref ssh-key-file operator-ip port-from port-to bootstrap-port
		require_int port-from 1024 65000
		require_int port-to 1024 65000
		require_int bootstrap-port 1024 65000
		((FLAG_port_from <= FLAG_port_to)) || die "--port-from $FLAG_port_from is above --port-to $FLAG_port_to"
		# The firewall opens only port-from..port-to between the machines. The
		# bootstrap node must listen inside it, or every node runs alone
		# (11-29 Vultr run: it listened on deploy/p2p-server's 9878).
		((FLAG_bootstrap_port >= FLAG_port_from && FLAG_bootstrap_port <= FLAG_port_to)) ||
			die "--bootstrap-port $FLAG_bootstrap_port is outside --port-from $FLAG_port_from .. --port-to $FLAG_port_to: the firewall opens only that range, so no node could reach the bootstrap node. Nothing was rented."
		[[ "$FLAG_operator_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--operator-ip must be an IPv4 address"
	fi
	if [[ "$FLAG_provider" == hetzner ]]; then
		# Hetzner caps an account's shared vCPUs, and a new account cannot
		# raise the cap. What is free changes as servers come and go, so the
		# operator reads it off the console and passes it; nothing guesses it.
		[[ -n "${FLAG_max_machines:-}" ]] ||
			die "missing --max-machines: how many more machines this Hetzner account may create (free shared vCPUs on the console's Limits page, divided by the type's vCPUs: a CX23 has 2)"
		require_int max-machines 1 102
		PROVIDER_MAX_MACHINES="$FLAG_max_machines"
		PROVIDER_MAX_REASON="--max-machines: the account's free shared vCPUs, read off the Hetzner console's Limits page"
	fi
	need_tools
	mkdir -p "$FLAG_run_dir"
	RUN_DIR="$(cd "$FLAG_run_dir" && pwd)"
	[[ ! -e "$RUN_DIR/machines.tsv" ]] || die "$RUN_DIR already has machines.tsv: one run per directory"
	RUN_ID="$FLAG_run_id" TTL_MINUTES="$FLAG_ttl_minutes" IMAGE="${FLAG_image:-}" SSH_KEY_REF="${FLAG_ssh_key_ref:-}"
	SSH_KEY_FILE="${FLAG_ssh_key_file:-}"
	provider_check
	# A provider can cap the run's size (Vultr: 50 firewall rules a group;
	# Hetzner: the account's vCPU limit). Refuse before renting anything.
	if [[ -n "${PROVIDER_MAX_MACHINES:-}" ]] && ((FLAG_bootstrap_machines + FLAG_workers > PROVIDER_MAX_MACHINES)); then
		die "$FLAG_provider takes at most $PROVIDER_MAX_MACHINES machines per run ($PROVIDER_MAX_REASON); asked for $((FLAG_bootstrap_machines + FLAG_workers)). Nothing was rented."
	fi
	# Saved first, so `down` works even if creating fails halfway.
	{
		printf 'PROVIDER=%q\nRUN_ID=%q\nTTL_MINUTES=%q\nIMAGE=%q\nSSH_KEY_REF=%q\nSSH_KEY_FILE=%q\n' \
			"$FLAG_provider" "$RUN_ID" "$TTL_MINUTES" "$IMAGE" "$SSH_KEY_REF" "$SSH_KEY_FILE"
		printf 'PORT_FROM=%q\nPORT_TO=%q\nBOOTSTRAP_PORT=%q\n' "${FLAG_port_from:-}" "${FLAG_port_to:-}" "${FLAG_bootstrap_port:-}"
		# For a machine install makes in place of one that never answers SSH.
		printf 'TYPE=%q\n' "${FLAG_type:-}"
		printf 'DEADLINE_MS=%q\n' "$(($(now_ms) + FLAG_ttl_minutes * 60000))"
	} >"$RUN_DIR/run.env"
	printf 'name\tid\tip\trole\tregion\n' >"$RUN_DIR/machines.tsv"
	local regions=(local) i name role region line total=$((FLAG_bootstrap_machines + FLAG_workers))
	if [[ -n "${FLAG_regions:-}" ]]; then IFS=, read -r -a regions <<<"$FLAG_regions"; fi
	start_watchdog "$FLAG_ttl_minutes"
	for ((i = 0; i < total; i++)); do
		if ((i < FLAG_bootstrap_machines)); then
			role=bootstrap name="$RUN_ID-b$((i + 1))"
		else
			role=worker name="$RUN_ID-w$((i - FLAG_bootstrap_machines + 1))"
		fi
		region="${regions[$((i % ${#regions[@]}))]}"
		line="$(provider_create "$name" "$region" "${FLAG_type:-local}")"
		printf '%s\t%s\t%s\t%s\n' "$name" "$line" "$role" "$region" >>"$RUN_DIR/machines.tsv"
		log "created $name ($role, $region)"
	done
	local ips=()
	local ip_line
	while IFS= read -r ip_line; do ips+=("$ip_line"); done < <(machines | cut -f3)
	provider_firewall "$RUN_ID" "${FLAG_port_from:-0}" "${FLAG_port_to:-0}" "${FLAG_operator_ip:-127.0.0.1}" "${ips[@]}"
	printf 'up: %s machine(s) in %s; down by itself in %s minutes\n' "$total" "$RUN_DIR" "$FLAG_ttl_minutes"
}

# A background `down` at the deadline, independent of this shell: the last
# line against forgotten machines (plan §2).
start_watchdog() {
	local deadline=$(($(date +%s) + $1 * 60))
	# Short sleeps, so killing the watchdog leaves no long-lived child.
	nohup bash -c 'while [ "$(date +%s)" -lt "$2" ]; do sleep 5; done; exec "$0" down --run-dir "$1"' \
		"$HERE/loadtest.sh" "$RUN_DIR" "$deadline" >>"$RUN_DIR/watchdog.log" 2>&1 </dev/null &
	printf '%s\n' "$!" >"$RUN_DIR/watchdog.pid"
}

cmd_install() {
	parse_flags "$@"
	load_run
	local name id ip role region script line waits=()
	# A cloud machine has its address before sshd is up (11-29: every ssh
	# 30 s after up was closed). Wait for each one, with a limit; where the
	# provider can, replace one that never answers (ready_or_replace).
	# Read first: replacing rewrites machines.tsv.
	while IFS= read -r line; do waits+=("$line"); done < <(machines)
	for line in ${waits[@]+"${waits[@]}"}; do
		IFS=$'\t' read -r name id ip role region <<<"$line"
		if declare -F provider_replace_firewall >/dev/null; then
			ready_or_replace "$name" "$id" "$ip" "$role" "$region"
		else
			provider_wait_ready "$ip" "$name"
		fi
	done
	if [[ "$PROVIDER" == local ]]; then
		require cli
		[[ -x "$FLAG_cli" ]] || die "--cli $FLAG_cli is not an executable file"
		printf 'CLI=%q\n' "$(cd "$(dirname "$FLAG_cli")" && pwd)/$(basename "$FLAG_cli")" >>"$RUN_DIR/run.env"
		while IFS=$'\t' read -r name id ip role _; do
			on "$name" "$ip" "mkdir -p \"\$MACHINE_HOME/$REMOTE_ROOT\" && cp \"$NODE_HOST\" \"\$MACHINE_HOME/$REMOTE_ROOT/node-host.sh\""
		done < <(machines)
		printf 'install: local machines use %s\n' "$FLAG_cli"
		return
	fi
	require cli-version deploy-commit bootstrap-quota-bytes
	[[ "$FLAG_cli_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--cli-version must be x.y.z"
	[[ "$FLAG_deploy_commit" =~ ^[0-9a-f]{40}$ ]] || die "--deploy-commit must be a full 40-hex commit SHA"
	require_int bootstrap-quota-bytes 1 1000000000000000
	[[ "${BOOTSTRAP_PORT:-}" =~ ^[0-9]+$ ]] ||
		die "$RUN_DIR/run.env has no BOOTSTRAP_PORT: this run was set up by an older loadtest.sh. Run down, then up again with --bootstrap-port"
	[[ "${PORT_FROM:-}" =~ ^[0-9]+$ && "${PORT_TO:-}" =~ ^[0-9]+$ ]] ||
		die "$RUN_DIR/run.env has no PORT_FROM and PORT_TO: this run was set up by an older loadtest.sh. Run down, then up again"
	# Before installing anything: every worker's address, for allow_workers.
	worker_ips
	printf 'CLI=/usr/local/bin/rotifer\n' >>"$RUN_DIR/run.env"
	local node_version node_sha host_b64
	node_version="$(sed -n 1p "$HERE/../p2p-server/node-version")"
	node_sha="$(sed -n 2p "$HERE/../p2p-server/node-version")"
	host_b64="$(base64 <"$NODE_HOST" | tr -d '\n')"
	while IFS=$'\t' read -r name id ip role _; do
		if [[ "$role" == worker ]]; then
			script="set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq curl jq xz-utils zstd >/dev/null
t=\$(mktemp -d); f=node-v$node_version-linux-x64.tar.xz
curl -fsSL --proto '=https' -o \"\$t/\$f\" https://nodejs.org/dist/v$node_version/\$f
echo '$node_sha  '\"\$t/\$f\" | sha256sum -c --quiet -
mkdir -p /opt/node && tar -xJf \"\$t/\$f\" -C /opt/node --strip-components=1
ln -sf /opt/node/bin/node /opt/node/bin/npm /usr/local/bin/
/opt/node/bin/npm install -g --ignore-scripts @rotifer/playground@$FLAG_cli_version >/dev/null
ln -sf /opt/node/bin/rotifer /usr/local/bin/rotifer
[ \"\$(rotifer --version)\" = '$FLAG_cli_version' ]
mkdir -p /root/$REMOTE_ROOT && echo '$host_b64' | base64 -d >/root/$REMOTE_ROOT/node-host.sh && chmod +x /root/$REMOTE_ROOT/node-host.sh"
		else
			script="set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq git curl jq nftables zstd >/dev/null
rm -rf /root/rotifer-playground && mkdir /root/rotifer-playground && cd /root/rotifer-playground
git init -q && git remote add origin https://github.com/rotifer-protocol/rotifer-playground.git
git fetch -q --depth 1 origin $FLAG_deploy_commit && git checkout -q FETCH_HEAD
cd deploy/p2p-server
./install.sh >/dev/null 2>&1 || true
sed -i -e 's|^ROTIFER_P2P_PUBLIC_IP=.*|ROTIFER_P2P_PUBLIC_IP=$ip|' -e 's|^ROTIFER_QUOTA_BYTES=.*|ROTIFER_QUOTA_BYTES=$FLAG_bootstrap_quota_bytes|' -e 's|^ROTIFER_P2P_PORT=.*|ROTIFER_P2P_PORT=$BOOTSTRAP_PORT|' /etc/rotifer/p2p.env
grep -qx \"ROTIFER_P2P_PORT=$BOOTSTRAP_PORT\" /etc/rotifer/p2p.env
./install.sh"
		fi
		log "installing $name ($role)"
		on "$name" "$ip" "$script" || die "install failed on $name"
	done < <(machines)
	open_ufw
	allow_workers
	firewall_check install
	printf 'install: done on every machine\n'
}

# How many times install replaces one machine whose SSH never answers.
# b3-1c and b3-1d (12-07): 45.77.67.69 never answered SSH through the run's
# proxy (62 tries that day, every one timed out) while the other 8 machines
# did, and Vultr gave the same address to both runs. A new machine usually
# gets another address.
REPLACE_MAX=2

# ready_or_replace NAME ID IP ROLE REGION: return once the machine answers
# SSH. One that has not within ssh_wait_limit seconds is deleted and a new
# one made in its place: same role, region and type, named NAME-r1 (then
# -r2), carrying the run's tag (so down and the watchdog delete it), with
# its line in machines.tsv and the firewall rule of the address it
# replaces. A new machine at an address that already did not answer is
# replaced at once, without waiting. After REPLACE_MAX replacements, stop.
ready_or_replace() {
	local name="$1" id="$2" ip="$3" role="$4" region="$5" base="$1" n0=0 k=0 limit why line new_name new_id new_ip
	local bad=() ttl billed="the machines are still billed: run down"
	limit="$(ssh_wait_limit)"
	if [[ "$name" =~ ^(.*-[bw][0-9]+)-r([0-9]+)$ ]]; then base="${BASH_REMATCH[1]}" n0="${BASH_REMATCH[2]}"; fi
	while :; do
		if [[ " ${bad[*]:-} " == *" $ip "* ]]; then
			why="it got $ip again, which did not answer"
		elif cloud_ssh_ready "$ip" "$limit"; then
			log "$name ($ip): SSH answered after $SSH_WAITED s"
			return 0
		else
			why="SSH did not answer within $limit s: ${SSH_LAST_ERROR:-no error text}"
			bad+=("$ip")
		fi
		if ((k == REPLACE_MAX)); then
			die "$name ($ip): $why. Replaced $k times already; addresses that did not answer: $(sed 's/ /, /g' <<<"${bad[*]}"). Not going on ($billed)"
		fi
		[[ -n "${TYPE:-}" ]] ||
			die "$name ($ip): $why. Not replaced: $RUN_DIR/run.env has no TYPE (set up by an older loadtest.sh) ($billed)"
		k=$((k + 1))
		new_name="$base-r$((n0 + k))"
		log "$name ($ip): $why; replacing it with $new_name ($k of $REPLACE_MAX)"
		provider_delete "$id" || die "$name ($ip): deleting $id to replace it failed; not going on ($billed)"
		log "deleted $name ($id)"
		ttl="$(ttl_left)"
		line="$(TTL_MINUTES="$ttl" provider_create "$new_name" "$region" "$TYPE")"
		IFS=$'\t' read -r new_id new_ip <<<"$line"
		replace_machine "$name" "$new_name" "$new_id" "$new_ip"
		log "created $new_name ($role, $region) at $new_ip in place of $name ($ip)"
		provider_replace_firewall "$ip" "$new_ip" "$new_id"
		name="$new_name" id="$new_id" ip="$new_ip"
	done
}

# ttl_left: whole minutes, rounded up, until the run's deadline (up's
# --ttl-minutes), so a machine made later powers off with the others.
ttl_left() {
	local ms
	[[ -n "${DEADLINE_MS:-}" ]] || {
		printf '%s\n' "$TTL_MINUTES"
		return
	}
	ms=$((DEADLINE_MS - $(now_ms)))
	((ms > 60000)) || die "the run's deadline is less than a minute away: not making a new machine (the machines are still billed: run down)"
	printf '%s\n' $(((ms + 59999) / 60000))
}

# replace_machine NAME NEW_NAME NEW_ID NEW_IP: NAME's line in machines.tsv
# now names the new machine; role and region stay.
replace_machine() {
	awk -F'\t' -v OFS='\t' -v o="$1" -v n="$2" -v i="$3" -v a="$4" \
		'NR > 1 && $1 == o { $1 = n; $2 = i; $3 = a } { print }' "$RUN_DIR/machines.tsv" >"$RUN_DIR/machines.tsv.new"
	mv "$RUN_DIR/machines.tsv.new" "$RUN_DIR/machines.tsv"
}

# open_ufw: where ufw is active, let the run's ports through it. b3-0h
# (12-06): on Vultr's Ubuntu 24.04 image ufw was on, on the bootstrap
# machine and the worker alike (deny incoming, only 22/tcp allowed), so
# its INPUT policy drop took every SYN to the bootstrap port that table
# inet rotifer had accepted. A bootstrap machine gets the bootstrap port.
# A worker gets PORT_FROM..PORT_TO, where start puts its nodes (start
# refuses node ports outside it): its nodes listen on every address, and
# other machines dial them (the bootstrap node's identify and AutoNAT
# dial-backs, nodes that found each other through it); up's provider
# firewall already lets that range in, from the run's machines only.
# `ufw allow` only: ufw stays on and its other rules stay. Where ufw is
# missing or inactive, nothing changes.
open_ufw() {
	local name id ip role spec
	while IFS=$'\t' read -r name id ip role _; do
		if [[ "$role" == bootstrap ]]; then
			spec="$BOOTSTRAP_PORT/tcp"
		elif ((PORT_FROM == PORT_TO)); then
			spec="$PORT_FROM/tcp"
		else
			spec="$PORT_FROM:$PORT_TO/tcp"
		fi
		on_or_die "$name" "$ip" "$(ufw_script "$spec")" "could not let $spec through ufw"
		printf 'install: %s: %s\n' "$name" "${ON_OUT:-ufw step done}"
	done < <(machines)
}

# ufw_script SPEC (19000/tcp, 19000:19200/tcp): run as root on a machine.
ufw_script() {
	cat <<EOF
# loadtest ufw
set -euo pipefail
trap 'rc=\$?; echo "ufw step, line \$LINENO: \$BASH_COMMAND (exit \$rc)" >&2' ERR
if ! command -v ufw >/dev/null 2>&1; then echo "ufw not present, nothing to open"; exit 0; fi
s="\$(ufw status)"
if ! grep -q '^Status: active' <<<"\$s"; then echo "ufw not active, nothing to open"; exit 0; fi
ufw allow $1 >/dev/null
grep -Eq '^$1[[:space:]]+ALLOW' <<<"\$(ufw status)" ||
	{ echo "ufw status shows no ALLOW for $1 after ufw allow" >&2; exit 1; }
echo "ufw lets $1 in"
EOF
}

# on_or_die NAME IP SCRIPT WHAT: run SCRIPT on the machine as on does, with
# its standard output in ON_OUT. When it fails, stop, saying WHAT failed on
# NAME, with the exit status and the last lines the machine wrote to
# stderr. b3-0h (12-06): the allow rule failed with no reason shown. Not
# for $(...): die must stop the script, not a subshell.
on_or_die() {
	local err rc=0 last
	err="$(mktemp)"
	ON_OUT="$(on "$1" "$2" "$3" 2>"$err")" || rc=$?
	if ((rc == 0)); then
		cat "$err" >&2
		rm -f "$err"
		return 0
	fi
	last="$(tail -n 20 "$err")"
	rm -f "$err"
	die "$4 on $1: $(exit_reason "$rc")
  what $1 wrote to stderr:
$(sed 's/^/    /' <<<"${last:-(nothing)}")"
}

# exit_reason STATUS: what a remote exit status means, in words.
exit_reason() {
	if (($1 == 255)); then
		printf 'ssh exited 255: the connection or the login failed, or ssh itself did'
	elif (($1 == 141)); then
		printf 'exit 141: a command was killed by SIGPIPE (it wrote into a pipe whose reader had gone)'
	elif (($1 > 128)); then
		printf 'exit %d: a command was killed by signal %d' "$1" $(($1 - 128))
	else
		printf 'exit %d' "$1"
	fi
}

# The comment that marks the rule allow_workers adds.
ALLOW_COMMENT=rotifer-loadtest-workers

# allow_workers: on every cloud bootstrap machine, let this run's workers
# past deploy/p2p-server's per-IP limits on the bootstrap port. b3-0f
# (12-06): ten nodes behind one worker IP open new connections faster than
# 30 a minute with a burst of 20, so the limit dropped every SYN (395
# packets, 0 connections). The rule goes just before the first per-IP
# limit rule and is checked there. deploy/p2p-server itself is unchanged.
# rotifer-quota load rebuilds the table without it (a firewall restart, a
# reboot, a new billing period): run install again then.
allow_workers() {
	local name id ip role
	worker_ips
	while IFS=$'\t' read -r name id ip role _; do
		on_or_die "$name" "$ip" "$(allow_workers_script "$WORKER_IPS")" \
			"could not let the workers past the per-IP limits"
		printf 'install: %s lets %d worker(s) past its per-IP limits on port %s\n' "$name" "$WORKER_COUNT" "$BOOTSTRAP_PORT"
	done < <(machines bootstrap)
}

# worker_ips: WORKER_IPS="IP, IP, ..." and WORKER_COUNT from machines.tsv;
# stops when a worker has no IPv4 address. Not for $(...): die must stop
# the script, not a subshell.
worker_ips() {
	local name id ip role
	WORKER_IPS="" WORKER_COUNT=0
	while IFS=$'\t' read -r name id ip role _; do
		[[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] ||
			die "worker $name has no IPv4 address in machines.tsv ('$ip'): cannot let it past the bootstrap machines' per-IP limits"
		WORKER_IPS+="${WORKER_IPS:+, }$ip"
		WORKER_COUNT=$((WORKER_COUNT + 1))
	done < <(machines worker)
	((WORKER_COUNT)) || die "the run has no worker machine to let past the bootstrap machines' per-IP limits"
}

# firewall_check WHO: every cloud bootstrap machine's nftables ruleset, read
# here: another table on the input hook that drops or rejects IPv4 packets
# to the bootstrap port stops the run, naming the table, chain and rule. A
# packet must pass every table hooked there: rotifer's accept cannot
# override another table's drop (b3-0g, 12-06: the workers' allow rule
# counted 575 SYNs, and none got an answer). Reported only; nothing on the
# machine is changed.
firewall_check() {
	local who="$1" name id ip role ruleset found bad=""
	while IFS=$'\t' read -r name id ip role _; do
		ruleset="$(on "$name" "$ip" "# loadtest firewall check
nft list ruleset")" || die "$who: could not read the nftables ruleset on $name"
		grep -q '^table inet rotifer ' <<<"$ruleset" ||
			die "$who: $name has no 'table inet rotifer': deploy/p2p-server's firewall is not loaded"
		found="$(foreign_input_drops "$BOOTSTRAP_PORT" <<<"$ruleset")"
		[[ -z "$found" ]] || bad+="
  $name:
$found"
	done < <(machines bootstrap)
	[[ -z "$bad" ]] && return 0
	local changed="Nothing was changed."
	[[ "$who" == install ]] &&
		changed="install let the run's ports through ufw where it was active (lines above) and changed nothing else."
	die "$who: another firewall on a bootstrap machine drops TCP port $BOOTSTRAP_PORT before any node can connect.
  A packet must pass every table on the input hook, so the accept in table inet rotifer does not help:$bad
  $changed Typical source: ufw, enabled in the provider's image ('ufw status verbose',
  'nft list ruleset' on the machine), which install lets the port through. Let the port through there, or ask;
  the machines are still billed: run down."
}

# foreign_input_drops PORT < `nft list ruleset`: for each ip or inet table
# other than inet rotifer with a base chain on the input hook that has
# policy drop, or a drop or reject rule not limited to other ports, and no
# accept rule anywhere in the table naming PORT, lines naming the table,
# the chain and what drops. ip6 tables are left out: the port is IPv4 only.
# A rule that accepts PORT only for some sources still counts as letting
# it through.
foreign_input_drops() {
	awk -v port="$1" '
	function covers(s,   t, n, i, a) {
		if (!match(s, /dport[ \t]+/)) return 0
		s = substr(s, RSTART + RLENGTH)
		if (s ~ /^\{/) { sub(/^\{/, "", s); sub(/\}.*$/, "", s) } else sub(/[ \t].*$/, "", s)
		n = split(s, t, /[ ,]+/)
		for (i = 1; i <= n; i++) {
			if (t[i] == port) return 1
			if (t[i] ~ /^[0-9]+-[0-9]+$/) { split(t[i], a, "-"); if (a[1] + 0 <= port + 0 && port + 0 <= a[2] + 0) return 1 }
		}
		return 0
	}
	function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
	/^table / { key = $2 " " $3; skip = !($2 == "ip" || $2 == "inet") || key == "inet rotifer"; chain = ""; next }
	skip { next }
	/^[ \t]*chain [^ ]+ \{/ { chain = $2; next }
	/type filter hook input/ {
		base[key, chain] = 1
		if (/policy drop/) bad[key] = bad[key] "\n    table " key ", chain " chain ": policy drop"
		next
	}
	/dport/ && /(^|[ \t])accept([ \t]|$)/ && covers($0) { ok[key] = 1 }
	((key, chain) in base) && /(^|[ \t])(drop|reject)([ \t]|$)/ && !/ct state invalid/ {
		if (!/dport/ || covers($0)) bad[key] = bad[key] "\n    table " key ", chain " chain ": " trim($0)
	}
	END { for (k in bad) if (!(k in ok)) print substr(bad[k], 2) "\n      (no rule in table " k " accepts tcp dport " port ")" }
	'
}

# allow_workers_script "IP, IP, ...": run as root on a bootstrap machine.
allow_workers_script() {
	cat <<EOF
set -euo pipefail
trap 'rc=\$?; echo "allow rule, line \$LINENO: \$BASH_COMMAND (exit \$rc)" >&2' ERR
list() { nft -a list chain inet rotifer input; }
# One from an earlier install goes first.
for h in \$(list | awk '/comment "$ALLOW_COMMENT"/ { print \$NF }'); do
	nft delete rule inet rotifer input handle "\$h"
done
# awk reads to the end. One that exits at the first match can close the
# pipe while nft still writes: nft dies of SIGPIPE, and pipefail ends the
# script with exit 141 and no message (the likely b3-0h failure).
h="\$(list | awk '/p2p_conn_drops/ && !h { h = \$NF } END { print h }')"
[ -n "\$h" ] || { echo "no per-IP limit rule (p2p_conn_drops) in table inet rotifer, chain input" >&2; exit 1; }
nft -f - <<NFT
insert rule inet rotifer input position \$h ip saddr { $1 } tcp dport $BOOTSTRAP_PORT counter accept comment "$ALLOW_COMMENT"
NFT
list | awk '/comment "$ALLOW_COMMENT"/ && !a { a = NR } /p2p_(conn|rate)_drops/ && !l { l = NR } END { exit !(a && l && a < l) }' ||
	{ echo "the workers' allow rule is not before the per-IP limit rules" >&2; exit 1; }
EOF
}

# The bootstrap addresses, one per line.
bootstrap_addrs() {
	local name id ip role addr
	while IFS=$'\t' read -r name id ip role _; do
		if [[ "$PROVIDER" == local ]]; then
			addr="$(awk -F'\t' 'NR == 2 { print $6 }' "$RUN_DIR/machines/$name/$REMOTE_ROOT/nodes.tsv" 2>/dev/null || true)"
		else
			addr="$(on "$name" "$ip" "rotifer-node-status | sed -n 's/^Address: *//p'")"
		fi
		[[ "$addr" == /ip4/*/p2p/* ]] || die "no address for bootstrap machine $name yet"
		if [[ "$PROVIDER" != local ]]; then
			local p="${addr#*/tcp/}"
			p="${p%%/*}"
			[[ "$p" =~ ^[0-9]+$ ]] && ((p >= PORT_FROM && p <= PORT_TO)) ||
				die "bootstrap machine $name listens on port $p, outside the firewall's $PORT_FROM..$PORT_TO: no node could reach it ($addr)"
		fi
		printf '%s\n' "$addr"
	done < <(machines bootstrap)
}

cmd_start() {
	parse_flags "$@"
	load_run
	require nodes-per-machine first-port batch-size batch-pause
	require_int nodes-per-machine 1 "$NODES_MAX"
	require_int first-port 1024 65000
	require_int batch-size 1 "$NODES_MAX"
	require_int batch-pause 0 3600
	FLAG_connect_seconds="${FLAG_connect_seconds:-60}"
	require_int connect-seconds 1 3600
	[[ -n "${CLI:-}" ]] || die "run install first"
	if [[ "$PROVIDER" != local ]]; then
		local last=$((FLAG_first_port + FLAG_nodes_per_machine - 1))
		((FLAG_first_port >= PORT_FROM && last <= PORT_TO)) ||
			die "the nodes would listen on $FLAG_first_port..$last, outside the firewall's $PORT_FROM..$PORT_TO: no node could reach them. Pick --first-port so that all $FLAG_nodes_per_machine fit"
		firewall_check start
	fi
	local name id ip role idx=0 port host
	host=0.0.0.0
	if [[ "$PROVIDER" == local ]]; then host=127.0.0.1; fi
	if [[ "$PROVIDER" == local ]]; then
		# Locally the bootstrap "machines" are one CLI node each, with no
		# bootstrap of their own (in the cloud: deploy/p2p-server).
		while IFS=$'\t' read -r name id ip role _; do
			port=$((FLAG_first_port + idx * NODES_MAX))
			on "$name" "$ip" "\"\$MACHINE_HOME/$REMOTE_ROOT/node-host.sh\" start --cli '$CLI' --root \"\$MACHINE_HOME/$REMOTE_ROOT\" \
				--machine '$name' --count 1 --host $host --first-port $port --batch-size 1 --batch-pause 0 --no-bootstrap"
			idx=$((idx + 1))
		done < <(machines bootstrap)
	fi
	local addrs=() bflags=""
	local addr_line boot
	# Not `< <(bootstrap_addrs)`: a die in there would end only that subshell,
	# and start would go on with no bootstrap address (bash 5; bash 3.2 then
	# happened to stop on the empty array).
	boot="$(bootstrap_addrs)" || exit 1
	while IFS= read -r addr_line; do if [[ -n "$addr_line" ]]; then addrs+=("$addr_line"); fi; done <<<"$boot"
	((${#addrs[@]})) || die "no bootstrap address: the run has no bootstrap machine"
	# For diag, which may run when the bootstrap machines no longer answer.
	printf '%s\n' "${addrs[@]}" >"$RUN_DIR/bootstrap.addrs"
	for a in "${addrs[@]}"; do bflags+=" --bootstrap '$a'"; done
	while IFS=$'\t' read -r name id ip role _; do
		if [[ "$PROVIDER" == local ]]; then
			port=$((FLAG_first_port + idx * NODES_MAX))
		else
			port=$FLAG_first_port
		fi
		on "$name" "$ip" "\"\$MACHINE_HOME/$REMOTE_ROOT/node-host.sh\" start --cli '$CLI' --root \"\$MACHINE_HOME/$REMOTE_ROOT\" \
			--machine '$name' --count $FLAG_nodes_per_machine --host $host --first-port $port \
			--batch-size $FLAG_batch_size --batch-pause $FLAG_batch_pause $bflags"
		idx=$((idx + 1))
	done < <(machines worker)
	printf 'start: nodes up on every worker\n'
	connect_check "$FLAG_connect_seconds"
}

# connect_check SECONDS: wait until every node of every worker has a
# connection, polling every LOADTEST_CONNECT_POLL_SECONDS (5). 60 s by
# default: a node dials its bootstrap node 5 s after starting at the latest
# and, when that fails, again after 1, 2, 4, 8 and 16 s (outbound.rs,
# KEEPER_*), so 60 s holds five tries even for the last node started; on
# 127.0.0.1 every node is connected within 2 s. A worker with no connected
# node by then fails start (11-30, b3-0e: 0 connections all run long, found
# only by the report 20 minutes later). Some but not all connected: a
# warning, and the run goes on.
connect_check() {
	local secs="$1" deadline name id ip role line c t i
	local names=() ips=() summary zero pending
	while IFS=$'\t' read -r name id ip role _; do
		names+=("$name")
		ips+=("$ip")
	done < <(machines worker)
	deadline=$(($(date +%s) + secs))
	while :; do
		summary="" zero="" pending=0
		for i in "${!names[@]}"; do
			line="$(on "${names[$i]}" "${ips[$i]}" "\"\$MACHINE_HOME/$REMOTE_ROOT/node-host.sh\" connected --root \"\$MACHINE_HOME/$REMOTE_ROOT\"" 2>/dev/null || true)"
			if [[ "$line" =~ ^([0-9]+)\ ([0-9]+)$ ]]; then
				c="${BASH_REMATCH[1]}" t="${BASH_REMATCH[2]}"
			else
				c=0 t="?"
			fi
			summary+=" ${names[$i]} $c/$t"
			((c > 0)) || zero+=" ${names[$i]}"
			[[ "$c" == "$t" ]] || pending=1
		done
		((pending)) || break
		(($(date +%s) < deadline)) || break
		sleep "${LOADTEST_CONNECT_POLL_SECONDS:-5}"
	done
	if [[ -z "$zero" ]]; then
		printf 'start: nodes connected:%s\n' "$summary"
		((pending == 0)) || log "not every node connected within $secs s:$summary (the run goes on)"
		return 0
	fi
	# Why: TCP from each worker with no connected node to each bootstrap
	# address. That splits the network path from the nodes themselves.
	local why="" addr state baddr bip bport bname bdiag
	local boot=()
	while IFS= read -r line; do if [[ -n "$line" ]]; then boot+=(--bootstrap "$line"); fi; done <"$RUN_DIR/bootstrap.addrs"
	bname="$(machines bootstrap | awk -F'\t' 'NR == 1 { print $1 }')"
	bdiag="results/$bname/diag/bootstrap.txt"
	if [[ "$PROVIDER" == local ]]; then bdiag="results/$bname/diag/"; fi
	for name in $zero; do
		ip="$(machines worker | awk -F'\t' -v n="$name" '$1 == n { print $3 }')"
		while IFS=$'\t' read -r addr state; do
			[[ -n "$addr" ]] || continue
			baddr="${addr#/ip4/}"
			bip="${baddr%%/*}"
			bport="${baddr#*/tcp/}"
			bport="${bport%%/*}"
			case "$state" in
			open) why+="
  TCP from $name to $bip:$bport gets through, so the nodes' own dial or handshake fails:
    see results/$name/diag/node-*.daemon.log and node-*.status.json" ;;
			refused) why+="
  TCP from $name to $bip:$bport is refused: the machine answers, but nothing accepts on that port
    (its node is down or listens elsewhere): see $bdiag" ;;
			no-answer) why+="
  TCP from $name to $bip:$bport gets no answer in 5 s: something on the way drops it, the
    cloud firewall or the bootstrap machine's nftables (see $bdiag)" ;;
			*) why+="
  TCP from $name to $addr: could not be probed ($state)" ;;
			esac
		done < <(host_cmd "$name" "$ip" probe ${boot[@]+"${boot[@]}"} 2>/dev/null || true)
	done
	[[ -n "$why" ]] || why="
  the TCP probe from the workers did not run (ssh failed?)"
	why+="$(cloud_firewall_why || true)"
	fetch_all || log "fetching the diagnostics failed"
	die "no node connected within $secs s on:$zero (connected of started:$summary).$why
  Diagnostics: $RUN_DIR/results. The machines are still billed: run down."
}

# cloud_firewall_why: the provider firewall's rules as the provider lists
# them now, and each machine of the run whose address no rule lets in on
# PORT_FROM..PORT_TO (b3-1a, 12-07: one worker of eight never connected,
# its TCP to the bootstrap port unanswered, while nftables and ufw on the
# bootstrap machine let it in; the group was deleted before anyone could
# read it). Only for providers that define provider_firewall_rules (vultr).
cloud_firewall_why() {
	declare -F provider_firewall_rules >/dev/null || return 0
	local rules err r name id ip role
	err="$(mktemp)"
	if ! rules="$(provider_firewall_rules "$RUN_ID" 2>"$err")"; then
		printf '\n  The cloud firewall rules could not be listed: %s' "$(tail -n 1 "$err" | sed 's/^loadtest.sh: //')"
		rm -f "$err"
		return 0
	fi
	rm -f "$err"
	printf '\n  Cloud firewall rules now (%s):' "$(awk 'NF' <<<"$rules" | wc -l | tr -d ' ')"
	while IFS= read -r r; do if [[ -n "$r" ]]; then printf '\n    %s' "$r"; fi; done <<<"$rules"
	while IFS=$'\t' read -r name id ip role _; do
		grep -qxF -- "$ip/32 tcp $PORT_FROM:$PORT_TO" <<<"$rules" ||
			printf '\n  No cloud firewall rule lets %s (%s) in on %s:%s: the firewall drops its connections to every other machine of the run, the bootstrap node included' \
				"$name" "$ip" "$PORT_FROM" "$PORT_TO"
	done < <(machines)
	return 0
}

# diag_all: every machine writes what is needed to tell why nodes did not
# connect into its REMOTE_OUT/diag (node-host.sh diag); a cloud bootstrap
# machine, which runs deploy/p2p-server, its node status, firewall and log.
diag_all() {
	local name id ip role
	while IFS=$'\t' read -r name id ip role _; do diag_one "$name" "$ip" "$role"; done < <(machines)
}

# diag_one NAME IP ROLE: diag_all for one machine.
diag_one() {
	local name="$1" ip="$2" role="$3" line boot=()
	if [[ -f "$RUN_DIR/bootstrap.addrs" ]]; then
		while IFS= read -r line; do if [[ -n "$line" ]]; then boot+=(--bootstrap "$line"); fi; done <"$RUN_DIR/bootstrap.addrs"
	fi
	if [[ "$PROVIDER" != local && "$role" == bootstrap ]]; then
		on "$name" "$ip" "$(bootstrap_diag_script)" || log "diag failed on $name"
	else
		host_cmd "$name" "$ip" diag ${boot[@]+"${boot[@]}"} || log "diag failed on $name"
	fi
	on "$name" "$ip" "$(firewall_diag_script)" || log "firewall diag failed on $name"
}

# firewall_diag_script: diag/firewall.txt, what can drop a packet before
# the kernel answers it: every nftables table, ufw, the iptables views,
# half-open connections and the listen-queue drop counters (b3-0g).
firewall_diag_script() {
	# shellcheck disable=SC2016 # expanded on the machine
	printf 'd="$MACHINE_HOME/%s/diag"; mkdir -p "$d"\n' "$REMOTE_OUT"
	cat <<'EOF'
have() { command -v "$1" >/dev/null 2>&1; }
run() { if have "$1"; then "$@" 2>&1; else echo "($1: not present on this machine)"; fi; }
{
echo "# firewall diag, $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
echo; echo "## nft list ruleset"; run nft list ruleset
echo; echo "## ufw status verbose"; run ufw status verbose
echo; echo "## iptables-save"; run iptables-save
echo; echo "## ip6tables-save"; run ip6tables-save
echo; echo "## TCP sockets in SYN-RECV (half-open, answered SYNs)"
if have ss; then ss -Htan state syn-recv 2>&1 | wc -l; else echo "(ss: not present on this machine)"; fi
echo; echo "## listen-queue drops (nstat -az)"
if have nstat; then nstat -az 2>&1 | awk '$1 ~ /^TcpExt(ListenDrops|ListenOverflows|TCPReqQFullDrop|SyncookiesSent)$/ { print $1, $2 }'
else echo "(nstat: not present on this machine)"; fi
} >"$d/firewall.txt" 2>&1
EOF
}

bootstrap_diag_script() {
	cat <<EOF
d="\$MACHINE_HOME/$REMOTE_OUT/diag"; mkdir -p "\$d"
{
echo "# diag of a bootstrap machine (deploy/p2p-server), \$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
echo; echo "## rotifer-node-status"; rotifer-node-status 2>&1
echo; echo "## services"; systemctl is-active rotifer-p2p.service rotifer-firewall.service rotifer-quota.timer 2>&1
echo; echo "## listening TCP sockets"; ss -ltn 2>&1
echo; echo "## TCP connections on port ${BOOTSTRAP_PORT:-0}, by state"; ss -tan "( sport = :${BOOTSTRAP_PORT:-0} )" 2>&1 | awk 'NR > 1 { print \$1 }' | sort | uniq -c
echo; echo "## established on port ${BOOTSTRAP_PORT:-0}"; ss -tn state established "( sport = :${BOOTSTRAP_PORT:-0} )" 2>&1
echo; echo "## nftables counters (table inet rotifer): p2p_*_drops are the per-IP limits"; nft list counters table inet rotifer 2>&1
echo; echo "## the workers' allow rule (before the per-IP limits; install adds it)"; nft list chain inet rotifer input 2>&1 | grep -F '$ALLOW_COMMENT' || echo "(none: the workers meet the per-IP limits)"
echo; echo "## nftables input chain"; nft list chain inet rotifer input 2>&1
echo; echo "## nftables output chain"; nft list chain inet rotifer output 2>&1
echo; echo "## node log (journalctl -u rotifer-p2p, last 300 lines)"; journalctl -u rotifer-p2p -n 300 --no-pager 2>&1
} >"\$d/bootstrap.txt" 2>&1
EOF
}

# host_cmd <name> <ip> <node-host args...>: node-host.sh on that machine,
# its results under the machine's REMOTE_OUT.
host_cmd() {
	local name="$1" ip="$2"
	shift 2
	local args="" a
	for a in "$@"; do args+=" '$a'"; done
	on "$name" "$ip" "\"\$MACHINE_HOME/$REMOTE_ROOT/node-host.sh\" $args --root \"\$MACHINE_HOME/$REMOTE_ROOT\" --machine '$name' --out \"\$MACHINE_HOME/$REMOTE_OUT\""
}

# One collection round: every node of every machine (bootstrap ones too
# locally), plus each machine's clock against this one. The machines are
# collected in parallel: one after another, each ssh call about 1.7 s
# through the run's proxy, 8 workers took 43 s a round (b3-1b, 12-07).
# Prints "FAILED MACHINES": on how many machines collect failed.
collect_round() {
	local name id ip role dir n=0 failed pid pids=()
	dir="$(mktemp -d "$RUN_DIR/.round.XXXXXX")"
	while IFS=$'\t' read -r name id ip role _; do
		if [[ "$PROVIDER" != local && "$role" == bootstrap ]]; then continue; fi
		n=$((n + 1))
		collect_machine "$name" "$ip" "$dir" &
		pids+=("$!")
	done < <(machines)
	# Every machine of the round, each by its pid.
	for pid in "${pids[@]}"; do wait "$pid" || true; done
	failed="$(find "$dir" -name '*.failed' | wc -l | tr -d ' ')"
	rm -rf "$dir"
	printf '%s %s\n' "$failed" "$n"
}

# collect_machine NAME IP DIR: collect on one machine, then its clock (a
# separate short call, so the offset's uncertainty stays small); marks
# DIR/NAME.failed when collect failed. One line per clock is appended to
# clocks.jsonl, short enough that parallel appends do not interleave.
collect_machine() {
	local name="$1" ip="$2" t0 t1 remote
	host_cmd "$name" "$ip" collect || {
		log "collect failed on $name"
		: >"$3/$name.failed"
	}
	t0="$(now_ms)"
	remote="$(on "$name" "$ip" "\"\$MACHINE_HOME/$REMOTE_ROOT/node-host.sh\" clock" || true)"
	t1="$(now_ms)"
	if [[ "$remote" =~ ^[0-9]{13}$ ]]; then
		jq -nc --arg m "$name" --argjson t0 "$t0" --argjson t1 "$t1" --argjson r "$remote" \
			'{machine: $m, localBeforeMs: $t0, localAfterMs: $t1, remoteMs: $r, offsetMs: ($r - (($t0 + $t1) / 2))}' \
			>>"$RUN_DIR/clocks.jsonl"
	fi
}

# kill_tree PID: PID and every process under it. Each is stopped first,
# so it starts nothing new while its children are listed and killed.
kill_tree() {
	local c
	kill -STOP "$1" 2>/dev/null || return 0
	for c in $(pgrep -P "$1" || true); do kill_tree "$c"; done
	kill -TERM "$1" 2>/dev/null || true
	kill -CONT "$1" 2>/dev/null || true
}

# stop_round: kill the round still running, with every machine's ssh call
# in it, and wait until it is gone, so no call outlives run. Only while
# round_pid is still this shell's child: a finished one's pid can belong
# to another process by now.
stop_round() {
	[[ -n "${round_pid:-}" ]] || return 0
	if [[ "$(ps -o ppid= -p "$round_pid" 2>/dev/null | tr -d ' ')" == "$$" ]]; then kill_tree "$round_pid"; fi
	wait "$round_pid" 2>/dev/null || true
	round_pid=""
}

# round_result FILE: count a finished background round (FILE holds what
# collect_round printed); stop run when collect failed on every machine
# RUN_MAX_DEAD_ROUNDS rounds in a row: the machines are gone (b3-1b: after
# they powered off at the deadline, 20 minutes of failures went by).
round_result() {
	local failed n
	read -r failed n <"$1" 2>/dev/null || return 0
	[[ "$failed" =~ ^[0-9]+$ && "$n" =~ ^[0-9]+$ ]] || return 0
	if ((n > 0 && failed == n)); then dead_rounds=$((dead_rounds + 1)); else dead_rounds=0; fi
	if ((dead_rounds >= RUN_MAX_DEAD_ROUNDS)); then
		die "collect failed on all $n machines $dead_rounds rounds in a row: they cannot be reached (powered off at the deadline? the network?). Stopped after $k of $FLAG_announcements announcements. Diagnostics: fetch; then run down"
	fi
}

# all_or_none FLAG...: every one of these flags was passed, or none; prints
# 1 when all were, 0 when none.
all_or_none() {
	local f v n=0
	for f in "$@"; do
		v="FLAG_${f//-/_}"
		if [[ -n "${!v:-}" ]]; then n=$((n + 1)); fi
	done
	local names
	names="$(printf -- ' --%s' "$@")"
	if ((n == 0)); then echo 0; elif ((n == $#)); then echo 1; else die "pass all of${names} or none of them"; fi
}

# pick_live LINES: a random "name<TAB>ip<TAB>node" among the workers' nodes
# that is not down (DOWN: " name#node ..."). Fails when 200 picks found
# only nodes that are down.
pick_live() {
	local w name ip node _
	for _ in $(seq 1 200); do
		w="${workers[$((RANDOM % ${#workers[@]}))]}"
		IFS=$'\t' read -r name _ ip _ <<<"$w"
		node=$((RANDOM % nodes + 1))
		if [[ "$DOWN" != *" $name#$node "* ]]; then
			printf '%s\t%s\t%s\n' "$name" "$ip" "$node"
			return 0
		fi
	done
	return 1
}

# publish_one ROUND GENE yes|no: announce GENE from a random node that is
# up; with yes, look it up from a node that is up on a random machine, never
# the publisher (a node does not count itself as a provider,
# crates/rotifer-core/src/p2p/discover.rs).
publish_one() {
	local round="$1" gene="$2" search="$3" pick name ip pub_node o_name o_ip id where search_node
	pick="$(pick_live)" || {
		log "announce $gene skipped: no node up"
		return 0
	}
	IFS=$'\t' read -r name ip pub_node <<<"$pick"
	host_cmd "$name" "$ip" announce --node "$pub_node" --gene "$gene" --round "$round" || log "announce $gene failed on $name"
	[[ "$search" == yes ]] || return 0
	id="$(on "$name" "$ip" "jq -r --arg g '$gene' 'select(.gene == \$g) | .geneId' \"\$MACHINE_HOME/$REMOTE_OUT/published.jsonl\" | tail -n 1" || true)"
	[[ "$id" =~ ^v2:[0-9a-f]{64}$ ]] || return 0
	local other
	other="${workers[$(((RANDOM % ${#workers[@]})))]}"
	IFS=$'\t' read -r o_name _ o_ip _ <<<"$other"
	where=other
	if [[ "$o_name" == "$name" ]]; then where=same; fi
	local rnd
	for _ in $(seq 1 50); do
		# RANDOM read here, not inside $(...): in a background subshell
		# (run publishes in the background) bash 3.2 gave a command
		# substitution the same RANDOM every time, so all 50 tries could
		# pick the same stopped node.
		rnd=$RANDOM
		search_node="$(pick_search_node "$pub_node" "$nodes" "$where" "$rnd")" || {
			log "search $gene skipped: the publisher is the only node on its machine"
			return 0
		}
		[[ "$DOWN" == *" $o_name#$search_node "* ]] || break
		search_node=""
	done
	[[ -n "$search_node" ]] || {
		log "search $gene skipped: no node up on $o_name"
		return 0
	}
	host_cmd "$o_name" "$o_ip" search --node "$search_node" --gene-id "$id" || log "search $gene failed on $o_name"
}

# churn_pick PERCENT: the nodes churn stops, "name<TAB>ip<TAB>i,j,..." per
# machine: PERCENT of all the workers' nodes, rounded, at least one, picked
# at random.
churn_pick() {
	local all=() w name ip i j t n
	for w in "${workers[@]}"; do
		IFS=$'\t' read -r name _ ip _ <<<"$w"
		for ((i = 1; i <= nodes; i++)); do all+=("$name"$'\t'"$ip"$'\t'"$i"); done
	done
	n=$(((${#all[@]} * $1 + 50) / 100))
	((n >= 1)) || n=1
	# Fisher–Yates, the first n.
	for ((i = ${#all[@]} - 1; i > 0; i--)); do
		j=$((RANDOM % (i + 1)))
		t="${all[$i]}" all[$i]="${all[$j]}" all[$j]="$t"
	done
	printf '%s\n' "${all[@]:0:n}" | sort -t$'\t' -k1,1 -k3,3n |
		awk -F'\t' '{ k = $1 "\t" $2; l[k] = (k in l) ? l[k] "," $3 : $3; if (!(k in o)) o[k] = ++c } END { for (k in o) r[o[k]] = k; for (i = 1; i <= c; i++) print r[i] "\t" l[r[i]] }'
}

# churn_all stop-nodes|start-nodes: on every machine of CHURN_PLAN at once.
# Exits 1 when it failed on any.
churn_all() {
	local name ip list pid pids=() rc=0
	while IFS=$'\t' read -r name ip list; do
		[[ -n "$name" ]] || continue
		host_cmd "$name" "$ip" "$1" --cli "$CLI" --nodes "$list" &
		pids+=("$!")
	done <"$RUN_DIR/churn.plan"
	for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" || rc=1; done
	return "$rc"
}

# any_alive PID...: whether any of them still runs.
any_alive() {
	local pid
	for pid in "$@"; do if kill -0 "$pid" 2>/dev/null; then return 0; fi; done
	return 1
}

# burst_reap: drop the burst publications that have ended from BURST_PIDS.
burst_reap() {
	local pid live=()
	for pid in ${BURST_PIDS[@]+"${BURST_PIDS[@]}"}; do
		if kill -0 "$pid" 2>/dev/null; then live+=("$pid"); else wait "$pid" 2>/dev/null || true; fi
	done
	BURST_PIDS=(${live[@]+"${live[@]}"})
}

# stop_bg: the collection round, a churn step and burst publications still
# running.
stop_bg() {
	local pid
	for pid in ${REGULAR_PID:-} ${BURST_PIDS[@]+"${BURST_PIDS[@]}"}; do
		if [[ "$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')" == "$$" ]]; then kill_tree "$pid"; fi
		wait "$pid" 2>/dev/null || true
	done
	BURST_PIDS=() REGULAR_PID=""
	stop_round
	if [[ -n "${churn_pid:-}" ]]; then
		if [[ "$(ps -o ppid= -p "$churn_pid" 2>/dev/null | tr -d ' ')" == "$$" ]]; then kill_tree "$churn_pid"; fi
		wait "$churn_pid" 2>/dev/null || true
		churn_pid=""
	fi
}

cmd_run() {
	parse_flags "$@"
	load_run
	require announcements interval-seconds collect-seconds settle-seconds
	require_int announcements 1 100000
	require_int interval-seconds 1 86400
	require_int collect-seconds 1 3600
	require_int settle-seconds 0 86400
	local burst churn
	burst="$(all_or_none burst-announcements burst-seconds burst-after-seconds)" || exit 1
	churn="$(all_or_none churn-percent churn-down-seconds churn-after-seconds)" || exit 1
	local burst_n=0 burst_ms=0 burst_after_ms=0 churn_pct=0 churn_down_ms=0 churn_after_ms=0
	if ((burst)); then
		require_int burst-announcements 1 100000
		require_int burst-seconds 1 86400
		require_int burst-after-seconds 0 86400
		burst_n="$FLAG_burst_announcements" burst_ms=$((FLAG_burst_seconds * 1000)) burst_after_ms=$((FLAG_burst_after_seconds * 1000))
	fi
	if ((churn)); then
		require_int churn-percent 1 100
		require_int churn-down-seconds 1 86400
		require_int churn-after-seconds 0 86400
		[[ -n "${CLI:-}" ]] || die "run install first"
		churn_pct="$FLAG_churn_percent" churn_down_ms=$((FLAG_churn_down_seconds * 1000)) churn_after_ms=$((FLAG_churn_after_seconds * 1000))
	fi
	local nodes k=0 bk=0 next_pub next_col next_burst=0 end_ms now t0 name ip list i
	local worker_line
	workers=()
	DOWN=" "
	while IFS= read -r worker_line; do workers+=("$worker_line"); done < <(machines worker)
	((${#workers[@]})) || die "no worker machines"
	nodes="$(awk -F'\t' 'END { print NR - 1 }' "$RUN_DIR/machines/${workers[0]%%$'\t'*}/$REMOTE_ROOT/nodes.tsv" 2>/dev/null || echo 0)"
	if [[ "$PROVIDER" != local ]]; then
		IFS=$'\t' read -r name _ ip _ <<<"${workers[0]}"
		nodes="$(on "$name" "$ip" "awk 'END { print NR - 1 }' \"\$MACHINE_HOME/$REMOTE_ROOT/nodes.tsv\"")"
	fi
	[[ "$nodes" =~ ^[0-9]+$ ]] && ((nodes > 0)) || die "no started nodes on the workers (run start first)"
	# How long publishing lasts: the regular announcements, the burst, the
	# churned nodes' time down.
	local span_ms=$(((FLAG_announcements - 1) * FLAG_interval_seconds * 1000))
	if ((burst && burst_after_ms + burst_ms > span_ms)); then span_ms=$((burst_after_ms + burst_ms)); fi
	if ((churn && churn_after_ms + churn_down_ms > span_ms)); then span_ms=$((churn_after_ms + churn_down_ms)); fi
	# The machines power off and the watchdog deletes them at DEADLINE_MS
	# (up's --ttl-minutes); fetch needs time before that. A run that cannot
	# end in time is refused, and one that falls behind stops publishing
	# there (b3-1b: 231 of 360 published, then the deadline, nothing
	# fetched). The 15-minute margin is an estimate, not a measurement.
	local margin_ms=$((${LOADTEST_FETCH_MARGIN_SECONDS:-900} * 1000)) stop_ms=0 margin_text
	if ((${LOADTEST_FETCH_MARGIN_SECONDS:-900} % 60 == 0)); then
		margin_text="$((${LOADTEST_FETCH_MARGIN_SECONDS:-900} / 60)) min"
	else margin_text="${LOADTEST_FETCH_MARGIN_SECONDS:-900} s"; fi
	if [[ "${DEADLINE_MS:-}" =~ ^[0-9]+$ ]]; then
		stop_ms=$((DEADLINE_MS - margin_ms))
		# A dropped ssh call is tried again (cloud_retry), but never past here.
		SSH_RETRY_UNTIL_MS="$stop_ms"
		local planned_end=$(($(now_ms) + span_ms + FLAG_settle_seconds * 1000))
		((planned_end <= stop_ms)) ||
			die "$FLAG_announcements announcements $FLAG_interval_seconds s apart (with the burst and churn asked for) and $FLAG_settle_seconds s to settle would end after the machines' deadline less $margin_text for fetch ($((stop_ms > $(now_ms) ? (stop_ms - $(now_ms)) / 1000 : 0)) s from now). Nothing was published: publish fewer, or up a new run with a longer --ttl-minutes"
	fi
	local burst_jobs="${LOADTEST_BURST_JOBS:-8}"
	[[ "$burst_jobs" =~ ^[1-9][0-9]*$ ]] || die "LOADTEST_BURST_JOBS must be a whole number of 1 or more, got '$burst_jobs'"
	if ((churn)); then
		churn_pick "$churn_pct" >"$RUN_DIR/churn.plan"
		log "churn: will stop $(awk -F'\t' '{ n += split($3, a, ",") } END { print n }' "$RUN_DIR/churn.plan") of $((${#workers[@]} * nodes)) nodes ($churn_pct %) after $FLAG_churn_after_seconds s, for $FLAG_churn_down_seconds s: see $RUN_DIR/churn.plan"
	fi
	RUN_MAX_DEAD_ROUNDS="${LOADTEST_RUN_MAX_DEAD_ROUNDS:-3}"
	local dead_rounds=0 round_out="$RUN_DIR/.round.out"
	round_pid="" churn_pid=""
	BURST_PIDS=() REGULAR_PID=""
	# churn_state: 0 not yet (or no churn), 5 due (waiting to stop), 1
	# stopping, 2 down, 3 starting, 4 done.
	local churn_state=0 churn_up_at=0 churn_wait=()
	((churn)) || churn_state=4
	# Collection runs in the background, so a slow round never holds back
	# an announcement; a round still running when the next is due is
	# skipped. If run stops early (an error, a signal), the round is
	# killed with its ssh calls, and so is a churn step.
	trap 'stop_bg' EXIT
	t0="$(now_ms)"
	# What was asked, on this clock, for the report to set the burst's
	# actual pace against.
	rm -f "$RUN_DIR/plan.jsonl"
	if ((burst)); then
		printf '{"burst":{"announcements":%s,"seconds":%s,"startAtMs":%s}}\n' \
			"$burst_n" "$FLAG_burst_seconds" "$((t0 + burst_after_ms))" >"$RUN_DIR/plan.jsonl"
	fi
	next_pub="$t0"
	next_col="$t0"
	end_ms=0
	while :; do
		now="$(now_ms)"
		if [[ -n "$round_pid" ]] && ! kill -0 "$round_pid" 2>/dev/null; then
			wait "$round_pid" 2>/dev/null || true
			round_pid=""
			round_result "$round_out"
		fi
		if ((stop_ms > 0 && now >= stop_ms && end_ms == 0)); then
			[[ -z "$round_pid" ]] || wait "$round_pid" 2>/dev/null || true
			round_pid=""
			die "stopped publishing at the machines' deadline less $margin_text for fetch, after $k of $FLAG_announcements announcements (publishing fell behind). fetch now, then run down"
		fi
		# Churn: stop, wait, start again; each step in the background. When
		# it is due, its nodes count as down at once, so nothing new is
		# published from or searched on them; the stop waits for what was
		# sent before that (publishing runs in the background) and for a
		# collection round to end, and no round starts while it is pending
		# or running: the stop samples each node, and both would write its
		# received.jsonl.
		if ((churn_state == 0 && now >= t0 + churn_after_ms)); then
			while IFS=$'\t' read -r name ip list; do
				for i in ${list//,/ }; do DOWN+="$name#$i "; done
			done <"$RUN_DIR/churn.plan"
			churn_wait=(${REGULAR_PID:-} ${BURST_PIDS[@]+"${BURST_PIDS[@]}"})
			churn_state=5
		elif ((churn_state == 5)) && [[ -z "$round_pid" ]] && ! any_alive ${churn_wait[@]+"${churn_wait[@]}"}; then
			log "churn: stopping the nodes of $RUN_DIR/churn.plan"
			churn_all stop-nodes &
			churn_pid=$!
			churn_up_at=$(($(now_ms) + churn_down_ms))
			churn_state=1
		elif ((churn_state == 1)) && ! kill -0 "$churn_pid" 2>/dev/null; then
			wait "$churn_pid" 2>/dev/null || log "churn: stopping failed on a machine (see above)"
			churn_pid=""
			churn_state=2
		elif ((churn_state == 2 && now >= churn_up_at)); then
			log "churn: starting them again"
			churn_all start-nodes &
			churn_pid=$!
			churn_state=3
		elif ((churn_state == 3)) && ! kill -0 "$churn_pid" 2>/dev/null; then
			wait "$churn_pid" 2>/dev/null || log "churn: starting again failed on a machine (see above)"
			churn_pid=""
			DOWN=" "
			churn_state=4
		fi
		# A regular announcement and its search (three ssh calls) run in the
		# background, one at a time, so they do not hold back the burst
		# (rehearsal 12-12: the burst started 2 s late behind one).
		if [[ -n "$REGULAR_PID" ]] && ! kill -0 "$REGULAR_PID" 2>/dev/null; then
			wait "$REGULAR_PID" 2>/dev/null || true
			REGULAR_PID=""
		fi
		if ((k < FLAG_announcements && now >= next_pub)) && [[ -z "$REGULAR_PID" ]]; then
			k=$((k + 1))
			publish_one regular "lt-$RUN_ID-$k" yes &
			REGULAR_PID=$!
			next_pub=$((next_pub + FLAG_interval_seconds * 1000))
		fi
		# The burst: every one that is due, each in the background, up to
		# burst_jobs at once. One at a time, in turn with the regular ones,
		# it kept a quarter of its pace (rehearsal 12-12: 10 set over 10 s
		# took 40 s); behind (a regular one held the loop), it catches up.
		burst_reap
		while ((bk < burst_n && ${#BURST_PIDS[@]} < burst_jobs)); do
			next_burst=$((t0 + burst_after_ms + bk * burst_ms / burst_n))
			(($(now_ms) >= next_burst)) || break
			bk=$((bk + 1))
			publish_one burst "lt-$RUN_ID-burst-$bk" no &
			BURST_PIDS+=("$!")
			if ((bk == 1)); then log "burst: started"; elif ((bk == burst_n)); then log "burst: $bk sent"; fi
		done
		if ((end_ms == 0 && k == FLAG_announcements && bk == burst_n && ${#BURST_PIDS[@]} == 0 && churn_state == 4)) && [[ -z "$REGULAR_PID" ]]; then
			end_ms=$(($(now_ms) + FLAG_settle_seconds * 1000))
		fi
		if ((now >= next_col)); then
			if [[ -z "$round_pid" && "$churn_state" != 1 && "$churn_state" != 5 ]]; then
				collect_round >"$round_out" &
				round_pid=$!
			fi
			next_col=$((now + FLAG_collect_seconds * 1000))
		fi
		if ((end_ms > 0 && $(now_ms) >= end_ms)); then
			if [[ -n "$round_pid" ]]; then
				wait "$round_pid" 2>/dev/null || true
				round_pid=""
				round_result "$round_out"
			fi
			collect_round >"$round_out"
			round_result "$round_out"
			break
		fi
		sleep 0.5
	done
	trap - EXIT
	rm -f "$round_out"
	printf 'run: %s announcement(s) published, collection ended\n' "$k"
	if ((burst)); then printf 'run: burst: %s announcement(s) published\n' "$bk"; fi
	if ((churn)); then printf 'run: churn: nodes of %s stopped and started again\n' "$RUN_DIR/churn.plan"; fi
}

cmd_fetch() {
	parse_flags "$@"
	load_run
	fetch_all
}

# Fetching the results (T-252, b3-1f, 12-08): each worker's received.jsonl
# was about 190 MB and took about 7 minutes through the run's proxy, one
# machine after another, so down fetched for 56 minutes. Now each machine
# first packs what it holds (tar, then zstd; gzip where zstd is missing,
# here or there): zstd made b3-1f-w1's 189 MB into 0.6 MB, gzip into 36 MB,
# since every line repeats its node's whole list. The machines are diagnosed,
# packed and fetched LOADTEST_FETCH_JOBS at once (default 8), each call still
# tried again when its connection drops (cloud_retry). Nothing is fetched
# past the machines' deadline less LOADTEST_DELETE_MARGIN_SECONDS (default
# 120 s, an estimate), so down still deletes them on time: a call running
# then is stopped, and every machine not fetched is named in the log.
FETCH_PACK=lt-pack # under the machine's home: the packed results

# pack_script KIND: pack REMOTE_OUT into FETCH_PACK/out.tar.KIND (zst, or gz
# when asked for gz or the machine has no zstd); print
# "packed KIND BYTES UNPACKED_KB", or "packed none 0 0" when there is nothing.
pack_script() {
	printf '# loadtest pack\nset -euo pipefail\n'
	# shellcheck disable=SC2016 # expanded on the machine
	printf 'src="$MACHINE_HOME/%s"; pack="$MACHINE_HOME/%s"; want=%s\n' "$REMOTE_OUT" "$FETCH_PACK" "$1"
	cat <<'EOF'
rm -rf "$pack"; mkdir -p "$pack"
if [ ! -d "$src" ]; then echo "packed none 0 0"; exit 0; fi
raw=$(du -sk "$src" | cut -f1)
if [ "$want" = zst ] && command -v zstd >/dev/null 2>&1; then
	tar -C "$src" -cf - . | zstd -q -3 -T0 -o "$pack/out.tar.zst"; kind=zst
else
	tar -C "$src" -cf - . | gzip -6 >"$pack/out.tar.gz"; kind=gz
fi
echo "packed $kind $(wc -c <"$pack/out.tar.$kind" | tr -d ' ') $raw"
EOF
}

# unpack KIND FILE DIR: what pack_script made, into DIR.
unpack() {
	case "$1" in
	zst) zstd -q -d -c "$2" | tar -xf - -C "$3" ;;
	gz) gzip -d -c "$2" | tar -xf - -C "$3" ;;
	*) return 1 ;;
	esac
}

mb() { awk -v b="$1" 'BEGIN { printf "%.1f MB", b / 1048576 }'; }
secs_since() { awk -v a="$1" -v b="$(now_ms)" 'BEGIN { printf "%.1f", (b - a) / 1000 }'; }
fetch_past_stop() { [[ -n "$FETCH_STOP_S" ]] && (($(date +%s) >= FETCH_STOP_S)); }

# fetch_prepare NAME IP ROLE: diagnose the machine, then pack its results;
# FETCH_STATE/NAME.pack then says what was packed. Without it, the results
# are fetched unpacked.
fetch_prepare() {
	local name="$1" ip="$2" role="$3" out
	diag_one "$name" "$ip" "$role"
	[[ "${LOADTEST_FETCH_PACK:-1}" != 0 ]] || return 0
	if out="$(on "$name" "$ip" "$(pack_script "$FETCH_KIND")")" &&
		[[ "$(tail -n 1 <<<"$out")" =~ ^packed\ (zst|gz|none)\ ([0-9]+)\ ([0-9]+)$ ]]; then
		printf '%s %s %s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" >"$FETCH_STATE/$name.pack"
	else
		log "$name: packing the results failed; fetching them unpacked"
	fi
}

# fetch_one NAME IP: fetch the machine's results into results/NAME, packed
# when fetch_prepare packed them. FETCH_STATE/NAME.done holds "ok" once done.
fetch_one() {
	local name="$1" ip="$2" kind bytes raw t0 dir="$RUN_DIR/results/$1" tmp="$FETCH_STATE/$1"
	t0="$(now_ms)"
	if [[ -f "$FETCH_STATE/$name.pack" ]]; then
		read -r kind bytes raw <"$FETCH_STATE/$name.pack"
		if [[ "$kind" == none ]]; then
			log "$name: no results on the machine"
			echo ok >"$FETCH_STATE/$name.done"
			return 0
		fi
		rm -rf "$tmp"
		mkdir -p "$tmp" "$dir"
		if ! provider_fetch "$ip" "$name" "$FETCH_PACK" "$tmp"; then
			log "fetch failed on $name"
			return 1
		fi
		if unpack "$kind" "$tmp/out.tar.$kind" "$dir"; then
			rm -rf "$tmp"
			log "fetched $name in $(secs_since "$t0") s: $(mb "$bytes") packed ($kind), $(mb $((raw * 1024))) unpacked"
			echo ok >"$FETCH_STATE/$name.done"
			return 0
		fi
		log "$name: unpacking $tmp/out.tar.$kind failed; fetching the results unpacked"
	fi
	if provider_fetch "$ip" "$name" "$REMOTE_OUT" "$dir"; then
		log "fetched $name in $(secs_since "$t0") s, unpacked: $(mb $(($(du -sk "$dir" | cut -f1) * 1024)))"
		echo ok >"$FETCH_STATE/$name.done"
	else
		log "fetch failed on $name"
		return 1
	fi
}

# each_machine FN: FN NAME IP ROLE for every machine, FETCH_JOBS at once.
# Past FETCH_STOP_S, the calls still running are stopped (kill_tree) and
# the machines not started are skipped; each gets FETCH_STATE/NAME.stopped.
each_machine() {
	local fn="$1" name id ip role pids=() names=() n=0 i live
	while IFS=$'\t' read -r name id ip role _; do
		while :; do
			live=0
			for ((i = 0; i < n; i++)); do if kill -0 "${pids[$i]}" 2>/dev/null; then live=$((live + 1)); fi; done
			((live >= FETCH_JOBS)) && ! fetch_past_stop || break
			sleep 0.2
		done
		if fetch_past_stop; then
			: >"$FETCH_STATE/$name.stopped"
			continue
		fi
		"$fn" "$name" "$ip" "$role" </dev/null &
		pids[n]="$!" names[n]="$name" n=$((n + 1))
	done < <(machines)
	while :; do
		live=0
		for ((i = 0; i < n; i++)); do if kill -0 "${pids[$i]}" 2>/dev/null; then live=$((live + 1)); fi; done
		((live)) || break
		if fetch_past_stop; then
			for ((i = 0; i < n; i++)); do
				if kill -0 "${pids[$i]}" 2>/dev/null; then
					kill_tree "${pids[$i]}"
					: >"$FETCH_STATE/${names[$i]}.stopped"
				fi
			done
			break
		fi
		sleep 0.2
	done
	for ((i = 0; i < n; i++)); do wait "${pids[$i]}" 2>/dev/null || true; done
}

fetch_all() {
	local name id ip role kind bytes raw t0 n=0 got=0 packed=0 total=0 missing="" lanes est left margin
	mkdir -p "$RUN_DIR/results"
	FETCH_STATE="$RUN_DIR/.fetch"
	rm -rf "$FETCH_STATE"
	mkdir -p "$FETCH_STATE"
	FETCH_JOBS="${LOADTEST_FETCH_JOBS:-8}"
	# zst when this computer has zstd to unpack it (LOADTEST_FETCH_KIND=gz forces gzip).
	FETCH_KIND="${LOADTEST_FETCH_KIND:-}"
	if [[ -z "$FETCH_KIND" ]]; then
		FETCH_KIND=gz
		if command -v zstd >/dev/null 2>&1; then FETCH_KIND=zst; fi
	fi
	FETCH_STOP_S=""
	margin="${LOADTEST_DELETE_MARGIN_SECONDS:-120}"
	if [[ "${DEADLINE_MS:-}" =~ ^[0-9]+$ ]]; then
		FETCH_STOP_S=$((DEADLINE_MS / 1000 - margin))
		# A dropped call is tried again (cloud_retry), but never past here.
		SSH_RETRY_UNTIL_MS=$((FETCH_STOP_S * 1000))
	fi
	t0="$(now_ms)"
	if fetch_past_stop; then
		log "fetch: past the machines' deadline less $margin s: nothing fetched, so the machines can be deleted on time"
	else
		each_machine fetch_prepare
		while IFS=$'\t' read -r name _; do
			if [[ -f "$FETCH_STATE/$name.pack" ]]; then
				read -r kind bytes raw <"$FETCH_STATE/$name.pack"
				packed=$((packed + 1)) total=$((total + bytes))
			fi
		done < <(machines)
		# The rate is b3-1f's (190 MB in about 7 minutes a machine); how it
		# holds with several connections at once is an estimate.
		lanes=$((packed < FETCH_JOBS ? packed : FETCH_JOBS))
		est=$(((total / 1024) / (${LOADTEST_FETCH_KBPS:-450} * (lanes > 0 ? lanes : 1)) + 1))
		left="no deadline"
		if [[ -n "$FETCH_STOP_S" ]]; then left="$((FETCH_STOP_S - $(date +%s))) s left before the machines' deadline less $margin s"; fi
		log "fetch: $packed machine(s) packed, $(mb "$total") in all; about $est s at ${LOADTEST_FETCH_KBPS:-450} KB/s a connection, $FETCH_JOBS at once (estimates); $left"
		if [[ -n "$FETCH_STOP_S" ]] && ((est > FETCH_STOP_S - $(date +%s))); then
			log "fetch: that may not finish in time: what is not fetched $margin s before the deadline is left, so the machines can be deleted on time"
		fi
		each_machine fetch_one
	fi
	while IFS=$'\t' read -r name _; do
		n=$((n + 1))
		if [[ -f "$FETCH_STATE/$name.done" ]]; then
			got=$((got + 1))
		elif [[ -f "$FETCH_STATE/$name.stopped" ]] || fetch_past_stop; then
			missing+=" $name (stopped: the machines' deadline less $margin s)"
		else
			missing+=" $name (failed)"
		fi
	done < <(machines)
	if [[ -f "$RUN_DIR/clocks.jsonl" ]]; then cp "$RUN_DIR/clocks.jsonl" "$RUN_DIR/results/clocks.jsonl"; fi
	if [[ -f "$RUN_DIR/plan.jsonl" ]]; then cp "$RUN_DIR/plan.jsonl" "$RUN_DIR/results/plan.jsonl"; fi
	cp "$RUN_DIR/machines.tsv" "$RUN_DIR/results/machines.tsv"
	log "fetch: $got of $n machine(s) fetched in $(secs_since "$t0") s${missing:+; not fetched:$missing}"
	printf 'fetch: results in %s/results\n' "$RUN_DIR"
	[[ -z "$missing" ]]
}

# billed_count STEP: set BILLED to how many machines of the run the provider
# still bills. When the provider cannot be asked (network, token, an answer
# that is not a list), the count is unknown: die, never report 0.
# A list can also be wrong without failing (11-30: Vultr's ?tag= gave 0 for
# an active machine). So every machine machines.tsv names that the list
# leaves out is asked for by id, where the provider can: one that still
# exists, or cannot be asked about, makes the count unknown too.
billed_count() {
	local out name id rc
	out="$(provider_list "$RUN_ID")" ||
		die "$PROVIDER: $1: listing the machines of run $RUN_ID failed, so how many are still billed is unknown. Check the provider's console."
	if [[ -f "$RUN_DIR/machines.tsv" ]] && declare -F provider_exists >/dev/null; then
		while IFS=$'\t' read -r name id _; do
			[[ -n "$id" ]] || continue
			grep -qxF -- "$id" <<<"$(cut -f1 <<<"$out")" && continue
			rc=0
			provider_exists "$id" || rc=$?
			case "$rc" in
			1) ;;
			0) die "$PROVIDER: $1: $name ($id) still exists but the list of run $RUN_ID leaves it out, so the list cannot be trusted and how many are still billed is unknown. Check the provider's console." ;;
			*) die "$PROVIDER: $1: asking whether $name ($id) still exists failed, so how many are still billed is unknown. Check the provider's console." ;;
			esac
		done < <(machines)
	fi
	BILLED="$(printf '%s\n' "$out" | grep -c . || true)"
}

cmd_down() {
	parse_flags "$@"
	load_run
	if [[ -f "$RUN_DIR/machines.tsv" ]]; then fetch_all || log "fetch failed (deleting anyway)"; fi
	local name id ip role left
	if [[ -n "${CLI:-}" ]]; then
		while IFS=$'\t' read -r name id ip role _; do
			on "$name" "$ip" "[ ! -f \"\$MACHINE_HOME/$REMOTE_ROOT/nodes.tsv\" ] || \"\$MACHINE_HOME/$REMOTE_ROOT/node-host.sh\" stop --cli '$CLI' --root \"\$MACHINE_HOME/$REMOTE_ROOT\"" ||
				log "stopping nodes on $name failed (deleting it anyway)"
		done < <(machines 2>/dev/null || true)
	fi
	# Delete by what the provider bills under this run, not only by the
	# machines file: a machine created just before a failure is caught too.
	# If the provider cannot list them, delete what the machines file names;
	# the count below then still fails, so nothing reads as done.
	local listed
	if ! listed="$(provider_list "$RUN_ID")"; then
		log "$PROVIDER: listing the run's machines failed; deleting the ones in machines.tsv instead"
		listed="$(machines 2>/dev/null | awk -F'\t' '{ print $2 "\t" $1 }' || true)"
	fi
	while IFS=$'\t' read -r id name; do
		[[ -n "$id" ]] || continue
		if provider_delete "$id"; then log "deleted $name"; else log "deleting $name ($id) failed"; fi
	done <<<"$listed"
	provider_cleanup "$RUN_ID" || log "firewall cleanup failed"
	billed_count "down, after deleting"
	left="$BILLED"
	# The watchdog is no longer needed once nothing is billed (unless this
	# is the watchdog).
	if [[ "$left" == 0 && -f "$RUN_DIR/watchdog.pid" ]]; then
		local wd
		wd="$(cat "$RUN_DIR/watchdog.pid")"
		if [[ "$wd" != "$$" ]]; then kill "$wd" 2>/dev/null || true; fi
		rm -f "$RUN_DIR/watchdog.pid"
	fi
	printf 'down: machines still billed for run %s: %s\n' "$RUN_ID" "$left"
	[[ "$left" == 0 ]] || die "$left machine(s) of run $RUN_ID are still billed: delete them in the provider's console now"
}

cmd_count() {
	parse_flags "$@"
	load_run
	billed_count count
	printf '%s\n' "$BILLED"
}

case "${1:-}" in
up | install | start | run | fetch | down | count)
	c="$1"
	shift
	"cmd_$c" "$@"
	;;
-h | --help | help) usage ;;
"") die "missing command (see --help)" ;;
*) die "unknown command $1 (see --help)" ;;
esac
