# shellcheck shell=bash
# Shared by the cloud providers: the API token, SSH, and the cloud-init that
# powers a machine off at its deadline. Sourced by a provider file.
#
# The token is read from the file named by LOADTEST_TOKEN_FILE (mode 600,
# owned by you) and only ever handed to curl through a file descriptor, so it
# is never on a command line, in the environment of a child, or printed.

cloud_check_token() {
	[[ -n "${LOADTEST_TOKEN_FILE:-}" ]] ||
		die "set LOADTEST_TOKEN_FILE to the path of a file holding this provider's API token (mode 600)"
	[[ -f "$LOADTEST_TOKEN_FILE" ]] || die "LOADTEST_TOKEN_FILE: no file at $LOADTEST_TOKEN_FILE"
	local mode
	mode="$(stat -c '%a' "$LOADTEST_TOKEN_FILE" 2>/dev/null || stat -f '%Lp' "$LOADTEST_TOKEN_FILE")"
	[[ "$mode" == 600 || "$mode" == 400 ]] ||
		die "LOADTEST_TOKEN_FILE is mode $mode; make it 600 (chmod 600 $LOADTEST_TOKEN_FILE)"
	[[ -s "$LOADTEST_TOKEN_FILE" ]] || die "LOADTEST_TOKEN_FILE is empty"
	[[ -n "${SSH_KEY_FILE:-}" && -f "$SSH_KEY_FILE" ]] || die "missing --ssh-key-file (the private key whose public half is --ssh-key-ref)"
	command -v ssh >/dev/null && command -v scp >/dev/null || die "needs ssh and scp on PATH"
}

# cloud_api METHOD URL [JSON]: the response body on stdout; a network error
# or a non-2xx answer fails, naming the provider, the call, the status and
# the API's error message (never the request headers).
#
# Retries (11-30: curl 35 on GET, POST and DELETE through the run's exit;
# 12-07: 5 of 30 calls to the Vultr API through the run's proxy failed):
# no answer (any curl failure: 7, 28, 35, 52, 56 ...), an empty answer to a
# GET, and HTTP 429 or 5xx are tried again, LOADTEST_API_TRIES times in all
# (4), waiting LOADTEST_API_RETRY_SECONDS (3) and doubling, as cloud_retry
# does for ssh (estimates). A POST is never repeated here: it may have
# created something whose answer was lost, so the provider looks before it
# posts again (vultr_post). No answer, or a POST answered 429 or 5xx, exits
# 75; any other failure 1: a caller can tell "the call may have happened"
# from "it was refused".
# A DELETE answered 404 after a retry is done (the lost answer was the
# delete). With CLOUD_API_404=ok, a 404 returns 3 instead of failing.
cloud_api() {
	local method="$1" url="$2" body="${3:-}" out status token where try=1 tries wait
	where="$PROVIDER_NAME: $method ${url%%\?*}"
	tries="${LOADTEST_API_TRIES:-4}"
	wait="${LOADTEST_API_RETRY_SECONDS:-3}"
	[[ -n "${LOADTEST_TOKEN_FILE:-}" && -r "$LOADTEST_TOKEN_FILE" ]] ||
		die "$where: set LOADTEST_TOKEN_FILE to a readable file holding the API token"
	out="$(mktemp)"
	while :; do
		token="$(tr -d '\r\n' <"$LOADTEST_TOKEN_FILE")"
		if [[ -n "$body" ]]; then
			status="$(curl -sS --max-time 60 -o "$out" -w '%{http_code}' -X "$method" \
				-H @<(printf 'Authorization: Bearer %s\n' "$token") -H 'content-type: application/json' \
				--data "$body" "$url")" || status=000
		else
			status="$(curl -sS --max-time 60 -o "$out" -w '%{http_code}' -X "$method" \
				-H @<(printf 'Authorization: Bearer %s\n' "$token") "$url")" || status=000
		fi
		token=
		local again=""
		if [[ "$status" == 000 ]]; then
			again="no answer (network error or timeout)"
		elif [[ "$method" == GET && "$status" == 2* && ! -s "$out" ]]; then
			again="an empty answer"
		elif [[ "$method" != POST && ("$status" == 429 || "$status" == 5*) ]]; then
			again="HTTP $status"
		fi
		[[ -n "$again" && "$method" != POST && $try -lt $tries ]] || break
		log "$where: $again; retrying in ${wait}s (try $((try + 1)) of $tries)"
		sleep "$wait"
		wait="$(awk -v w="$wait" 'BEGIN { print w * 2 }')"
		try=$((try + 1))
	done
	if [[ "$status" == 000 ]]; then
		rm -f "$out"
		log "$where: no answer (network error or timeout), $try of $tries tries"
		exit 75
	fi
	# A POST answered 429 or 5xx may or may not have made what it asked for,
	# as when there was no answer: the provider looks before it posts again.
	if [[ "$method" == POST && ("$status" == 429 || "$status" == 5*) ]]; then
		rm -f "$out"
		log "$where: HTTP $status"
		exit 75
	fi
	if [[ "$status" == 404 && ("$method" == DELETE && $try -gt 1) ]]; then
		rm -f "$out"
		log "$where: gone after a retry: the lost answer was the delete"
		return 0
	fi
	if [[ "$status" == 404 && "${CLOUD_API_404:-}" == ok ]]; then
		rm -f "$out"
		return 3
	fi
	if [[ "$status" != 2* ]]; then
		local msg
		msg="$(jq -r '.error.message // .error // empty' "$out" 2>/dev/null | head -c 300)"
		rm -f "$out"
		die "$where answered HTTP $status${msg:+: $msg}"
	fi
	if [[ "$method" == GET && ! -s "$out" ]]; then
		rm -f "$out"
		die "$where answered HTTP $status with an empty body"
	fi
	cat "$out"
	rm -f "$out"
}

