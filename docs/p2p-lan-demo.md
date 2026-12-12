# P2P LAN demo — gossip a gene across three machines

This guide runs the Rotifer P2P node on **multiple real machines on the same
local network** and watches a gene announced on one machine appear on the
others. It is the first runnable milestone of the P2P stack: cross-machine
discovery (manual bootstrap) + announcement propagation.

You need at least two machines; three makes the gossip fan-out obvious. The
walkthrough assumes macOS, but the only OS-specific note is the firewall prompt.

> **This guide builds a network of your own machines.**
> Nodes ship with no default bootstrap peer, so `network start` on its own
> listens without joining anything. The official public nodes are online, but
> their addresses are published only on the
> [CLI `network` docs page](https://rotifer.dev/docs/cli/network/) on
> rotifer.dev, not in this repository, and nodes do not use them by default:
> pass one with `--bootstrap` to join them. Here, point nodes
> at each other explicitly with `--bootstrap`, as this guide does, or — on
> releases after 0.33.1 — let mDNS find them on one LAN (see Notes). Use
> `/ip4/` addresses — `/dns4/` needs a DNS-resolving transport that this build
> intentionally omits.
>
> P2P is also **off by default** (`enabled: false`): the CLI never joins a
> network unless you ask it to.
> From the next release, the first `network start` on an account also asks
> before it connects (see **Consent** under Notes).

There are two ways to run this:

- **Path A — published npm package (recommended).** What a normal
  `npm install -g` user gets; no Rust toolchain or source checkout.
- **Path B — from-source build.** Only if you're rebuilding the native addon.

## What you'll see

```
Mac A  ──announce──▶  GossipSub  ──▶  Mac B  ·  Mac C
 (seed)                                (network received shows the gene)
```

- **Mac A** binds all interfaces and acts as the bootstrap "seed".
- **Mac B** and **Mac C** dial A to join the swarm.
- Announcing a gene on A propagates it to B and C, where `network received`
  lists it.

## Prerequisites

- All machines on the **same Wi-Fi / LAN**.
- **Node.js >= 20** on each machine.

Path B additionally needs a **Rust** toolchain (`cargo`) and a clone of this
repository on each machine (same branch/commit).

## Path A — published npm package (v0.9.0+)

The path a normal user follows: install the CLI from npm — no Rust toolchain,
no source checkout. Do this on **each** machine.

### A1. Install the CLI (every machine)

```bash
npm install -g @rotifer/playground@latest   # v0.9.0 or newer
rotifer --version                            # should print 0.9.0+
```

If `rotifer` is "command not found" right after install, npm's global bin
directory isn't on your PATH — run `export PATH="$(npm prefix -g)/bin:$PATH"`
for that shell, then retry.

### A2. Start the seed (machine A)

Bind all interfaces so the others can reach it, then read its reachable address:

```bash
rotifer network start --host 0.0.0.0 --port 9878
rotifer network status
```

`status` lists every interface it bound. Copy the **LAN** line — the
`192.168.x.x` / `10.x.x.x` one, not `127.0.0.1`:

```
Listening: /ip4/127.0.0.1/tcp/9878
Listening: /ip4/192.168.0.103/tcp/9878   ← give this to the others
```

On the first `--host 0.0.0.0` start, macOS asks *"Do you want the application
'node' to accept incoming network connections?"* — click **Allow**.

### A3. Join from the others (machine B, C, …)

Paste A's LAN address into `--bootstrap` (a plain `/ip4/.../tcp/9878` — no
PeerId needed), then confirm the link:

```bash
rotifer network start --host 0.0.0.0 --port 9878 --bootstrap /ip4/192.168.0.103/tcp/9878
rotifer network peers     # lists A's PeerId within a second or two
```

On releases after 0.33.1, machines on the same subnet also find each other by
mDNS, so `--bootstrap` can be left out here; keep it if the network blocks
multicast (see Troubleshooting).

### A4. Announce on A, receive on B

`announce` needs a directory holding `genes/<name>/phenotype.json`, and the gene
must have a content-derived [gene ID](gene-id-v2.md) — the network carries that
ID, never the directory name. `rotifer init` scaffolds a gene that has one (the
example gene `hello-world`):

```bash
# on machine A
rotifer init demo-net && cd demo-net
rotifer network announce hello-world
```

```bash
# on machine B
rotifer network received
```

The received gene is tagged with A's PeerId as the source — and that PeerId
matches what A printed at start, which is the proof it crossed the network:

```
Received Gene Announcements
  hello-world@0.1.0: general · Wrapped · from 12D3KooW…
```

### A5. Search from B, then withdraw on A

`network search` and `network withdraw` need a release after 0.33.1.

```bash
# on machine B: by the v2 gene ID A printed, or by a keyword
rotifer network search v2:3f1c9a07e2b4…
rotifer network search hello
```

A v2 gene ID is looked up in the DHT and among announcements B heard on
gossip; a keyword matches only the announcements B heard, and also searches
Rotifer Cloud. The two lists are shown separately. Add `--json` for scripts.

