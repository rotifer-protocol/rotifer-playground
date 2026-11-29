# shellcheck shell=bash
# Provider "vultr": Vultr API v2. Interface: see providers/local.sh.
# NOT yet run against the real API (T-252: no cloud calls in this change);
# the first real use is step 0 of the plan, one machine, watched.
#
# --region is a region id (e.g. fra), --type a plan (e.g. vc2-1c-1gb),
# --image an os_id (a number from GET /v2/os), --ssh-key-ref an SSH key id.
# A firewall group holds 50 rules: one per machine plus SSH, so a run over
# 49 machines on Vultr is refused (plan §3.1).

# shellcheck source=common-cloud.sh
source "$PROVIDERS_DIR/common-cloud.sh"

PROVIDER_NAME=vultr
VULTR_API="${VULTR_API:-https://api.vultr.com/v2}"
PROVIDER_BILLED=1
# Checked by `up` before any machine is created. A powered-off Vultr
# instance is still billed: `down` deletes instances, and `count` counts the
# instances that still exist.
PROVIDER_MAX_MACHINES=49
PROVIDER_MAX_REASON="a firewall group holds 50 rules: one per machine plus SSH; --provider hetzner takes more if its account limit allows"

provider_check() {
	cloud_check_token
	[[ "$IMAGE" =~ ^[0-9]+$ ]] || die "vultr: --image must be an os_id (a number), got '$IMAGE'"
}

provider_create() {
	local body resp id ip=0.0.0.0
	body="$(jq -nc --arg n "$1" --arg r "$2" --arg p "$3" --argjson os "$IMAGE" --arg k "$SSH_KEY_REF" \
		--arg tag "rotifer-loadtest-$RUN_ID" --arg ud "$(cloud_user_data | base64 | tr -d '\n')" \
		'{label: $n, hostname: $n, region: $r, plan: $p, os_id: $os, sshkey_id: [$k], tags: [$tag], user_data: $ud}')"
	resp="$(cloud_api POST "$VULTR_API/instances" "$body")"
	id="$(jq -er '.instance.id' <<<"$resp")" || die "vultr: no instance id in the create answer"
	# The address is 0.0.0.0 until the machine is provisioned.
	for _ in $(seq 1 60); do
		ip="$(cloud_api GET "$VULTR_API/instances/$id" | jq -r '.instance.main_ip')"
		[[ "$ip" != 0.0.0.0 && -n "$ip" ]] && break
		sleep 5
	done
	[[ "$ip" != 0.0.0.0 ]] || die "vultr: instance $id got no IPv4 within 5 minutes (still billed: run down)"
	printf '%s\t%s\n' "$id" "$ip"
}

provider_firewall() {
	local run="$1" from="$2" to="$3" op="$4"
	shift 4
	(($# + 1 <= 50)) || die "vultr: $# machines need $(($# + 1)) firewall rules; a group holds 50"
	local group ip id
	group="$(cloud_api POST "$VULTR_API/firewalls" "$(jq -nc --arg d "rotifer-loadtest-$run" '{description: $d}')" |
		jq -er '.firewall_group.id')" || die "vultr: no firewall group id"
	for ip in "$@"; do
		cloud_api POST "$VULTR_API/firewalls/$group/rules" "$(jq -nc --arg s "$ip" --arg p "$from:$to" \
			'{ip_type: "v4", protocol: "tcp", subnet: $s, subnet_size: 32, port: $p}')" >/dev/null
	done
	cloud_api POST "$VULTR_API/firewalls/$group/rules" "$(jq -nc --arg s "$op" \
		'{ip_type: "v4", protocol: "tcp", subnet: $s, subnet_size: 32, port: "22"}')" >/dev/null
	local listed
	listed="$(provider_list "$run")" || die "vultr: listing the run's instances failed: the firewall group is not attached"
	while IFS=$'\t' read -r id _; do
		[[ -n "$id" ]] || continue
		cloud_api PATCH "$VULTR_API/instances/$id" "$(jq -nc --arg g "$group" '{firewall_group_id: $g}')" >/dev/null
	done <<<"$listed"
}

# Runs inside $(...), where bash does not apply set -e: every step that can
# fail returns 1 itself, so a failed or unreadable page is never an empty list.
provider_list() {
	local cursor="" resp
	while :; do
		resp="$(cloud_api GET "$VULTR_API/instances?tag=rotifer-loadtest-$1&per_page=100${cursor:+&cursor=$cursor}")" || return 1
		jq -r '.instances | if type == "array" then .[] | [.id, .label] | @tsv else error("no instances array") end' \
			<<<"$resp" 2>/dev/null || {
			log "vultr: GET /instances: the answer is not an instance list"
			return 1
		}
		cursor="$(jq -r '.meta.links.next // empty' <<<"$resp" 2>/dev/null)" || return 1
		[[ -n "$cursor" ]] || break
	done
}

provider_delete() { cloud_api DELETE "$VULTR_API/instances/$1" >/dev/null; }

provider_cleanup() {
	local ids id
	ids="$(cloud_api GET "$VULTR_API/firewalls?per_page=100" |
		jq -r --arg d "rotifer-loadtest-$1" '.firewall_groups[] | select(.description == $d) | .id')" || return 1
	for id in $ids; do cloud_api DELETE "$VULTR_API/firewalls/$id" >/dev/null || true; done
}