# Powers the machine off at the deadline. Powered-off machines can still be
# billed (Vultr bills them), so this is the second line only: `down` and the
# watchdog `up` starts delete them.
cloud_user_data() {
	printf '#cloud-config\nruncmd:\n  - [ shutdown, -h, "+%s" ]\n' "$TTL_MINUTES"
}

# SSH options, set per call since RUN_DIR and RUN_ID are only known then.
# - The run's own known_hosts: providers give a used address to the next new
#   machine, so a global file holds a stale key for it (11-29, Vultr).
# - One connection per machine, reused by every call: each new connection
#   through a proxy can be dropped (11-29: about 7 %). The socket lives
#   under /tmp, short enough for the 104-byte socket path limit.
ssh_opts() {
	local ctl
	ctl="/tmp/rotifer-lt-$(id -u)"
	mkdir -p "$ctl" && chmod 700 "$ctl"
	SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new
		-o "UserKnownHostsFile=$RUN_DIR/known_hosts" -o GlobalKnownHostsFile=/dev/null
		-o ConnectTimeout=15 -o ServerAliveInterval=30
		-o ControlMaster=auto -o "ControlPath=$ctl/$RUN_ID-%C" -o ControlPersist=120)
}

# How long install waits for a machine's SSH: LOADTEST_SSH_WAIT_SECONDS,
# 300 by default. Estimated, not measured: it was 600 until 12-07, and no
# run has logged how long a machine took (install now logs it, "SSH
# answered after N s"). b3-1b's whole install, every wait and every
# machine's setup together, took 5.7 minutes.
ssh_wait_limit() { printf '%s\n' "${LOADTEST_SSH_WAIT_SECONDS:-300}"; }

# cloud_ssh_ready IPV4 LIMIT: 0 once the machine answers SSH, trying every
# LOADTEST_SSH_RETRY_SECONDS (5); 1 when it has not after LIMIT seconds.
# Either way SSH_WAITED holds the seconds waited; on 1, SSH_LAST_ERROR
# holds SSH's last error line.
cloud_ssh_ready() {
	local ip="$1" limit="$2" pause="${LOADTEST_SSH_RETRY_SECONDS:-5}" t0 err
	ssh_opts
	t0=$SECONDS SSH_LAST_ERROR=""
	err="$(mktemp)"
	until ssh "${SSH_OPTS[@]}" -i "$SSH_KEY_FILE" "root@$ip" true </dev/null 2>"$err"; do
		if ((SECONDS - t0 >= limit)); then
			SSH_LAST_ERROR="$(tail -n 1 "$err")" SSH_WAITED=$((SECONDS - t0))
			rm -f "$err"
			return 1
		fi
		sleep "$pause"
	done
	SSH_WAITED=$((SECONDS - t0))
	rm -f "$err"
}

