# shellcheck shell=bash
# Provider "vultr": Vultr API v2. Interface: see providers/local.sh.
# Run against the real API from 11-30 (T-252 step 0, one machine).
#
# Lists are fetched whole and filtered here. `GET /instances?tag=` matched
# none of a run's machines on 11-30 (b3-0d: active, tagged, and `?tag=` gave
# 0): the parameter filters on the old single `tag` field, which Vultr
# deprecated in favour of `tags` and leaves empty. A machine belongs to run R
# when its `tags` hold rotifer-loadtest-R, or its label is R-b<N> or R-w<N>
# (the names `up` gives); nothing looser, so another run's machines and the
# official nodes are never listed.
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

# vultr_all PATH KEY: every object of the list at PATH, one JSON object a
# line, all pages (per_page 100, linked by meta.links.next). Fails when a page
# is not a KEY list or the objects seen differ from meta.total: a list that
# may be short is never taken as the whole.
vultr_all() {
	local path="$1" key="$2" cursor="" resp n seen=0 total="" pages=0
	while :; do
		resp="$(cloud_api GET "$VULTR_API$path?per_page=100${cursor:+&cursor=$(jq -rn --arg c "$cursor" '$c | @uri')}")" ||
			return 1
		n="$(jq -r --arg k "$key" 'if (.[$k] | type) == "array" then .[$k] | length else error("no list") end' \
			<<<"$resp" 2>/dev/null)" || {
			log "vultr: GET $path: the answer is not a $key list"
			return 1
		}
		jq -c --arg k "$key" '.[$k][]' <<<"$resp" || return 1
		seen=$((seen + n))
		pages=$((pages + 1))
		total="$(jq -r '.meta.total // empty' <<<"$resp" 2>/dev/null)" || return 1
		cursor="$(jq -r '.meta.links.next // empty' <<<"$resp" 2>/dev/null)" || return 1
		[[ -n "$cursor" ]] || break
		((pages < 1000)) || {
			log "vultr: GET $path: still more after 1000 pages"
			return 1
		}
	done
	if [[ -n "$total" && "$total" != "$seen" ]]; then
		log "vultr: GET $path: listed $seen, the API counts $total; the list cannot be trusted"
		return 1
	fi
}

# vultr_post URL JSON FIND ARGS...: POST once; when there was no answer, run
# FIND ARGS (prints the object, shaped as the create answer, if it exists)
# and post again only if it is not there. A machine is never created twice.
vultr_post() {
	local url="$1" body="$2" find="$3" resp rc found try=1 tries wait where
	shift 3
	where="vultr: POST ${url#"$VULTR_API"}"
	tries="${LOADTEST_API_TRIES:-4}"
	wait="${LOADTEST_API_RETRY_SECONDS:-2}"
	while :; do
		rc=0
		resp="$(cloud_api POST "$url" "$body")" || rc=$?
		if ((rc == 0)); then
			printf '%s\n' "$resp"
			return 0
		fi
		((rc == 75)) || return 1
		sleep "$wait"
		if ! found="$("$find" "$@")"; then
			log "$where: no answer, and the list that would show the result failed, so it cannot tell whether it was created; not trying again"
			return 1
		fi
		if [[ -n "$found" ]]; then
			log "$where: no answer, but it was created; using it"
			printf '%s\n' "$found"
			return 0
		fi
		((try < tries)) || {
			log "$where: no answer, $try of $tries tries, and nothing was created"
			return 1
		}
		try=$((try + 1))
		log "$where: no answer, and nothing was created; trying again ($try of $tries)"
		wait="$(awk -v w="$wait" 'BEGIN { print w * 2 }')"
	done
}

