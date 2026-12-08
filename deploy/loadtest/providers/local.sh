# shellcheck shell=bash
# Provider "local": every "machine" is a directory under the run directory on
# this computer, every address 127.0.0.1. For the dry run and the script
# tests. No cloud, no token, nothing billed.
#
# The provider interface (every provider file defines these):
#   provider_check                       fail, saying what is missing, before anything starts
#   provider_create NAME REGION TYPE     create one machine; print "ID<TAB>IPV4"
#   provider_firewall RUN_ID PORT_FROM PORT_TO OPERATOR_IP IP...
#                                        allow P2P ports only between IP..., SSH only from OPERATOR_IP
#   provider_list RUN_ID                 print "ID<TAB>NAME" of every billed machine of the run
#   provider_delete ID                   delete one machine (stops its billing)
#   provider_cleanup RUN_ID              after the machines: delete the run's firewall
#   provider_wait_ready IPV4 NAME        return once provider_exec works, or fail saying why
#   provider_exec IPV4 NAME SCRIPT       run SCRIPT (bash) on the machine
#   provider_fetch IPV4 NAME REMOTE_DIR LOCAL_DIR
#                                        copy REMOTE_DIR from the machine into LOCAL_DIR
# Optional (vultr.sh): with it, install replaces a machine whose SSH never answers:
#   provider_replace_firewall OLD_IP NEW_IP NEW_ID
#                                        give NEW_IP the firewall rule OLD_IP had; attach the group to NEW_ID

PROVIDER_BILLED=0

provider_check() { :; }

provider_wait_ready() { :; }

local_machine_dir() { printf '%s/machines/%s\n' "$RUN_DIR" "$1"; }

provider_create() {
	local dir
	dir="$(local_machine_dir "$1")"
	[[ ! -e "$dir" ]] || die "machine $1 exists already ($dir)"
	mkdir -p "$dir"
	printf '%s\t127.0.0.1\n' "local-$1"
}

provider_firewall() {
	log "local provider: no firewall; every node listens on 127.0.0.1 only"
}

provider_list() {
	local d
	[[ -d "$RUN_DIR/machines" ]] || return 0
	for d in "$RUN_DIR/machines"/*/; do
		[[ -d "$d" ]] || continue
		d="${d%/}"
		printf 'local-%s\t%s\n' "${d##*/}" "${d##*/}"
	done
}

provider_cleanup() { :; }

provider_delete() {
	local name="${1#local-}"
	rm -rf "$(local_machine_dir "$name")"
}

# The machine's home is its directory: node-host.sh keeps its nodes and
# results under it, as it would under /root on a cloud machine.
provider_exec() {
	local dir
	dir="$(local_machine_dir "$2")"
	[[ -d "$dir" ]] || die "machine $2 does not exist"
	(cd "$dir" && MACHINE_HOME="$dir" bash -c "$3")
}

provider_fetch() {
	local dir
	dir="$(local_machine_dir "$2")"
	mkdir -p "$4"
	if [[ -d "$dir/$3" ]]; then cp -R "$dir/$3/." "$4/"; fi
}