`announce` also writes the gene to the DHT, and the daemon republishes it every
12 hours (plus up to an hour of jitter) from `~/.rotifer/p2p/announced.json`,
which survives a restart. Each republish reads the gene's files again: if
they cannot be read at that moment, even briefly, the gene counts as deleted.
It is dropped from the table and no longer announced; run
`rotifer network announce` again to bring it back. To stop:

```bash
# on machine A
rotifer network withdraw hello-world
```

A stops republishing and stops serving the gene. Other nodes are not told to
delete it: copies they stored expire within 24 h of arriving, and a node that
heard the announcement on gossip (B here) can still list it for up to 48 h.

A record's time window bounds one claim. It does not bound a stolen node key:
whoever holds the key can keep signing. Rotate the node key (delete
`~/.rotifer/identity.pem`, restart) if it leaks.

### A6. Get a certificate for your node (optional)

`rotifer network attest` needs a release after 0.35.0, and the certificate
service is not open yet: until it is, the command says so and the node keeps
running without one.

A certificate proves to other nodes that this node belongs to a registered
account. It is off until you turn it on, because it links the node to a
pseudonym for your account in public, and Rotifer Cloud can trace that pseudonym
back to you.

```bash
rotifer login
rotifer network attest enable   # asks first; scripts pass --accept-public-pseudonym
rotifer network attest status   # add --json for scripts
```

A certificate lasts 7 days. While the node is online the daemon renews it once
less than 48 hours remain; a failed renewal does not affect the node and shows
in `status`. One account can hold certificates for 3 nodes.

If your account is banned or a certificate is revoked, other nodes stop
accepting it within about 24 hours of the revocation being published. Without a
published revocation it stops working when it expires, at most 7 days after
issue. Turning certificates off with `rotifer network attest disable` stops
renewal but does not void the current one, and neither does replacing the node
key: a new key is a new node and needs `attest enable` again.

Stop any node with `rotifer network stop`.

## Path B — from-source build

You only need this if you're changing the Rust addon. The steps below (§1–§4)
build the addon locally so it shadows the published package.

## 1. Build on each machine

The P2P features live in a locally-compiled native addon. The platform package
published to npm is **not** what you want here — you want the fresh build from
this checkout. So after building, you stage the local addon and remove the
published one so it cannot shadow your build:

```bash
cd rotifer-playground
npm ci
npm run build          # TypeScript -> dist/
npm run build:napi     # Rust libp2p addon -> crates/rotifer-napi/index.node

# stage the freshly-built addon where the loader looks for it
cp crates/rotifer-napi/index.node "index.$(node -p process.platform)-$(node -p process.arch).node"

# remove the published platform package so it can't shadow the local build
rm -rf node_modules/@rotifer/playground-darwin-*
```

> **Why the last two lines?** The addon loader tries the published platform
> package (`@rotifer/playground-<platform>`) *before* the local
> `index.<platform>.node`. The published package lags this checkout, so without
> removing it you would run the old addon — without `--host` or `network
> received`. Deleting it lets the fresh local build win.

Sanity check (should print `not running`, **not** an "unknown command" error):

```bash
node dist/index.js network received
```

## 2. Start the seed (Mac A)

Bind all interfaces so other machines can reach this node:

```bash
node dist/index.js network start --host 0.0.0.0 --port 9878
node dist/index.js network status
```

`status` prints a reachable multiaddr — the one with the machine's LAN IP, e.g.:

```
Listening   /ip4/192.168.0.103/tcp/9878/p2p/12D3KooW…A
```

Copy that **full** multiaddr (the `192.168.x.x` one, not `127.0.0.1`). It is
what B and C bootstrap from.

## 3. Join from the others (Mac B and Mac C)

On each joiner, paste A's multiaddr into `--bootstrap`:

```bash
node dist/index.js network start --host 0.0.0.0 --port 9878 \
  --bootstrap /ip4/192.168.0.103/tcp/9878/p2p/12D3KooW…A
node dist/index.js network peers     # should list A within a second or two
```

## 4. Announce on A, receive on B and C

On **Mac A**, in a directory that contains `genes/<name>/phenotype.json`,
announce the gene:

```bash
node dist/index.js network announce <gene-name>
```

On **Mac B** and **Mac C**:

```bash
node dist/index.js network received
```

You should see the announcement, tagged with A's PeerId as the source:

```
Received Gene Announcements
  my-gene@1.2.3: my.domain · Native · v2:3f1c9a07e2b4… · from 12D3KooW…A
```

The `v2:…` gene ID is derived from the gene's content. The name and version are
labels the publisher claims; the publisher itself is the authenticated PeerId.

## Troubleshooting