vultr_find_instance() { # NAME
	local all
	all="$(vultr_all /instances instances)" || return 1
	jq -cs --arg n "$1" 'map(select(.label == $n)) | if length > 0 then {instance: .[0]} else empty end' <<<"$all"
}
vultr_find_group() { # DESCRIPTION
	local all
	all="$(vultr_all /firewalls firewall_groups)" || return 1
	jq -cs --arg d "$1" 'map(select(.description == $d)) | if length > 0 then {firewall_group: .[0]} else empty end' <<<"$all"
}
vultr_find_rule() { # GROUP SUBNET PORT
	local all
	all="$(vultr_all "/firewalls/$1/rules" firewall_rules)" || return 1
	jq -cs --arg s "$2" --arg p "$3" \
		'map(select(.subnet == $s and .port == $p)) | if length > 0 then {firewall_rule: .[0]} else empty end' <<<"$all"
}

provider_create() {
	local body resp id ip=0.0.0.0
	body="$(jq -nc --arg n "$1" --arg r "$2" --arg p "$3" --argjson os "$IMAGE" --arg k "$SSH_KEY_REF" \
		--arg tag "rotifer-loadtest-$RUN_ID" --arg ud "$(cloud_user_data | base64 | tr -d '\n')" \
		'{label: $n, hostname: $n, region: $r, plan: $p, os_id: $os, sshkey_id: [$k], tags: [$tag], user_data: $ud}')"
	resp="$(vultr_post "$VULTR_API/instances" "$body" vultr_find_instance "$1")" ||
		die "vultr: creating $1 failed (if it was made after all, down deletes it: it carries the run's tag)"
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
	local group resp ip id
	resp="$(vultr_post "$VULTR_API/firewalls" "$(jq -nc --arg d "rotifer-loadtest-$run" '{description: $d}')" \
		vultr_find_group "rotifer-loadtest-$run")" || die "vultr: creating the firewall group failed"
	group="$(jq -er '.firewall_group.id' <<<"$resp")" || die "vultr: no firewall group id"
	for ip in "$@"; do
		vultr_post "$VULTR_API/firewalls/$group/rules" "$(jq -nc --arg s "$ip" --arg p "$from:$to" \
			'{ip_type: "v4", protocol: "tcp", subnet: $s, subnet_size: 32, port: $p}')" \
			vultr_find_rule "$group" "$ip" "$from:$to" >/dev/null || die "vultr: adding the firewall rule for $ip failed"
	done
	vultr_post "$VULTR_API/firewalls/$group/rules" "$(jq -nc --arg s "$op" \
		'{ip_type: "v4", protocol: "tcp", subnet: $s, subnet_size: 32, port: "22"}')" \
		vultr_find_rule "$group" "$op" 22 >/dev/null || die "vultr: adding the SSH firewall rule failed"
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
	local all
	all="$(vultr_all /instances instances)" || return 1
	jq -r --arg tag "rotifer-loadtest-$1" --arg p "$1-" '
		select(any((.tags // [])[]; . == $tag)
			or (((.label // "") | startswith($p)) and ((.label // "")[($p | length):] | test("^[bw][0-9]+$"))))
		| [.id, .label] | @tsv' <<<"$all" || {
		log "vultr: GET /instances: an instance in the answer is not readable"
		return 1
	}
}

# provider_exists ID: 0 the instance exists, 1 it does not (404), 2 unknown.
provider_exists() {
	local rc=0
	(CLOUD_API_404=ok cloud_api GET "$VULTR_API/instances/$1" >/dev/null) || rc=$?
	case "$rc" in 0) return 0 ;; 3) return 1 ;; *) return 2 ;; esac
}

# In a subshell: a failed call returns here, so down still counts what is left.
provider_delete() { (cloud_api DELETE "$VULTR_API/instances/$1" >/dev/null); }

provider_cleanup() {
	local all ids id
	all="$(vultr_all /firewalls firewall_groups)" || return 1
	ids="$(jq -r --arg d "rotifer-loadtest-$1" 'select(.description == $d) | .id' <<<"$all")" || return 1
	for id in $ids; do (cloud_api DELETE "$VULTR_API/firewalls/$id" >/dev/null) || true; done
}
