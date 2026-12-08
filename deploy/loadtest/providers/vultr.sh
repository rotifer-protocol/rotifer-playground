# shellcheck shell=bash
# Provider "vultr": Vultr API v2. Interface: see providers/local.sh.
# Run against the real API from 11-30 (T-252 step 0, one machine).
#
# Lists are fetched whole and filtered here. `GET /instances?tag=` matched
# none of a run's machines on 11-30 (b3-0d: active, tagged, and `?tag=` gave
# 0): the parameter filters on the old single `tag` field, which Vultr
# deprecated in favour of `tags` and leaves empty. A machine belongs to run R
# when its `tags` hold rotifer-loadtest-R, or its label is R-b<N> or R-w<N>
# (the names `up` gives) or R-b<N>-r<K>, R-w<N>-r<K> (a machine install made
# in place of one that never answered SSH); nothing looser, so another run's
# machines and the official nodes are never listed.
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

# vultr_post URL JSON FIND ARGS...: POST once; when there was no answer (or
# HTTP 429 or 5xx), run FIND ARGS (prints the object, shaped as the create
# answer, if it exists) and post again only if it is not there. A machine is
# never created twice. Up to LOADTEST_API_TRIES (4) posts, waiting
# LOADTEST_API_RETRY_SECONDS (3), doubling.
vultr_post() {
	local url="$1" body="$2" find="$3" resp rc found try=1 tries wait where
	shift 3
	where="vultr: POST ${url#"$VULTR_API"}"
	tries="${LOADTEST_API_TRIES:-4}"
	wait="${LOADTEST_API_RETRY_SECONDS:-3}"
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

# vultr_rule_keys GROUP: every rule of the group as "SUBNET/SIZE PROTOCOL
# PORT" (e.g. 198.51.100.2/32 tcp 19000:19200), one a line, sorted. Fails
# when the list cannot be read whole.
vultr_rule_keys() {
	local all
	all="$(vultr_all "/firewalls/$1/rules" firewall_rules)" || return 1
	jq -r '"\(.subnet)/\(.subnet_size) \(.protocol) \(.port)"' <<<"$all" | LC_ALL=C sort || return 1
}

# vultr_missing GROUP KEY...: the KEYs (as vultr_rule_keys writes them) the
# group does not list, one a line; nothing when all are there. Fails when
# the list cannot be read.
vultr_missing() {
	local group="$1" have key
	shift
	have="$(vultr_rule_keys "$group")" || return 1
	for key in "$@"; do
		grep -qxF -- "$key" <<<"$have" || printf '%s\n' "$key"
	done
	return 0
}

# vultr_add_rule GROUP KEY: add the rule KEY ("SUBNET/32 tcp PORT").
vultr_add_rule() {
	local subnet="${2%%/*}" port="${2##* }"
	vultr_post "$VULTR_API/firewalls/$1/rules" "$(jq -nc --arg s "$subnet" --arg p "$port" \
		'{ip_type: "v4", protocol: "tcp", subnet: $s, subnet_size: 32, port: $p}')" \
		vultr_find_rule "$1" "$subnet" "$port" >/dev/null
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
	local want=() key missing n
	for ip in "$@"; do want+=("$ip/32 tcp $from:$to"); done
	want+=("$op/32 tcp 22")
	for key in "${want[@]}"; do
		vultr_add_rule "$group" "$key" || die "vultr: adding the firewall rule $key failed"
	done
	# The group's list is the truth, not the answers to the POSTs (b3-1a,
	# 12-07: a rule POST got no answer and was sent again; one worker's
	# nodes never reached the bootstrap machine). What it lacks is added
	# once more; still lacking, up stops before attaching the group.
	missing="$(vultr_missing "$group" "${want[@]}")" ||
		die "vultr: listing the firewall group's rules failed, so the rules just added cannot be checked; not going on (the machines are still billed: run down)"
	if [[ -n "$missing" ]]; then
		n="$(grep -c . <<<"$missing")"
		log "vultr: the firewall group lacks $n rule$( ((n == 1)) || echo s) just added: $(paste -sd, - <<<"$missing" | sed 's/,/, /g'); adding $( ((n == 1)) && echo it || echo them) again"
		while IFS= read -r key; do
			vultr_add_rule "$group" "$key" || die "vultr: adding the firewall rule $key again failed (the machines are still billed: run down)"
		done <<<"$missing"
		missing="$(vultr_missing "$group" "${want[@]}")" ||
			die "vultr: listing the firewall group's rules failed, so the rules just added cannot be checked; not going on (the machines are still billed: run down)"
		if [[ -n "$missing" ]]; then
			local have
			have="$(vultr_rule_keys "$group" 2>/dev/null)" || have="(the list failed)"
			n="$(grep -c . <<<"$missing")"
			die "vultr: the firewall group still lacks $n rule$( ((n == 1)) || echo s) after adding $( ((n == 1)) && echo it || echo them) again: $(paste -sd, - <<<"$missing" | sed 's/,/, /g'). The group lists $(grep -c . <<<"$have") rules: $(paste -sd, - <<<"$have" | sed 's/,/, /g'). Not going on: the machines are still billed, run down"
		fi
	fi
	local listed
	listed="$(provider_list "$run")" || die "vultr: listing the run's instances failed: the firewall group is not attached"
	while IFS=$'\t' read -r id _; do
		[[ -n "$id" ]] || continue
		cloud_api PATCH "$VULTR_API/instances/$id" "$(jq -nc --arg g "$group" '{firewall_group_id: $g}')" >/dev/null
	done <<<"$listed"
}

# provider_replace_firewall OLD_IP NEW_IP NEW_ID: install made the machine
# NEW_ID at NEW_IP in place of the one at OLD_IP. In the run's firewall
# group, NEW_IP takes OLD_IP's rule (deleted first: a group holds 50), and
# the group is attached to NEW_ID, as up does for the others.
provider_replace_firewall() {
	local old="$1" new="$2" id="$3" ports="$PORT_FROM:$PORT_TO" resp group found rule missing
	local billed="the machines are still billed: run down"
	resp="$(vultr_find_group "rotifer-loadtest-$RUN_ID")" ||
		die "vultr: listing the firewall groups failed, so $new cannot be let in ($billed)"
	[[ -n "$resp" ]] || die "vultr: no firewall group rotifer-loadtest-$RUN_ID, so $new cannot be let in ($billed)"
	group="$(jq -er '.firewall_group.id' <<<"$resp")" || die "vultr: no firewall group id ($billed)"
	if [[ "$old" != "$new" ]]; then
		found="$(vultr_find_rule "$group" "$old" "$ports")" ||
			die "vultr: listing the firewall group's rules failed, so $old's rule cannot be moved to $new ($billed)"
		if [[ -n "$found" ]]; then
			rule="$(jq -er '.firewall_rule.id' <<<"$found")" || die "vultr: no id on $old's firewall rule ($billed)"
			(cloud_api DELETE "$VULTR_API/firewalls/$group/rules/$rule" >/dev/null) ||
				die "vultr: deleting $old's firewall rule failed ($billed)"
		fi
		vultr_add_rule "$group" "$new/32 tcp $ports" || die "vultr: adding the firewall rule $new/32 tcp $ports failed ($billed)"
		# The group's list is the truth, as in provider_firewall (b3-1a).
		missing="$(vultr_missing "$group" "$new/32 tcp $ports")" ||
			die "vultr: listing the firewall group's rules failed, so the rule for $new cannot be checked ($billed)"
		if [[ -n "$missing" ]]; then
			log "vultr: the firewall group lacks the rule $new/32 tcp $ports just added; adding it again"
			vultr_add_rule "$group" "$new/32 tcp $ports" || die "vultr: adding the firewall rule $new/32 tcp $ports again failed ($billed)"
			missing="$(vultr_missing "$group" "$new/32 tcp $ports")" ||
				die "vultr: listing the firewall group's rules failed, so the rule for $new cannot be checked ($billed)"
			[[ -z "$missing" ]] || die "vultr: the firewall group still lacks the rule $new/32 tcp $ports after adding it again ($billed)"
		fi
	fi
	(cloud_api PATCH "$VULTR_API/instances/$id" "$(jq -nc --arg g "$group" '{firewall_group_id: $g}')" >/dev/null) ||
		die "vultr: attaching the firewall group to $new failed ($billed)"
	log "vultr: firewall group: $new has the rule $old had, and the group is attached to it"
}

# Runs inside $(...), where bash does not apply set -e: every step that can
# fail returns 1 itself, so a failed or unreadable page is never an empty list.
provider_list() {
	local all
	all="$(vultr_all /instances instances)" || return 1
	jq -r --arg tag "rotifer-loadtest-$1" --arg p "$1-" '
		select(any((.tags // [])[]; . == $tag)
			or (((.label // "") | startswith($p)) and ((.label // "")[($p | length):] | test("^[bw][0-9]+(-r[0-9]+)?$"))))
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

# provider_firewall_rules RUN_ID: the rules of the run's firewall group as
# the API lists them now, one "SUBNET/SIZE PROTOCOL PORT" a line. For the
# diagnostics of a start where nodes did not connect.
provider_firewall_rules() {
	local all ids id
	all="$(vultr_all /firewalls firewall_groups)" || return 1
	ids="$(jq -r --arg d "rotifer-loadtest-$1" 'select(.description == $d) | .id' <<<"$all")" || return 1
	[[ -n "$ids" ]] || {
		log "vultr: no firewall group rotifer-loadtest-$1"
		return 1
	}
	for id in $ids; do vultr_rule_keys "$id" || return 1; done
}

provider_cleanup() {
	local all ids id
	all="$(vultr_all /firewalls firewall_groups)" || return 1
	ids="$(jq -r --arg d "rotifer-loadtest-$1" 'select(.description == $d) | .id' <<<"$all")" || return 1
	for id in $ids; do (cloud_api DELETE "$VULTR_API/firewalls/$id" >/dev/null) || true; done
}