- **`announce` says the gene has no v2 gene ID.** The message names the reason:
  a Native or Hybrid gene must be compiled first (`rotifer compile <name>`
  writes `gene.ir.wasm`); a Wrapped gene whose directory holds more than one
  candidate source file needs a `sources` list in `phenotype.json`. See
  [gene-id-v2.md §5](gene-id-v2.md#5-not-computable).
- **Every machine must speak the same wire format.** Releases up to 0.26.2 used a
  JSON placeholder on a different topic; nodes on those versions and nodes on
  wire format v1 do not see each other's announcements. Upgrade all machines.

- **`peers` stays empty / nothing received.** Confirm all machines are on the
  same LAN and that you used A's `192.168.x.x` multiaddr (not `127.0.0.1`). On
  first `--host 0.0.0.0` start, macOS may pop *"Do you want the application
  'node' to accept incoming network connections?"* — click **Allow** (or allow
  `node` in System Settings → Network → Firewall).
- **Nodes don't find each other without `--bootstrap` (mDNS).** mDNS only runs
  with a non-loopback `--host` (such as `0.0.0.0`) and only reaches the same
  subnet. Guest and corporate Wi-Fi often block multicast or isolate clients;
  macOS may also ask to let `node` find devices on the local network — allow
  it. When multicast can't get through, pass `--bootstrap` as above.
- **`network start` says "unavailable".** The native addon isn't loading. On
  Path A, reinstall `@rotifer/playground` (your platform may lack a prebuilt
  addon). On Path B, re-run the §1 build steps, including the `cp` and `rm -rf`
  lines.
- **`rotifer: command not found` after `npm install -g` (Path A).** npm's global
  bin isn't on your PATH — run `export PATH="$(npm prefix -g)/bin:$PATH"` for
  that shell, then retry.
- **Stop a node.** `rotifer network stop` (Path A) or
  `node dist/index.js network stop` (Path B).

## Single-machine variant

You can rehearse the whole flow on one machine with two daemons by giving each
its own `HOME` (so their daemon state files don't collide) and different ports:

```bash
HOME=/tmp/node-a node dist/index.js network start --port 9901
# read /tmp/node-a/.rotifer/daemon.json for A's PeerId, build its bootstrap addr
HOME=/tmp/node-b node dist/index.js network start --port 9902 \
  --bootstrap /ip4/127.0.0.1/tcp/9901/p2p/<A-PeerId>
HOME=/tmp/node-a node dist/index.js network announce <gene-name>   # from a dir with genes/<name>/
HOME=/tmp/node-b node dist/index.js network received
```

These daemons listen on loopback, where mDNS stays off. Start both with
`--host 0.0.0.0` instead and they find each other by mDNS — no `--bootstrap`.

## Notes

- **Path A vs Path B.** Since **v0.9.0** the published platform packages bundle
  the P2P addon, so `npm install -g` users get `--host` / `network received` out
  of the box (Path A). Path B (from-source) is only for developing the addon
  itself, where a fresh local build must shadow the published package.
- **mDNS LAN discovery** (releases after 0.33.1, P2P RFC §5.1): a node started
  with a non-loopback `--host` announces itself on the local network and
  connects to the Rotifer nodes it hears, with no `--bootstrap`. It never runs
  on the default `127.0.0.1`, where it could not be reached anyway. mDNS is
  unauthenticated, so on untrusted networks (public Wi-Fi) start with
  `--no-mdns`; connections are still Noise-authenticated and announcements
  still validated. Other libp2p programs on the LAN (IPFS, for example) answer
  mDNS too; they are disconnected as soon as they identify as non-Rotifer.
- **Relays** (from the next release): `network start --relay <multiaddr/p2p/PeerId>`
  holds a reservation on a relay node, so peers that cannot dial this node
  directly reach it through the relay; `--relay-server --announce <public
  multiaddr>` makes a node with a public address serve as one, and
  `--max-inbound` / `--max-pending` set its connection limits. The official
  public nodes also serve as relays; their addresses are published only on the
  [CLI `network` docs page](https://rotifer.dev/docs/cli/network/) on
  rotifer.dev, not in this repository. You can also run a relay of your own.
- **`network status` reads only** (from the next release): it no longer writes `~/.rotifer/network.json`.
  With the global `--json` it prints the node's counters (relay, NAT, limits,
  denials) for scripts, without peer addresses, PeerIds or scores;
  `--state-file <path>` points it at another user's daemon, such as a service's.
  On a machine that never started a node it says so.
- **Consent** (from the next release): the first `network start` on an account
  prints what the node connects to and what peers can see, then asks
  `Allow P2P networking for this account? [y/N]`; Enter alone means no, and a
  no saves nothing, not even a node key. The answer is kept in
  `~/.rotifer/p2p/consent.json`. Scripts, CI and other runs without a terminal,
  and `--json`, are never asked: they exit 1 without connecting until you pass
  `--accept-p2p` once, or run `rotifer network consent --accept`. Read the text
  first with `rotifer network consent --show`; `--status` says whether consent
  is recorded. `rotifer network consent --revoke` withdraws it and stops a
  running node; the node key (`~/.rotifer/identity.pem`) and remembered peers stay.
- `network start --foreground` runs the node in that process, for a service
  manager such as systemd; it exits non-zero if the node stops working.