# provider_wait_ready IPV4 NAME: until the machine answers SSH, or die after
# ssh_wait_limit seconds.
provider_wait_ready() {
	local limit
	limit="$(ssh_wait_limit)"
	cloud_ssh_ready "$1" "$limit" ||
		die "$2 ($1): SSH did not answer within $limit s (sshd not up yet, or the firewall does not let SSH in from --operator-ip): ${SSH_LAST_ERROR:-no error text}"
	log "$2 ($1): SSH answered after $SSH_WAITED s"
}

# cloud_retry NAME IP INPUT CMD...: run CMD (ssh or scp) with INPUT on its
# standard input (none when empty), and again when it exits 255.
#
# b3-1e (12-07): w3's ufw step exited 255, `Connection closed by UNKNOWN
# port 65535`, after every other call to it had worked; the proxy logged
# failed first hops to three of the run's machines that evening. ssh and
# scp exit 255 when the connection or the login fails; a remote command that
# fails exits with its own status, and is not tried again.
#
# LOADTEST_SSH_TRIES (4) tries in all, waiting LOADTEST_SSH_RETRY_WAIT (3)
# seconds, doubling: 3, 6, 12. Both numbers are estimates: no run measured
# how long a drop lasts. No try starts after SSH_RETRY_UNTIL_MS (wall clock,
# ms): run sets it to its stop line; otherwise it is the run's deadline,
# when the machines power themselves off and every call would fail.
#
# A call that drops after the remote command ran runs it again: every remote
# step loadtest.sh sends can run twice (install, ufw and the allow rule
# replace what an earlier run left; node-host.sh announce and search skip a
# gene they already recorded), except node-host.sh start, which refuses
# nodes that are already running.
cloud_retry() {
	local name="$1" ip="$2" input="$3" try=1 tries="${LOADTEST_SSH_TRIES:-4}" wait="${LOADTEST_SSH_RETRY_WAIT:-3}" rc err stop_at
	shift 3
	stop_at="${SSH_RETRY_UNTIL_MS:-${DEADLINE_MS:-}}"
	err="$(mktemp)"
	while :; do
		rc=0
		if [[ -n "$input" ]]; then "$@" <<<"$input" 2>"$err" || rc=$?; else "$@" </dev/null 2>"$err" || rc=$?; fi
		((rc == 255 && try < tries)) || break
		if [[ "$stop_at" =~ ^[0-9]+$ ]] && (($(now_ms) + ${wait%.*} * 1000 >= stop_at)); then
			log "$name ($ip): $1 exited 255 ($(tail -n 1 "$err")); not trying again: past $( [[ -n "${SSH_RETRY_UNTIL_MS:-}" ]] && echo "the run's stop line" || echo "the machines' deadline")"
			break
		fi
		log "$name ($ip): $1 exited 255 ($(tail -n 1 "$err")); trying again in $wait s (try $((try + 1)) of $tries)"
		sleep "$wait"
		wait="$(awk -v w="$wait" 'BEGIN { print w * 2 }')"
		try=$((try + 1))
	done
	cat "$err" >&2
	rm -f "$err"
	if ((rc == 255 && try > 1)); then log "$name ($ip): $1 exited 255 on try $try of $tries"; fi
	return "$rc"
}

provider_exec() {
	ssh_opts
	cloud_retry "$2" "$1" "$3" ssh "${SSH_OPTS[@]}" -i "$SSH_KEY_FILE" "root@$1" "MACHINE_HOME=/root bash -s"
}

provider_fetch() {
	ssh_opts
	mkdir -p "$4"
	cloud_retry "$2" "$1" "" scp -q -r "${SSH_OPTS[@]}" -i "$SSH_KEY_FILE" "root@$1:/root/$3/." "$4/"
}
