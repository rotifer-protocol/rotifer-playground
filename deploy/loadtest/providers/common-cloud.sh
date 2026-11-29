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
cloud_api() {
	local method="$1" url="$2" body="${3:-}" out status token where
	where="$PROVIDER_NAME: $method ${url%%\?*}"
	[[ -n "${LOADTEST_TOKEN_FILE:-}" && -r "$LOADTEST_TOKEN_FILE" ]] ||
		die "$where: set LOADTEST_TOKEN_FILE to a readable file holding the API token"
	out="$(mktemp)"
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
	if [[ "$status" == 000 ]]; then
		rm -f "$out"
		die "$where: no answer (network error or timeout)"
	fi
	if [[ "$status" != 2* ]]; then
		local msg
		msg="$(jq -r '.error.message // .error // empty' "$out" 2>/dev/null | head -c 300)"
		rm -f "$out"
		die "$where answered HTTP $status${msg:+: $msg}"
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

SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o ServerAliveInterval=30)

provider_exec() {
	ssh "${SSH_OPTS[@]}" -i "$SSH_KEY_FILE" "root@$1" "MACHINE_HOME=/root bash -s" <<<"$3"
}

provider_fetch() {
	mkdir -p "$4"
	scp -q -r "${SSH_OPTS[@]}" -i "$SSH_KEY_FILE" "root@$1:/root/$3/." "$4/"
}
