# shellcheck shell=bash
# Provider "hetzner": Hetzner Cloud API v1. Interface: see providers/local.sh.
# NOT yet run against the real API (T-252: no cloud calls in this change);
# the first real use is step 0 of the plan, one machine, watched.
#
# --region is a location (e.g. fsn1), --type a server type (e.g. cx23),
# --image an image name (e.g. ubuntu-24.04), --ssh-key-ref the name of an SSH
# key already in the project.

# shellcheck source=common-cloud.sh
source "$PROVIDERS_DIR/common-cloud.sh"

PROVIDER_NAME=hetzner
HETZNER_API="${HETZNER_API:-https://api.hetzner.cloud/v1}"
PROVIDER_BILLED=1

provider_check() { cloud_check_token; }

provider_create() {
	local body resp
	body="$(jq -nc --arg n "$1" --arg l "$2" --arg t "$3" --arg i "$IMAGE" --arg k "$SSH_KEY_REF" \
		--arg run "$RUN_ID" --arg ud "$(cloud_user_data)" \
		'{name: $n, location: $l, server_type: $t, image: $i, ssh_keys: [$k],
		  labels: {"rotifer-loadtest": $run}, user_data: $ud, start_after_create: true}')"
	resp="$(cloud_api POST "$HETZNER_API/servers" "$body")"
	jq -er '[.server.id, .server.public_net.ipv4.ip] | @tsv' <<<"$resp" ||
		die "hetzner: no server id or IPv4 in the create answer"
}

provider_firewall() {
	local run="$1" from="$2" to="$3" op="$4"
	shift 4
	local body
	body="$(jq -nc --arg run "$run" --arg ports "$from-$to" --arg op "$op/32" \
		--args '{name: ("rotifer-loadtest-" + $run), labels: {"rotifer-loadtest": $run},
		  rules: [
		    {direction: "in", protocol: "tcp", port: $ports, source_ips: [$ARGS.positional[] | . + "/32"]},
		    {direction: "in", protocol: "tcp", port: "22", source_ips: [$op]}
		  ],
		  apply_to: [{type: "label_selector", label_selector: {selector: ("rotifer-loadtest=" + $run)}}]}' "$@")"
	cloud_api POST "$HETZNER_API/firewalls" "$body" >/dev/null
}

# Runs inside $(...), where bash does not apply set -e: every step that can
# fail returns 1 itself, so a failed or unreadable page is never an empty list.
provider_list() {
	local page=1 resp
	while [[ -n "$page" && "$page" != null ]]; do
		resp="$(cloud_api GET "$HETZNER_API/servers?label_selector=rotifer-loadtest%3D$1&per_page=50&page=$page")" || return 1
		jq -r '.servers | if type == "array" then .[] | [.id, .name] | @tsv else error("no servers array") end' \
			<<<"$resp" 2>/dev/null || {
			log "hetzner: GET /servers: the answer is not a server list"
			return 1
		}
		page="$(jq -r '.meta.pagination.next_page' <<<"$resp" 2>/dev/null)" || return 1
	done
}

# In a subshell: a failed call returns here, so down still counts what is left.
provider_delete() { (cloud_api DELETE "$HETZNER_API/servers/$1" >/dev/null); }

# After the machines: the firewall (free, but leave nothing behind).
provider_cleanup() {
	local ids id
	ids="$(cloud_api GET "$HETZNER_API/firewalls?label_selector=rotifer-loadtest%3D$1" | jq -r '.firewalls[].id')" || return 1
	for id in $ids; do (cloud_api DELETE "$HETZNER_API/firewalls/$id" >/dev/null) || true; done
}
