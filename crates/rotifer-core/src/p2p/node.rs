//! libp2p-backed P2P node: identity keypair + Swarm lifecycle.
//!
//! Responsibilities:
//!   - generate or load a persistent Ed25519 identity keypair
//!     (`~/.rotifer/identity.pem`, file mode 0600), from which the node's
//!     stable `PeerId` is derived;
//!   - construct a `libp2p` Swarm (tokio transport + Noise + Yamux) and drive
//!     it from a background task on a dedicated runtime;
//!   - listen on the configured port (0 = OS-allocated) and shut down cleanly,
//!     releasing the port.
//!
//! The Swarm runs asynchronously, but `Node` exposes a synchronous API: each
//! call hands work to the event loop over a channel and, where it needs a
//! result (e.g. the first listen address), blocks on the node's runtime.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use libp2p::futures::StreamExt;
use libp2p::allow_block_list;
use libp2p::autonat;
use libp2p::connection_limits;
use libp2p::dcutr;
use libp2p::gossipsub;
use libp2p::identify;
use libp2p::memory_connection_limits;
use libp2p::identity::Keypair;
use libp2p::kad;
use libp2p::mdns;
use libp2p::multiaddr::Protocol;
use libp2p::relay;
use libp2p::swarm::behaviour::toggle::Toggle;
use libp2p::swarm::dial_opts::{DialOpts, PeerCondition};
use libp2p::swarm::{ConnectionDenied, DialError, ListenError, NetworkBehaviour, SwarmEvent};
use libp2p::{Multiaddr, PeerId as Libp2pPeerId, StreamProtocol, Swarm};
use tokio::sync::{mpsc, oneshot};

use super::discover::{self, Discovery, HitSource, SearchHit, SearchOutcome, SearchQuery};
use super::gene_record;
use super::gene_store::{self, Admission, GeneStore, Holder, ProviderAdmission, WriteLimiter};
use super::memory::{self, GossipTraffic, P2pMemory};
use super::heartbeat::{self, HEARTBEATS_TOPIC, WireNodeHeartbeat};
use super::outbound::{
    self, ColocationStats, Colocation, DialPurpose, DialedBook, DialedEntry, Keeper, Outbound, Rng,
};
#[cfg(test)]
use super::outbound::FirstConnection;
use super::peerstore;
use super::por::{self, Decision, FetchJob, Fetched, HeartbeatDesk, HeartbeatStats, KeyStore, PeerAttestation};
use super::relay_server::{self, RelayServerLimits, RelayServerStats, SharedRelayStats};
use super::{NetworkConfig, NetworkError, PeerId};

/// PEM armor label for the persisted node identity.
const IDENTITY_PEM_LABEL: &str = "ROTIFER IDENTITY";

/// How long `start` waits for the first listen address before giving up.
/// Generous on purpose: the listen event normally fires in well under a second,
/// but a loaded CI runner (the whole test suite in parallel) can starve the
/// Swarm's runtime worker for several seconds — a tight bound flaked there.
const LISTEN_READY_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a DHT put/get blocks for its query to resolve.
const QUERY_TIMEOUT: Duration = Duration::from_secs(10);

/// How often the event loop checks search and announce deadlines.
const SEARCH_TICK: Duration = Duration::from_millis(50);
/// How often the event loop records that it is still running.
const EVENT_LOOP_TICK: Duration = Duration::from_secs(1);

/// Now, in Unix milliseconds (0 if the clock is before 1970).
fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// How often remembered peers are flushed to disk while running. A clean stop
/// also persists them; this only bounds the loss when a daemon is killed.
const PEER_FLUSH_INTERVAL: Duration = Duration::from_secs(60);

/// Shortest gap between two heartbeats from this node. Besides the timer, a
/// node also sends one when a peer joins the heartbeats topic, so that it is
/// known without waiting a full interval, and restarts the timer; keeping any
/// two heartbeats this far apart stays under the receivers' 2-per-minute rate
/// (P2P RFC §8.6) with room for network jitter.
const MIN_HEARTBEAT_GAP: Duration = Duration::from_secs(35);

/// Commands sent from the synchronous `Node` API to the Swarm event loop.
enum Command {
    Shutdown,
    Subscribe(String),
    Publish {
        topic: String,
        data: Vec<u8>,
    },
    PutRecord {
        key: Vec<u8>,
        value: Vec<u8>,
        resp: oneshot::Sender<Result<(), NetworkError>>,
    },
    GetRecord {
        key: Vec<u8>,
        resp: oneshot::Sender<Option<Vec<u8>>>,
    },
    DhtPeers(oneshot::Sender<Vec<String>>),
    ConnectedPeers(oneshot::Sender<Vec<String>>),
    StartProviding {
        key: Vec<u8>,
        resp: oneshot::Sender<Result<(), NetworkError>>,
    },
    FindProviders {
        key: Vec<u8>,
        resp: oneshot::Sender<Vec<Libp2pPeerId>>,
    },
    /// Search the network (A2 design §6); answered by `deadline`.
    Search {
        query: SearchQuery,
        now_ms: u64,
        deadline: std::time::Instant,
        resp: oneshot::Sender<SearchOutcome>,
    },
    /// The peers closest to `key` found by `deadline`.
    ClosestPeers {
        key: Vec<u8>,
        deadline: std::time::Instant,
        resp: oneshot::Sender<Vec<Libp2pPeerId>>,
    },
    /// Store this node's own record, then send it to `peers`. Answers how
    /// many it was sent to and how many acknowledged it by `deadline`.
    PutRecordTo {
        key: Vec<u8>,
        value: Vec<u8>,
        peers: Vec<Libp2pPeerId>,
        deadline: std::time::Instant,
        resp: oneshot::Sender<Result<(usize, usize), NetworkError>>,
    },
    /// Look `key` up until `deadline`; answers how many other nodes
    /// returned a valid record.
    ReadBack {
        key: Vec<u8>,
        now_ms: u64,
        deadline: std::time::Instant,
        resp: oneshot::Sender<usize>,
    },
    /// Peers subscribed to the announcements topic.
    AnnouncementReach(oneshot::Sender<usize>),
    /// Stop providing `provider` and drop this node's own copy of `record`
    /// (A2 design §7.3); copies on other nodes are left to expire.
    Withdraw {
        record: Vec<u8>,
        provider: Vec<u8>,
        resp: oneshot::Sender<()>,
    },
    /// Kad queries of finished searches that are still alive.
    #[cfg(test)]
    LiveSearchQueries(oneshot::Sender<usize>),
    /// Searches executed (shared ones count once).
    #[cfg(test)]
    SearchRuns(oneshot::Sender<u64>),
    /// Established connections: (inbound, outbound).
    ConnectionCounts(oneshot::Sender<(u32, u32)>),
    /// What the routing table, message caches and DHT store hold (T-252 ①).
    Memory(oneshot::Sender<P2pMemory>),
    /// Peers in this node's GossipSub mesh for `topic`.
    #[cfg(test)]
    MeshPeers { topic: String, resp: oneshot::Sender<Vec<String>> },
    /// Put a peer and address in the routing table.
    #[cfg(test)]
    AddDhtAddress { peer: Libp2pPeerId, addr: Multiaddr },
    /// Skip the node's monotonic clock forward, then recompute scores.
    #[cfg(test)]
    SkipClock { by: Duration, resp: oneshot::Sender<()> },
    /// The connection policy's view of this node's peers.
    #[cfg(test)]
    OutboundReport(oneshot::Sender<OutboundReport>),
    /// Hold or release top-up and the bootstrap keeper.
    #[cfg(test)]
    SetOutboundPaused { topup: bool, keeper: bool, resp: oneshot::Sender<()> },
    #[cfg(test)]
    SetWalkPaused { paused: bool, resp: oneshot::Sender<()> },
    /// Messages withheld so far.
    #[cfg(test)]
    Withheld(oneshot::Sender<u64>),
    /// Put these peers first among top-up's candidates (the K2 control).
    #[cfg(test)]
    PreferCandidates(Vec<(Libp2pPeerId, Vec<Multiaddr>)>),
    /// Close every connection to a peer.
    #[cfg(test)]
    Disconnect(Libp2pPeerId),
    /// Close one connection to a peer, if it has one.
    #[cfg(test)]
    CloseOneConnection { peer: Libp2pPeerId, resp: oneshot::Sender<bool> },
    /// Dial `addr` even if already connected to that peer.
    #[cfg(test)]
    DialAlways(Multiaddr),
    /// Leave a GossipSub topic.
    #[cfg(test)]
    Unsubscribe(String),
    /// What this node's own store holds under `key`: the record value and
    /// the providers.
    #[cfg(test)]
    LocalDht {
        key: Vec<u8>,
        resp: oneshot::Sender<(Option<Vec<u8>>, Vec<Libp2pPeerId>)>,
    },
}

/// libp2p Identify protocol version advertised by Rotifer nodes. Peers compare
/// this to spot protocol-incompatible nodes; autonat/dcutr (Milestone B) build
/// on the observed-address info Identify provides. ADR-304.
const IDENTIFY_PROTOCOL_VERSION: &str = "/rotifer/p2p/1";

/// Composite network behaviour driven by the node's Swarm. Kademlia provides
/// peer discovery + a distributed record store; GossipSub provides
/// publish/subscribe message broadcast; Identify exchanges peer metadata
/// (protocols, listen + observed addrs) on connect.
/// Connection limits (ADR-304 D2), down from 256 in / 256 out / 512 total to
/// P2P RFC §4.1.4. They keep a node from being connected into OOM and pair with
/// the message-layer rate limit (§8.6). The inbound, outbound and pending caps
/// are `NetworkConfig` fields and these are their defaults (50 / 50 / 20); the
/// total is inbound + outbound (100 by default); the per-peer cap is fixed.
const MAX_ESTABLISHED_PER_PEER: u32 = 4;
pub(super) const MAX_ESTABLISHED_INCOMING: u32 = 50;
pub(super) const MAX_ESTABLISHED_OUTGOING: u32 = 50;
const MAX_ESTABLISHED: u32 = MAX_ESTABLISHED_INCOMING + MAX_ESTABLISHED_OUTGOING;
pub(super) const MAX_PENDING: u32 = 20;
// One peer can never hold the whole default budget.
const _: () = assert!(MAX_ESTABLISHED_PER_PEER < MAX_ESTABLISHED);
/// Deny new connections once process memory exceeds this fraction of system RAM.
const MAX_MEMORY_PERCENTAGE: f64 = 0.9;

/// mDNS query interval and record TTL (P2P RFC §5.1.1). libp2p's defaults are
/// 5 min / 6 min; the RFC's shorter values let a LAN peer that joins late be
/// found within one interval and a departed one be forgotten within two.
const MDNS_QUERY_INTERVAL: Duration = Duration::from_secs(30);
const MDNS_TTL: Duration = Duration::from_secs(120);

/// Upper bound on peers tracked as mDNS-discovered. mDNS is unauthenticated
/// (RFC §5.1.2): anyone on the LAN can answer with as many PeerIds as it likes,
/// so the bookkeeping is capped. Dials are separately capped by the
/// pending-outgoing connection limit.
const MAX_MDNS_PEERS: usize = 256;

/// Upper bound on buffered inbound GossipSub messages. Each sender is
/// rate-limited, but many identities together are not (Sybil), so the buffer
/// itself must be bounded or it grows without limit; the oldest drop first.
const MAX_RECEIVED_MESSAGES: usize = 1024;

/// How long GossipSub remembers a message id to drop re-deliveries. It must
/// span the whole anti-replay window (±`MAX_TIMESTAMP_SKEW_SECS`): the
/// timestamp check rejects replays after the window, this cache rejects them
/// inside it. libp2p's 60s default left a 1–5 minute replay gap.
const GOSSIP_DUPLICATE_CACHE: Duration =
    Duration::from_secs(2 * super::messages::MAX_TIMESTAMP_SKEW_SECS);

/// Mesh peers this node must have dialled itself (A6, ADR-304 D2 revision):
/// up from libp2p's 2. With `mesh_n` 6 (`mesh_n_low` 5, `mesh_n_high` 12) this
/// keeps at least 3 of a mesh's peers self-dialled, not half. GossipSub counts
/// a peer as self-dialled when its first connection was dialled by this node,
/// whatever dialled it.
const MESH_OUTBOUND_MIN: usize = 3;

/// The production GossipSub config (the swarm builds it through
/// [`gossipsub_config_with`] with the default policy).
#[cfg(test)]
fn gossipsub_config() -> gossipsub::Config {
    gossipsub_config_with(MESH_OUTBOUND_MIN, None, None)
}

/// [`gossipsub_config`] with the mesh's self-dialled minimum and, for tests,
/// the unsubscribe and prune backoffs overridden.
fn gossipsub_config_with(
    mesh_outbound_min: usize,
    unsubscribe_backoff: Option<Duration>,
    prune_backoff: Option<Duration>,
) -> gossipsub::Config {
    let mut builder = gossipsub::ConfigBuilder::default();
    builder
        .duplicate_cache_time(GOSSIP_DUPLICATE_CACHE)
        .mesh_outbound_min(mesh_outbound_min)
        // Application validation before forwarding: every message is held
        // until the event loop reports Accept / Reject / Ignore, so an
        // invalid announcement is never relayed to other peers.
        .validate_messages();
    if let Some(backoff) = unsubscribe_backoff {
        builder.unsubscribe_backoff(backoff);
    }
    if let Some(backoff) = prune_backoff {
        builder.prune_backoff(backoff);
    }
    builder.build().expect("gossipsub config is valid")
}

/// Peer scoring (ADR-300 contract v2, CEO 〔T-140〕 E7): no topic scores
/// (P1–P4 off, so A4's Ignore / Reject semantics are unchanged), the
/// application score at weight [`por::APP_SPECIFIC_WEIGHT`], everything else
/// and the thresholds (gossip −10, publish −50, graylist −80) at libp2p's
/// defaults. One certain forgery (−100) is below the graylist threshold.
///
/// The application score (P5) carries the PoR score **plus** the same-IP
/// penalty (P6), since K10 (T-158; ADR-304 revision, C6): GossipSub's own P6
/// is off here, and the node counts peers per IP itself and adds
/// −5 × (peers on the IP − 10)² to P5 ([`Colocation::penalties`],
/// [`p5_and_block`]). Same curve, same exact-IP count; only the counting
/// moved, because GossipSub drops a peer's IP when any one of its
/// connections closes. Only the PoR part decides blocking.
fn peer_score_params() -> (gossipsub::PeerScoreParams, gossipsub::PeerScoreThresholds) {
    let params = gossipsub::PeerScoreParams {
        app_specific_weight: por::APP_SPECIFIC_WEIGHT,
        // P6 is applied through P5 instead (above), so GossipSub's own is
        // off: both on would count it twice.
        ip_colocation_factor_weight: 0.0,
        ..Default::default()
    };
    (params, gossipsub::PeerScoreThresholds::default())
}

/// Wall-clock Unix milliseconds (announcement freshness is wall-clock based).
pub(crate) fn wall_clock_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Append `msg`, evicting the oldest entries beyond `cap`.
fn push_bounded(buf: &mut Vec<ReceivedMessage>, msg: ReceivedMessage, cap: usize) {
    buf.push(msg);
    if buf.len() > cap {
        let excess = buf.len() - cap;
        buf.drain(..excess);
    }
}

/// Addresses this node feeds Kademlia per peer, and the longest it feeds.
/// Kademlia hands every closer peer's addresses out in its answers and keeps
/// no limit of its own, so these bound the answers (see [`KAD_MAX_PACKET`]).
const KAD_ADDRS_PER_PEER: usize = 8;
const KAD_ADDR_MAX_BYTES: usize = 128;

/// Largest Kademlia message, sent or received (ADR-340 修订一, review C7).
/// The largest is a GET_VALUE answer: one 8192-byte record with its key and
/// framing, plus k = 20 closer peers, each a 38-byte PeerId and up to
/// [`KAD_ADDRS_PER_PEER`] addresses of up to [`KAD_ADDR_MAX_BYTES`]:
///
/// ```text
/// 8192 + 256 + 20 × (2 + 38 + 8 × (2 + 128) + 16) = 8448 + 20 × 1096 = 30 368 bytes
/// ```
///
/// libp2p's default, 16 KiB, would fail such an answer outright. This is
/// twice the sum, for the addresses Kademlia records by itself from
/// connections. Every node must use the same value: a smaller limit on the
/// asking side refuses the answer.
const KAD_MAX_PACKET: usize = 64 * 1024;
const _: () = assert!(
    gene_record::MAX_RECORD_BYTES + 256 + 20 * (2 + 38 + KAD_ADDRS_PER_PEER * (2 + KAD_ADDR_MAX_BYTES) + 16)
        <= KAD_MAX_PACKET / 2
);

/// Kademlia as GeneRecord v1 needs it (ADR-340 修订一 §2.2; A2 design §3).
/// Whatever a peer sends is handed up for [`GeneStore`] to admit instead of
/// being stored as is (`FilterBoth`). Replication, republication and caching are off, so a PUT reaching this
/// node comes from the node that chose to send it: the premise that lets a
/// bad record be charged to its sender. The A2 announce loop republishes
/// instead, re-signing each time.
fn kad_config() -> kad::Config {
    let ttl = Some(Duration::from_millis(gene_record::STORE_TTL_MS));
    let mut config = kad::Config::new(StreamProtocol::new(gene_record::KAD_PROTOCOL));
    config
        .set_record_filtering(kad::StoreInserts::FilterBoth)
        .set_caching(kad::Caching::Disabled)
        .set_replication_interval(None)
        .set_publication_interval(None)
        .set_provider_publication_interval(None)
        .set_record_ttl(ttl)
        .set_provider_record_ttl(ttl)
        .set_max_packet_size(KAD_MAX_PACKET);
    config
}

/// Feed `addr` into Kademlia's routing table for `peer`, within the
/// per-peer bounds above.
fn feed_kad(kademlia: &mut kad::Behaviour<GeneStore>, peer: &Libp2pPeerId, addr: Multiaddr) {
    if addr.as_ref().len() > KAD_ADDR_MAX_BYTES {
        return;
    }
    let known = kademlia.kbucket(*peer).and_then(|bucket| {
        bucket.iter().find(|e| e.node.key.preimage() == peer).map(|e| (e.node.value.len(), e.node.value.iter().any(|a| a == &addr)))
    });
    if let Some((count, present)) = known
        && (present || count >= KAD_ADDRS_PER_PEER)
    {
        return;
    }
    kademlia.add_address(peer, addr);
}

/// Refuses this node's own dials to `peers`; connections they open are
/// accepted as usual. Built only by tests (design v5 §5.9.2, ①-向:
/// attackers that never dial the victim and only wait to be dialled).
struct DenyDial {
    peers: HashSet<Libp2pPeerId>,
}

/// Why [`DenyDial`] refused a dial.
#[derive(Debug)]
struct DialDenied(Libp2pPeerId);

impl std::fmt::Display for DialDenied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "test switch: this node does not dial {}", self.0)
    }
}

impl std::error::Error for DialDenied {}

impl NetworkBehaviour for DenyDial {
    type ConnectionHandler = libp2p::swarm::dummy::ConnectionHandler;
    type ToSwarm = std::convert::Infallible;

    fn handle_established_inbound_connection(
        &mut self,
        _connection_id: libp2p::swarm::ConnectionId,
        _peer: Libp2pPeerId,
        _local_addr: &Multiaddr,
        _remote_addr: &Multiaddr,
    ) -> Result<libp2p::swarm::THandler<Self>, ConnectionDenied> {
        Ok(libp2p::swarm::dummy::ConnectionHandler)
    }

    fn handle_pending_outbound_connection(
        &mut self,
        _connection_id: libp2p::swarm::ConnectionId,
        maybe_peer: Option<Libp2pPeerId>,
        _addresses: &[Multiaddr],
        _effective_role: libp2p::core::Endpoint,
    ) -> Result<Vec<Multiaddr>, ConnectionDenied> {
        match maybe_peer {
            Some(peer) if self.peers.contains(&peer) => Err(ConnectionDenied::new(DialDenied(peer))),
            _ => Ok(vec![]),
        }
    }

    // A dial with no PeerId that turns out to reach a listed peer: closed
    // before any behaviour sees it (the other side still saw it arrive).
    fn handle_established_outbound_connection(
        &mut self,
        _connection_id: libp2p::swarm::ConnectionId,
        peer: Libp2pPeerId,
        _addr: &Multiaddr,
        _role_override: libp2p::core::Endpoint,
        _port_use: libp2p::core::transport::PortUse,
    ) -> Result<libp2p::swarm::THandler<Self>, ConnectionDenied> {
        if self.peers.contains(&peer) {
            return Err(ConnectionDenied::new(DialDenied(peer)));
        }
        Ok(libp2p::swarm::dummy::ConnectionHandler)
    }

    fn on_swarm_event(&mut self, _event: libp2p::swarm::FromSwarm) {}

    fn on_connection_handler_event(
        &mut self,
        _peer: Libp2pPeerId,
        _connection_id: libp2p::swarm::ConnectionId,
        event: libp2p::swarm::THandlerOutEvent<Self>,
    ) {
        match event {}
    }

    fn poll(
        &mut self,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<libp2p::swarm::ToSwarm<Self::ToSwarm, libp2p::swarm::THandlerInEvent<Self>>> {
        std::task::Poll::Pending
    }
}

// rustc 1.100 lints the dead arm the derive generates for fields whose
// `ToSwarm` is uninhabited (`connection_limits`, `allow_block_list`, ...:
// `Infallible`). The arm can never run. An `allow` on
// the struct does not reach the generated impl, so the struct sits in a
// module of its own and the `allow` covers only it and its derive.
// Upstream: https://github.com/libp2p/rust-libp2p/issues/6600 (fix proposed
// in #6602). Once #6602 is merged and released, update libp2p-swarm-derive and
// delete this module.
#[allow(unreachable_code)]
mod behaviour {
    use super::*;

    #[derive(NetworkBehaviour)]
    pub(super) struct NodeBehaviour {
        // The limits come first. libp2p offers a new connection to each behaviour
        // in field order, and some (request-response, under AutoNAT) record it as
        // soon as they are asked; a limit listed after them would refuse it too
        // late and leave a stale entry that panics when the peer's other
        // connection closes.
        /// Caps total / per-peer / pending connections so a node can't be connected
        /// into resource exhaustion — the scale-up guardrail (ADR-304 D2).
        pub(super) connection_limits: connection_limits::Behaviour,
        /// Denies new connections under memory pressure (process RSS vs system RAM).
        pub(super) memory_connection_limits: memory_connection_limits::Behaviour,
        /// Peers whose score is at or below the graylist threshold, whatever the
        /// cause: refused and disconnected until the score rises again (A2 §8.2).
        pub(super) blocked: allow_block_list::Behaviour<allow_block_list::BlockedPeers>,
        /// Test switch (design v5 §5.9.2, ①-向): refuse this node's own dials
        /// to the listed peers. Empty, and so never built, outside tests.
        pub(super) deny_dial: Toggle<DenyDial>,
        /// Circuit Relay v2 server (ADR-304 D3; T-231 B2 design §2.2): off
        /// unless `NetworkConfig::relay_server` turns it on. After the limits,
        /// so a refused connection never reaches it.
        pub(super) relay_server: Toggle<relay::Behaviour>,
        pub(super) kademlia: kad::Behaviour<GeneStore>,
        pub(super) gossipsub: gossipsub::Behaviour,
        pub(super) identify: identify::Behaviour,
        /// NAT traversal (ADR-304 D1): AutoNAT asks peers to dial it back to learn
        /// whether it is reachable (and answers their probes); the relay client
        /// holds reservations on configured relays so peers can reach it through
        /// them; DCUtR then tries to replace a relayed connection with a direct one.
        pub(super) autonat: autonat::Behaviour,
        pub(super) relay_client: relay::client::Behaviour,
        pub(super) dcutr: dcutr::Behaviour,
        /// LAN discovery (P2P RFC §5.1). Disabled unless the node listens on a
        /// non-loopback interface — see [`mdns_should_run`].
        pub(super) mdns: Toggle<mdns::tokio::Behaviour>,
    }
}
use behaviour::{NodeBehaviour, NodeBehaviourEvent};

/// Whether mDNS should run for a node listening on `host`.
///
/// libp2p-mdns rewrites every advertised address to the source IP of the
/// mDNS packet that carried it, so a node bound to loopback would be announced
/// at its LAN address, where nothing listens. Running mDNS there would only
/// broadcast the node's PeerId to the LAN (RFC §8.7) without making it
/// reachable — so a loopback-only node (the default) never runs it.
fn mdns_should_run(enabled: bool, host: &str) -> bool {
    enabled
        && host
            .parse::<std::net::IpAddr>()
            .map(|ip| !ip.is_loopback())
            .unwrap_or(false)
}

/// mDNS settings (P2P RFC §5.1.1). The service name is libp2p's fixed
/// `_p2p._udp.local`, not the RFC's `_rotifer._udp.local`: libp2p-mdns does not
/// make it configurable. Non-Rotifer libp2p nodes on the LAN therefore answer
/// too; they are dropped after Identify (see the `Identify` arm of the event
/// loop), so they never enter the routing table or the peer store.
fn mdns_config() -> mdns::Config {
    mdns::Config {
        ttl: MDNS_TTL,
        query_interval: MDNS_QUERY_INTERVAL,
        enable_ipv6: false,
    }
}

/// Peers the node has discovered (present in the Kademlia routing table),
/// shared between the synchronous API and the event loop.
type DiscoveredPeers = Arc<Mutex<HashSet<String>>>;

/// Peers currently announced over mDNS, each with its unexpired addresses.
type MdnsPeers = Arc<Mutex<HashMap<String, HashSet<String>>>>;

/// A GossipSub message received by the node, carrying its authenticated
/// publisher. With `MessageAuthenticity::Signed`, `source` is bound to the
/// signer's key and cannot be forged (the §8.3 node-identity-forgery defence).
#[derive(Debug, Clone)]
pub struct ReceivedMessage {
    pub topic: String,
    pub data: Vec<u8>,
    pub source: Option<String>,
    /// Wall-clock arrival time (Unix ms), the time validation ran against.
    pub received_at_ms: u64,
    /// The peer that forwarded it, and whether it was in our mesh for the
    /// topic then (design v5 §5.9.4, ①-稳: mesh push or IHAVE/IWANT).
    #[cfg(test)]
    pub via: String,
    #[cfg(test)]
    pub via_mesh: bool,
}

/// GossipSub messages received by the node, shared between the synchronous API
/// and the event loop.
type ReceivedMessages = Arc<Mutex<Vec<ReceivedMessage>>>;

/// An announce's record write in flight: who waits for (sent, acknowledged),
/// and how many nodes it was sent to.
type PendingPutTo = (oneshot::Sender<Result<(usize, usize), NetworkError>>, usize);

/// An announce's read-back in flight: who waits for the count, the record
/// key, the time freshness is judged at, and the nodes that returned it.
type PendingReadBack = (oneshot::Sender<usize>, Vec<u8>, u64, HashSet<Libp2pPeerId>);

/// Connections this node refused under its own limits (ADR-304 D2, P2P RFC
/// §4.1.4), by cause. Transport failures are not refusals and are not counted.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConnectionDenials {
    /// Inbound connections over a cap (inbound, pending or per peer).
    pub inbound_limit: u64,
    /// Of `inbound_limit`, those refused because `max_pending_connections`
    /// handshakes were already under way (design T-231 §4.2): a rise means
    /// half-open connections are crowding new peers out. Told apart by the
    /// text of libp2p's refusal, whose kind is private; a test pins the text.
    pub pending_inbound_limit: u64,
    /// Outbound dials over a cap (outbound, pending or per peer).
    pub outbound_limit: u64,
    /// Connections in either direction refused under memory pressure.
    pub memory: u64,
    /// Connections in either direction refused because the peer is blocked
    /// (its score is at or below the graylist threshold, A2 §8.2).
    pub blocked: u64,
}

impl ConnectionDenials {
    /// All refusals, whatever the cause.
    pub fn total(&self) -> u64 {
        self.inbound_limit + self.outbound_limit + self.memory + self.blocked
    }
}

/// Whether peers can dial this node directly, as AutoNAT last judged it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Reachability {
    /// Not probed yet, or no peer could probe it.
    #[default]
    Unknown,
    /// Peers dialled it back on one of its addresses.
    Public,
    /// Peers could not dial it back: it is behind NAT or a firewall.
    Private,
}

/// NAT traversal state (ADR-304 D1): AutoNAT's verdict, relay reservations,
/// and how relayed connections and hole punches went.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NatTraversal {
    pub reachability: Reachability,
    /// Relays (PeerIds) currently holding a reservation for this node.
    pub relay_reservations: Vec<String>,
    /// Connections that reached this node through a relay circuit.
    pub relayed_inbound: u64,
    /// Relayed connections replaced by a direct one through hole punching (DCUtR).
    pub hole_punch_succeeded: u64,
    /// Hole-punch attempts that failed; the relayed connection stays in use.
    pub hole_punch_failed: u64,
}

/// What became of the DHT writes peers sent this node (A2).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DhtStats {
    /// Value records stored, or replacing an older copy.
    pub stored: u64,
    /// Older than the copy already held: dropped.
    pub not_newer: u64,
    /// Failed the GeneRecord v1 checks: dropped.
    pub rejected: u64,
    /// Of those, forgeries held against the sender.
    pub forgeries: u64,
    /// Provider records stored.
    pub providers_stored: u64,
    /// Provider records under a key that is not a provider key: dropped.
    pub providers_bad_key: u64,
    /// No room under the budgets: dropped.
    pub over_budget: u64,
    /// Over the sender's write limit: dropped.
    pub rate_limited: u64,
    /// Values this node's searches fetched that failed the record checks:
    /// dropped, and nobody charged (A2 design §6.1 rule 4).
    pub invalid_results: u64,
}

/// The connection policy's view of a node's peers (tests).
#[cfg(test)]
#[derive(Debug, Clone, Default)]
pub(crate) struct OutboundReport {
    /// How each connected peer's first connection came about.
    pub first: HashMap<String, FirstConnection>,
    /// Peers whose first connection top-up dialled.
    pub topup_peers: usize,
    /// Established connections per connected peer.
    pub connections: HashMap<String, usize>,
    /// Bootstrap nodes connected, and the keeper's dials so far.
    pub bootstraps_connected: usize,
    pub keeper_dials: u64,
    /// How each top-up peer became one (design v5 §1.7).
    pub topup: HashMap<String, outbound::TopUpWay>,
    /// The last top-up round's readings (design v5 §5.1, F3).
    pub last_round: outbound::TopUpRound,
    /// The last round's eligible candidates per k-bucket index.
    pub eligible_by_bucket: Vec<(u32, Vec<String>)>,
    /// Peers whose top-up dial failed and that are cooling down.
    pub cooling: Vec<String>,
}

/// Connection-policy settings. Production always uses the defaults; the
/// builders that change them exist only under `#[cfg(test)]`.
#[derive(Debug, Clone, Copy)]
struct PolicyOptions {
    mesh_outbound_min: usize,
    unsubscribe_backoff: Option<Duration>,
    prune_backoff: Option<Duration>,
    /// Exempt 127.0.0.1 from P6 (all loopback test nodes share it).
    p6_loopback_whitelist: bool,
    topup_paused: bool,
    keeper_paused: bool,
    adopt_only: bool,
    /// Kademlia's periodic bootstrap (5 min) off (tests: red team v5 N3,
    /// and telling top-up's dial from Kademlia's in the restart test).
    kad_periodic_bootstrap_off: bool,
}

impl Default for PolicyOptions {
    fn default() -> Self {
        Self {
            mesh_outbound_min: MESH_OUTBOUND_MIN,
            unsubscribe_backoff: None,
            prune_backoff: None,
            p6_loopback_whitelist: false,
            topup_paused: false,
            keeper_paused: false,
            adopt_only: false,
            kad_periodic_bootstrap_off: false,
        }
    }
}

/// Shared state handles the event loop updates and the synchronous API reads.
struct NodeShared {
    listen_addrs: Arc<Mutex<Vec<String>>>,
    discovered: DiscoveredPeers,
    /// Peers we have completed an Identify exchange with (ADR-304).
    identified: DiscoveredPeers,
    /// Dialable addresses of peers met this session, persisted on shutdown.
    met_peers: Arc<Mutex<Vec<String>>>,
    received: ReceivedMessages,
    rate_limited: Arc<Mutex<u64>>,
    /// Count of inbound messages rejected by wire-format validation.
    invalid: Arc<Mutex<u64>>,
    /// Count of inbound messages ignored for arriving on a topic with no
    /// registered validator.
    unregistered: Arc<Mutex<u64>>,
    /// Connections refused by this node's own limits (ADR-304 D2).
    denials: Arc<Mutex<ConnectionDenials>>,
    /// NAT traversal state (ADR-304 D1).
    nat: Arc<Mutex<NatTraversal>>,
    /// Relay server counters.
    relay: SharedRelayStats,
    /// Peers currently announced over mDNS (RFC §5.1).
    mdns_peers: MdnsPeers,
    /// Whether mDNS actually started (false when disabled, loopback-only, or
    /// the mDNS socket could not be created).
    mdns_active: Arc<Mutex<bool>>,
    /// Count of peers disconnected because Identify showed they are not
    /// Rotifer nodes.
    foreign: Arc<Mutex<u64>>,
    /// Token this node's heartbeats carry.
    attestation: Arc<Mutex<Option<String>>>,
    /// Other nodes' heartbeats and attestations.
    heartbeats: Arc<Mutex<HeartbeatDesk>>,
    /// Connected peers' GossipSub scores, as of the last recompute.
    scores: Arc<Mutex<HashMap<String, f64>>>,
    dht: Arc<Mutex<DhtStats>>,
    /// Dialled-OK peer store entries, persisted on shutdown.
    dialed: Arc<Mutex<Vec<DialedEntry>>>,
    /// Same-IP counters (A6 design v3 §3.4).
    colocation: Arc<Mutex<ColocationStats>>,
    last_tick_ms: Arc<AtomicU64>,
}

/// Fixed listen ports currently bound by live nodes in this process. libp2p's
/// TCP transport hardcodes SO_REUSEPORT, so the OS will not reject a duplicate
/// bind to the same port; tracking them here lets a conflicting `start` fail
/// deterministically (probing with a throwaway socket instead is flaky on Linux).
static BOUND_PORTS: LazyLock<Mutex<HashSet<u16>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// libp2p-backed P2P node.
pub struct Node {
    pub config: NetworkConfig,
    pub keypair_path: PathBuf,
    /// Where remembered peers are cached across restarts (see `peerstore`).
    pub peerstore_path: PathBuf,
    pub listening: bool,
    /// Persistent Ed25519 identity, cloned into the Swarm on `start`; never
    /// logged.
    keypair: Keypair,
    /// PeerId derived from `keypair` — stable across restarts.
    peer_id: Libp2pPeerId,
    /// Live listen addresses, updated by the Swarm event loop.
    listen_addrs: Arc<Mutex<Vec<String>>>,
    /// Peers discovered via Kademlia, updated by the event loop.
    discovered: DiscoveredPeers,
    /// Peers we have completed an Identify exchange with (ADR-304).
    identified: DiscoveredPeers,
    /// Dialable addresses of peers met this session. Written back to
    /// `peerstore_path` on shutdown so the next start needs no bootstrap.
    met_peers: Arc<Mutex<Vec<String>>>,
    /// GossipSub messages received so far, appended by the event loop.
    received: ReceivedMessages,
    /// Count of inbound messages dropped by the per-peer rate limiter (§8.6).
    rate_limited: Arc<Mutex<u64>>,
    /// Count of inbound messages rejected by wire-format validation.
    invalid: Arc<Mutex<u64>>,
    /// Count of inbound messages ignored for arriving on a topic with no
    /// registered validator.
    unregistered: Arc<Mutex<u64>>,
    /// Connections refused by this node's own limits (ADR-304 D2).
    denials: Arc<Mutex<ConnectionDenials>>,
    /// NAT traversal state (ADR-304 D1).
    nat: Arc<Mutex<NatTraversal>>,
    /// What the relay server did since the last start (all zero when off).
    relay: SharedRelayStats,
    /// Accept loopback `announce` addresses (tests: one machine has no public
    /// address). Off in production.
    announce_loopback: bool,
    /// Peers currently announced over mDNS (RFC §5.1).
    mdns_peers: MdnsPeers,
    /// Whether mDNS is running (set on `start`).
    mdns_active: Arc<Mutex<bool>>,
    /// Count of peers dropped after Identify showed a non-Rotifer protocol.
    foreign: Arc<Mutex<u64>>,
    /// Proof-of-registration token this node's heartbeats carry (`None` =
    /// anonymous). See [`Node::set_attestation`].
    attestation: Arc<Mutex<Option<String>>>,
    /// Other nodes' heartbeats: trust anchors, cached issuer keys, and each
    /// source's attestation (ADR-300). Rebuilt from the config on `start`.
    heartbeats: Arc<Mutex<HeartbeatDesk>>,
    /// Connected peers' GossipSub scores, as of the last recompute.
    scores: Arc<Mutex<HashMap<String, f64>>>,
    /// What became of peers' DHT writes.
    dht: Arc<Mutex<DhtStats>>,
    /// Dialled-OK peer store entries (see `outbound`), written beside
    /// `peerstore_path` on shutdown.
    dialed: Arc<Mutex<Vec<DialedEntry>>>,
    /// Same-IP counters (A6 design v3 §3.4).
    colocation: Arc<Mutex<ColocationStats>>,
    /// When the event loop last ran, in Unix milliseconds (0 = never).
    last_tick_ms: Arc<AtomicU64>,
    /// Connection-policy settings (defaults outside tests).
    policy: PolicyOptions,
    /// Peers this node never dials (test switch; empty outside tests).
    deny_dial: Vec<Libp2pPeerId>,
    /// Authors whose messages this node ignores instead of forwarding (test
    /// switch; empty outside tests).
    withhold_from: HashSet<String>,
    /// How often this node publishes its heartbeat.
    heartbeat_interval: Duration,
    /// How often peer scores are recomputed besides after each heartbeat.
    score_refresh_interval: Duration,
    /// Test switch: score only the application score (P5) and P6, so a
    /// read score is exactly their sum (see `with_p5_p6_only_scores`).
    p5_p6_only_scores: bool,
    /// Let AutoNAT probe and be probed on loopback / private addresses. Off in
    /// production (AutoNAT only trusts peers seen at global IPs); tests turn it
    /// on to check reachability on one machine.
    autonat_on_loopback: bool,
    /// Dedicated runtime hosting the Swarm event loop (`None` until `start`).
    runtime: Option<tokio::runtime::Runtime>,
    /// Command channel into the event loop (`None` until `start`).
    cmd_tx: Option<mpsc::UnboundedSender<Command>>,
    /// Handle to the spawned event-loop task (`None` until `start`).
    task: Option<tokio::task::JoinHandle<()>>,
    /// Fixed port reserved in `BOUND_PORTS` (released on shutdown).
    bound_port: Option<u16>,
}

impl std::fmt::Debug for Node {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Deliberately omit `keypair` — never expose private key material.
        f.debug_struct("Node")
            .field("config", &self.config)
            .field("keypair_path", &self.keypair_path)
            .field("listening", &self.listening)
            .field("peer_id", &self.peer_id)
            .finish_non_exhaustive()
    }
}

impl Node {
    /// Build a node using the default identity path (`~/.rotifer/identity.pem`).
    ///
    /// Loads an existing keypair or generates and persists a new one. The
    /// Swarm is started separately via [`Node::start`].
    pub fn new(config: NetworkConfig) -> Result<Self, NetworkError> {
        Self::with_keypair_path(config, default_identity_path())
    }

    /// Build a node with explicit identity and peer-store locations. Tests use
    /// this to keep per-node state isolated.
    pub fn with_paths(
        config: NetworkConfig,
        keypair_path: PathBuf,
        peerstore_path: PathBuf,
    ) -> Result<Self, NetworkError> {
        let mut node = Self::with_keypair_path(config, keypair_path)?;
        node.peerstore_path = peerstore_path;
        Ok(node)
    }

    /// Build a node with an explicit identity-file location.
    ///
    /// First run generates a fresh Ed25519 keypair and writes it (mode 0600);
    /// later runs reuse it, so the derived `PeerId` is stable.
    pub fn with_keypair_path(config: NetworkConfig, path: PathBuf) -> Result<Self, NetworkError> {
        let keypair = load_or_generate_keypair(&path)?;
        let peer_id = keypair.public().to_peer_id();
        // Keep the peer store beside the identity: callers that relocate the
        // identity (tests, isolated daemons) get an isolated peer store too,
        // without having to remember a second path.
        let peerstore_path = match path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir.join("peers.json"),
            _ => peerstore::default_peerstore_path(),
        };
        Ok(Self {
            config,
            keypair_path: path,
            peerstore_path,
            listening: false,
            keypair,
            peer_id,
            listen_addrs: Arc::new(Mutex::new(Vec::new())),
            discovered: Arc::new(Mutex::new(HashSet::new())),
            identified: Arc::new(Mutex::new(HashSet::new())),
            met_peers: Arc::new(Mutex::new(Vec::new())),
            received: Arc::new(Mutex::new(Vec::new())),
            rate_limited: Arc::new(Mutex::new(0)),
            invalid: Arc::new(Mutex::new(0)),
            unregistered: Arc::new(Mutex::new(0)),
            denials: Arc::new(Mutex::new(ConnectionDenials::default())),
            nat: Arc::new(Mutex::new(NatTraversal::default())),
            relay: Arc::new(Mutex::new(RelayServerStats::default())),
            announce_loopback: false,
            mdns_peers: Arc::new(Mutex::new(HashMap::new())),
            mdns_active: Arc::new(Mutex::new(false)),
            foreign: Arc::new(Mutex::new(0)),
            attestation: Arc::new(Mutex::new(None)),
            heartbeats: Arc::new(Mutex::new(HeartbeatDesk::new(Vec::new(), KeyStore::default()))),
            scores: Arc::new(Mutex::new(HashMap::new())),
            dht: Arc::new(Mutex::new(DhtStats::default())),
            dialed: Arc::new(Mutex::new(Vec::new())),
            colocation: Arc::new(Mutex::new(ColocationStats::default())),
            last_tick_ms: Arc::new(AtomicU64::new(0)),
            policy: PolicyOptions::default(),
            deny_dial: Vec::new(),
            withhold_from: HashSet::new(),
            heartbeat_interval: Duration::from_secs(heartbeat::HEARTBEAT_INTERVAL_SECS),
            score_refresh_interval: por::SCORE_REFRESH_INTERVAL,
            p5_p6_only_scores: false,
            autonat_on_loopback: false,
            runtime: None,
            cmd_tx: None,
            task: None,
            bound_port: None,
        })
    }

    /// Stable libp2p `PeerId` derived from the persistent keypair.
    pub fn local_peer_id(&self) -> PeerId {
        PeerId(self.peer_id.to_string())
    }

    /// Active listen addresses (empty until the Swarm is started).
    pub fn listen_addrs(&self) -> Vec<String> {
        self.listen_addrs
            .lock()
            .expect("listen_addrs mutex")
            .clone()
    }

    /// Peers discovered via Kademlia so far (empty until the Swarm is started
    /// and its routing table populates).
    pub fn discovered_peers(&self) -> Vec<String> {
        self.discovered
            .lock()
            .map(|peers| peers.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Peers in this node's Kademlia routing table now: those that speak
    /// Rotifer's DHT protocol (A2 design v2 §8.1). Empty when the node is not
    /// running.
    pub fn dht_peers(&self) -> Vec<String> {
        let (tx, rx) = oneshot::channel();
        if self.send_command(Command::DhtPeers(tx)).is_err() {
            return Vec::new();
        }
        self.block_on_query(rx).unwrap_or_default()
    }

    /// Peers this node holds a connection to now, whether or not they are in
    /// the DHT. Empty when the node is not running.
    pub fn connected_peers(&self) -> Vec<String> {
        let (tx, rx) = oneshot::channel();
        if self.send_command(Command::ConnectedPeers(tx)).is_err() {
            return Vec::new();
        }
        self.block_on_query(rx).unwrap_or_default()
    }

    /// Peers this node has completed an Identify exchange with (ADR-304). Empty
    /// until the Swarm is started and at least one peer connects + identifies.
    pub fn identified_peers(&self) -> Vec<String> {
        self.identified
            .lock()
            .map(|peers| peers.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Set `NetworkConfig::max_inbound_connections` (ADR-304 D2; 0 = dial-out
    /// only). Must be called before [`Node::start`].
    pub fn with_max_established_incoming(mut self, max: u32) -> Self {
        self.config.max_inbound_connections = max;
        self
    }

    /// Let AutoNAT work on loopback and private addresses (tests only; see
    /// the field). Must be called before [`Node::start`].
    #[cfg(test)]
    fn with_autonat_on_loopback(mut self) -> Self {
        self.autonat_on_loopback = true;
        self
    }

    /// Connections refused so far by this node's own limits, in either
    /// direction (ADR-304 D2). Non-zero means the node shed load.
    pub fn rejected_connections(&self) -> u64 {
        self.connection_denials().total()
    }

    /// Connections refused so far by this node's own limits, by cause.
    pub fn connection_denials(&self) -> ConnectionDenials {
        self.denials.lock().map(|d| *d).unwrap_or_default()
    }

    /// Cumulative same-IP counters: when they move, the P6 trade-off needs
    /// another look (A6 design v3 §3.4).
    pub fn colocation_stats(&self) -> ColocationStats {
        self.colocation.lock().map(|c| *c).unwrap_or_default()
    }

    /// Whether peers can dial this node directly, as AutoNAT last judged it.
    pub fn nat_status(&self) -> Reachability {
        self.nat_traversal().reachability
    }

    /// NAT traversal state: AutoNAT's verdict, relay reservations, relayed
    /// connections and hole punches (ADR-304 D1).
    pub fn nat_traversal(&self) -> NatTraversal {
        self.nat.lock().map(|n| n.clone()).unwrap_or_default()
    }

    /// What the relay server did since the last start (T-231 B2 design §4.2;
    /// each count's meaning is on [`RelayServerStats`]). All zero when
    /// `NetworkConfig::relay_server` is off.
    pub fn relay_server_stats(&self) -> RelayServerStats {
        self.relay.lock().map(|r| *r).unwrap_or_default()
    }

    /// When the event loop last ran, in Unix milliseconds; 0 before the
    /// first start. It stops moving when the loop ends (T-231 design §5.3).
    pub fn event_loop_last_tick_ms(&self) -> u64 {
        self.last_tick_ms.load(Ordering::Relaxed)
    }

    /// Whether the event loop is running: started and not ended. False
    /// before `start`, after `stop`, and when the loop ended on its own.
    pub fn event_loop_running(&self) -> bool {
        self.task.as_ref().is_some_and(|t| !t.is_finished())
    }

    /// End the event loop and nothing else, the way a crash in it would
    /// look from outside: the node keeps its runtime and state, and
    /// [`Node::event_loop_running`] turns false. For tests of whatever
    /// watches the loop (T-231 design §8.1 PR-② item 5); `stop` is the way
    /// to shut a node down.
    pub fn end_event_loop_for_test(&self) -> Result<(), NetworkError> {
        self.send_command(Command::Shutdown)
    }

    /// Accept loopback addresses in `NetworkConfig::announce`. For tests
    /// only: one machine has no public address. The CLI turns it on only
    /// under a test-only environment variable (T-231 design §8.1 PR-②
    /// item 1). Must be called before `start`.
    pub fn with_announce_loopback(mut self) -> Self {
        self.announce_loopback = true;
        self
    }

    /// Whether mDNS is running (`NetworkConfig::mdns_enabled` asks for it).
    /// False before `start`, when disabled, when the
    /// node listens on loopback only, or if the mDNS socket could not be opened.
    pub fn mdns_active(&self) -> bool {
        self.mdns_active.lock().map(|a| *a).unwrap_or(false)
    }

    /// Peers currently announced on the LAN over mDNS (`PeerId` strings).
    /// mDNS is unauthenticated: an entry only means something answered with
    /// that PeerId; [`Node::identified_peers`] is the authenticated view.
    pub fn mdns_peers(&self) -> Vec<String> {
        self.mdns_peers
            .lock()
            .map(|peers| peers.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Count of peers disconnected because Identify showed they are not
    /// Rotifer nodes (protocol version other than `/rotifer/p2p/1`).
    pub fn foreign_peers_dropped(&self) -> u64 {
        self.foreign.lock().map(|n| *n).unwrap_or(0)
    }

    /// Carry this proof-of-registration token in this node's heartbeats from
    /// now on; `None` makes them anonymous (a full participant, no bonus).
    /// Refused unless it is a PoR token for this node's own PeerId: other
    /// nodes would reject the heartbeat as a forgery and penalise this node.
    /// The signature and expiry are left to the receivers, who hold the
    /// issuer keys.
    pub fn set_attestation(&self, token: Option<String>) -> Result<(), NetworkError> {
        if let Some(t) = &token {
            let parsed = por::parse_token(t.as_bytes()).map_err(|why| NetworkError::Config(format!("attestation: {why}")))?;
            if parsed.claims.peer_id != self.peer_id.to_string() {
                return Err(NetworkError::Config("attestation is for another PeerId".into()));
            }
        }
        if let Ok(mut a) = self.attestation.lock() {
            *a = token;
        }
        Ok(())
    }

    /// Answer an issuer's challenge with this node's key: the four challenge
    /// fields go in, the node builds the ADR-300 message itself and signs it.
    /// `nonce` and both results are unpadded base64url. There is deliberately
    /// no way to have the key sign bytes the caller chose.
    pub fn sign_por_challenge(
        &self,
        aud: &str,
        user_id: &str,
        nonce: &str,
        challenge_exp: u64,
    ) -> Result<PorChallengeAnswer, NetworkError> {
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        let nonce = b64.decode(nonce).map_err(|_| NetworkError::Config("challenge nonce is not base64url".into()))?;
        let message = por::challenge_message(aud, user_id, &nonce, challenge_exp).map_err(NetworkError::Config)?;
        let signature = self.keypair.sign(&message).map_err(|_| NetworkError::Config("this node's key cannot sign".into()))?;
        Ok(PorChallengeAnswer {
            public_key: b64.encode(self.keypair.public().encode_protobuf()),
            signature: b64.encode(signature),
        })
    }

    /// What `peer`'s newest heartbeat said about its registration, or `None`
    /// if no heartbeat from it has been accepted.
    pub fn peer_attestation(&self, peer: &str) -> Option<PeerAttestation> {
        self.heartbeats.lock().ok()?.peer(peer)
    }

    /// Heartbeat counters: applied, rate-limited, undecidable, malformed,
    /// forged.
    pub fn heartbeat_stats(&self) -> HeartbeatStats {
        self.heartbeats.lock().map(|d| d.stats()).unwrap_or_default()
    }

    /// A connected peer's GossipSub score as of the last recompute (after
    /// each heartbeat decision and every minute), or `None` if it was not
    /// connected then. Below −80 the peer is graylisted.
    pub fn peer_score(&self, peer: &str) -> Option<f64> {
        self.scores.lock().ok()?.get(peer).copied()
    }

    /// Publish heartbeats this often instead of every five minutes (tests).
    #[cfg(test)]
    pub(crate) fn with_heartbeat_interval(mut self, interval: Duration) -> Self {
        self.heartbeat_interval = interval;
        self
    }

    /// Turn off the two score terms that are left on besides P5 and P6: the
    /// behaviour penalty (P7) and the slow-peer penalty. Tests that compare
    /// a score with P6's exact value need it: on a slow CI runner either can
    /// add a few tenths (〔T-156〕, −5.12 read for −5).
    #[cfg(test)]
    pub(crate) fn with_p5_p6_only_scores(mut self) -> Self {
        self.p5_p6_only_scores = true;
        self
    }

    /// Recompute peer scores this often instead of every minute (tests).
    #[cfg(test)]
    pub(crate) fn with_score_refresh_interval(mut self, interval: Duration) -> Self {
        self.score_refresh_interval = interval;
        self
    }

    /// Exempt 127.0.0.1 from P6: every loopback test node shares that IP, so
    /// beyond ten nodes all of them would score below zero (design v3 §3.5).
    #[cfg(test)]
    pub(crate) fn with_p6_loopback_whitelist(mut self) -> Self {
        self.policy.p6_loopback_whitelist = true;
        self
    }

    /// Mesh peers this node must have dialled itself (production: 3).
    #[cfg(test)]
    pub(crate) fn with_mesh_outbound_min(mut self, n: usize) -> Self {
        self.policy.mesh_outbound_min = n;
        self
    }

    /// GossipSub's unsubscribe backoff (production: libp2p's 10 s).
    #[cfg(test)]
    pub(crate) fn with_unsubscribe_backoff(mut self, backoff: Duration) -> Self {
        self.policy.unsubscribe_backoff = Some(backoff);
        self
    }

    /// GossipSub's prune backoff (production: libp2p's 60 s). Design v5
    /// §5.1: ①'s re-formations use a short one on every node so that one
    /// draw does not hold the next back; ①-稳 keeps the default.
    #[cfg(test)]
    pub(crate) fn with_prune_backoff(mut self, backoff: Duration) -> Self {
        self.policy.prune_backoff = Some(backoff);
        self
    }

    /// Start with top-up and/or the bootstrap keeper held.
    #[cfg(test)]
    pub(crate) fn with_outbound_paused(mut self, topup: bool, keeper: bool) -> Self {
        self.policy.topup_paused = topup;
        self.policy.keeper_paused = keeper;
        self
    }

    /// Never dial `peers` (design v5 §5.9.2, ①-向: an attacker that only
    /// waits to be dialled). Their connections in are accepted as usual.
    #[cfg(test)]
    pub(crate) fn with_deny_dial(mut self, peers: Vec<Libp2pPeerId>) -> Self {
        self.deny_dial = peers;
        self
    }

    /// Ignore every message written by one of `authors` (design v5 §5.9.4,
    /// ①-稳: an attacker that withholds honest messages). An ignored message
    /// leaves the message cache, so it is neither forwarded nor offered by
    /// IHAVE (libp2p-gossipsub 0.50 `report_message_validation_result`).
    #[cfg(test)]
    pub(crate) fn with_withhold_from(mut self, authors: Vec<Libp2pPeerId>) -> Self {
        self.withhold_from = authors.iter().map(|p| p.to_string()).collect();
        self
    }

    /// Turn Kademlia's periodic bootstrap off. Its automatic bootstrap (a
    /// query 500 ms after a peer enters a routing table of fewer than 20)
    /// stays: libp2p-kad 0.49 offers no public switch for it.
    #[cfg(test)]
    pub(crate) fn with_kad_periodic_bootstrap_off(mut self) -> Self {
        self.policy.kad_periodic_bootstrap_off = true;
        self
    }

    /// Control for design v5 §5.9.1 (①-拨): top-up adopts but never dials.
    #[cfg(test)]
    pub(crate) fn with_adopt_only(mut self) -> Self {
        self.policy.adopt_only = true;
        self
    }

    /// Subscribe to a GossipSub topic. Requires the node to be started.
    pub fn subscribe(&self, topic: &str) -> Result<(), NetworkError> {
        self.send_command(Command::Subscribe(topic.to_string()))
    }

    /// Publish `data` to a GossipSub topic. Fire-and-forget: delivery needs a
    /// formed mesh, so callers broadcasting to fresh peers should retry until a
    /// subscriber receives it.
    ///
    /// Only topics with a registered validator are allowed: other nodes ignore
    /// everything else, and the pre-freeze `/rotifer/announcements` is never
    /// written (ADR-340 D6). Refused with `UnregisteredTopic`.
    pub fn publish(&self, topic: &str, data: &[u8]) -> Result<(), NetworkError> {
        use super::messages::topic_validator;
        if topic_validator(topic).is_none() {
            return Err(NetworkError::UnregisteredTopic(topic.to_string()));
        }
        self.send_command(Command::Publish {
            topic: topic.to_string(),
            data: data.to_vec(),
        })
    }

    /// GossipSub messages received so far, each with its authenticated publisher.
    pub fn received_messages(&self) -> Vec<ReceivedMessage> {
        self.received.lock().map(|m| m.clone()).unwrap_or_default()
    }

    /// Gene announcements accepted on the announcements topic, each with its
    /// authenticated publisher. One entry per `(gene_id, publisher)` — the
    /// newest: a content ID can have many publishers, and each one's latest
    /// announcement replaces its earlier ones, never another publisher's.
    pub fn received_announcements(&self) -> Vec<(super::GeneAnnouncement, String)> {
        self.received_announcements_with_arrival().into_iter().map(|(a, p, _)| (a, p)).collect()
    }

    /// As [`Self::received_announcements`], each with the wall-clock time
    /// (Unix ms) this node received it: the earliest arrival of the
    /// announcement kept. Read-only, for this node's control API; not on the
    /// wire. Only what is still in the 1024-message buffer is there.
    pub fn received_announcements_with_arrival(&self) -> Vec<(super::GeneAnnouncement, String, u64)> {
        // Messages were validated on arrival; re-validate against the time
        // they arrived at so a long-running node keeps showing them.
        latest_announcements(&self.received_messages())
    }

    /// The announcements a search may show at `now_ms`: as
    /// [`Self::received_announcements`], minus any older than 48 h then
    /// (A2 design §6.3).
    pub fn heard_announcements(&self, now_ms: u64) -> Vec<(super::GeneAnnouncement, String)> {
        let mut heard = self.received_announcements();
        heard.retain(|(a, _)| discover::is_fresh(a, now_ms));
        heard
    }

    /// A handle for searching and announcing from another thread.
    pub fn handle(&self) -> Result<NodeHandle, NetworkError> {
        match (&self.cmd_tx, &self.runtime) {
            (Some(cmd_tx), Some(runtime)) => Ok(NodeHandle {
                cmd_tx: cmd_tx.clone(),
                runtime: runtime.handle().clone(),
                keypair: self.keypair.clone(),
            }),
            _ => Err(NetworkError::NotConnected),
        }
    }

    /// See [`NodeHandle::search`].
    pub fn search(&self, query: SearchQuery) -> Result<SearchOutcome, NetworkError> {
        self.handle()?.search(query)
    }

    /// See [`NodeHandle::announce`].
    pub fn announce(&self, announcement: &super::GeneAnnouncement) -> Result<AnnounceReport, NetworkError> {
        self.handle()?.announce(announcement)
    }

    /// See [`NodeHandle::republish`].
    pub fn republish(&self, announcement: &super::GeneAnnouncement) -> Result<RepublishReport, NetworkError> {
        self.handle()?.republish(announcement)
    }

    /// See [`NodeHandle::withdraw`].
    pub fn withdraw(&self, gene_id: &str) -> Result<(), NetworkError> {
        self.handle()?.withdraw(gene_id)
    }

    /// Kad queries of finished searches still alive.
    #[cfg(test)]
    pub(crate) fn live_search_queries(&self) -> Result<usize, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::LiveSearchQueries(tx))?;
        self.block_on_query(rx)
    }

    /// Searches executed so far; identical searches in flight count once.
    #[cfg(test)]
    pub(crate) fn search_runs(&self) -> Result<u64, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::SearchRuns(tx))?;
        self.block_on_query(rx)
    }

    /// Established connections right now, as (inbound, outbound): who
    /// dialled whom (P2P RFC §8.5 item 3). Answered by the event loop, so it
    /// fails once the loop has ended.
    pub fn connection_counts(&self) -> Result<(u32, u32), NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::ConnectionCounts(tx))?;
        self.block_on_query(rx)
    }

    /// The memory P2P RFC §9.1 budgets: routing table, message caches and
    /// DHT store, counted or estimated as [`super::memory`] says. Answered by
    /// the event loop, so it fails once the loop has ended.
    pub fn memory(&self) -> Result<P2pMemory, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::Memory(tx))?;
        self.block_on_query(rx)
    }

    /// Peers in this node's GossipSub mesh for `topic` right now.
    #[cfg(test)]
    pub(crate) fn mesh_peers(&self, topic: &str) -> Result<Vec<String>, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::MeshPeers { topic: topic.into(), resp: tx })?;
        self.block_on_query(rx)
    }

    /// Sign `announcement` and keep the record in this node's own store
    /// only, sending it nowhere. Returns its key.
    #[cfg(test)]
    pub(crate) fn store_own_record(&self, announcement: &super::GeneAnnouncement) -> Result<Vec<u8>, NetworkError> {
        let value = gene_record::sign_record(&self.keypair, &gene_record::encode_announcement_message(announcement))
            .ok_or_else(|| NetworkError::Config("the node key is not Ed25519".into()))?;
        let key = gene_record::record_key(&announcement.gene_id, &self.peer_id);
        let deadline = std::time::Instant::now();
        let k = key.clone();
        self.handle()?.ask(|resp| Command::PutRecordTo { key: k, value, peers: Vec::new(), deadline, resp })??;
        Ok(key)
    }

    /// Put `peer` at `addr` in the routing table.
    #[cfg(test)]
    pub(crate) fn add_dht_address(&self, peer: Libp2pPeerId, addr: Multiaddr) -> Result<(), NetworkError> {
        self.send_command(Command::AddDhtAddress { peer, addr })
    }

    /// The connection policy's view of this node's peers.
    #[cfg(test)]
    pub(crate) fn outbound_report(&self) -> Result<OutboundReport, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::OutboundReport(tx))?;
        self.block_on_query(rx)
    }

    /// Hold (`true`) or release top-up and the bootstrap keeper.
    #[cfg(test)]
    pub(crate) fn set_outbound_paused(&self, topup: bool, keeper: bool) -> Result<(), NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::SetOutboundPaused { topup, keeper, resp: tx })?;
        self.block_on_query(rx)
    }

    /// Hold (`true`) or release the random walk.
    #[cfg(test)]
    pub(crate) fn set_walk_paused(&self, paused: bool) -> Result<(), NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::SetWalkPaused { paused, resp: tx })?;
        self.block_on_query(rx)
    }

    /// Messages this node has withheld (see [`Self::with_withhold_from`]).
    #[cfg(test)]
    pub(crate) fn withheld(&self) -> Result<u64, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::Withheld(tx))?;
        self.block_on_query(rx)
    }

    /// Put these peers first among top-up's candidates.
    #[cfg(test)]
    pub(crate) fn prefer_candidates(&self, peers: Vec<(Libp2pPeerId, Vec<Multiaddr>)>) -> Result<(), NetworkError> {
        self.send_command(Command::PreferCandidates(peers))
    }

    /// Close every connection to `peer`.
    #[cfg(test)]
    pub(crate) fn disconnect(&self, peer: Libp2pPeerId) -> Result<(), NetworkError> {
        self.send_command(Command::Disconnect(peer))
    }

    /// Close one connection to `peer`; whether there was one.
    #[cfg(test)]
    pub(crate) fn close_one_connection(&self, peer: Libp2pPeerId) -> Result<bool, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::CloseOneConnection { peer, resp: tx })?;
        self.block_on_query(rx)
    }

    /// Dial `addr` even when already connected to its peer.
    #[cfg(test)]
    pub(crate) fn dial_always(&self, addr: Multiaddr) -> Result<(), NetworkError> {
        self.send_command(Command::DialAlways(addr))
    }

    /// Leave a GossipSub topic.
    #[cfg(test)]
    pub(crate) fn unsubscribe(&self, topic: &str) -> Result<(), NetworkError> {
        self.send_command(Command::Unsubscribe(topic.to_string()))
    }

    /// Number of inbound messages rejected by wire-format validation.
    pub fn invalid_message_count(&self) -> u64 {
        self.invalid.lock().map(|n| *n).unwrap_or(0)
    }

    /// Number of inbound messages dropped by the per-peer rate limiter (§8.6).
    pub fn rate_limited_count(&self) -> u64 {
        self.rate_limited.lock().map(|n| *n).unwrap_or(0)
    }

    /// Number of inbound messages ignored because their topic has no
    /// registered validator (see `messages::TOPIC_VALIDATORS`).
    pub fn unregistered_topic_count(&self) -> u64 {
        self.unregistered.lock().map(|n| *n).unwrap_or(0)
    }

    /// What this node's own DHT store holds under `key`: the record value,
    /// and the providers.
    #[cfg(test)]
    pub(crate) fn local_dht(&self, key: &[u8]) -> Result<(Option<Vec<u8>>, Vec<Libp2pPeerId>), NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::LocalDht { key: key.to_vec(), resp: tx })?;
        self.block_on_query(rx)
    }

    /// Move the node's monotonic clock (the one the forgery window runs on)
    /// forward by `by`, then recompute scores and blocks.
    #[cfg(test)]
    pub(crate) fn skip_clock(&self, by: Duration) -> Result<(), NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::SkipClock { by, resp: tx })?;
        self.block_on_query(rx)
    }

    /// What became of the DHT writes peers sent this node.
    pub fn dht_stats(&self) -> DhtStats {
        self.dht.lock().map(|d| *d).unwrap_or_default()
    }

    /// Store a record in the Kademlia DHT, replicated to the closest peers.
    /// Blocks until the write quorum is reached (or times out). Keys under
    /// `/rotifer/gene/` are refused: gene records are frozen (v1) and only
    /// ever written signed, through the gene record path. Provider keys are
    /// refused too: they hold provider records, never values (v1 §2.2).
    ///
    /// Crate-private (A2 R4): the node stores nothing but gene records, so
    /// only tests call it until the publish path (design §7) does.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn put_record(&self, key: &[u8], value: &[u8]) -> Result<(), NetworkError> {
        if key.starts_with(super::gene_record::KEY_PREFIX.as_bytes()) || gene_store::is_provider_key(key) {
            return Err(NetworkError::ReservedKey(String::from_utf8_lossy(key).into_owned()));
        }
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::PutRecord {
            key: key.to_vec(),
            value: value.to_vec(),
            resp: tx,
        })?;
        match self.block_on_query(rx) {
            Ok(inner) => inner,
            Err(e) => Err(e),
        }
    }

    /// Sign `announcement` with this node's key and store it in the DHT under
    /// its record key (v1 §2.1), returning the value written. Tests only
    /// until the publish path (design §7) gives it callers.
    #[cfg(test)]
    pub(crate) fn put_gene_record(&self, announcement: &super::GeneAnnouncement) -> Result<Vec<u8>, NetworkError> {
        let encoded = gene_record::encode_announcement_message(announcement);
        let value = gene_record::sign_record(&self.keypair, &encoded)
            .ok_or_else(|| NetworkError::Config("the node key is not Ed25519".into()))?;
        let key = gene_record::record_key(&announcement.gene_id, &self.keypair.public().to_peer_id());
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::PutRecord { key, value: value.clone(), resp: tx })?;
        self.block_on_query(rx)??;
        Ok(value)
    }

    /// Look up a record in the Kademlia DHT, returning its value if found.
    /// Blocks until the query resolves (or times out).
    ///
    /// Crate-private (A2 R4) until discover (design §6) is built on it.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn get_record(&self, key: &[u8]) -> Result<Option<Vec<u8>>, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::GetRecord {
            key: key.to_vec(),
            resp: tx,
        })?;
        self.block_on_query(rx)
    }

    /// Announce in the DHT that this node provides `gene_id`, under its
    /// provider key (v1 §2.2). Returns once the record is in this node's own
    /// store and the announcement to the closest peers has started. A gene
    /// ID that is not v2 has no provider key and is an error.
    pub fn start_providing_gene(&self, gene_id: &str) -> Result<(), NetworkError> {
        let key = super::gene_record::provider_key(gene_id).ok_or_else(|| NetworkError::NotV2GeneId(gene_id.into()))?;
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::StartProviding { key, resp: tx })?;
        self.block_on_query(rx)?
    }

    /// The peers the DHT knows to provide `gene_id`. Blocks until the query
    /// resolves (or times out). A gene ID that is not v2 has no provider key
    /// and is an error.
    pub fn find_gene_providers(&self, gene_id: &str) -> Result<Vec<PeerId>, NetworkError> {
        let key = super::gene_record::provider_key(gene_id).ok_or_else(|| NetworkError::NotV2GeneId(gene_id.into()))?;
        let (tx, rx) = oneshot::channel();
        self.send_command(Command::FindProviders { key, resp: tx })?;
        Ok(self.block_on_query(rx)?.into_iter().map(|p| PeerId(p.to_string())).collect())
    }

    /// Hand a command to the running event loop.
    fn send_command(&self, command: Command) -> Result<(), NetworkError> {
        match &self.cmd_tx {
            Some(tx) => tx
                .send(command)
                .map_err(|_| NetworkError::Transport("event loop is not running".into())),
            None => Err(NetworkError::NotConnected),
        }
    }

    /// Block on a query-response channel using the node's runtime.
    fn block_on_query<T>(&self, rx: oneshot::Receiver<T>) -> Result<T, NetworkError> {
        let runtime = self.runtime.as_ref().ok_or(NetworkError::NotConnected)?;
        match runtime.block_on(async { tokio::time::timeout(QUERY_TIMEOUT, rx).await }) {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => Err(NetworkError::Transport("event loop dropped the response".into())),
            Err(_) => Err(NetworkError::Timeout),
        }
    }

    /// Start the Swarm: bind the listener and drive events from a background
    /// task on a dedicated runtime.
    ///
    /// Blocks until the first listen address is confirmed, or returns
    /// `Transport` if the bind fails (e.g. the port is already in use).
    /// Idempotent — a second call on a running node is a no-op.
    pub fn start(&mut self) -> Result<(), NetworkError> {
        if self.cmd_tx.is_some() {
            return Ok(());
        }
        // Trust anchors are configured on purpose: a bad one fails `start`
        // rather than silently trusting nobody.
        por::check_trust_anchors(&self.config.trust_anchors).map_err(NetworkError::Config)?;

        // Reserve a fixed port in-process so a second node on the same port
        // fails deterministically — libp2p hardcodes SO_REUSEPORT, so the OS
        // won't reject the duplicate bind itself. Port 0 = OS-allocated, skip.
        if self.config.listen_port != 0 {
            let mut bound = BOUND_PORTS.lock().expect("bound-ports mutex");
            if !bound.insert(self.config.listen_port) {
                return Err(NetworkError::Transport(format!(
                    "listen: port {} already in use",
                    self.config.listen_port
                )));
            }
            self.bound_port = Some(self.config.listen_port);
        }

        let jwks_cache = self.peerstore_path.with_file_name("jwks-cache.json");
        if let Ok(mut desk) = self.heartbeats.lock() {
            let anchors = self.config.trust_anchors.clone();
            let store = KeyStore::load(Some(jwks_cache), &anchors);
            *desk = HeartbeatDesk::new(anchors, store);
        }

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .map_err(|e| NetworkError::Transport(format!("runtime: {e}")))?;

        let keypair = self.keypair.clone();
        let host = self.config.listen_host.clone();
        let port = self.config.listen_port;
        let bootstrap = self.config.bootstrap_peers.clone();
        let limits = self.swarm_options()?;
        if let Ok(mut r) = self.relay.lock() {
            *r = RelayServerStats::default();
        }
        let shared = NodeShared {
            listen_addrs: Arc::clone(&self.listen_addrs),
            discovered: Arc::clone(&self.discovered),
            identified: Arc::clone(&self.identified),
            met_peers: Arc::clone(&self.met_peers),
            received: Arc::clone(&self.received),
            rate_limited: Arc::clone(&self.rate_limited),
            invalid: Arc::clone(&self.invalid),
            unregistered: Arc::clone(&self.unregistered),
            denials: Arc::clone(&self.denials),
            nat: Arc::clone(&self.nat),
            relay: Arc::clone(&self.relay),
            mdns_peers: Arc::clone(&self.mdns_peers),
            mdns_active: Arc::clone(&self.mdns_active),
            foreign: Arc::clone(&self.foreign),
            attestation: Arc::clone(&self.attestation),
            heartbeats: Arc::clone(&self.heartbeats),
            scores: Arc::clone(&self.scores),
            dht: Arc::clone(&self.dht),
            dialed: Arc::clone(&self.dialed),
            colocation: Arc::clone(&self.colocation),
            last_tick_ms: Arc::clone(&self.last_tick_ms),
        };
        let (ready_tx, ready_rx) = oneshot::channel();
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();

        let peerstore_path = self.peerstore_path.clone();
        let task = runtime.spawn(run_event_loop(
            keypair, host, port, bootstrap, peerstore_path, limits, shared, ready_tx, cmd_rx,
        ));

        // Block until the listener comes up (or fails) before returning.
        let ready =
            runtime.block_on(async { tokio::time::timeout(LISTEN_READY_TIMEOUT, ready_rx).await });
        match ready {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(e))) => return Err(e),
            Ok(Err(_)) => {
                return Err(NetworkError::Transport(
                    "listener task ended before binding".into(),
                ));
            }
            Err(_) => {
                return Err(NetworkError::Transport(
                    "timed out waiting for listener".into(),
                ));
            }
        }

        self.runtime = Some(runtime);
        self.cmd_tx = Some(cmd_tx);
        self.task = Some(task);
        self.listening = true;
        Ok(())
    }

    /// Stop the Swarm, abort the event loop, and release the listener port.
    pub fn stop(&mut self) -> Result<(), NetworkError> {
        self.shutdown();
        Ok(())
    }

    /// Tear down the runtime + event loop. Safe to call when not started.
    fn shutdown(&mut self) {
        // Persist remembered peers from this thread, before tearing the runtime
        // down. Doing it inside the event loop would be unreliable: shutting the
        // runtime down cancels that task at its next await point, so work queued
        // behind the shutdown command may never run.
        if let Ok(met) = self.met_peers.lock()
            && let Err(e) = persist_peers(&self.peerstore_path, &met)
        {
            tracing::debug!("could not persist peer store: {e}");
        }
        if let Ok(dialed) = self.dialed.lock()
            && let Err(e) = persist_dialed(&self.peerstore_path, &dialed)
        {
            tracing::debug!("could not persist the dialled-OK peer store: {e}");
        }
        if let Some(tx) = self.cmd_tx.take() {
            let _ = tx.send(Command::Shutdown);
        }
        // Detach the join handle; the runtime shutdown below finishes or aborts
        // the task, which drops the Swarm and releases the port.
        self.task = None;
        if let Some(rt) = self.runtime.take() {
            rt.shutdown_timeout(Duration::from_secs(1));
        }
        self.listening = false;
        if let Ok(mut addrs) = self.listen_addrs.lock() {
            addrs.clear();
        }
        if let Ok(mut peers) = self.discovered.lock() {
            peers.clear();
        }
        if let Ok(mut peers) = self.identified.lock() {
            peers.clear();
        }
        if let Ok(mut msgs) = self.received.lock() {
            msgs.clear();
        }
        if let Ok(mut peers) = self.mdns_peers.lock() {
            peers.clear();
        }
        if let Ok(mut active) = self.mdns_active.lock() {
            *active = false;
        }
        if let Some(port) = self.bound_port.take()
            && let Ok(mut bound) = BOUND_PORTS.lock()
        {
            bound.remove(&port);
        }
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        if self.runtime.is_some() || self.bound_port.is_some() {
            self.shutdown();
        }
    }
}

/// Default identity path: `$HOME/.rotifer/identity.pem`.
fn default_identity_path() -> PathBuf {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".rotifer").join("identity.pem")
}

/// A node's answer to an issuer's challenge, unpadded base64url: the
/// libp2p-protobuf public key and the Ed25519 signature.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PorChallengeAnswer {
    pub public_key: String,
    pub signature: String,
}

/// Load an existing identity keypair from `path`, or generate + persist a new
/// one. Race-safe: the file is created atomically, so if two nodes generate
/// concurrently the loser adopts the winner's persisted identity.
fn load_or_generate_keypair(path: &Path) -> Result<Keypair, NetworkError> {
    if let Some(keypair) = try_read_keypair(path)? {
        return Ok(keypair);
    }
    // Generate + persist atomically. Concurrent generators each write their own
    // keypair and the rename makes the last one win; crucially, every reader
    // sees either no file or a complete one — never a half-written identity.
    let keypair = Keypair::generate_ed25519();
    persist_keypair(path, &keypair)
        .map_err(|e| NetworkError::Transport(format!("write identity: {e}")))?;
    Ok(keypair)
}

/// The node identity as the first-run P2P consent prompt needs it (T-237):
/// the key already on disk, or a key generated in memory and written only
/// once the user agrees. Its PeerId can be shown before anything is written,
/// and the key it shows is the key that gets written. The key itself never
/// leaves this type: there is no accessor and no `Debug`.
pub struct PendingIdentity {
    keypair: Keypair,
    path: PathBuf,
    on_disk: bool,
}

impl PendingIdentity {
    /// The identity at the node's default path, `$HOME/.rotifer/identity.pem`.
    pub fn at_default_path() -> Result<Self, NetworkError> {
        Self::at(default_identity_path())
    }

    /// Read the key at `path` (read-only), or generate one in memory when
    /// there is none. Nothing is written either way.
    pub fn at(path: impl Into<PathBuf>) -> Result<Self, NetworkError> {
        let path = path.into();
        Ok(match try_read_keypair(&path)? {
            Some(keypair) => Self { keypair, path, on_disk: true },
            None => Self { keypair: Keypair::generate_ed25519(), path, on_disk: false },
        })
    }

    pub fn peer_id(&self) -> Libp2pPeerId {
        self.keypair.public().to_peer_id()
    }

    /// Whether the key was already on disk.
    pub fn is_on_disk(&self) -> bool {
        self.on_disk
    }

    /// Write the key the way a starting node does (same PEM, 0600, atomic
    /// rename), unless a key is already on disk, which is then kept as it
    /// is. Returns the PeerId of the key that is on disk afterwards, read
    /// back from the file.
    pub fn persist(&mut self) -> Result<Libp2pPeerId, NetworkError> {
        if try_read_keypair(&self.path)?.is_none() {
            persist_keypair(&self.path, &self.keypair)
                .map_err(|e| NetworkError::Transport(format!("write identity: {e}")))?;
        }
        self.on_disk = true;
        let written = try_read_keypair(&self.path)?
            .ok_or_else(|| NetworkError::Transport("identity vanished after writing".into()))?;
        Ok(written.public().to_peer_id())
    }
}

/// Read and decode the identity at `path`, or `None` if it does not exist.
fn try_read_keypair(path: &Path) -> Result<Option<Keypair>, NetworkError> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let bytes = decode_identity_pem(&text)?;
            let keypair = Keypair::from_protobuf_encoding(&bytes)
                .map_err(|e| NetworkError::Transport(format!("parse identity: {e}")))?;
            Ok(Some(keypair))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(NetworkError::Transport(format!("read identity: {e}"))),
    }
}

/// Write `keypair` where [`Node::with_keypair_path`] will load it, so a
/// test can pick a node's PeerId before building it (design v5 §5.9.2,
/// §5.9.3).
#[cfg(test)]
pub(crate) fn write_identity(path: &Path, keypair: &Keypair) -> std::io::Result<()> {
    persist_keypair(path, keypair)
}

/// Serialize a keypair to PEM and write it atomically (mode 0600): a temp
/// sibling is written then renamed onto `path`, so a concurrent reader never
/// observes a partially-written file.
fn persist_keypair(path: &Path, keypair: &Keypair) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = keypair
        .to_protobuf_encoding()
        .map_err(std::io::Error::other)?;
    let pem = encode_identity_pem(&bytes);
    write_atomic_private(path, pem.as_bytes())
}

/// PEM-armor raw bytes with the identity label, wrapped at 64 base64 chars.
fn encode_identity_pem(bytes: &[u8]) -> String {
    let b64 = BASE64.encode(bytes);
    let mut out = format!("-----BEGIN {IDENTITY_PEM_LABEL}-----\n");
    for line in b64.as_bytes().chunks(64) {
        // base64 output is ASCII, so each chunk is valid UTF-8.
        out.push_str(std::str::from_utf8(line).expect("base64 is ascii"));
        out.push('\n');
    }
    out.push_str(&format!("-----END {IDENTITY_PEM_LABEL}-----\n"));
    out
}

/// Strip PEM armor and base64-decode the identity body.
fn decode_identity_pem(text: &str) -> Result<Vec<u8>, NetworkError> {
    let body: String = text
        .lines()
        .filter(|l| !l.starts_with("-----"))
        .flat_map(|l| l.chars())
        .filter(|c| !c.is_whitespace())
        .collect();
    BASE64
        .decode(body.as_bytes())
        .map_err(|e| NetworkError::Transport(format!("decode identity: {e}")))
}

/// A unique temp path beside `path` (per-process, per-call) for atomic writes.
fn tmp_sibling(path: &Path) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut name = path
        .file_name()
        .map(|s| s.to_os_string())
        .unwrap_or_default();
    name.push(format!(".tmp.{}.{n}", std::process::id()));
    path.with_file_name(name)
}

/// Atomically write `data` to `path`, owner read/write only (0600): write a
/// temp sibling, fsync, set mode, then rename. A reader sees the old file or
/// the complete new one — never a partial write.
#[cfg(unix)]
fn write_atomic_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let tmp = tmp_sibling(path);
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, path)
}

#[cfg(not(unix))]
fn write_atomic_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = tmp_sibling(path);
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)
}

impl Node {
    /// The Swarm options `start` builds with, read from the config.
    fn swarm_options(&self) -> Result<SwarmOptions, NetworkError> {
        Ok(SwarmOptions {
            max_inbound: self.config.max_inbound_connections,
            max_outbound: self.config.max_outbound_connections,
            max_pending: self.config.max_pending_connections,
            mdns: mdns_should_run(self.config.mdns_enabled, &self.config.listen_host),
            relays: parse_relays(&self.config.relays)?,
            announce: relay_server::parse_announce(&self.config.announce, self.announce_loopback)?,
            relay_server: match &self.config.relay_server {
                Some(limits) => {
                    limits.validate()?;
                    Some(limits.clone())
                }
                None => None,
            },
            relay_stats: Arc::clone(&self.relay),
            autonat_on_loopback: self.autonat_on_loopback,
            heartbeat_interval: self.heartbeat_interval,
            score_refresh_interval: self.score_refresh_interval,
            p5_p6_only_scores: self.p5_p6_only_scores,
            policy: self.policy,
            deny_dial: self.deny_dial.clone(),
            withhold_from: self.withhold_from.clone(),
        })
    }
}

/// Per-start Swarm options decided on the synchronous side.
struct SwarmOptions {
    /// Inbound / outbound / pending connection caps (P2P RFC §4.1.4).
    max_inbound: u32,
    max_outbound: u32,
    max_pending: u32,
    /// Run mDNS (already gated by [`mdns_should_run`]).
    mdns: bool,
    /// Relays to hold a reservation on, each ending in `/p2p/<PeerId>`.
    relays: Vec<(Multiaddr, Libp2pPeerId)>,
    /// This node's declared public addresses (already checked).
    announce: Vec<Multiaddr>,
    /// Serve as a relay with these limits (already checked); `None` = off.
    relay_server: Option<RelayServerLimits>,
    /// Where the relay server's rate limiters count their refusals.
    relay_stats: SharedRelayStats,
    /// See `Node::autonat_on_loopback`.
    autonat_on_loopback: bool,
    /// See `Node::heartbeat_interval`.
    heartbeat_interval: Duration,
    /// See `Node::score_refresh_interval`.
    score_refresh_interval: Duration,
    /// See `Node::p5_p6_only_scores`.
    p5_p6_only_scores: bool,
    /// See `Node::policy`.
    policy: PolicyOptions,
    /// See `Node::deny_dial`.
    deny_dial: Vec<Libp2pPeerId>,
    /// See `Node::withhold_from`.
    withhold_from: HashSet<String>,
}

/// Parse `NetworkConfig::relays`. A relay is configured on purpose, so a bad
/// entry fails `start` instead of being skipped: the node would otherwise run
/// unreachable behind NAT without saying why.
fn parse_relays(relays: &[String]) -> Result<Vec<(Multiaddr, Libp2pPeerId)>, NetworkError> {
    relays
        .iter()
        .map(|raw| {
            let addr: Multiaddr = raw
                .parse()
                .map_err(|e| NetworkError::Transport(format!("relay address {raw}: {e}")))?;
            match addr.iter().last() {
                Some(Protocol::P2p(peer)) => Ok((addr, peer)),
                _ => Err(NetworkError::Transport(format!(
                    "relay address {raw} must end in /p2p/<relay PeerId>"
                ))),
            }
        })
        .collect()
}

/// AutoNAT (v1) settings. libp2p's defaults, except on loopback for tests,
/// where it must trust local addresses and probe without the boot delay.
fn autonat_config(on_loopback: bool) -> autonat::Config {
    let default = autonat::Config::default();
    if on_loopback {
        autonat::Config {
            only_global_ips: false,
            boot_delay: Duration::from_millis(500),
            retry_interval: Duration::from_secs(1),
            throttle_server_period: Duration::ZERO,
            ..default
        }
    } else {
        default
    }
}

/// Build a libp2p Swarm with TCP + QUIC transports (Noise + Yamux) and a
/// Circuit Relay v2 client transport over the tokio runtime, carrying the
/// node's composite behaviour: Kademlia in server mode, GossipSub, Identify,
/// the NAT traversal set (AutoNAT, relay client, DCUtR; ADR-304 D1), the
/// connection limits and — when requested — mDNS.
fn build_swarm(keypair: Keypair, options: &SwarmOptions) -> Result<Swarm<NodeBehaviour>, NetworkError> {
    let swarm = libp2p::SwarmBuilder::with_existing_identity(keypair)
        .with_tokio()
        .with_tcp(
            libp2p::tcp::Config::default(),
            libp2p::noise::Config::new,
            libp2p::yamux::Config::default,
        )
        .map_err(|e| NetworkError::Transport(format!("tcp transport: {e}")))?
        .with_quic()
        // Relayed connections are encrypted end to end like any other:
        // the relay only forwards Noise ciphertext (P2P RFC §8.2).
        .with_relay_client(libp2p::noise::Config::new, libp2p::yamux::Config::default)
        .map_err(|e| NetworkError::Transport(format!("relay client transport: {e}")))?
        .with_behaviour(|key, relay_client| {
            let peer_id = key.public().to_peer_id();
            let mut kad_cfg = kad_config();
            if options.policy.kad_periodic_bootstrap_off {
                kad_cfg.set_periodic_bootstrap_interval(None);
            }
            let mut kademlia = kad::Behaviour::with_config(peer_id, GeneStore::new(peer_id), kad_cfg);
            kademlia.set_mode(Some(kad::Mode::Server));
            let mut gossipsub = gossipsub::Behaviour::new(
                gossipsub::MessageAuthenticity::Signed(key.clone()),
                gossipsub_config_with(
                    options.policy.mesh_outbound_min,
                    options.policy.unsubscribe_backoff,
                    options.policy.prune_backoff,
                ),
            )
            .expect("gossipsub config is valid");
            let (mut params, thresholds) = peer_score_params();
            if options.p5_p6_only_scores {
                params.behaviour_penalty_weight = 0.0;
                params.slow_peer_weight = 0.0;
            }
            gossipsub.with_peer_score(params, thresholds).expect("peer score parameters are valid");
            let identify = identify::Behaviour::new(identify::Config::new(
                IDENTIFY_PROTOCOL_VERSION.to_string(),
                key.public(),
            ));
            let limits = connection_limits::ConnectionLimits::default()
                .with_max_established(Some(options.max_inbound.saturating_add(options.max_outbound)))
                .with_max_established_per_peer(Some(MAX_ESTABLISHED_PER_PEER))
                .with_max_pending_incoming(Some(options.max_pending))
                .with_max_pending_outgoing(Some(options.max_pending))
                .with_max_established_incoming(Some(options.max_inbound))
                .with_max_established_outgoing(Some(options.max_outbound));
            let connection_limits = connection_limits::Behaviour::new(limits);
            let memory_connection_limits =
                memory_connection_limits::Behaviour::with_max_percentage(MAX_MEMORY_PERCENTAGE);
            // mDNS is best-effort: if its socket cannot be opened (no
            // multicast-capable interface, sandboxed host) the node still
            // starts and reaches peers through bootstrap and the peer store.
            let mdns = if options.mdns {
                match mdns::tokio::Behaviour::new(mdns_config(), peer_id) {
                    Ok(behaviour) => Some(behaviour),
                    Err(e) => {
                        tracing::warn!("mDNS unavailable, continuing without LAN discovery: {e}");
                        None
                    }
                }
            } else {
                None
            };
            NodeBehaviour {
                connection_limits,
                memory_connection_limits,
                blocked: Default::default(),
                deny_dial: Toggle::from(
                    (!options.deny_dial.is_empty()).then(|| DenyDial { peers: options.deny_dial.iter().copied().collect() }),
                ),
                relay_server: Toggle::from(
                    options
                        .relay_server
                        .as_ref()
                        .map(|limits| relay::Behaviour::new(peer_id, limits.relay_config(&options.relay_stats))),
                ),
                kademlia,
                gossipsub,
                identify,
                autonat: autonat::Behaviour::new(peer_id, autonat_config(options.autonat_on_loopback)),
                relay_client,
                dcutr: dcutr::Behaviour::new(peer_id),
                mdns: Toggle::from(mdns),
            }
        })
        .expect("behaviour construction is infallible")
        .build();
    Ok(swarm)
}

/// Count a connection refused by one of this node's own limits (ADR-304 D2).
fn record_denial(denials: &Mutex<ConnectionDenials>, inbound: bool, cause: &ConnectionDenied) {
    let memory = cause
        .downcast_ref::<memory_connection_limits::MemoryUsageLimitExceeded>()
        .is_some();
    let limit = cause.downcast_ref::<connection_limits::Exceeded>().is_some();
    if cause.downcast_ref::<allow_block_list::Blocked>().is_some() {
        if let Ok(mut d) = denials.lock() {
            d.blocked += 1;
        }
        tracing::debug!(inbound, "connection refused: {cause}");
        return;
    }
    if !memory && !limit {
        tracing::debug!(inbound, "connection refused: {cause}");
        return;
    }
    if let Ok(mut d) = denials.lock() {
        match (memory, inbound) {
            (true, _) => d.memory += 1,
            (false, true) => {
                d.inbound_limit += 1;
                if is_pending_refusal(cause) {
                    d.pending_inbound_limit += 1;
                }
            }
            (false, false) => d.outbound_limit += 1,
        }
    }
    tracing::debug!(inbound, "connection refused by local limit: {cause}");
}

/// Publish `RelayServerStats::reservations_active` from the per-peer tally.
fn set_reservations_active(stats: &SharedRelayStats, holders: &HashMap<Libp2pPeerId, u64>) {
    if let Ok(mut s) = stats.lock() {
        s.reservations_active = holders.values().sum();
    }
}

/// Count a relay server event (T-231 B2 design §4.2; review X12) and, for a
/// reservation libp2p granted but could not deliver, close the peer's
/// connections: libp2p marks the slot taken before the acceptance is written
/// and does not give it back when the write fails, so the slot would stay
/// taken for as long as the peer keeps the connection open (review X5).
#[allow(deprecated)] // the *Failed variants: still emitted by libp2p-relay 0.22
fn on_relay_server_event(
    event: relay::Event,
    swarm: &mut Swarm<NodeBehaviour>,
    stats: &SharedRelayStats,
    holders: &mut HashMap<Libp2pPeerId, u64>,
) {
    let Ok(mut s) = stats.lock() else { return };
    match event {
        relay::Event::StatusChanged { status } => {
            s.advertising = matches!(status, relay::Status::Enable);
            tracing::info!(advertising = s.advertising, "relay server status changed");
        }
        relay::Event::ReservationReqAccepted { src_peer_id, renewed } => {
            if renewed {
                s.reservations_renewed += 1;
            } else {
                s.reservations_accepted += 1;
                *holders.entry(src_peer_id).or_default() += 1;
                s.reservations_active = holders.values().sum();
            }
        }
        relay::Event::ReservationReqAcceptFailed { src_peer_id, error } => {
            s.reservations_accept_failed += 1;
            drop(s);
            tracing::debug!(%src_peer_id, "relay reservation granted but not delivered, disconnecting: {error}");
            let _ = swarm.disconnect_peer_id(src_peer_id);
        }
        relay::Event::ReservationReqDenied { .. } => s.reservations_denied += 1,
        relay::Event::ReservationTimedOut { src_peer_id } => {
            if let Some(n) = holders.get_mut(&src_peer_id) {
                *n = n.saturating_sub(1);
                if *n == 0 {
                    holders.remove(&src_peer_id);
                }
            }
            s.reservations_active = holders.values().sum();
        }
        relay::Event::CircuitReqAccepted { .. } => {
            s.circuits_accepted += 1;
            s.circuits_active += 1;
        }
        relay::Event::CircuitClosed { error, .. } => {
            s.circuits_active = s.circuits_active.saturating_sub(1);
            // libp2p-relay 0.22 `copy_future.rs`: the byte cap ends a circuit
            // with this message, the time cap with `TimedOut`.
            match error {
                Some(e) if e.kind() == std::io::ErrorKind::TimedOut => s.circuits_closed_over_time += 1,
                Some(e) if e.to_string().contains("Max circuit bytes") => s.circuits_closed_over_bytes += 1,
                _ => {}
            }
        }
        relay::Event::CircuitReqDenied { status, .. } => {
            s.circuits_denied += 1;
            if matches!(status, relay::StatusCode::NoReservation) {
                s.circuits_denied_no_reservation += 1;
            }
        }
        _ => {}
    }
}

/// Whether a connection-limits refusal is over the pending (handshaking)
/// cap. libp2p keeps the limit's kind private; its message names it
/// ("... pending incoming connections ..."), and the half-open test pins it.
fn is_pending_refusal(cause: &ConnectionDenied) -> bool {
    cause
        .downcast_ref::<connection_limits::Exceeded>()
        .is_some_and(|e| e.to_string().contains("pending incoming connections"))
}

/// AutoNAT's verdict as the node reports it.
fn reachability_of(status: &autonat::NatStatus) -> Reachability {
    match status {
        autonat::NatStatus::Public(_) => Reachability::Public,
        autonat::NatStatus::Private => Reachability::Private,
        autonat::NatStatus::Unknown => Reachability::Unknown,
    }
}

/// The relay's PeerId if `addr` is one of our relay circuit listen addresses
/// (`.../p2p/<relay>/p2p-circuit`).
fn circuit_relay(addr: &Multiaddr) -> Option<String> {
    let mut relay = None;
    for protocol in addr.iter() {
        match protocol {
            Protocol::P2p(peer) => relay = Some(peer.to_string()),
            Protocol::P2pCircuit => return relay,
            _ => {}
        }
    }
    None
}

/// Drive the Swarm: bind the listener, best-effort dial bootstrap peers, then
/// pump events (tracking listen addresses) until told to shut down.
///
/// Signals `ready_tx` exactly once: `Ok(())` on the first listen address, or
/// `Err` if the listener fails to bind.
// The Swarm driver legitimately needs identity, listen config, the inbound
// limit, shared state, and both channels; grouping them would only obscure the
// wiring of this single internal entry point.
#[allow(clippy::too_many_arguments)]
async fn run_event_loop(
    keypair: Keypair,
    host: String,
    port: u16,
    bootstrap: Vec<String>,
    peerstore_path: PathBuf,
    options: SwarmOptions,
    shared: NodeShared,
    ready_tx: oneshot::Sender<Result<(), NetworkError>>,
    mut cmd_rx: mpsc::UnboundedReceiver<Command>,
) {
    let NodeShared {
        listen_addrs,
        discovered,
        identified,
        met_peers,
        received,
        rate_limited,
        invalid,
        unregistered,
        denials,
        nat,
        relay: relay_stats,
        mdns_peers,
        mdns_active,
        foreign,
        attestation,
        heartbeats,
        scores,
        dht,
        dialed,
        colocation,
        last_tick_ms,
    } = shared;
    // Per-peer flood defence (§8.6); lives in the single-threaded event loop.
    let mut security = super::security::Security::new();
    let mut swarm = match build_swarm(keypair, &options) {
        Ok(s) => s,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return;
        }
    };
    let mdns_running = swarm.behaviour().mdns.is_enabled();
    if let Ok(mut active) = mdns_active.lock() {
        *active = mdns_running;
    }
    if mdns_running {
        tracing::info!("mDNS LAN discovery on (turn it off on untrusted networks, RFC §5.1.2)");
    }

    // Bind to the configured interface (default 127.0.0.1 loopback; set 0.0.0.0
    // to accept connections from other hosts). Port 0 lets the OS allocate.
    let listen_on: Multiaddr = match format!("/ip4/{host}/tcp/{port}").parse() {
        Ok(addr) => addr,
        Err(e) => {
            let _ = ready_tx.send(Err(NetworkError::Transport(format!("listen addr: {e}"))));
            return;
        }
    };
    if let Err(e) = swarm.listen_on(listen_on) {
        let _ = ready_tx.send(Err(NetworkError::Transport(format!("listen: {e}"))));
        return;
    }
    // The operator's declared public addresses (design §2.3), taken as
    // confirmed: Identify reports them, and the relay server needs one to
    // offer the relay protocol at all.
    for addr in &options.announce {
        swarm.add_external_address(addr.clone());
    }
    if options.relay_server.is_some() && options.announce.is_empty() {
        tracing::warn!("relay server on but no announce address: it will refuse every reservation");
    }
    // Reservations each peer holds on this relay server, for
    // `RelayServerStats::reservations_active`.
    let mut relay_holders: HashMap<Libp2pPeerId, u64> = HashMap::new();

    // Dial configured bootstrap peers plus everyone we met in earlier sessions.
    // Remembered peers are what makes bootstrap infrastructure non-critical: a
    // node that has been online before can re-enter the network on its own, so a
    // bootstrap node being down (or absent entirely, which is the case today)
    // only affects a node's very first run.
    //
    // Best-effort throughout: malformed or unreachable entries are skipped
    // without failing startup.
    //
    // Only the dialled-OK level of the store is dialled (A6 design v3 §1.6):
    // addresses peers reported about themselves stay heard-of. A store from
    // before that level existed has none, so such a node needs bootstrap or
    // mDNS once after upgrading.
    let remembered = peerstore::load(&peerstore_path);
    let startup = Instant::now();
    let book = DialedBook::from_entries(
        peerstore::load_dialed(&peerstore::dialed_path(&peerstore_path)),
        wall_clock_ms(),
    );
    let bootstrap_addrs: Vec<Multiaddr> = bootstrap.iter().filter_map(|a| a.parse().ok()).collect();
    let local = *swarm.local_peer_id();
    let mut outbound = Outbound::new(Keeper::new(bootstrap_addrs.clone(), startup), book, Rng::for_node(&local));
    outbound.topup_paused = options.policy.topup_paused;
    outbound.keeper_paused = options.policy.keeper_paused;
    outbound.adopt_only = options.policy.adopt_only;
    // Addresses we dialled, held until Identify shows the peer speaks
    // Rotifer's DHT (see `record_heard_of`).
    let mut unconfirmed_dials: HashMap<Libp2pPeerId, Vec<Multiaddr>> = HashMap::new();
    // Messages ①-稳's withhold switch has ignored.
    #[cfg(test)]
    let mut withheld: u64 = 0;
    if outbound.keeper.is_empty() {
        tracing::debug!("no bootstrap peers configured: the bootstrap keeper has nothing to keep");
    }
    // The heard-of level goes into the routing table, as Identify's reports
    // do while running (CEO 〔T-156〕 C1): restart still dials only the
    // dialled-OK level, but top-up draws from the routing table, so a peer
    // met through a Kademlia query is a top-up candidate again after a
    // restart. Bounded like Identify's path: at most
    // `peerstore::MAX_PERSISTED_PEERS` (64) stored addresses, each through
    // `feed_kad` (≤ `KAD_ADDRS_PER_PEER` per peer, ≤ `KAD_ADDR_MAX_BYTES`
    // each); a full k-bucket keeps its entries.
    for addr in &remembered {
        if let Some((peer, ma)) = outbound::split_dialable(addr)
            && peer != local
        {
            feed_kad(&mut swarm.behaviour_mut().kademlia, &peer, ma);
        }
    }
    // Relays the startup dials below go through (`.../p2p/R/p2p-circuit/...`):
    // libp2p's relay client dials R for each of them a moment later, so this
    // node must not dial R itself at startup (see where `relay_addrs` is built).
    let mut hopped: HashSet<String> = bootstrap_addrs.iter().filter_map(circuit_relay).collect();
    for (i, ma) in bootstrap_addrs.into_iter().enumerate() {
        dial_tagged(&mut swarm, &mut outbound, ma.into(), None, DialPurpose::Bootstrap(i));
    }
    let restart: Vec<String> = outbound.book.usable(wall_clock_ms()).map(|e| e.addr.clone()).collect();
    hopped.extend(restart.iter().filter_map(|a| a.parse::<Multiaddr>().ok()).filter_map(|a| circuit_relay(&a)));
    if !restart.is_empty() {
        tracing::debug!("dialling {} remembered peer(s)", restart.len());
    }
    for addr in restart {
        if let Some((peer, ma)) = outbound::split_dialable(&addr) {
            let opts = DialOpts::peer_id(peer)
                .addresses(vec![ma])
                .condition(PeerCondition::DisconnectedAndNotDialing)
                .build();
            dial_tagged(&mut swarm, &mut outbound, opts, Some(peer), DialPurpose::Restart);
        }
    }
    if let Ok(mut d) = dialed.lock() {
        *d = outbound.book.entries().to_vec();
    }
    let mut colocated = Colocation::default();
    // P6's exempt IPs: none outside tests (the loopback switch, A6 design v3
    // §3.5).
    let p6_whitelist: HashSet<std::net::IpAddr> = if options.policy.p6_loopback_whitelist {
        [std::net::IpAddr::from([127, 0, 0, 1])].into()
    } else {
        HashSet::new()
    };
    let mut score_gate = ScoreRefreshGate::default();
    let score_soon = tokio::time::sleep(Duration::ZERO);
    tokio::pin!(score_soon);
    // Connections per peer, for closing one at a time (tests) and reports.
    let mut peer_conns: HashMap<Libp2pPeerId, Vec<libp2p::swarm::ConnectionId>> = HashMap::new();

    // Hold a reservation on each configured relay (ADR-304 D1), so peers
    // that cannot dial us directly reach us through it. The circuit listener
    // that asks for the reservation opens once a direct connection to the
    // relay is up (`ConnectionEstablished` below), whoever dialled it, so the
    // request goes out on that connection. Opening the listener first is
    // racy: libp2p's relay client then dials the relay itself, the swarm
    // refuses that dial while another one to the relay is under way (the
    // relay is also a bootstrap or remembered peer), and the client drops the
    // reservation without a word (T-231 PR-②). For the same reason a relay
    // that a startup dial goes through is not dialled here: two dials to it
    // and the swarm refuses the relay client's, failing that circuit.
    let relay_addrs: HashMap<Libp2pPeerId, Multiaddr> =
        options.relays.iter().map(|(addr, peer)| (*peer, addr.clone())).collect();
    // Open relay listeners, by the relay they are on.
    let mut relay_listeners: HashMap<libp2p::core::transport::ListenerId, Libp2pPeerId> = HashMap::new();
    for (relay_addr, relay_peer) in &options.relays {
        if hopped.contains(&relay_peer.to_string()) {
            continue;
        }
        let opts = DialOpts::peer_id(*relay_peer)
            .addresses(vec![relay_addr.clone()])
            .condition(PeerCondition::DisconnectedAndNotDialing)
            .build();
        if let Err(e) = swarm.dial(opts) {
            // Another dial to it is already under way: its connection will do.
            tracing::debug!("relay {relay_addr}: dial not started: {e}");
        }
    }
    // A relay must be a Rotifer node: every Rotifer peer dialling through it
    // runs the Identify guard below and would hang up on anything else. Kept
    // to say so when a configured relay fails that check.
    let relay_peers: HashSet<Libp2pPeerId> = options.relays.iter().map(|(_, p)| *p).collect();

    // Dialable addresses of peers met this session, in encounter order, written
    // back to the store on shutdown. Identify is the source: it reports the
    // peer's advertised *listen* addresses, which are reachable again later —
    // unlike a connection's remote address, which for inbound connections is an
    // ephemeral source port that cannot be dialled back.
    if let Ok(mut met) = met_peers.lock() {
        *met = remembered.clone();
    }

    // Every node takes part in the heartbeats topic (ADR-300): it publishes
    // its own heartbeat and checks everyone else's. The timer's first tick
    // fires at once; with no peers yet that publish simply finds nobody.
    let heartbeats_topic = gossipsub::IdentTopic::new(HEARTBEATS_TOPIC);
    let _ = swarm.behaviour_mut().gossipsub.subscribe(&heartbeats_topic);
    #[cfg_attr(not(test), allow(unused_mut))]
    let mut started = MonoClock { started: std::time::Instant::now(), skipped: Duration::ZERO };
    let mut heartbeat_timer = tokio::time::interval(options.heartbeat_interval);
    heartbeat_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_heartbeat: Option<std::time::Instant> = None;
    // Issuer keys are fetched off the event loop, which never waits on the
    // network (ADR-300 R18); results come back on this channel.
    let (fetch_tx, mut fetch_rx) = mpsc::unbounded_channel::<(FetchJob, Result<Fetched, String>)>();
    // Application scores follow the desk: recomputed after every heartbeat
    // decision and on this timer (forgeries age out, tokens expire, peers
    // connect).
    let mut score_timer = tokio::time::interval(options.score_refresh_interval);
    score_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    // Periodic peer-store flush; the first tick fires immediately, so consume it
    // up front rather than writing an empty store on startup.
    let mut peer_flush = tokio::time::interval(PEER_FLUSH_INTERVAL);
    peer_flush.tick().await;

    let mut ready_tx = Some(ready_tx);
    // Peers already dropped as non-Rotifer, so a refreshed mDNS record does not
    // make us dial them again. Bounded like the mDNS table it filters.
    let mut foreign_peers: HashSet<Libp2pPeerId> = HashSet::new();
    // Correlate in-flight DHT queries with the caller waiting on the result.
    let mut pending_put: HashMap<kad::QueryId, oneshot::Sender<Result<(), NetworkError>>> =
        HashMap::new();
    let mut pending_get: HashMap<kad::QueryId, oneshot::Sender<Option<Vec<u8>>>> = HashMap::new();
    let mut pending_providers: HashMap<kad::QueryId, (oneshot::Sender<Vec<Libp2pPeerId>>, HashSet<Libp2pPeerId>)> =
        HashMap::new();
    // Inbound DHT writes per peer (A2 design §4 step 1), and the sweep that
    // drops expired entries without waiting for a query (§5.4).
    let mut writes = WriteLimiter::default();
    let mut sweep_timer = tokio::time::interval(gene_store::SWEEP_INTERVAL);
    sweep_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Searches in flight by gene ID, and which search owns each query
    // (A2 design §6). The tick enforces their deadlines (§6.2), and those of
    // `announce`'s steps.
    let mut searches: HashMap<String, ActiveSearch> = HashMap::new();
    let mut search_owner: HashMap<kad::QueryId, String> = HashMap::new();
    let mut closest: HashMap<kad::QueryId, (oneshot::Sender<Vec<Libp2pPeerId>>, Vec<Libp2pPeerId>)> = HashMap::new();
    let mut puts_to: HashMap<kad::QueryId, PendingPutTo> = HashMap::new();
    let mut read_backs: HashMap<kad::QueryId, PendingReadBack> = HashMap::new();
    let mut query_deadlines: Vec<(std::time::Instant, kad::QueryId)> = Vec::new();
    let mut search_tick = tokio::time::interval(SEARCH_TICK);
    search_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    #[cfg(test)]
    let mut finished_queries: HashSet<kad::QueryId> = HashSet::new();
    #[cfg(test)]
    let mut search_runs: u64 = 0;
    // What GossipSub hands the node, for its caches' estimated size (T-252 ①).
    let mut gossip_traffic = GossipTraffic::new(GOSSIP_DUPLICATE_CACHE, Instant::now());
    // Connection policy timers (A6): top-up, its random walk, and the
    // bootstrap keeper's fallback check plus its backoff wake-up.
    let mut topup_timer = tokio::time::interval(outbound::TOPUP_INTERVAL);
    topup_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut walk_timer = tokio::time::interval_at(
        tokio::time::Instant::now() + outbound::RANDOM_WALK_INTERVAL,
        outbound::RANDOM_WALK_INTERVAL,
    );
    walk_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut walks: HashSet<kad::QueryId> = HashSet::new();
    let mut keeper_timer = tokio::time::interval(outbound::KEEPER_CHECK_INTERVAL);
    keeper_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let keeper_wake = tokio::time::sleep_until(keeper_deadline(&outbound).into());
    tokio::pin!(keeper_wake);
    // Liveness (T-231 design §5.3, X10): the loop stamps the time each second,
    // so a reader can tell a loop that stopped from one that is quiet.
    let mut alive_tick = tokio::time::interval(EVENT_LOOP_TICK);
    alive_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = alive_tick.tick() => {
                last_tick_ms.store(unix_millis(), Ordering::Relaxed);
            }
            _ = search_tick.tick() => {
                let now = std::time::Instant::now();
                let due: Vec<String> = searches.iter().filter(|(_, s)| s.deadline <= now).map(|(g, _)| g.clone()).collect();
                for gene in due {
                    let _queries = finish_search(&mut swarm.behaviour_mut().kademlia, &mut searches, &mut search_owner, &heartbeats, &gene);
                    #[cfg(test)]
                    finished_queries.extend(_queries);
                }
                query_deadlines.retain(|(at, id)| {
                    if *at > now {
                        return true;
                    }
                    if let Some(mut q) = swarm.behaviour_mut().kademlia.query_mut(id) {
                        q.finish();
                    }
                    false
                });
            }
            _ = sweep_timer.tick() => {
                swarm.behaviour_mut().kademlia.store_mut().sweep(std::time::Instant::now());
            }
            _ = topup_timer.tick() => {
                if top_up(&mut swarm, &mut outbound) {
                    walks.insert(swarm.behaviour_mut().kademlia.get_closest_peers(Libp2pPeerId::random()));
                }
            }
            _ = walk_timer.tick() => {
                // Its own timer: candidates keep arriving whether or not the
                // other sources run dry (design v3 §1.6).
                if !outbound.walk_paused {
                    walks.insert(swarm.behaviour_mut().kademlia.get_closest_peers(Libp2pPeerId::random()));
                }
            }
            _ = keeper_timer.tick() => {
                keep_bootstrap(&mut swarm, &mut outbound);
                keeper_wake.as_mut().reset(keeper_deadline(&outbound).into());
            }
            _ = &mut keeper_wake => {
                keep_bootstrap(&mut swarm, &mut outbound);
                keeper_wake.as_mut().reset(keeper_deadline(&outbound).into());
            }
            _ = &mut score_soon, if score_gate.due().is_some() => {
                if score_gate.fire(Instant::now()) {
                    refresh_scores(&mut swarm, &heartbeats, &scores, started, &colocated.penalties(&p6_whitelist));
                }
            }
            _ = peer_flush.tick() => {
                // A clean shutdown persists peers too, but daemons are often
                // killed rather than stopped; flushing periodically bounds how
                // much of the peer cache a hard kill can cost.
                if let Ok(met) = met_peers.lock()
                    && let Err(e) = persist_peers(&peerstore_path, &met)
                {
                    tracing::debug!("periodic peer-store flush failed: {e}");
                }
                if let Err(e) = persist_dialed(&peerstore_path, outbound.book.entries()) {
                    tracing::debug!("periodic dialled-OK flush failed: {e}");
                }
            }
            _ = heartbeat_timer.tick() => {
                let data = own_heartbeat(started, &attestation);
                if swarm.behaviour_mut().gossipsub.publish(heartbeats_topic.clone(), data).is_ok() {
                    last_heartbeat = Some(std::time::Instant::now());
                }
            }
            _ = score_timer.tick() => {
                refresh_scores(&mut swarm, &heartbeats, &scores, started, &colocated.penalties(&p6_whitelist));
                // Registration can arrive after the connection: re-check the
                // same-IP counters' third column.
                colocated.rescan(|p| registered(&heartbeats, p));
                if let Ok(mut c) = colocation.lock() {
                    *c = colocated.stats();
                }
            }
            Some((job, result)) = fetch_rx.recv() => {
                let (now_s, mono_s) = (wall_clock_ms() / 1000, started.elapsed().as_secs());
                let next = heartbeats.lock().ok().and_then(|mut d| d.on_fetched(&job, result, now_s, mono_s));
                if let Some(next) = next {
                    spawn_jwks_fetch(next, &fetch_tx);
                }
            }
            event = swarm.select_next_some() => match event {
                SwarmEvent::NewListenAddr { address, .. } => {
                    if let Ok(mut addrs) = listen_addrs.lock() {
                        addrs.push(address.to_string());
                    }
                    if let Some(tx) = ready_tx.take() {
                        let _ = tx.send(Ok(()));
                    }
                }
                SwarmEvent::ExpiredListenAddr { address, .. } => {
                    if let Ok(mut addrs) = listen_addrs.lock() {
                        let gone = address.to_string();
                        addrs.retain(|a| a != &gone);
                    }
                    if let Some(relay_peer) = circuit_relay(&address)
                        && let Ok(mut n) = nat.lock()
                    {
                        n.relay_reservations.retain(|r| r != &relay_peer);
                    }
                }
                SwarmEvent::ListenerError { .. } => {
                    if let Some(tx) = ready_tx.take() {
                        let _ = tx.send(Err(NetworkError::Transport("listener error".into())));
                    }
                }
                SwarmEvent::ListenerClosed { listener_id, reason, addresses } => {
                    // A relay listener closes when its reservation is lost
                    // (refused on renewal, relay gone). libp2p reports the
                    // addresses it held here, not as `ExpiredListenAddr`.
                    if let Ok(mut addrs) = listen_addrs.lock() {
                        addrs.retain(|a| !addresses.iter().any(|gone| gone.to_string() == *a));
                    }
                    for relay_peer in addresses.iter().filter_map(circuit_relay) {
                        if let Ok(mut n) = nat.lock() {
                            n.relay_reservations.retain(|r| r != &relay_peer);
                        }
                    }
                    // The next direct connection to that relay asks again.
                    relay_listeners.remove(&listener_id);
                    if let Some(tx) = ready_tx.take() {
                        let msg = match reason {
                            Ok(()) => "listener closed before binding".to_string(),
                            Err(e) => format!("listener closed: {e}"),
                        };
                        let _ = tx.send(Err(NetworkError::Transport(msg)));
                    }
                }
                SwarmEvent::ConnectionEstablished {
                    peer_id, connection_id, endpoint, num_established, ..
                } => {
                    // A direct connection to a configured relay holding no
                    // listener of ours: ask it for a reservation now (see
                    // where `relay_addrs` is built).
                    if !endpoint.is_relayed()
                        && let Some(relay_addr) = relay_addrs.get(&peer_id)
                        && !relay_listeners.values().any(|p| *p == peer_id)
                    {
                        match swarm.listen_on(relay_addr.clone().with(Protocol::P2pCircuit)) {
                            Ok(id) => {
                                relay_listeners.insert(id, peer_id);
                            }
                            Err(e) => tracing::warn!("relay {relay_addr}: cannot request a reservation: {e}"),
                        }
                    }
                    let remote = endpoint.get_remote_address();
                    outbound.established(
                        connection_id,
                        peer_id,
                        endpoint.is_dialer(),
                        num_established.get() == 1,
                        remote,
                        outbound::Now { at: Instant::now(), wall_ms: wall_clock_ms() },
                    );
                    if let Ok(mut d) = dialed.lock() {
                        *d = outbound.book.entries().to_vec();
                    }
                    keeper_wake.as_mut().reset(keeper_deadline(&outbound).into());
                    colocated.opened(connection_id, peer_id, remote, |p| registered(&heartbeats, p));
                    if let Ok(mut c) = colocation.lock() {
                        *c = colocated.stats();
                    }
                    if score_gate.poke(Instant::now()) {
                        refresh_scores(&mut swarm, &heartbeats, &scores, started, &colocated.penalties(&p6_whitelist));
                    } else if let Some(due) = score_gate.due() {
                        score_soon.as_mut().reset(due.into());
                    }
                    peer_conns.entry(peer_id).or_default().push(connection_id);
                    // Kademlia is not fed here: a peer enters the routing
                    // table only once Identify shows it speaks Rotifer's DHT
                    // protocol (below), or when Kademlia itself confirms the
                    // protocol on a connection we dialled (A2 design v2 §8.1).
                    let addr = endpoint.get_remote_address().clone();
                    // Remember only addresses we dialled ourselves: those are
                    // reachable again by definition. An inbound connection's
                    // remote address is the peer's ephemeral source port, which
                    // is useless to dial back.
                    if endpoint.is_dialer() {
                        let known_dht = discovered.lock().is_ok_and(|d| d.contains(&peer_id.to_string()));
                        if known_dht {
                            if let Ok(mut met) = met_peers.lock() {
                                remember(&mut met, &addr, &peer_id);
                            }
                        } else {
                            note_unconfirmed_dial(&mut unconfirmed_dials, peer_id, addr);
                        }
                    }
                }
                // Refusals by our own limits are counted by cause so load
                // shedding is observable (ADR-304 D2); a transport failure
                // is not a refusal. Logged at debug: a flood would spam warn.
                SwarmEvent::IncomingConnectionError {
                    error: ListenError::Denied { cause }, ..
                } => record_denial(&denials, true, &cause),
                SwarmEvent::OutgoingConnectionError { connection_id, peer_id, error } => {
                    outbound.dial_failed(connection_id, peer_id, Instant::now());
                    keeper_wake.as_mut().reset(keeper_deadline(&outbound).into());
                    if let DialError::Denied { cause } = &error {
                        record_denial(&denials, false, cause);
                    }
                }
                SwarmEvent::ConnectionClosed { peer_id, connection_id, num_established, .. } => {
                    if num_established == 0 {
                        unconfirmed_dials.remove(&peer_id);
                        // A reservation lives on its connection: none left.
                        if relay_holders.remove(&peer_id).is_some() {
                            set_reservations_active(&relay_stats, &relay_holders);
                        }
                    }
                    colocated.closed(connection_id);
                    if score_gate.poke(Instant::now()) {
                        refresh_scores(&mut swarm, &heartbeats, &scores, started, &colocated.penalties(&p6_whitelist));
                    } else if let Some(due) = score_gate.due() {
                        score_soon.as_mut().reset(due.into());
                    }
                    if let Some(conns) = peer_conns.get_mut(&peer_id) {
                        conns.retain(|c| *c != connection_id);
                        if conns.is_empty() {
                            peer_conns.remove(&peer_id);
                        }
                    }
                    // RFC §8.5 item 1: the last bootstrap connection gone,
                    // redial — at once if it had lasted, after the backoff
                    // if it closed right after connecting (a full node).
                    if outbound.closed(connection_id, &peer_id, num_established, Instant::now()) {
                        keep_bootstrap(&mut swarm, &mut outbound);
                        keeper_wake.as_mut().reset(keeper_deadline(&outbound).into());
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Autonat(
                    autonat::Event::StatusChanged { new, .. },
                )) => {
                    let reachability = reachability_of(&new);
                    tracing::info!(?reachability, "AutoNAT reachability changed");
                    if let Ok(mut n) = nat.lock() {
                        n.reachability = reachability;
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::RelayServer(event)) => {
                    on_relay_server_event(event, &mut swarm, &relay_stats, &mut relay_holders);
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::RelayClient(event)) => {
                    let Ok(mut n) = nat.lock() else { continue };
                    match event {
                        relay::client::Event::ReservationReqAccepted { relay_peer_id, renewal, .. } => {
                            let relay_peer = relay_peer_id.to_string();
                            if !n.relay_reservations.contains(&relay_peer) {
                                n.relay_reservations.push(relay_peer);
                            }
                            if !renewal {
                                tracing::info!(%relay_peer_id, "relay reservation accepted");
                            }
                        }
                        relay::client::Event::InboundCircuitEstablished { src_peer_id, .. } => {
                            n.relayed_inbound += 1;
                            tracing::debug!(%src_peer_id, "peer connected through a relay");
                        }
                        relay::client::Event::OutboundCircuitEstablished { .. } => {}
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Dcutr(dcutr::Event {
                    remote_peer_id,
                    result,
                })) => {
                    let Ok(mut n) = nat.lock() else { continue };
                    match result {
                        Ok(_) => {
                            n.hole_punch_succeeded += 1;
                            tracing::debug!(%remote_peer_id, "hole punch succeeded: direct connection");
                        }
                        Err(e) => {
                            n.hole_punch_failed += 1;
                            tracing::debug!(%remote_peer_id, "hole punch failed, staying on the relay: {e}");
                        }
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Kademlia(
                    kad::Event::RoutingUpdated { peer, .. },
                )) => {
                    if let Ok(mut peers) = discovered.lock() {
                        peers.insert(peer.to_string());
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Gossipsub(
                    gossipsub::Event::Subscribed { topic, .. },
                )) if topic == heartbeats_topic.hash()
                    && last_heartbeat.is_none_or(|t| t.elapsed() >= MIN_HEARTBEAT_GAP) =>
                {
                    // A peer joined: let it know this node now rather than
                    // after up to a whole interval.
                    let data = own_heartbeat(started, &attestation);
                    if swarm.behaviour_mut().gossipsub.publish(heartbeats_topic.clone(), data).is_ok() {
                        last_heartbeat = Some(std::time::Instant::now());
                        heartbeat_timer.reset();
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Gossipsub(
                    gossipsub::Event::Message {
                        propagation_source,
                        message_id,
                        message,
                    },
                )) => {
                    use super::messages::{Verdict, topic_validator};
                    use gossipsub::MessageAcceptance;
                    // GossipSub cached it before handing it over, whatever happens next.
                    gossip_traffic.record(Instant::now(), message.data.len() + message.topic.as_str().len());
                    let now_ms = wall_clock_ms();
                    let topic = message.topic.to_string();
                    let source = message.source.map(|p| p.to_string());
                    // Flood defence (§8.6) first: over the per-peer ceiling the
                    // message is dropped unforwarded (not penalized — the
                    // relay may be honest).
                    let sender = PeerId(propagation_source.to_string());
                    // Only gene announcements are kept for the API; heartbeats
                    // update the heartbeat desk instead.
                    let mut surface = false;
                    // ①-稳's test switch; the set is empty outside tests.
                    let withhold = source.as_ref().is_some_and(|s| options.withhold_from.contains(s));
                    let acceptance = if security.record_message(&sender).is_err() {
                        if let Ok(mut n) = rate_limited.lock() {
                            *n += 1;
                        }
                        MessageAcceptance::Ignore
                    } else if withhold {
                        #[cfg(test)]
                        {
                            withheld += 1;
                        }
                        MessageAcceptance::Ignore
                    } else if let Some(validate) = topic_validator(&topic) {
                        // The topic's validator runs before forwarding (RFC
                        // §6.4, ADR-340): invalid messages are dropped and
                        // their sender penalized, never relayed.
                        match validate(&message.data, source.as_deref(), now_ms) {
                            Verdict::Accept(_) => {
                                surface = true;
                                MessageAcceptance::Accept
                            }
                            Verdict::Heartbeat(hb) => {
                                // Well-formed and fresh; the desk decides its
                                // attestation (ADR-300 contract v2). The
                                // validator has already refused a missing source.
                                let from = source.as_deref().unwrap_or_default();
                                let mono_ms = started.elapsed().as_millis() as u64;
                                let (decision, fetch) = heartbeats
                                    .lock()
                                    .map(|mut d| d.on_heartbeat(from, &hb, now_ms, mono_ms))
                                    .unwrap_or((Decision::Ignore, None));
                                if let Some(job) = fetch {
                                    spawn_jwks_fetch(job, &fetch_tx);
                                }
                                refresh_scores(&mut swarm, &heartbeats, &scores, started, &colocated.penalties(&p6_whitelist));
                                match decision {
                                    Decision::Accept => MessageAcceptance::Accept,
                                    Decision::Ignore => MessageAcceptance::Ignore,
                                    Decision::Reject => {
                                        if let Ok(mut n) = invalid.lock() {
                                            *n += 1;
                                        }
                                        MessageAcceptance::Reject
                                    }
                                }
                            }
                            Verdict::Ignore => MessageAcceptance::Ignore,
                            Verdict::Reject(_) => {
                                if let Ok(mut n) = invalid.lock() {
                                    *n += 1;
                                }
                                MessageAcceptance::Reject
                            }
                        }
                    } else {
                        // No validator registered: nothing has checked these
                        // bytes, so they are not surfaced or forwarded. Not
                        // penalized either — the topic may be one a newer
                        // node speaks (ADR-340 D3's Ignore).
                        if let Ok(mut n) = unregistered.lock() {
                            *n += 1;
                        }
                        MessageAcceptance::Ignore
                    };
                    #[cfg(test)]
                    let via_mesh = swarm
                        .behaviour()
                        .gossipsub
                        .mesh_peers(&message.topic)
                        .any(|p| *p == propagation_source);
                    if surface
                        && matches!(acceptance, MessageAcceptance::Accept)
                        && let Ok(mut msgs) = received.lock()
                    {
                        push_bounded(
                            &mut msgs,
                            ReceivedMessage {
                                topic,
                                data: message.data,
                                source,
                                received_at_ms: now_ms,
                                #[cfg(test)]
                                via: propagation_source.to_string(),
                                #[cfg(test)]
                                via_mesh,
                            },
                            MAX_RECEIVED_MESSAGES,
                        );
                    }
                    // Always report: with `validate_messages` a message stays
                    // queued until its fate is reported.
                    let _ = swarm.behaviour_mut().gossipsub.report_message_validation_result(
                        &message_id,
                        &propagation_source,
                        acceptance,
                    );
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Identify(
                    identify::Event::Received { peer_id, info, .. },
                )) if info.protocol_version != IDENTIFY_PROTOCOL_VERSION => {
                    if relay_peers.contains(&peer_id) {
                        tracing::warn!(
                            %peer_id,
                            protocol_version = %info.protocol_version,
                            "configured relay is not a Rotifer node; dropping it, so no circuit can run through it"
                        );
                    }
                    // Not a Rotifer node. mDNS's shared `_p2p._udp.local`
                    // service makes this routine on a LAN (IPFS and other
                    // libp2p apps answer too), and Kademlia speaks libp2p's
                    // default protocol name, so without this an unrelated
                    // node would enter our routing table and peer store. Drop
                    // everything learned about it and hang up.
                    let peer = peer_id.to_string();
                    let suffix = format!("/p2p/{peer}");
                    swarm.behaviour_mut().kademlia.remove_peer(&peer_id);
                    if let Ok(mut peers) = discovered.lock() {
                        peers.remove(&peer);
                    }
                    if let Ok(mut met) = met_peers.lock() {
                        met.retain(|addr| !addr.ends_with(&suffix));
                    }
                    outbound.forget(&peer_id);
                    if let Ok(mut d) = dialed.lock() {
                        *d = outbound.book.entries().to_vec();
                    }
                    if let Ok(mut n) = foreign.lock() {
                        *n += 1;
                    }
                    if foreign_peers.len() < MAX_MDNS_PEERS {
                        foreign_peers.insert(peer_id);
                    }
                    tracing::debug!(
                        %peer_id,
                        protocol_version = %info.protocol_version,
                        "dropping non-Rotifer peer"
                    );
                    let _ = swarm.disconnect_peer_id(peer_id);
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Identify(
                    identify::Event::Received { peer_id, info, .. },
                )) => {
                    if let Ok(mut ids) = identified.lock() {
                        ids.insert(peer_id.to_string());
                    }
                    // Remember the peer's listen addresses so a restart can
                    // re-dial it without any bootstrap node. Feed them into
                    // Kademlia only if the peer speaks Rotifer's DHT protocol:
                    // a node from 0.27–0.33 (libp2p's default name) or one
                    // that stopped offering it stays out of the routing table,
                    // while it keeps gossiping (A2 design v2 §8.1).
                    let speaks_dht = info.protocols.iter().any(|p| p.as_ref() == gene_record::KAD_PROTOCOL);
                    if !speaks_dht {
                        swarm.behaviour_mut().kademlia.remove_peer(&peer_id);
                        if let Ok(mut peers) = discovered.lock() {
                            peers.remove(&peer_id.to_string());
                        }
                    }
                    if let Ok(mut met) = met_peers.lock() {
                        record_heard_of(&mut met, &mut unconfirmed_dials, &peer_id, speaks_dht, &info.listen_addrs);
                    }
                    if speaks_dht {
                        for addr in info.listen_addrs {
                            feed_kad(&mut swarm.behaviour_mut().kademlia, &peer_id, addr);
                        }
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Mdns(mdns::Event::Discovered(found))) => {
                    // RFC §5.1.1: connect to each newly announced peer. What
                    // follows is the ordinary path — Identify confirms it is a
                    // Rotifer node and feeds Kademlia, GossipSub meshes it in.
                    // The Noise handshake authenticates the PeerId, so a forged
                    // mDNS answer cannot impersonate a node (§5.1.2).
                    let mut by_peer: HashMap<Libp2pPeerId, Vec<Multiaddr>> = HashMap::new();
                    if let Ok(mut known) = mdns_peers.lock() {
                        for (peer, addr) in found {
                            if foreign_peers.contains(&peer) {
                                continue;
                            }
                            let key = peer.to_string();
                            if !known.contains_key(&key) && known.len() >= MAX_MDNS_PEERS {
                                tracing::debug!(%peer, "mDNS peer table full, ignoring");
                                continue;
                            }
                            known.entry(key).or_default().insert(addr.to_string());
                            by_peer.entry(peer).or_default().push(addr);
                        }
                    }
                    for (peer, addrs) in by_peer {
                        // mDNS discovery is mutual, so both nodes dial at the
                        // same instant. With libp2p's default port reuse each
                        // dial leaves from the dialer's listen port, the two
                        // SYNs cross, and TCP simultaneous open merges them
                        // into one connection on which both sides start the
                        // Noise handshake as initiator — it fails ("input
                        // error") and neither node connects. A fresh source
                        // port keeps the two dials separate connections.
                        let opts = DialOpts::peer_id(peer)
                            .addresses(addrs)
                            .condition(PeerCondition::DisconnectedAndNotDialing)
                            .allocate_new_port()
                            .build();
                        if let Err(e) = swarm.dial(opts) {
                            tracing::debug!(%peer, "mDNS dial skipped: {e}");
                        }
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Mdns(mdns::Event::Expired(gone))) => {
                    if let Ok(mut known) = mdns_peers.lock() {
                        for (peer, addr) in gone {
                            let key = peer.to_string();
                            if let Some(addrs) = known.get_mut(&key) {
                                addrs.remove(&addr.to_string());
                                if addrs.is_empty() {
                                    known.remove(&key);
                                }
                            }
                        }
                    }
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Kademlia(kad::Event::InboundRequest {
                    request: kad::InboundRequest::PutRecord { source, record: Some(record), .. },
                })) => {
                    // A2 design §4. Kad has already acknowledged the PUT, so
                    // the sender never learns what became of it.
                    let mut counted = DhtStats::default();
                    if !writes.allow(&source, std::time::Instant::now()) {
                        counted.rate_limited = 1;
                    } else {
                        let now_ms = wall_clock_ms();
                        let admission = {
                            let desk = heartbeats.lock().ok();
                            let holder_of = |p: &Libp2pPeerId| holder(desk.as_deref(), p, now_ms);
                            swarm.behaviour_mut().kademlia.store_mut().admit_record(record, now_ms, std::time::Instant::now(), holder_of)
                        };
                        match admission {
                            Admission::Stored | Admission::Replaced => counted.stored = 1,
                            Admission::NotNewer => counted.not_newer = 1,
                            Admission::OverBudget => counted.over_budget = 1,
                            Admission::Rejected(why) => {
                                counted.rejected = 1;
                                tracing::debug!(%source, step = why.step(), reason = why.reason(), "DHT record refused");
                                if why.is_forgery() {
                                    // Only steps 5 and 8: no honest v1 node
                                    // builds or relays such a record, and with
                                    // replication off it came from `source`.
                                    counted.forgeries = 1;
                                    if let Ok(mut desk) = heartbeats.lock() {
                                        desk.record_forgery(&source.to_string(), started.elapsed().as_millis() as u64);
                                    }
                                    refresh_scores(&mut swarm, &heartbeats, &scores, started, &colocated.penalties(&p6_whitelist));
                                }
                            }
                        }
                    }
                    add_stats(&dht, counted);
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Kademlia(kad::Event::InboundRequest {
                    request: kad::InboundRequest::AddProvider { record: Some(record) },
                })) => {
                    // Kad has already checked that the provider is the peer
                    // that sent it. Nothing on this path is charged.
                    let mut counted = DhtStats::default();
                    let source = record.provider;
                    if !writes.allow(&source, std::time::Instant::now()) {
                        counted.rate_limited = 1;
                    } else {
                        let who = holder(heartbeats.lock().ok().as_deref(), &source, wall_clock_ms());
                        match swarm.behaviour_mut().kademlia.store_mut().admit_provider(record, std::time::Instant::now(), who) {
                            ProviderAdmission::Stored => counted.providers_stored = 1,
                            ProviderAdmission::BadKey => counted.providers_bad_key = 1,
                            ProviderAdmission::OverBudget => counted.over_budget = 1,
                        }
                    }
                    add_stats(&dht, counted);
                }
                SwarmEvent::Behaviour(NodeBehaviourEvent::Kademlia(
                    kad::Event::OutboundQueryProgressed { id, result, step, .. },
                )) => match result {
                    kad::QueryResult::GetProviders(outcome) => {
                        if let Some(gene) = search_owner.get(&id).cloned() {
                            // One provider response is one responder (§6.1 rule 2).
                            let mut settled = false;
                            if let Some(search) = searches.get_mut(&gene) {
                                if let Ok(kad::GetProvidersOk::FoundProviders { providers, .. }) = outcome {
                                    for candidate in search.discovery.responder(providers) {
                                        start_lookup(&mut swarm.behaviour_mut().kademlia, search, &mut search_owner, candidate);
                                    }
                                }
                                if step.last {
                                    search.providers = None;
                                    search_owner.remove(&id);
                                }
                                settled = search.providers.is_none() && search.lookups.is_empty();
                            }
                            if settled {
                                let _queries = finish_search(&mut swarm.behaviour_mut().kademlia, &mut searches, &mut search_owner, &heartbeats, &gene);
                                #[cfg(test)]
                                finished_queries.extend(_queries);
                            }
                        } else {
                            if let Some((_, found)) = pending_providers.get_mut(&id)
                                && let Ok(kad::GetProvidersOk::FoundProviders { providers, .. }) = outcome
                            {
                                found.extend(providers);
                            }
                            if step.last
                                && let Some((tx, found)) = pending_providers.remove(&id)
                            {
                                let _ = tx.send(found.into_iter().collect());
                            }
                        }
                    }
                    kad::QueryResult::GetClosestPeers(outcome) => {
                        let peers = match outcome {
                            Ok(ok) => ok.peers,
                            Err(kad::GetClosestPeersError::Timeout { peers, .. }) => peers,
                        };
                        if walks.contains(&id) {
                            outbound.walked(peers.iter().map(|p| (p.peer_id, p.addrs.clone())).collect());
                            if step.last {
                                walks.remove(&id);
                            }
                        }
                        if let Some((_, found)) = closest.get_mut(&id) {
                            found.extend(peers.into_iter().map(|p| p.peer_id));
                        }
                        if step.last
                            && let Some((tx, found)) = closest.remove(&id)
                        {
                            let _ = tx.send(found);
                        }
                    }
                    kad::QueryResult::PutRecord(outcome) => {
                        if let Some((tx, sent)) = puts_to.remove(&id) {
                            let acked = match &outcome {
                                Ok(_) => sent,
                                Err(kad::PutRecordError::QuorumFailed { success, .. } | kad::PutRecordError::Timeout { success, .. }) => success.len(),
                            };
                            let _ = tx.send(Ok((sent, acked)));
                        } else if let Some(tx) = pending_put.remove(&id) {
                            let _ = tx.send(outcome.map(|_| ()).map_err(|e| {
                                NetworkError::Transport(format!("put record: {e:?}"))
                            }));
                        }
                    }
                    kad::QueryResult::GetRecord(outcome) => {
                        if let Some(gene) = search_owner.get(&id).cloned() {
                            let mut settled = false;
                            if let Some(search) = searches.get_mut(&gene)
                                && let Some(&candidate) = search.lookups.get(&id)
                            {
                                // Checked under the key we chose; an invalid
                                // value is dropped, the lookup goes on, and
                                // nobody is charged (§6.1 rule 4).
                                if let Ok(kad::GetRecordOk::FoundRecord(found)) = &outcome
                                    && let Err(why) = search.discovery.record(candidate, &found.record.value)
                                {
                                    tracing::debug!(peer = ?found.peer, reason = why.reason(), "search result dropped");
                                    add_stats(&dht, DhtStats { invalid_results: 1, ..DhtStats::default() });
                                }
                                if step.last {
                                    search.lookups.remove(&id);
                                    search_owner.remove(&id);
                                    search.discovery.lookup_done(&candidate);
                                }
                                settled = search.providers.is_none() && search.lookups.is_empty();
                            }
                            if settled {
                                let _queries = finish_search(&mut swarm.behaviour_mut().kademlia, &mut searches, &mut search_owner, &heartbeats, &gene);
                                #[cfg(test)]
                                finished_queries.extend(_queries);
                            }
                        } else if let Some((_, key, now_ms, readers)) = read_backs.get_mut(&id) {
                            // Only other nodes count, and only a valid copy.
                            if let Ok(kad::GetRecordOk::FoundRecord(found)) = &outcome
                                && let Some(peer) = found.peer
                                && gene_record::validate_record(key, &found.record.value, *now_ms).is_ok()
                            {
                                readers.insert(peer);
                            }
                            if step.last
                                && let Some((tx, _, _, readers)) = read_backs.remove(&id)
                            {
                                let _ = tx.send(readers.len());
                            }
                        } else if let Some(tx) = pending_get.remove(&id) {
                            let value = match outcome {
                                Ok(kad::GetRecordOk::FoundRecord(found)) => {
                                    Some(found.record.value)
                                }
                                _ => None,
                            };
                            let _ = tx.send(value);
                        }
                    }
                    _ => {}
                },
                _ => {}
            },
            cmd = cmd_rx.recv() => match cmd {
                Some(Command::Shutdown) | None => break,
                Some(Command::Subscribe(topic)) => {
                    let topic = gossipsub::IdentTopic::new(topic);
                    let _ = swarm.behaviour_mut().gossipsub.subscribe(&topic);
                }
                Some(Command::Publish { topic, data }) => {
                    let topic = gossipsub::IdentTopic::new(topic);
                    // Ignore InsufficientPeers — callers retry until the mesh forms.
                    let _ = swarm.behaviour_mut().gossipsub.publish(topic, data);
                }
                Some(Command::PutRecord { key, value, resp }) => {
                    let record = kad::Record::new(key, value);
                    match swarm
                        .behaviour_mut()
                        .kademlia
                        .put_record(record, kad::Quorum::One)
                    {
                        Ok(query_id) => {
                            pending_put.insert(query_id, resp);
                        }
                        Err(e) => {
                            let _ = resp.send(Err(NetworkError::Transport(format!(
                                "put record: {e:?}"
                            ))));
                        }
                    }
                }
                Some(Command::DhtPeers(resp)) => {
                    let peers = swarm
                        .behaviour_mut()
                        .kademlia
                        .kbuckets()
                        .flat_map(|bucket| bucket.iter().map(|e| e.node.key.preimage().to_string()).collect::<Vec<_>>())
                        .collect();
                    let _ = resp.send(peers);
                }
                Some(Command::ConnectedPeers(resp)) => {
                    let _ = resp.send(swarm.connected_peers().map(|p| p.to_string()).collect());
                }
                Some(Command::StartProviding { key, resp }) => {
                    let result = swarm
                        .behaviour_mut()
                        .kademlia
                        .start_providing(kad::RecordKey::new(&key))
                        .map(|_| ())
                        .map_err(|e| NetworkError::Transport(format!("start providing: {e:?}")));
                    let _ = resp.send(result);
                }
                Some(Command::Withdraw { record, provider, resp }) => {
                    let kademlia = &mut swarm.behaviour_mut().kademlia;
                    kademlia.stop_providing(&kad::RecordKey::new(&provider));
                    kademlia.remove_record(&kad::RecordKey::new(&record));
                    let _ = resp.send(());
                }
                Some(Command::FindProviders { key, resp }) => {
                    let id = swarm.behaviour_mut().kademlia.get_providers(kad::RecordKey::new(&key));
                    pending_providers.insert(id, (resp, HashSet::new()));
                }
                Some(Command::Search { query, now_ms, deadline, resp }) => {
                    let mut heard: Vec<(super::GeneAnnouncement, String)> = received
                        .lock()
                        .map(|m| latest_announcements(&m).into_iter().map(|(a, p, _)| (a, p)).collect())
                        .unwrap_or_default();
                    heard.retain(|(a, _)| discover::is_fresh(a, now_ms));
                    match query {
                        SearchQuery::Keyword(words) => {
                            // Gossip only: the DHT is never searched by keyword.
                            let hits = heard
                                .into_iter()
                                .filter(|(a, _)| discover::matches_keyword(a, &words))
                                .map(|(a, p)| (a, p, HitSource::Gossip))
                                .collect();
                            let _ = resp.send(SearchOutcome { hits: with_accounts(hits, &heartbeats), ..SearchOutcome::default() });
                        }
                        SearchQuery::GeneId(gene) => {
                            if let Some(running) = searches.get_mut(&gene) {
                                running.waiters.push(resp);
                            } else {
                                #[cfg(test)]
                                {
                                    search_runs += 1;
                                }
                                heard.retain(|(a, _)| a.gene_id == gene);
                                let mut discovery = Discovery::new(gene.clone(), now_ms, *swarm.local_peer_id());
                                let seeds = discovery.seed(heard.iter().filter_map(|(_, p)| p.parse::<Libp2pPeerId>().ok()));
                                let mut search = ActiveSearch {
                                    discovery,
                                    deadline,
                                    heard,
                                    providers: None,
                                    lookups: HashMap::new(),
                                    queries: Vec::new(),
                                    waiters: vec![resp],
                                };
                                for candidate in seeds {
                                    start_lookup(&mut swarm.behaviour_mut().kademlia, &mut search, &mut search_owner, candidate);
                                }
                                if let Some(key) = gene_record::provider_key(&gene) {
                                    let id = swarm.behaviour_mut().kademlia.get_providers(kad::RecordKey::new(&key));
                                    search.providers = Some(id);
                                    search.queries.push(id);
                                    search_owner.insert(id, gene.clone());
                                }
                                searches.insert(gene, search);
                            }
                        }
                    }
                }
                Some(Command::ClosestPeers { key, deadline, resp }) => {
                    let id = swarm.behaviour_mut().kademlia.get_closest_peers(key);
                    closest.insert(id, (resp, Vec::new()));
                    query_deadlines.push((deadline, id));
                }
                Some(Command::PutRecordTo { key, value, peers, deadline, resp }) => {
                    use libp2p::kad::store::RecordStore as _;
                    let record = kad::Record::new(key, value);
                    if let Err(e) = swarm.behaviour_mut().kademlia.store_mut().put(record.clone()) {
                        let _ = resp.send(Err(NetworkError::Transport(format!("own record refused: {e:?}"))));
                    } else if peers.is_empty() {
                        let _ = resp.send(Ok((0, 0)));
                    } else {
                        let sent = peers.len();
                        let id = swarm.behaviour_mut().kademlia.put_record_to(record, peers.into_iter(), kad::Quorum::All);
                        puts_to.insert(id, (resp, sent));
                        query_deadlines.push((deadline, id));
                    }
                }
                Some(Command::ReadBack { key, now_ms, deadline, resp }) => {
                    let id = swarm.behaviour_mut().kademlia.get_record(kad::RecordKey::new(&key));
                    read_backs.insert(id, (resp, key, now_ms, HashSet::new()));
                    query_deadlines.push((deadline, id));
                }
                Some(Command::AnnouncementReach(resp)) => {
                    let topic = gossipsub::IdentTopic::new(super::messages::ANNOUNCEMENTS_TOPIC).hash();
                    let reach = swarm.behaviour().gossipsub.all_peers().filter(|(_, topics)| topics.contains(&&topic)).count();
                    let _ = resp.send(reach);
                }
                #[cfg(test)]
                Some(Command::LiveSearchQueries(resp)) => {
                    let live = swarm.behaviour_mut().kademlia.iter_queries().filter(|q| finished_queries.contains(&q.id())).count();
                    let _ = resp.send(live);
                }
                #[cfg(test)]
                Some(Command::SearchRuns(resp)) => {
                    let _ = resp.send(search_runs);
                }
                Some(Command::ConnectionCounts(resp)) => {
                    let info = swarm.network_info();
                    let c = info.connection_counters();
                    let _ = resp.send((c.num_established_incoming(), c.num_established_outgoing()));
                }
                Some(Command::Memory(resp)) => {
                    let _ = resp.send(p2p_memory(&mut swarm, &received, &gossip_traffic));
                }
                #[cfg(test)]
                Some(Command::MeshPeers { topic, resp }) => {
                    let hash = gossipsub::IdentTopic::new(topic).hash();
                    let _ = resp.send(swarm.behaviour().gossipsub.mesh_peers(&hash).map(|p| p.to_string()).collect());
                }
                #[cfg(test)]
                Some(Command::AddDhtAddress { peer, addr }) => {
                    swarm.behaviour_mut().kademlia.add_address(&peer, addr);
                }
                #[cfg(test)]
                Some(Command::OutboundReport(resp)) => {
                    let first = outbound.first_connections().iter().map(|(p, f)| (p.to_string(), *f)).collect();
                    let connections = peer_conns.iter().map(|(p, c)| (p.to_string(), c.len())).collect();
                    let bootstraps_connected = outbound.keeper.connected(|p| swarm.is_connected(p));
                    let _ = resp.send(OutboundReport {
                        first,
                        topup_peers: outbound.topup_peers(),
                        connections,
                        bootstraps_connected,
                        keeper_dials: outbound.keeper.dials(),
                        topup: outbound.topup_ways().into_iter().map(|(p, w)| (p.to_string(), w)).collect(),
                        last_round: outbound.last_round.clone(),
                        cooling: outbound.cooldowns.cooling_peers(Instant::now()).iter().map(|p| p.to_string()).collect(),
                        eligible_by_bucket: outbound
                            .last_round
                            .eligible_by_bucket
                            .iter()
                            .map(|(b, ps)| (*b, ps.iter().map(|p| p.to_string()).collect()))
                            .collect(),
                    });
                }
                #[cfg(test)]
                Some(Command::SetOutboundPaused { topup, keeper, resp }) => {
                    outbound.topup_paused = topup;
                    outbound.keeper_paused = keeper;
                    if !topup && top_up(&mut swarm, &mut outbound) {
                        walks.insert(swarm.behaviour_mut().kademlia.get_closest_peers(Libp2pPeerId::random()));
                    }
                    if !keeper {
                        keep_bootstrap(&mut swarm, &mut outbound);
                        keeper_wake.as_mut().reset(keeper_deadline(&outbound).into());
                    }
                    let _ = resp.send(());
                }
                #[cfg(test)]
                #[cfg(test)]
                Some(Command::SetWalkPaused { paused, resp }) => {
                    outbound.walk_paused = paused;
                    let _ = resp.send(());
                }
                #[cfg(test)]
                Some(Command::Withheld(resp)) => {
                    let _ = resp.send(withheld);
                }
                #[cfg(test)]
                Some(Command::PreferCandidates(peers)) => {
                    outbound.preferred = peers;
                }
                #[cfg(test)]
                Some(Command::Disconnect(peer)) => {
                    let _ = swarm.disconnect_peer_id(peer);
                }
                #[cfg(test)]
                Some(Command::CloseOneConnection { peer, resp }) => {
                    let closed = peer_conns
                        .get(&peer)
                        .and_then(|c| c.first().copied())
                        .is_some_and(|id| swarm.close_connection(id));
                    let _ = resp.send(closed);
                }
                #[cfg(test)]
                Some(Command::DialAlways(addr)) => {
                    let mut addr = addr;
                    let opts = match addr.pop() {
                        Some(Protocol::P2p(peer)) => DialOpts::peer_id(peer)
                            .addresses(vec![addr])
                            .condition(PeerCondition::Always)
                            .allocate_new_port()
                            .build(),
                        Some(other) => {
                            addr.push(other);
                            addr.into()
                        }
                        None => addr.into(),
                    };
                    if let Err(e) = swarm.dial(opts) {
                        tracing::debug!("explicit dial failed: {e}");
                    }
                }
                #[cfg(test)]
                Some(Command::Unsubscribe(topic)) => {
                    let _ = swarm.behaviour_mut().gossipsub.unsubscribe(&gossipsub::IdentTopic::new(topic));
                }
                #[cfg(test)]
                Some(Command::SkipClock { by, resp }) => {
                    started.skipped += by;
                    refresh_scores(&mut swarm, &heartbeats, &scores, started, &colocated.penalties(&p6_whitelist));
                    let _ = resp.send(());
                }
                #[cfg(test)]
                Some(Command::LocalDht { key, resp }) => {
                    use libp2p::kad::store::RecordStore as _;
                    let key = kad::RecordKey::new(&key);
                    let store = swarm.behaviour_mut().kademlia.store_mut();
                    let value = store.get(&key).map(|r| r.value.clone());
                    let providers = store.providers(&key).into_iter().map(|p| p.provider).collect();
                    let _ = resp.send((value, providers));
                }
                Some(Command::GetRecord { key, resp }) => {
                    let query_id = swarm
                        .behaviour_mut()
                        .kademlia
                        .get_record(kad::RecordKey::new(&key));
                    pending_get.insert(query_id, resp);
                }
            }
        }
    }

}

/// Dial with `opts`, remembering why (A6): the connection's origin decides
/// whether the peer counts towards `OUT_MIN` and what reaches the dialled-OK
/// peer store.
fn dial_tagged(
    swarm: &mut Swarm<NodeBehaviour>,
    outbound: &mut Outbound,
    opts: DialOpts,
    peer: Option<Libp2pPeerId>,
    purpose: DialPurpose,
) -> bool {
    let id = opts.connection_id();
    match swarm.dial(opts) {
        Ok(()) => {
            outbound.dialing(id, peer, purpose);
            true
        }
        Err(e) => {
            tracing::debug!(?purpose, "dial not started: {e}");
            false
        }
    }
}

/// One top-up round (A6 design v5 §1.6–§1.7, [`Outbound::round`]): adopt
/// the drawn candidates that are connected, dial the others.
/// One top-up round. Returns whether the round was short of candidates and
/// a random walk should go out now (at most every
/// [`outbound::SHORTFALL_WALK_EVERY`]; the caller owns the walk queries).
/// [`Node::memory`]'s answer, from the event loop's state.
fn p2p_memory(swarm: &mut Swarm<NodeBehaviour>, received: &ReceivedMessages, gossip: &GossipTraffic) -> P2pMemory {
    let (mut routing_entries, mut routing_bytes) = (0, memory::routing_table_reserve(kad::K_VALUE.get()));
    for bucket in swarm.behaviour_mut().kademlia.kbuckets() {
        for entry in bucket.iter() {
            routing_entries += 1;
            routing_bytes +=
                entry.node.value.iter().map(|a| a.as_ref().len() + gene_store::MULTIADDR_HEAP).sum::<usize>();
        }
    }
    let dht = swarm.behaviour_mut().kademlia.store_mut().memory();
    let (received_messages, received_bytes) = received.lock().map_or((0, 0), |msgs| {
        let bytes = msgs
            .iter()
            .map(|m| size_of::<ReceivedMessage>() + m.topic.len() + m.data.len() + m.source.as_ref().map_or(0, String::len))
            .sum();
        (msgs.len(), bytes)
    });
    let (gossip_messages, gossip_bytes_estimate) = gossip.estimate(Instant::now());
    P2pMemory {
        routing_entries,
        routing_bytes,
        dht_records: dht.records,
        dht_providers: dht.providers,
        dht_bytes: dht.bytes,
        received_messages,
        received_bytes,
        gossip_messages,
        gossip_bytes_estimate,
    }
}

fn top_up(swarm: &mut Swarm<NodeBehaviour>, outbound: &mut Outbound) -> bool {
    if outbound.topup_paused {
        return false;
    }
    let now = Instant::now();
    let me = *swarm.local_peer_id();
    let me_key = kad::KBucketKey::from(me);
    let buckets: Vec<outbound::Bucket> = swarm
        .behaviour_mut()
        .kademlia
        .kbuckets()
        .filter_map(|b| {
            let entries: Vec<_> = b.iter().map(|e| (*e.node.key.preimage(), e.node.value.iter().cloned().collect())).collect();
            let (first, _) = entries.first()?;
            let index = me_key.distance(&kad::KBucketKey::from(*first)).ilog2().unwrap_or(0);
            Some((index, entries))
        })
        .collect();
    let dial = {
        let swarm_ref = &*swarm;
        outbound.round(&me, buckets, |p| swarm_ref.is_connected(p), now, wall_clock_ms())
    };
    for (peer, addrs) in dial {
        // A fresh source port keeps two nodes topping each other up at the
        // same instant from merging into one failed simultaneous-open
        // connection.
        let opts = DialOpts::peer_id(peer)
            .addresses(addrs)
            .condition(PeerCondition::DisconnectedAndNotDialing)
            .allocate_new_port()
            .build();
        if !dial_tagged(swarm, outbound, opts, Some(peer), DialPurpose::TopUp) {
            outbound.topup_not_started(peer, now);
        }
    }
    outbound.shortfall_walk(now)
}

/// Redial a bootstrap node if none is connected and the backoff allows
/// (RFC §8.5 item 1, A6 design v3 §2).
fn keep_bootstrap(swarm: &mut Swarm<NodeBehaviour>, outbound: &mut Outbound) {
    if outbound.keeper_paused || outbound.keeper.is_empty() {
        return;
    }
    let now = Instant::now();
    let connected = outbound.keeper.connected(|p| swarm.is_connected(p));
    let Some((index, addr, peer)) = outbound.keeper.due(now, connected) else {
        return;
    };
    // A fresh source port: redialling from the listen port right after the
    // connection closed reuses the same TCP 4-tuple, which is still in
    // TIME_WAIT, and fails with "address in use" for about 30 s — longer
    // than RFC §8.5 item 1 allows (found by the keeper tests).
    let opts = match peer {
        Some(p) => DialOpts::peer_id(p)
            .addresses(vec![addr])
            .condition(PeerCondition::DisconnectedAndNotDialing)
            .allocate_new_port()
            .build(),
        None => DialOpts::unknown_peer_id().address(addr).allocate_new_port().build(),
    };
    let id = opts.connection_id();
    if dial_tagged(swarm, outbound, opts, peer, DialPurpose::Bootstrap(index)) {
        outbound.keeper.started(id);
    } else {
        outbound.keeper.not_started(now, &mut outbound.rng);
    }
}

/// When the keeper next needs waking: its backoff deadline if one is ahead,
/// else far off (the fallback timer and closed connections cover the rest).
fn keeper_deadline(outbound: &Outbound) -> Instant {
    let now = Instant::now();
    match outbound.keeper.retry_at() {
        Some(at) if at > now => at,
        _ => now + Duration::from_secs(3600),
    }
}

/// Whether `peer` holds a valid proof of registration on this node.
fn registered(desk: &Mutex<HeartbeatDesk>, peer: &Libp2pPeerId) -> bool {
    let now_s = wall_clock_ms() / 1000;
    desk.lock().ok().is_some_and(|d| d.registration(&peer.to_string(), now_s).is_some())
}

/// Who a DHT publisher or provider counts as: its pseudonym if it is validly
/// registered on this node, else its PeerId (A2 design §5.1).
fn holder(desk: Option<&HeartbeatDesk>, peer: &Libp2pPeerId, now_ms: u64) -> Holder {
    match desk.and_then(|d| d.registration(&peer.to_string(), now_ms / 1000)) {
        Some((iss, sub)) => Holder::Registered { iss, sub },
        None => Holder::Anonymous(*peer),
    }
}

fn add_stats(dht: &Mutex<DhtStats>, n: DhtStats) {
    if let Ok(mut d) = dht.lock() {
        d.stored += n.stored;
        d.not_newer += n.not_newer;
        d.rejected += n.rejected;
        d.forgeries += n.forgeries;
        d.providers_stored += n.providers_stored;
        d.providers_bad_key += n.providers_bad_key;
        d.over_budget += n.over_budget;
        d.rate_limited += n.rate_limited;
        d.invalid_results += n.invalid_results;
    }
}

/// What `announce` saw (A2 design §7.1, §10.2), and nothing it did not: an
/// acknowledgement does not prove a node kept the record, and provider
/// records are not acknowledged at all.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AnnounceReport {
    pub gene_id: String,
    /// Peers subscribed to the announcements topic when it was published.
    pub gossip_peers: usize,
    /// Nodes the DHT record was sent to.
    pub record_sent: usize,
    /// Of those, nodes that acknowledged it.
    pub record_acked: usize,
    /// Other nodes that returned a valid copy when read back.
    pub readable_from: usize,
}

/// What one republish observed (A2 design §7.2): the record step of
/// [`AnnounceReport`], without gossip or a read-back.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepublishReport {
    pub gene_id: String,
    /// Nodes the DHT record was sent to.
    pub record_sent: usize,
    /// Of those, nodes that acknowledged it.
    pub record_acked: usize,
}

/// How long each network step of `announce` may take.
const ANNOUNCE_STEP: Duration = Duration::from_secs(3);

/// A handle on a running node that can be moved to another thread, so a
/// search or an announcement runs off the caller's thread (the CLI daemon's
/// control server stays responsive, design §6.2).
#[derive(Clone)]
pub struct NodeHandle {
    cmd_tx: mpsc::UnboundedSender<Command>,
    runtime: tokio::runtime::Handle,
    keypair: Keypair,
}

impl NodeHandle {
    fn ask<T>(&self, command: impl FnOnce(oneshot::Sender<T>) -> Command) -> Result<T, NetworkError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(command(tx))
            .map_err(|_| NetworkError::Transport("event loop is not running".into()))?;
        match self.runtime.block_on(async { tokio::time::timeout(QUERY_TIMEOUT, rx).await }) {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => Err(NetworkError::Transport("event loop dropped the response".into())),
            Err(_) => Err(NetworkError::Timeout),
        }
    }

    /// Search for a v2 gene ID or keywords (A2 design §6, §10.1). Answers
    /// within [`discover::SEARCH_DEADLINE`].
    pub fn search(&self, query: SearchQuery) -> Result<SearchOutcome, NetworkError> {
        self.search_at(query, wall_clock_ms(), discover::SEARCH_DEADLINE)
    }

    /// [`Self::search`] as if the time were `now_ms`, answering within `within`.
    pub(crate) fn search_at(&self, query: SearchQuery, now_ms: u64, within: Duration) -> Result<SearchOutcome, NetworkError> {
        if let SearchQuery::GeneId(g) = &query
            && gene_record::provider_key(g).is_none()
        {
            return Err(NetworkError::NotV2GeneId(g.clone()));
        }
        let deadline = std::time::Instant::now() + within;
        self.ask(|resp| Command::Search { query, now_ms, deadline, resp })
    }

    /// Announce a gene (A2 design §7.1): on gossip, as a signed record in the
    /// DHT, and as a provider; then read the record back.
    pub fn announce(&self, announcement: &super::GeneAnnouncement) -> Result<AnnounceReport, NetworkError> {
        use super::messages::{ANNOUNCEMENTS_TOPIC, encode_announcement};
        let gene_id = announcement.gene_id.clone();
        let provider = gene_record::provider_key(&gene_id).ok_or_else(|| NetworkError::NotV2GeneId(gene_id.clone()))?;
        let value = gene_record::sign_record(&self.keypair, &gene_record::encode_announcement_message(announcement))
            .ok_or_else(|| NetworkError::Config("the node key is not Ed25519".into()))?;
        let key = gene_record::record_key(&gene_id, &self.keypair.public().to_peer_id());
        let closed = |_| NetworkError::Transport("event loop is not running".into());

        self.cmd_tx.send(Command::Subscribe(ANNOUNCEMENTS_TOPIC.into())).map_err(closed)?;
        let gossip_peers = self.ask(Command::AnnouncementReach)?;
        self.cmd_tx
            .send(Command::Publish { topic: ANNOUNCEMENTS_TOPIC.into(), data: encode_announcement(announcement) })
            .map_err(closed)?;

        let (record_sent, record_acked) = self.publish_record(&key, value, provider)?;
        let readable_from = self.ask(|resp| Command::ReadBack {
            key,
            now_ms: wall_clock_ms(),
            deadline: std::time::Instant::now() + ANNOUNCE_STEP,
            resp,
        })?;
        Ok(AnnounceReport { gene_id, gossip_peers, record_sent, record_acked, readable_from })
    }

    /// Republish a gene (A2 design §7.2): the record, signed again with the
    /// announcement's timestamp, and the provider entry. No gossip.
    pub fn republish(&self, announcement: &super::GeneAnnouncement) -> Result<RepublishReport, NetworkError> {
        let gene_id = announcement.gene_id.clone();
        let provider = gene_record::provider_key(&gene_id).ok_or_else(|| NetworkError::NotV2GeneId(gene_id.clone()))?;
        let value = gene_record::sign_record(&self.keypair, &gene_record::encode_announcement_message(announcement))
            .ok_or_else(|| NetworkError::Config("the node key is not Ed25519".into()))?;
        let key = gene_record::record_key(&gene_id, &self.keypair.public().to_peer_id());
        let (record_sent, record_acked) = self.publish_record(&key, value, provider)?;
        Ok(RepublishReport { gene_id, record_sent, record_acked })
    }

    /// Stop announcing a gene in the DHT (A2 design §7.3): stop providing it
    /// and drop this node's own copy of the record. Copies other nodes
    /// stored expire on their own.
    pub fn withdraw(&self, gene_id: &str) -> Result<(), NetworkError> {
        let provider = gene_record::provider_key(gene_id).ok_or_else(|| NetworkError::NotV2GeneId(gene_id.to_owned()))?;
        let record = gene_record::record_key(gene_id, &self.keypair.public().to_peer_id());
        self.ask(|resp| Command::Withdraw { record, provider, resp })
    }

    /// Send the record to the closest peers found, then provide the gene.
    /// Answers how many the record was sent to and how many acknowledged it.
    fn publish_record(&self, key: &[u8], value: Vec<u8>, provider: Vec<u8>) -> Result<(usize, usize), NetworkError> {
        let peers = self.ask(|resp| Command::ClosestPeers {
            key: key.to_vec(),
            deadline: std::time::Instant::now() + ANNOUNCE_STEP,
            resp,
        })?;
        let sent = self.ask(|resp| Command::PutRecordTo {
            key: key.to_vec(),
            value,
            peers,
            deadline: std::time::Instant::now() + ANNOUNCE_STEP,
            resp,
        })??;
        self.ask(|resp| Command::StartProviding { key: provider, resp })??;
        Ok(sent)
    }
}

/// One gene-ID search in flight in the event loop.
struct ActiveSearch {
    discovery: Discovery,
    deadline: std::time::Instant,
    /// Fresh gossip-heard announcements of the gene.
    heard: Vec<(super::GeneAnnouncement, String)>,
    /// The provider query, until its last step.
    providers: Option<kad::QueryId>,
    /// Record lookups running, by query.
    lookups: HashMap<kad::QueryId, Libp2pPeerId>,
    /// Every query this search started.
    queries: Vec<kad::QueryId>,
    /// Callers waiting on this search: identical searches share it.
    waiters: Vec<oneshot::Sender<SearchOutcome>>,
}

/// Start the record lookup of one candidate.
fn start_lookup(
    kademlia: &mut kad::Behaviour<GeneStore>,
    search: &mut ActiveSearch,
    owners: &mut HashMap<kad::QueryId, String>,
    candidate: Libp2pPeerId,
) {
    let id = kademlia.get_record(kad::RecordKey::new(&search.discovery.key_of(&candidate)));
    search.lookups.insert(id, candidate);
    search.queries.push(id);
    owners.insert(id, search.discovery.gene_id.clone());
}

/// Answer everyone waiting on the search for `gene` with what it has, and
/// stop every query it still runs (design §6.2). Returns its queries.
fn finish_search(
    kademlia: &mut kad::Behaviour<GeneStore>,
    searches: &mut HashMap<String, ActiveSearch>,
    owners: &mut HashMap<kad::QueryId, String>,
    heartbeats: &Mutex<HeartbeatDesk>,
    gene: &str,
) -> Vec<kad::QueryId> {
    let Some(search) = searches.remove(gene) else { return Vec::new() };
    let outstanding = search.providers.is_some() || !search.lookups.is_empty();
    for id in &search.queries {
        if let Some(mut q) = kademlia.query_mut(id) {
            q.finish();
        }
        owners.remove(id);
    }
    let found = search.discovery.found().map(|(p, r)| (r.announcement.clone(), p.to_string())).collect::<Vec<_>>();
    let merged = discover::merge(found, search.heard, search.discovery.now_ms);
    let outcome = SearchOutcome {
        hits: with_accounts(merged, heartbeats),
        timed_out: outstanding,
        partial: outstanding || search.discovery.capped,
    };
    for waiter in search.waiters {
        let _ = waiter.send(outcome.clone());
    }
    search.queries
}

/// Attach each publisher's registered account as this node knows it (A1).
fn with_accounts(merged: Vec<(super::GeneAnnouncement, String, HitSource)>, heartbeats: &Mutex<HeartbeatDesk>) -> Vec<SearchHit> {
    let desk = heartbeats.lock().ok();
    let now_s = wall_clock_ms() / 1000;
    merged
        .into_iter()
        .map(|(announcement, publisher, source)| {
            let account = desk
                .as_deref()
                .and_then(|d| d.registration(&publisher, now_s))
                .map(|(iss, sub)| format!("{iss} {sub}"));
            SearchHit { announcement, publisher, source, account }
        })
        .collect()
}

/// One entry per `(gene_id, publisher)`, the newest, from gossip messages
/// validated again against the time they arrived.
fn latest_announcements(messages: &[ReceivedMessage]) -> Vec<(super::GeneAnnouncement, String, u64)> {
    use super::messages::{ANNOUNCEMENTS_TOPIC, Verdict, validate_gossip};
    let mut latest: Vec<(super::GeneAnnouncement, String, u64)> = Vec::new();
    for m in messages {
        let (true, Some(source)) = (m.topic == ANNOUNCEMENTS_TOPIC, m.source.clone()) else { continue };
        let Verdict::Accept(ann) = validate_gossip(&m.data, Some(&source), m.received_at_ms) else {
            continue;
        };
        match latest.iter_mut().find(|(a, s, _)| a.gene_id == ann.gene_id && *s == source) {
            // A newer announcement brings its own arrival time; the same one
            // again keeps the first arrival.
            Some(slot) if slot.0.timestamp_ms < ann.timestamp_ms => *slot = (ann, source, m.received_at_ms),
            Some(slot) if slot.0.timestamp_ms == ann.timestamp_ms => slot.0 = ann,
            Some(_) => {}
            None => latest.push((ann, source, m.received_at_ms)),
        }
    }
    latest
}

/// Monotonic time since the event loop started, the clock the A1 forgery
/// window runs on. Tests skip it forward to see a 24-hour window close.
#[derive(Clone, Copy)]
struct MonoClock {
    started: std::time::Instant,
    skipped: Duration,
}

impl MonoClock {
    fn elapsed(&self) -> Duration {
        self.started.elapsed() + self.skipped
    }
}

/// This node's heartbeat as of now.
fn own_heartbeat(started: MonoClock, attestation: &Arc<Mutex<Option<String>>>) -> Vec<u8> {
    let token = attestation.lock().ok().and_then(|a| a.clone()).unwrap_or_default();
    heartbeat::encode_heartbeat(&WireNodeHeartbeat {
        // The network layer holds no gene store of its own yet, so a node
        // claims none rather than a number nothing backs.
        genes_hosted: 0,
        uptime_seconds: started.elapsed().as_secs(),
        rotifer_version: env!("CARGO_PKG_VERSION").into(),
        bindings: Vec::new(),
        cloud_attestation: token.into_bytes(),
        timestamp_ms: wall_clock_ms(),
    })
}

/// Set every connected peer's GossipSub application score from the heartbeat
/// desk, and record the resulting scores for [`Node::peer_score`].
///
/// A peer whose PoR score is at or below the graylist threshold is blocked
/// and disconnected, whatever the cause (A2 §8.2); a blocked peer is let back
/// in once its score rises, which for a forgery is when the 24-hour window
/// closes, so no block outlasts it. `same_ip` is each peer's P6
/// ([`Colocation::penalties`]): it goes into P5 with the PoR score but never
/// into the block decision ([`p5_and_block`]).
fn refresh_scores(
    swarm: &mut Swarm<NodeBehaviour>,
    desk: &Mutex<HeartbeatDesk>,
    scores: &Mutex<HashMap<String, f64>>,
    started: MonoClock,
    same_ip: &HashMap<Libp2pPeerId, f64>,
) {
    let connected: Vec<Libp2pPeerId> = swarm.connected_peers().copied().collect();
    let names: Vec<String> = connected.iter().map(|p| p.to_string()).collect();
    let blocked: Vec<Libp2pPeerId> = swarm.behaviour().blocked.blocked_peers().iter().copied().collect();
    let blocked_names: Vec<String> = blocked.iter().map(|p| p.to_string()).collect();
    let (now_ms, mono_ms) = (wall_clock_ms(), started.elapsed().as_millis() as u64);
    // Blocked peers are scored on their own, so one that is not connected
    // cannot take a registered bonus from one that is.
    let (app, blocked_app) = match desk.lock() {
        Ok(d) => (
            d.scores(names.iter().map(String::as_str), now_ms, mono_ms),
            d.scores(blocked_names.iter().map(String::as_str), now_ms, mono_ms),
        ),
        Err(_) => return,
    };
    let graylist = peer_score_params().1.graylist_threshold;
    let behaviour = swarm.behaviour_mut();
    let mut now = HashMap::with_capacity(connected.len());
    for (peer, (name, por_score)) in connected.iter().zip(app) {
        let (p5, block) = p5_and_block(por_score, same_ip.get(peer).copied().unwrap_or(0.0), graylist);
        behaviour.gossipsub.set_application_score(peer, p5);
        if let Some(total) = behaviour.gossipsub.peer_score(peer) {
            now.insert(name.to_string(), total);
        }
        if block {
            behaviour.blocked.block_peer(*peer);
        }
    }
    for (peer, (_, score)) in blocked.iter().zip(blocked_app) {
        if score > graylist {
            behaviour.blocked.unblock_peer(*peer);
        }
    }
    if let Ok(mut s) = scores.lock() {
        *s = now;
    }
}

/// A peer's application score (P5) and whether to block it, from its PoR
/// score and its same-IP penalty (K10, T-158). P5 is PoR + P6, scaled so that
/// P6 counts at weight 1 whatever [`por::APP_SPECIFIC_WEIGHT`] is; blocking
/// is the PoR part alone, so sharing an IP never disconnects a peer (A6
/// design v3 §3: P6 only affects gossip).
fn p5_and_block(por_score: f64, same_ip: f64, graylist: f64) -> (f64, bool) {
    (por_score + same_ip / por::APP_SPECIFIC_WEIGHT, por_score <= graylist)
}

/// Least time between two score refreshes asked for by connection events.
const SCORE_REFRESH_MIN_GAP: Duration = Duration::from_secs(1);

/// Connection events ask for a score refresh, because the same-IP penalty
/// follows connections; this caps them at one per [`SCORE_REFRESH_MIN_GAP`]
/// (CEO, T-158), so a peer opening and closing connections in a loop cannot
/// make the node rescore everyone on every one. An event inside the gap is
/// held and answered by one refresh at its end, so P6 lags a connection
/// change by at most the gap. The periodic refresh is separate.
#[derive(Default)]
struct ScoreRefreshGate {
    last: Option<Instant>,
    held: bool,
}

impl ScoreRefreshGate {
    /// A connection opened or closed at `now`: refresh at once?
    fn poke(&mut self, now: Instant) -> bool {
        match self.last {
            Some(last) if now.saturating_duration_since(last) < SCORE_REFRESH_MIN_GAP => {
                self.held = true;
                false
            }
            _ => {
                self.last = Some(now);
                self.held = false;
                true
            }
        }
    }

    /// When the held refresh is due, if one is held.
    fn due(&self) -> Option<Instant> {
        self.last.filter(|_| self.held).map(|last| last + SCORE_REFRESH_MIN_GAP)
    }

    /// The held refresh's time may have come: refresh now?
    fn fire(&mut self, now: Instant) -> bool {
        match self.due() {
            Some(due) if now >= due => {
                self.last = Some(now);
                self.held = false;
                true
            }
            _ => false,
        }
    }
}

/// Fetch an issuer's keys on the blocking pool and hand the result back to
/// the event loop.
fn spawn_jwks_fetch(job: FetchJob, tx: &mpsc::UnboundedSender<(FetchJob, Result<Fetched, String>)>) {
    let tx = tx.clone();
    tokio::task::spawn_blocking(move || {
        let result = por::fetch_jwks(&job.url);
        let _ = tx.send((job, result));
    });
}

/// Hold an address we dialled until Identify says whether the peer speaks
/// Rotifer's DHT (at most `KAD_ADDRS_PER_PEER` per peer).
fn note_unconfirmed_dial(unconfirmed: &mut HashMap<Libp2pPeerId, Vec<Multiaddr>>, peer: Libp2pPeerId, addr: Multiaddr) {
    let held = unconfirmed.entry(peer).or_default();
    if held.len() < KAD_ADDRS_PER_PEER && !held.contains(&addr) {
        held.push(addr);
    }
}

/// The heard-of level of the peer store records only peers that speak
/// Rotifer's DHT (CEO 〔T-156〕). At startup that level feeds the routing
/// table (design v5 §1.6), and top-up draws from the routing table, so a
/// peer that does not answer Kademlia would only be a candidate that never
/// helps a lookup. When Identify reports a peer, its held dialled addresses
/// and its listen addresses are recorded if it speaks the DHT; otherwise
/// they are dropped, along with anything recorded for it before.
fn record_heard_of(
    met: &mut Vec<String>,
    unconfirmed: &mut HashMap<Libp2pPeerId, Vec<Multiaddr>>,
    peer: &Libp2pPeerId,
    speaks_dht: bool,
    listen_addrs: &[Multiaddr],
) {
    let dialled = unconfirmed.remove(peer).unwrap_or_default();
    if !speaks_dht {
        let suffix = format!("/p2p/{peer}");
        met.retain(|a| !a.ends_with(&suffix));
        return;
    }
    for addr in dialled.iter().chain(listen_addrs) {
        remember(met, addr, peer);
    }
}

/// Record a peer address in dialable form (`<transport>/p2p/<peer-id>`, the same
/// syntax as `--bootstrap`), skipping duplicates. Addresses that already carry a
/// `/p2p/` component are kept as-is so the suffix is never doubled.
fn remember(met: &mut Vec<String>, addr: &Multiaddr, peer_id: &Libp2pPeerId) {
    let text = addr.to_string();
    let dialable = if text.contains("/p2p/") {
        text
    } else {
        format!("{text}/p2p/{peer_id}")
    };
    if !met.contains(&dialable) {
        met.push(dialable);
    }
}

/// Write the dialled-OK entries beside the peer store (atomic, private).
fn persist_dialed(peers_path: &Path, entries: &[DialedEntry]) -> std::io::Result<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let path = peerstore::dialed_path(peers_path);
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    write_atomic_private(&path, peerstore::encode_dialed(entries).as_bytes())
}

/// Write remembered peers to disk (atomic, same durability as the identity file).
fn persist_peers(path: &Path, addrs: &[String]) -> std::io::Result<()> {
    if addrs.is_empty() {
        return Ok(());
    }
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    write_atomic_private(path, peerstore::encode(addrs).as_bytes())
}

#[cfg(test)]
#[allow(non_snake_case)]
mod tests {
    use super::*;

    /// Gossip topics and the Identify version string move together (ADR-340
    /// D3): every registered topic sits under the version a peer identifies by.
    #[test]
    fn registered_topics_share_the_identify_version() {
        for (topic, _) in super::super::messages::TOPIC_VALIDATORS {
            assert!(
                topic.starts_with(&format!("{IDENTIFY_PROTOCOL_VERSION}/")),
                "{topic} is not under {IDENTIFY_PROTOCOL_VERSION}"
            );
        }
    }

    fn cfg(port: u16) -> NetworkConfig {
        NetworkConfig {
            listen_port: port,
            enabled: true,
            ..Default::default()
        }
    }

    // T-237: the consent prompt shows a PeerId before anything is written.

    #[test]
    fn pending_identity_writes_nothing_until_persisted_and_writes_the_key_it_showed() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join(".rotifer").join("identity.pem");
        let mut pending = PendingIdentity::at(&path).expect("pending identity");
        let shown = pending.peer_id();
        assert!(!pending.is_on_disk());
        assert!(!path.exists(), "nothing may be written before persist");
        assert_eq!(pending.peer_id(), shown, "the shown PeerId is stable");

        let written = pending.persist().expect("persist");
        assert_eq!(written, shown, "persist returns the PeerId read back from the file");
        let reread = PendingIdentity::at(&path).expect("re-read");
        assert!(reread.is_on_disk());
        assert_eq!(reread.peer_id(), shown, "the key on disk is the key that was shown");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // A starting node loads the very same key.
        assert_eq!(load_or_generate_keypair(&path).unwrap().public().to_peer_id(), shown);
    }

    #[test]
    fn pending_identity_reads_an_existing_key_and_leaves_the_file_alone() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("identity.pem");
        let existing = Keypair::generate_ed25519();
        write_identity(&path, &existing).unwrap();
        let before = std::fs::read(&path).unwrap();
        let mtime = std::fs::metadata(&path).unwrap().modified().unwrap();

        let mut pending = PendingIdentity::at(&path).expect("pending identity");
        assert!(pending.is_on_disk());
        assert_eq!(pending.peer_id(), existing.public().to_peer_id());
        assert_eq!(pending.persist().unwrap(), existing.public().to_peer_id());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), mtime);
    }

    #[test]
    fn pending_identity_keeps_a_key_written_meanwhile() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("identity.pem");
        let mut pending = PendingIdentity::at(&path).expect("pending identity");
        // Another process (say, a node started meanwhile) writes its own key.
        let other = Keypair::generate_ed25519();
        write_identity(&path, &other).unwrap();
        assert_eq!(pending.persist().unwrap(), other.public().to_peer_id(), "the key on disk wins");
        assert_eq!(load_or_generate_keypair(&path).unwrap().public().to_peer_id(), other.public().to_peer_id());
    }

    // -----------------------------------------------------------------
    // A.1.1 — SwarmBuilder default config starts
    // -----------------------------------------------------------------
    #[test]
    fn A_1_1_swarm_builder_default_config_starts() {
        let node_dir = tempfile::tempdir().expect("temp dir");
        let mut node = isolated(&node_dir, cfg(0)).expect("A.1.1 — default config must build a swarm");
        node.start().expect("A.1.1 — swarm must start");
        assert!(
            !node.listen_addrs().is_empty(),
            "must allocate a listen address"
        );
    }

    // -----------------------------------------------------------------
    // A.1.2 — Custom port listen + bind error on conflict
    // -----------------------------------------------------------------
    #[test]
    fn A_1_2_custom_port_listen() {
        let node_dir = tempfile::tempdir().expect("temp dir");
        let mut node = isolated(&node_dir, cfg(9878)).expect("A.1.2 — custom port must build");
        node.start().expect("A.1.2 — port 9878 must bind");
        assert!(
            node.listen_addrs().iter().any(|a| a.contains("9878")),
            "listen address must contain 9878"
        );
    }

    #[test]
    fn A_1_2_port_already_in_use_returns_transport_error() {
        let first_dir = tempfile::tempdir().expect("temp dir");
        let mut first = isolated(&first_dir, cfg(9879)).expect("A.1.2 — first node builds");
        first.start().expect("A.1.2 — first node starts");

        let second_dir = tempfile::tempdir().expect("temp dir");
        let mut second = isolated(&second_dir, cfg(9879)).expect("A.1.2 — second build is ok");
        let err = second.start().expect_err("A.1.2 — second start must fail");
        assert!(matches!(err, NetworkError::Transport(_)));
    }

    // -----------------------------------------------------------------
    // A.1.3 — Graceful shutdown releases the port
    // -----------------------------------------------------------------
    #[test]
    fn A_1_3_drop_releases_port() {
        let port = 9880;
        {
            let a_dir = tempfile::tempdir().expect("temp dir");
            let mut a = isolated(&a_dir, cfg(port)).expect("A.1.3 — first build");
            a.start().expect("A.1.3 — first start");
        }
        // Port should now be free again.
        let b_dir = tempfile::tempdir().expect("temp dir");
        let mut b = isolated(&b_dir, cfg(port)).expect("A.1.3 — second build");
        b.start()
            .expect("A.1.3 — second start must succeed after drop");
    }

    // -----------------------------------------------------------------
    // A.1.4 — Keypair persistence at ~/.rotifer/identity.pem (file mode 0600)
    // -----------------------------------------------------------------
    #[test]
    fn A_1_4_keypair_persistence_first_run_generates() {
        let tmp = std::env::temp_dir().join("rotifer-test-identity.pem");
        let _ = std::fs::remove_file(&tmp);

        let _node = Node::with_keypair_path(cfg(0), tmp.clone())
            .expect("A.1.4 — first run must generate keypair");
        assert!(tmp.is_file(), "keypair file must exist after first run");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&tmp).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "keypair file must be mode 0600");
        }

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn A_1_4_keypair_persistence_second_run_reuses() {
        let tmp = std::env::temp_dir().join("rotifer-test-identity-reuse.pem");
        let _ = std::fs::remove_file(&tmp);

        let n1 = Node::with_keypair_path(cfg(0), tmp.clone()).expect("first run");
        let id1 = n1.local_peer_id();
        let n2 = Node::with_keypair_path(cfg(0), tmp.clone()).expect("second run");
        let id2 = n2.local_peer_id();

        assert_eq!(
            id1.0, id2.0,
            "PeerId must persist across runs (same keypair)"
        );
        let _ = std::fs::remove_file(&tmp);
    }

    // -----------------------------------------------------------------
    // A.1.5 — PeerId is deterministic from the keypair
    // -----------------------------------------------------------------
    #[test]
    fn A_1_5_peer_id_deterministic_from_keypair() {
        let path = std::env::temp_dir().join("rotifer-test-determinism.pem");
        let _ = std::fs::remove_file(&path);

        let n1 = Node::with_keypair_path(cfg(0), path.clone()).expect("first build");
        let id1 = n1.local_peer_id();
        drop(n1);

        let n2 = Node::with_keypair_path(cfg(0), path.clone()).expect("second build");
        let id2 = n2.local_peer_id();

        assert_eq!(id1.0, id2.0, "same keypair → same PeerId");
        let _ = std::fs::remove_file(&path);
    }

    // -----------------------------------------------------------------
    // A.1.6 — mDNS auto-discovery (≤3s) between two co-process nodes
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "A.1.6 integration: real mDNS multicast on a non-loopback interface — enable the p2p-integration feature or run with --ignored"
    )]
    fn A_1_6_two_nodes_mdns_self_discover_within_3s() {
        // No bootstrap, no peer store: mDNS is the only way these two can meet.
        // They listen on 0.0.0.0 because mDNS announces a node at the source
        // IP of its multicast packet, never at loopback (see mdns_should_run).
        let dir = tempfile::tempdir().expect("temp dir");
        let start = |name: &str| {
            let c = NetworkConfig { listen_host: "0.0.0.0".into(), ..cfg(0) };
            let mut node = Node::with_paths(
                c,
                dir.path().join(format!("{name}.pem")),
                dir.path().join(format!("{name}-peers.json")),
            )
            .expect("A.1.6 — build");
            node.start().expect("A.1.6 — start");
            assert!(
                node.mdns_active(),
                "A.1.6 — mDNS did not start: this host has no multicast-capable non-loopback interface"
            );
            node
        };
        let a = start("a");
        let b = start("b");
        let (a_peer, b_peer) = (a.local_peer_id().0, b.local_peer_id().0);
        assert_ne!(a_peer, b_peer, "nodes must have distinct PeerIds");

        // A.1.6 bound: both sides see the other's mDNS announcement within 3s.
        let started = std::time::Instant::now();
        let deadline = started + Duration::from_secs(3);
        loop {
            let a_saw_b = a.mdns_peers().contains(&b_peer);
            let b_saw_a = b.mdns_peers().contains(&a_peer);
            if a_saw_b && b_saw_a {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "A.1.6 — no mutual mDNS discovery within 3s (a_saw_b={a_saw_b}, b_saw_a={b_saw_a})"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        eprintln!("A.1.6 — mutual mDNS discovery after {:?}", started.elapsed());

        // RFC §5.1.1 steps 1–2: the discovery turns into an authenticated
        // connection — each side completes Identify with the other.
        await_peer(&a, &b_peer, "A.1.6 — A never identified B after mDNS discovery");
        await_peer(&b, &a_peer, "A.1.6 — B never identified A after mDNS discovery");
        eprintln!("A.1.6 — mutual Identify after {:?}", started.elapsed());
    }

    // -----------------------------------------------------------------
    // mDNS only runs on a non-loopback listen interface (RFC §5.1, §8.7)
    // -----------------------------------------------------------------
    #[test]
    fn mdns_runs_only_on_a_non_loopback_listen_host() {
        assert!(mdns_should_run(true, "0.0.0.0"));
        assert!(mdns_should_run(true, "192.168.1.20"));
        assert!(!mdns_should_run(true, "127.0.0.1"), "loopback would be announced at an unreachable LAN address");
        assert!(!mdns_should_run(true, "::1"));
        assert!(!mdns_should_run(true, "not-an-ip"));
        assert!(!mdns_should_run(false, "0.0.0.0"), "disabled means disabled");
    }

    #[test]
    fn mdns_timing_follows_rfc_5_1_1() {
        let c = mdns_config();
        assert_eq!(c.query_interval, Duration::from_secs(30));
        assert_eq!(c.ttl, Duration::from_secs(120));
        assert!(!c.enable_ipv6);
    }

    #[test]
    fn loopback_node_does_not_run_mdns() {
        // The default node (127.0.0.1) asked for mDNS but must not run it.
        let dir = tempfile::tempdir().expect("temp dir");
        let c = NetworkConfig { mdns_enabled: true, ..cfg(0) };
        let mut node = Node::with_keypair_path(c, dir.path().join("id.pem")).expect("build");
        node.start().expect("start");
        assert!(!node.mdns_active());
        assert!(node.mdns_peers().is_empty());
    }

    #[test]
    fn publish_refuses_topics_without_a_validator() {
        use super::super::messages::ANNOUNCEMENTS_TOPIC;
        // A started node, so a refusal can only come from the topic check.
        let dir = tempfile::tempdir().expect("temp dir");
        let mut node = Node::with_keypair_path(cfg(0), dir.path().join("id.pem")).expect("build");
        node.start().expect("start");
        // ADR-340 D6: the pre-freeze JSON topic is never written. The others
        // have no validator, so every Rotifer node would ignore them.
        for topic in [
            "/rotifer/announcements",
            "/rotifer/announcements/text",
            "/rotifer/p2p/1/unregistered",
            "",
        ] {
            match node.publish(topic, b"x") {
                Err(NetworkError::UnregisteredTopic(t)) => assert_eq!(t, topic),
                other => panic!("publish on {topic:?} must be refused as unregistered, got {other:?}"),
            }
        }
        node.publish(ANNOUNCEMENTS_TOPIC, b"x").expect("the registered topic is allowed");
        node.publish(HEARTBEATS_TOPIC, b"x").expect("the heartbeats topic is registered too (ADR-300)");
    }

    // -----------------------------------------------------------------
    // With mDNS switched off, LAN nodes stay strangers (RFC §5.1.2)
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "integration: mDNS off-switch on a non-loopback interface — enable the p2p-integration feature or run with --ignored"
    )]
    fn mdns_disabled_nodes_do_not_discover_each_other() {
        let dir = tempfile::tempdir().expect("temp dir");
        let start = |name: &str| {
            let c = NetworkConfig { listen_host: "0.0.0.0".into(), mdns_enabled: false, ..cfg(0) };
            let mut node = Node::with_paths(
                c,
                dir.path().join(format!("{name}.pem")),
                dir.path().join(format!("{name}-peers.json")),
            )
            .expect("build");
            node.start().expect("start");
            assert!(!node.mdns_active(), "mdns_enabled: false must keep mDNS off");
            node
        };
        let a = start("a");
        let b = start("b");
        // Three times the window A.1.6 needs for discovery to happen at all.
        std::thread::sleep(Duration::from_secs(9));
        assert!(a.mdns_peers().is_empty() && b.mdns_peers().is_empty());
        assert!(!a.identified_peers().contains(&b.local_peer_id().0));
        assert!(!b.identified_peers().contains(&a.local_peer_id().0));
    }

    // -----------------------------------------------------------------
    // A libp2p node that is not a Rotifer node is dropped after Identify
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "integration: non-Rotifer libp2p peer over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn non_rotifer_peer_is_dropped_after_identify() {
        use libp2p::swarm::NetworkBehaviour;

        // What an IPFS node answering our mDNS query looks like to us: plain
        // libp2p, Kademlia on the shared default protocol, a foreign Identify
        // version.
        #[derive(NetworkBehaviour)]
        struct Foreign {
            identify: identify::Behaviour,
            kademlia: kad::Behaviour<kad::store::MemoryStore>,
        }

        let dir = tempfile::tempdir().expect("temp dir");
        let mut node = Node::with_paths(cfg(0), dir.path().join("id.pem"), dir.path().join("peers.json"))
            .expect("build");
        node.start().expect("start");
        let target: Multiaddr = format!("{}/p2p/{}", node.listen_addrs()[0], node.local_peer_id().0)
            .parse()
            .expect("dialable addr");

        let rt = tokio::runtime::Runtime::new().expect("runtime");
        let (foreign_peer, closed, closed_after) = rt.block_on(async {
            let mut swarm = libp2p::SwarmBuilder::with_new_identity()
                .with_tokio()
                .with_tcp(
                    libp2p::tcp::Config::default(),
                    libp2p::noise::Config::new,
                    libp2p::yamux::Config::default,
                )
                .expect("tcp")
                .with_behaviour(|key| {
                    let id = key.public().to_peer_id();
                    let mut kademlia = kad::Behaviour::new(id, kad::store::MemoryStore::new(id));
                    kademlia.set_mode(Some(kad::Mode::Server));
                    Foreign {
                        identify: identify::Behaviour::new(identify::Config::new(
                            "/ipfs/0.1.0".into(),
                            key.public(),
                        )),
                        kademlia,
                    }
                })
                .expect("behaviour")
                .build();
            let me = *swarm.local_peer_id();
            swarm.dial(target).expect("dial");
            let mut connected_at = None;
            let closed_after = tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    match swarm.select_next_some().await {
                        SwarmEvent::ConnectionEstablished { .. } => {
                            connected_at.get_or_insert_with(std::time::Instant::now);
                        }
                        SwarmEvent::ConnectionClosed { num_established: 0, .. } if connected_at.is_some() => {
                            return connected_at.map(|t| t.elapsed());
                        }
                        _ => {}
                    }
                }
            })
            .await
            .unwrap_or(None);
            (me.to_string(), closed_after.is_some(), closed_after)
        });

        assert!(closed, "the Rotifer node must hang up on a non-Rotifer peer");
        // libp2p closes an idle connection after 10 s (the swarm default; neither
        // side changes it), so a hang-up that slow could be idleness, not the
        // guard. Identify completes in milliseconds; 5 s is half the idle timeout.
        let closed_after = closed_after.expect("closed");
        assert!(
            closed_after < Duration::from_secs(5),
            "the guard must hang up right after Identify, not leave it to the 10 s idle timeout (closed after {closed_after:?})"
        );
        assert_eq!(node.foreign_peers_dropped(), 1);
        assert!(!node.identified_peers().contains(&foreign_peer));
        assert!(!node.discovered_peers().contains(&foreign_peer));
        let _ = node.stop();
        assert!(
            peerstore::load(&dir.path().join("peers.json")).iter().all(|a| !a.contains(&foreign_peer)),
            "a non-Rotifer peer must not be remembered"
        );
    }

    // -----------------------------------------------------------------
    // A.1.7 — 0.0.0.0 vs 127.0.0.1 bind semantics
    // -----------------------------------------------------------------
    #[test]
    fn A_1_7_bind_loopback_rejects_external() {
        let mut c = cfg(0);
        c.bootstrap_peers = vec!["/ip4/127.0.0.1/tcp/0".into()];
        let node_dir = tempfile::tempdir().expect("temp dir");
        let mut node = isolated(&node_dir, c).expect("A.1.7 — loopback build");
        node.start().expect("A.1.7 — loopback bind");
        assert!(node.listen_addrs().iter().all(|a| !a.contains("0.0.0.0")));
    }

    // -----------------------------------------------------------------
    // A.1.8 — Bootstrap peer unreachable → graceful degradation
    // -----------------------------------------------------------------
    #[test]
    fn A_1_8_unreachable_bootstrap_does_not_panic() {
        let mut c = cfg(0);
        c.bootstrap_peers = vec![
            "/dns4/no-such-host.invalid/tcp/9878".into(),
            "not-a-valid-multiaddr".into(),
        ];
        let node_dir = tempfile::tempdir().expect("temp dir");
        let mut node = isolated(&node_dir, c).expect("A.1.8 — build with unreachable bootstrap");
        // Should not panic — should return Ok with empty peer set.
        node.start()
            .expect("A.1.8 — start must succeed with unreachable bootstrap");
    }

    // -----------------------------------------------------------------
    // A.1.9 — Second swarm on a busy port returns Err while leaving the first alone
    // -----------------------------------------------------------------
    #[test]
    fn A_1_9_port_conflict_isolation() {
        let port = 9881;
        let first_dir = tempfile::tempdir().expect("temp dir");
        let mut first = isolated(&first_dir, cfg(port)).expect("A.1.9 — first build");
        first.start().expect("A.1.9 — first start");

        let second_dir = tempfile::tempdir().expect("temp dir");
        let mut second = isolated(&second_dir, cfg(port)).expect("A.1.9 — second build");
        let err = second.start().expect_err("A.1.9 — second start must fail");
        assert!(matches!(err, NetworkError::Transport(_)));

        // First must still be listening.
        assert!(
            !first.listen_addrs().is_empty(),
            "first listener must survive"
        );
    }

    // -----------------------------------------------------------------
    // A.1.10 — Identify protocol version is Rotifer-namespaced (ADR-304)
    // -----------------------------------------------------------------
    #[test]
    fn a_1_10_identify_protocol_version_namespaced() {
        // Peers compare this string to detect protocol-incompatible nodes; it
        // must stay Rotifer-namespaced so a stray libp2p node isn't mistaken for
        // a Rotifer peer.
        assert!(
            IDENTIFY_PROTOCOL_VERSION.starts_with("/rotifer/"),
            "identify protocol version must be /rotifer/-namespaced, got {IDENTIFY_PROTOCOL_VERSION}"
        );
    }

    // -----------------------------------------------------------------
    // Replay inside the freshness window is de-duplicated by GossipSub
    // -----------------------------------------------------------------
    #[test]
    fn gossip_duplicate_cache_spans_the_replay_window() {
        let window = Duration::from_secs(2 * super::super::messages::MAX_TIMESTAMP_SKEW_SECS);
        assert!(
            gossipsub_config().duplicate_cache_time() >= window,
            "a re-injected message still inside the timestamp window must hit the duplicate cache"
        );
    }

    // -----------------------------------------------------------------
    // Inbound message buffer is bounded (many identities, each under the
    // per-peer rate limit, must not grow memory without limit)
    // -----------------------------------------------------------------
    #[test]
    fn received_buffer_is_bounded_and_drops_oldest() {
        let mut buf = Vec::new();
        for i in 0..10u8 {
            push_bounded(
                &mut buf,
                ReceivedMessage { topic: "t".into(), data: vec![i], source: None, received_at_ms: 0, via: String::new(), via_mesh: false },
                4,
            );
        }
        assert_eq!(buf.len(), 4);
        assert_eq!(buf.first().unwrap().data, vec![6], "oldest entries are evicted first");
        assert_eq!(buf.last().unwrap().data, vec![9]);
    }

    /// T-252: each kept announcement carries when it arrived. A newer one
    /// from the same publisher replaces it with its own arrival time; the
    /// same announcement arriving again keeps the first; another publisher's
    /// copy of the gene has its own.
    #[test]
    fn latest_announcements_keep_the_arrival_time_of_what_they_show() {
        use super::super::messages::{ANNOUNCEMENTS_TOPIC, encode_announcement};
        const T: u64 = 1_760_000_000_000;
        let ann = |ts: u64, version: &str| super::super::GeneAnnouncement {
            gene_id: format!("v2:{}", "ab".repeat(32)),
            name: "math.sort".into(),
            domain: "math".into(),
            fidelity: "Native".into(),
            ir_spec: "0.2.0".into(),
            version: version.into(),
            timestamp_ms: ts,
        };
        let msg = |a: &super::super::GeneAnnouncement, source: &str, at: u64| ReceivedMessage {
            topic: ANNOUNCEMENTS_TOPIC.into(),
            data: encode_announcement(a),
            source: Some(source.into()),
            received_at_ms: at,
            via: String::new(),
            via_mesh: false,
        };
        let first = ann(T, "1.0.0");
        let newer = ann(T + 5_000, "1.0.1");
        let messages = vec![
            msg(&first, "12D3KooWpublisherA", T + 40),
            msg(&first, "12D3KooWpublisherA", T + 900),
            msg(&first, "12D3KooWpublisherB", T + 70),
            msg(&newer, "12D3KooWpublisherB", T + 5_030),
        ];
        let got = latest_announcements(&messages);
        let a: Vec<_> = got.iter().filter(|(_, p, _)| p == "12D3KooWpublisherA").collect();
        let b: Vec<_> = got.iter().filter(|(_, p, _)| p == "12D3KooWpublisherB").collect();
        assert_eq!(got.len(), 2, "{got:?}");
        assert_eq!((a[0].0.version.as_str(), a[0].2), ("1.0.0", T + 40), "the same announcement again keeps the first arrival");
        assert_eq!((b[0].0.version.as_str(), b[0].2), ("1.0.1", T + 5_030), "a newer one brings its own arrival");
    }

    // -----------------------------------------------------------------
    // A.1.11 — Connection-limit defaults are internally consistent (ADR-304)
    // -----------------------------------------------------------------
    #[test]
    fn a_1_11_connection_limits_are_conservative() {
        // A per-peer / inbound / outbound cap above the total would defeat the
        // OOM guard; memory percentage must be a valid fraction. The cap
        // invariants are over `const`s, so enforce them at compile time — a bad
        // default fails the build rather than only this test.
        const { assert!(MAX_ESTABLISHED_PER_PEER <= MAX_ESTABLISHED) };
        const { assert!(MAX_ESTABLISHED_INCOMING <= MAX_ESTABLISHED) };
        const { assert!(MAX_ESTABLISHED_OUTGOING <= MAX_ESTABLISHED) };
        assert!((0.0..=1.0).contains(&MAX_MEMORY_PERCENTAGE));
    }

    // =================================================================
    // Multi-node integration tests — real libp2p over loopback.
    // `#[ignore]`d by default (kept out of the fast default `cargo test`); run
    // locally with `--ignored`, or in CI via the `p2p-integration` feature:
    // `cargo test --features p2p-integration -- --test-threads=1` (serial, to
    // avoid the shared fixed-port / identity-file contention between them).
    //
    // Deferred multi-node / security scenarios (no harness yet) tracked for
    // follow-up — these were the ignored placeholders in the removed
    // discovery/gossip modules:
    //   - mDNS auto-discovery (needs real multicast; loopback carries none)
    //   - network-partition recovery (needs a disconnect/reconnect harness)
    //   - gossip peer-scoring / graylisting repeat forgers
    //   - gossip flood rate-limiting; search request/response pairing
    //   - adversarial suite: Sybil / Eclipse / flood / forged announcement /
    //     MITM / node spoofing
    // =================================================================

    // -----------------------------------------------------------------
    // Two-node Kademlia discovery over loopback (integration)
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "two-node integration: real kad discovery over loopback — enable the p2p-integration feature or run with --ignored")]
    fn two_nodes_discover_via_kademlia() {
        // Distinct identity files so the two nodes get distinct PeerIds
        // (Node::new would share the default identity path).
        let a_id = std::env::temp_dir().join("rotifer-2node-a.pem");
        let b_id = std::env::temp_dir().join("rotifer-2node-b.pem");
        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);

        // Node A: listener with no bootstrap peers.
        let mut cfg_a = cfg(0);
        cfg_a.bootstrap_peers = vec![];
        let mut a = Node::with_keypair_path(cfg_a, a_id.clone()).expect("A build");
        a.start().expect("A start");
        let a_addr = a
            .listen_addrs()
            .into_iter()
            .next()
            .expect("A must have a listen address");
        let a_peer = a.local_peer_id().0;

        // Node B: bootstraps from A's address.
        let mut cfg_b = cfg(0);
        cfg_b.bootstrap_peers = vec![a_addr];
        let mut b = Node::with_keypair_path(cfg_b, b_id.clone()).expect("B build");
        b.start().expect("B start");
        assert_ne!(a_peer, b.local_peer_id().0, "nodes must have distinct PeerIds");

        // Poll until B's Kademlia routing table holds A (discovery is async).
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if b.discovered_peers().iter().any(|p| p == &a_peer) {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "B did not discover A via Kademlia within 10s"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }

        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);
    }

    // -----------------------------------------------------------------
    // Remembered peers survive a restart and remove the bootstrap dependency
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "two-node integration: peer-store reconnect over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn remembered_peers_let_a_restart_reconnect_without_bootstrap() {
        // The point of the peer store: B meets A once *using* bootstrap, then
        // restarts with an empty bootstrap list and still finds A. Without
        // persistence this is impossible — which is precisely what makes a
        // bootstrap node a single point of failure.
        let dir = std::env::temp_dir().join("rotifer-peerstore-reconnect");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let a_id = dir.join("a-identity.pem");
        let b_id = dir.join("b-identity.pem");
        let b_store = dir.join("b-peers.json");

        // Node A listens on a fixed port so it is at the same address after
        // B restarts (an OS-allocated port would change and defeat the test).
        let a_port = 39871;
        let mut cfg_a = cfg(a_port);
        cfg_a.bootstrap_peers = vec![];
        let mut a = Node::with_paths(cfg_a, a_id.clone(), dir.join("a-peers.json"))
            .expect("A build");
        a.start().expect("A start");
        let a_peer = a.local_peer_id().0;
        let a_addr = a
            .listen_addrs()
            .into_iter()
            .next()
            .expect("A must have a listen address");

        // First run: B learns about A through bootstrap.
        let mut cfg_b = cfg(0);
        cfg_b.bootstrap_peers = vec![a_addr];
        let mut b = Node::with_paths(cfg_b, b_id.clone(), b_store.clone()).expect("B build");
        b.start().expect("B start");
        await_peer(&b, &a_peer, "B did not identify A on the first run");
        let _ = b.stop();

        // The store must now name A, so the knowledge outlived the process.
        let remembered = peerstore::load(&b_store);
        assert!(
            remembered.iter().any(|addr| addr.contains(&a_peer)),
            "peer store should remember A after a clean shutdown; got {remembered:?}"
        );

        // Second run: no bootstrap at all. Reconnection can only come from the
        // store.
        let mut cfg_b2 = cfg(0);
        cfg_b2.bootstrap_peers = vec![];
        let mut b2 = Node::with_paths(cfg_b2, b_id.clone(), b_store.clone()).expect("B restart");
        b2.start().expect("B restart start");
        await_peer(
            &b2,
            &a_peer,
            "B failed to reconnect to A from the peer store with no bootstrap peers",
        );

        let _ = b2.stop();
        let _ = a.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "three-node integration: peer-store reconnect over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn a_peer_met_through_a_dht_query_is_redialled_on_restart_without_bootstrap() {
        let first = met_through_a_dht_query_then_restart("default", false);
        println!("A6 C1 restart variant=default c_first={first:?}");
    }

    /// The same with Kademlia's periodic bootstrap off (CEO 〔T-156〕 C1
    /// ruling): C must come back through top-up's own dial, not Kademlia's.
    /// Kademlia's automatic bootstrap cannot be turned off, so the test
    /// reads how C's first connection came about instead.
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "three-node integration: peer-store reconnect over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn a_peer_met_through_a_dht_query_comes_back_through_top_up() {
        let first = met_through_a_dht_query_then_restart("kad-periodic-off", true);
        assert_eq!(first, Some(outbound::FirstConnection::TopUp), "top-up itself must redial C");
    }

    /// B meets C through a Kademlia query, restarts with no bootstrap and A
    /// gone, and must reconnect to C from its store. Returns how B's first
    /// connection to C after the restart came about.
    fn met_through_a_dht_query_then_restart(variant: &str, kad_periodic_off: bool) -> Option<outbound::FirstConnection> {
        // A6 part 1 keeps the restart behaviour above for every peer this node
        // dialled, not only bootstrap nodes: B meets C because a Kademlia
        // query of B's dialled it (C is not B's bootstrap node), then B
        // restarts with no bootstrap and A gone, and must find C from the
        // store alone. Restricting restart to a "dialled on purpose" level
        // (bootstrap, top-up) would turn this red until top-up exists.
        let dir = std::env::temp_dir().join(format!("rotifer-peerstore-dht-{variant}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let b_store = dir.join("b-peers.json");

        let mut cfg_a = cfg(0);
        cfg_a.bootstrap_peers = vec![];
        let mut a = Node::with_paths(cfg_a, dir.join("a.key"), dir.join("a-peers.json")).expect("A build");
        a.start().expect("A start");
        let a_addr = a.listen_addrs().into_iter().next().expect("A listen address");

        // C on a fixed port, so it is at the same address when B restarts.
        let mut cfg_c = cfg(if kad_periodic_off { 39873 } else { 39872 });
        cfg_c.bootstrap_peers = vec![a_addr.clone()];
        let mut c = Node::with_paths(cfg_c, dir.join("c.key"), dir.join("c-peers.json")).expect("C build");
        c.start().expect("C start");
        let c_peer = c.local_peer_id().0;
        await_peer(&a, &c_peer, "A did not identify C");

        let mut cfg_b = cfg(0);
        cfg_b.bootstrap_peers = vec![a_addr];
        let mut b = Node::with_paths(cfg_b, dir.join("b.key"), b_store.clone()).expect("B build");
        b.start().expect("B start");
        // A search makes B's Kademlia query A, which answers with C; B dials C.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !b.connected_peers().contains(&c_peer) {
            assert!(std::time::Instant::now() < deadline, "B's DHT queries never reached C");
            let _ = b.search(discover::SearchQuery::GeneId(format!("v2:{}", "0".repeat(64))));
        }
        let _ = b.stop();
        let remembered = peerstore::load(&b_store);
        assert!(
            remembered.iter().any(|addr| addr.ends_with(&format!("/p2p/{c_peer}"))),
            "precondition: B dialled C itself, so the store names C; got {remembered:?}"
        );

        let _ = a.stop();
        let mut cfg_b2 = cfg(0);
        cfg_b2.bootstrap_peers = vec![];
        let mut b2 = Node::with_paths(cfg_b2, dir.join("b.key"), b_store).expect("B restart");
        if kad_periodic_off {
            b2 = b2.with_kad_periodic_bootstrap_off();
        }
        b2.start().expect("B restart start");
        await_peer(&b2, &c_peer, "B failed to reconnect to C (met through a DHT query) from the peer store");
        let r = b2.outbound_report().expect("outbound report");
        let first = r.first.get(&c_peer).copied();
        let kad_dialled = r.first.values().filter(|f| **f == outbound::FirstConnection::OtherDial).count();
        println!(
            "A6 C1 restart variant={variant} c_first={first:?} topup_peers={} topup_dials_total={} kad_dialled={kad_dialled}",
            r.topup_peers, r.last_round.dials_total
        );

        let _ = b2.stop();
        let _ = c.stop();
        let _ = std::fs::remove_dir_all(&dir);
        first
    }

    /// Poll until `node` has completed an Identify exchange with `peer`, or fail
    /// with `msg`. Identify (not Kademlia discovery) is the right signal here:
    /// it means the connection is fully established, which is when addresses
    /// become worth remembering.
    fn await_peer(node: &Node, peer: &str, msg: &str) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            if node.identified_peers().iter().any(|p| p == peer) {
                return;
            }
            assert!(std::time::Instant::now() < deadline, "{msg}");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    // -----------------------------------------------------------------
    // Two-node Identify exchange over loopback (integration, ADR-304)
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "two-node integration: Identify metadata exchange over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn two_nodes_exchange_identify() {
        let a_id = std::env::temp_dir().join("rotifer-id-a.pem");
        let b_id = std::env::temp_dir().join("rotifer-id-b.pem");
        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);

        // Node A: listener, no bootstrap.
        let mut cfg_a = cfg(0);
        cfg_a.bootstrap_peers = vec![];
        let mut a = Node::with_keypair_path(cfg_a, a_id.clone()).expect("A build");
        a.start().expect("A start");
        let a_addr = a
            .listen_addrs()
            .into_iter()
            .next()
            .expect("A must have a listen address");
        let a_peer = a.local_peer_id().0;

        // Node B: dials A; Identify runs both directions once connected.
        let mut cfg_b = cfg(0);
        cfg_b.bootstrap_peers = vec![a_addr];
        let mut b = Node::with_keypair_path(cfg_b, b_id.clone()).expect("B build");
        b.start().expect("B start");
        let b_peer = b.local_peer_id().0;
        assert_ne!(a_peer, b_peer, "nodes must have distinct PeerIds");

        // Poll until both sides record an Identify exchange (async).
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let a_has_b = a.identified_peers().iter().any(|p| p == &b_peer);
            let b_has_a = b.identified_peers().iter().any(|p| p == &a_peer);
            if a_has_b && b_has_a {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "Identify did not complete within 10s (a_has_b={a_has_b}, b_has_a={b_has_a})"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }

        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);
    }

    // -----------------------------------------------------------------
    // Connection limit denies inbound over loopback (integration, ADR-304)
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "two-node integration: connection-limit inbound rejection over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn connection_limit_rejects_inbound() {
        let l_id = std::env::temp_dir().join("rotifer-cl-l.pem");
        let a_id = std::env::temp_dir().join("rotifer-cl-a.pem");
        let _ = std::fs::remove_file(&l_id);
        let _ = std::fs::remove_file(&a_id);

        // Node L: listener that accepts ZERO inbound connections.
        let mut cfg_l = cfg(0);
        cfg_l.bootstrap_peers = vec![];
        let mut l = Node::with_keypair_path(cfg_l, l_id.clone())
            .expect("L build")
            .with_max_established_incoming(0);
        l.start().expect("L start");
        let l_addr = l
            .listen_addrs()
            .into_iter()
            .next()
            .expect("L must have a listen address");
        let l_peer = l.local_peer_id().0;

        // Node A dials L; L must deny the inbound connection under its 0 cap.
        let mut cfg_a = cfg(0);
        cfg_a.bootstrap_peers = vec![l_addr];
        let mut a = Node::with_keypair_path(cfg_a, a_id.clone()).expect("A build");
        a.start().expect("A start");

        // Poll until L records a rejection (async).
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if l.rejected_connections() > 0 {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "L did not reject the inbound connection within 10s"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }

        // A must never complete an Identify with a node that denied it.
        assert!(
            !a.identified_peers().iter().any(|p| p == &l_peer),
            "A should not identify a node that denied its connection"
        );

        let _ = std::fs::remove_file(&l_id);
        let _ = std::fs::remove_file(&a_id);
    }

    // -----------------------------------------------------------------
    // Two-node GossipSub broadcast over loopback (integration)
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "two-node integration: gossipsub publisher authentication over loopback — enable the p2p-integration feature or run with --ignored")]
    fn two_nodes_gossip_authenticates_publisher() {
        use super::super::messages::{ANNOUNCEMENTS_TOPIC as TOPIC, encode_announcement};
        // A valid wire-v1 announcement on the real topic: only a validated
        // topic's messages are surfaced and forwarded (ADR-340 D3 / D6).
        let encoded = encode_announcement(&super::super::GeneAnnouncement {
            gene_id: format!("v2:{}", "ab".repeat(32)),
            name: "gossip-auth".into(),
            domain: "test".into(),
            fidelity: "Wrapped".into(),
            ir_spec: String::new(),
            version: "1.0.0".into(),
            timestamp_ms: wall_clock_ms(),
        });
        let payload = encoded.as_slice();

        let a_id = std::env::temp_dir().join("rotifer-gossip-a.pem");
        let b_id = std::env::temp_dir().join("rotifer-gossip-b.pem");
        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);

        let mut cfg_a = cfg(0);
        cfg_a.bootstrap_peers = vec![];
        let mut a = Node::with_keypair_path(cfg_a, a_id.clone()).expect("A build");
        a.start().expect("A start");
        let a_addr = a
            .listen_addrs()
            .into_iter()
            .next()
            .expect("A must have a listen address");
        let a_peer = a.local_peer_id().0;

        let mut cfg_b = cfg(0);
        cfg_b.bootstrap_peers = vec![a_addr];
        let mut b = Node::with_keypair_path(cfg_b, b_id.clone()).expect("B build");
        b.start().expect("B start");

        // Both nodes subscribe so a GossipSub mesh forms for the topic.
        a.subscribe(TOPIC).expect("A subscribe");
        b.subscribe(TOPIC).expect("B subscribe");

        // Publish from A repeatedly until B receives — the mesh needs a few
        // heartbeats to form after the nodes connect + subscribe.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let mut authenticated = false;
        while std::time::Instant::now() < deadline {
            let _ = a.publish(TOPIC, payload);
            if let Some(msg) = b
                .received_messages()
                .into_iter()
                .find(|m| m.topic == TOPIC && m.data.as_slice() == payload)
            {
                // §8.3 node-identity-forgery defence in the real stack: GossipSub
                // `Signed` binds the message to A's key, so B authenticates the
                // publisher — the source is A's real PeerId, which no relay or
                // impostor can forge without A's private key.
                assert_eq!(
                    msg.source.as_deref(),
                    Some(a_peer.as_str()),
                    "received message's authenticated source must be A's real PeerId"
                );
                authenticated = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        assert!(authenticated, "B must receive + authenticate A's broadcast within 20s");
        // Flood defence is wired into the receive path, but legitimate low-volume
        // traffic (a handful of messages over the window) stays well under the
        // per-peer ceiling, so nothing is dropped.
        assert_eq!(b.rate_limited_count(), 0, "normal traffic must not be rate-limited");

        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);
    }

    /// T-252 ①: `memory()` counts what a node holds for RFC §9.1's budget.
    /// B bootstraps from A and receives A's announcement; A keeps a record.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "two-node integration over loopback")]
    fn memory_counts_routing_table_messages_and_store() {
        use super::super::memory::{DELIVERY_ENTRY, SEEN_ENTRY};
        use super::super::messages::{ANNOUNCEMENTS_TOPIC as TOPIC, encode_announcement};
        let announcement = super::super::GeneAnnouncement {
            gene_id: format!("v2:{}", "cd".repeat(32)),
            name: "memory".into(),
            domain: "test".into(),
            fidelity: "Wrapped".into(),
            ir_spec: String::new(),
            version: "1.0.0".into(),
            timestamp_ms: wall_clock_ms(),
        };
        let payload = encode_announcement(&announcement);
        let dir = tempfile::tempdir().expect("temp dir");
        let mut a = test_node(&dir, "mem-a", cfg(0));
        a.start().expect("A start");
        // A fresh node knows no peer, yet its routing table already holds its
        // 256 buckets' reserved entries (about 1.7 MB); nothing else.
        let reserve = memory::routing_table_reserve(kad::K_VALUE.get());
        assert!(reserve >= 1_500_000, "{reserve}");
        assert_eq!(
            a.memory().expect("A answers"),
            P2pMemory { routing_bytes: reserve, ..P2pMemory::default() },
            "a fresh node holds only the routing table's reserve"
        );
        let mut cfg_b = cfg(0);
        cfg_b.bootstrap_peers = a.listen_addrs();
        let mut b = test_node(&dir, "mem-b", cfg_b);
        b.start().expect("B start");
        a.subscribe(TOPIC).expect("A subscribe");
        b.subscribe(TOPIC).expect("B subscribe");
        assert!(
            wait_until(20, || {
                let _ = a.publish(TOPIC, &payload);
                b.received_messages().iter().any(|m| m.topic == TOPIC && m.data == payload)
            }),
            "B receives A's announcement"
        );
        a.store_own_record(&announcement).expect("A keeps a record");

        let mb = b.memory().expect("B answers");
        assert!(mb.routing_entries >= 1, "A is in B's routing table: {mb:?}");
        // Each entry adds its addresses' bytes to the reserve.
        assert!(mb.routing_bytes > reserve + mb.routing_entries * gene_store::MULTIADDR_HEAP, "{mb:?}");
        let received = b.received_messages();
        assert_eq!(mb.received_messages, received.len(), "{mb:?}");
        let payloads: usize = received.iter().map(|m| m.topic.len() + m.data.len()).sum();
        assert!(mb.received_bytes >= payloads + received.len() * size_of::<ReceivedMessage>(), "{mb:?}");
        assert!(mb.gossip_messages >= 1, "GossipSub handed B the announcement: {mb:?}");
        assert!(mb.gossip_bytes_estimate >= mb.gossip_messages * SEEN_ENTRY, "{mb:?}");
        assert!(mb.gossip_bytes_estimate >= SEEN_ENTRY + DELIVERY_ENTRY, "{mb:?}");

        let ma = a.memory().expect("A answers");
        assert_eq!(ma.dht_records, 1, "{ma:?}");
        assert!(ma.dht_bytes > payload.len(), "{ma:?}");
        assert_eq!(ma.total_bytes(), ma.routing_bytes + ma.dht_bytes + ma.received_bytes + ma.gossip_bytes_estimate);
    }

    // -----------------------------------------------------------------
    // Two-node Kademlia DHT put/get over loopback (integration)
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "two-node integration: real Kademlia DHT put/get over loopback — enable the p2p-integration feature or run with --ignored")]
    fn two_nodes_dht_put_get() {
        let gene_id = format!("v2:{}", "ab".repeat(32));
        let announcement = super::super::GeneAnnouncement {
            gene_id: gene_id.clone(),
            name: "dht-round-trip".into(),
            domain: "test".into(),
            fidelity: "Wrapped".into(),
            ir_spec: String::new(),
            version: "1.0.0".into(),
            timestamp_ms: wall_clock_ms(),
        };

        let a_id = std::env::temp_dir().join("rotifer-dht-a.pem");
        let b_id = std::env::temp_dir().join("rotifer-dht-b.pem");
        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);

        let mut cfg_a = cfg(0);
        cfg_a.bootstrap_peers = vec![];
        let mut a = Node::with_keypair_path(cfg_a, a_id.clone()).expect("A build");
        a.start().expect("A start");
        let a_addr = a
            .listen_addrs()
            .into_iter()
            .next()
            .expect("A must have a listen address");

        let mut cfg_b = cfg(0);
        cfg_b.bootstrap_peers = vec![a_addr];
        let mut b = Node::with_keypair_path(cfg_b, b_id.clone()).expect("B build");
        b.start().expect("B start");
        let b_peer = b.local_peer_id().0;

        // Wait until A has B in its routing table, so put_record can replicate.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !a.discovered_peers().iter().any(|p| p == &b_peer) {
            assert!(
                std::time::Instant::now() < deadline,
                "A did not discover B within 10s"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }

        // A publishes a signed gene record; B must read the same bytes back
        // from the DHT, and they are the §2.6 canonical encoding.
        let written = a.put_gene_record(&announcement).expect("A put_gene_record");
        let key = super::super::gene_record::record_key(&gene_id, &a.keypair.public().to_peer_id());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let mut got = None;
        while std::time::Instant::now() < deadline {
            if let Ok(Some(v)) = b.get_record(&key) {
                got = Some(v);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert_eq!(got.as_deref(), Some(&written[..]), "B must read A's record from the DHT, byte for byte");
        let canonical = super::super::gene_record::validate_record(&key, &written, wall_clock_ms())
            .expect("a valid record")
            .canonical;
        assert_eq!(written, canonical, "what A wrote is the canonical encoding");

        // A key outside the gene namespace is not stored, so B finds nothing.
        assert!(a.put_record(b"gene/abc", b"announcement-bytes-123").is_err(), "a non-gene key must be refused");
        assert_eq!(b.get_record(b"gene/abc").expect("B get_record"), None);

        let _ = std::fs::remove_file(&a_id);
        let _ = std::fs::remove_file(&b_id);
    }

    // -----------------------------------------------------------------
    // Two-node provider records: A provides a gene, B finds A (integration)
    // -----------------------------------------------------------------
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "two-node integration: real Kademlia provider records over loopback — enable the p2p-integration feature or run with --ignored")]
    fn two_nodes_find_gene_providers() {
        let dir = tempfile::tempdir().expect("temp dir");
        let mut a = Node::with_keypair_path(NetworkConfig { bootstrap_peers: vec![], ..cfg(0) }, dir.path().join("a.id")).expect("A build");
        a.start().expect("A start");
        let a_addr = a.listen_addrs().into_iter().next().expect("A listen address");
        let mut b = Node::with_keypair_path(NetworkConfig { bootstrap_peers: vec![a_addr], ..cfg(0) }, dir.path().join("b.id")).expect("B build");
        b.start().expect("B start");
        let b_peer = b.local_peer_id().0;
        assert!(wait_until(10, || a.discovered_peers().contains(&b_peer)), "A did not discover B");

        let gene_id = format!("v2:{}", "cd".repeat(32));
        a.start_providing_gene(&gene_id).expect("A provides");
        let a_peer = a.local_peer_id();
        assert!(
            wait_until(10, || b.find_gene_providers(&gene_id).is_ok_and(|p| p.contains(&a_peer))),
            "B must find A as a provider"
        );
        let other = format!("v2:{}", "ef".repeat(32));
        assert_eq!(b.find_gene_providers(&other).expect("B find"), vec![], "nobody provides another gene");
    }

    // -----------------------------------------------------------------
    // A3 — NAT traversal client and connection limits (ADR-304 D1–D2)
    // -----------------------------------------------------------------

    /// Poll `check` every 100 ms until it holds or `secs` pass.
    fn wait_until(secs: u64, mut check: impl FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(secs);
        while std::time::Instant::now() < deadline {
            if check() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        check()
    }

    /// A Circuit Relay v2 server on loopback, as a plain libp2p swarm: the node
    /// is a relay client only (ADR-304 D3). It identifies as a Rotifer node,
    /// as a relay must: peers dialling through it drop anything else.
    struct LocalRelay {
        /// `/ip4/127.0.0.1/tcp/<port>/p2p/<relay PeerId>`
        addr: String,
        peer_id: String,
        stop: Arc<std::sync::atomic::AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl LocalRelay {
        fn spawn() -> Self {
            use libp2p::swarm::NetworkBehaviour;

            #[derive(NetworkBehaviour)]
            struct RelayServer {
                relay: relay::Behaviour,
                identify: identify::Behaviour,
            }

            let key = Keypair::generate_ed25519();
            let peer_id = key.public().to_peer_id();
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop_t = Arc::clone(&stop);
            let (tx, rx) = std::sync::mpsc::channel();
            let thread = std::thread::spawn(move || {
                let rt = tokio::runtime::Runtime::new().expect("runtime");
                rt.block_on(async move {
                    let mut swarm = libp2p::SwarmBuilder::with_existing_identity(key)
                        .with_tokio()
                        .with_tcp(
                            libp2p::tcp::Config::default(),
                            libp2p::noise::Config::new,
                            libp2p::yamux::Config::default,
                        )
                        .expect("tcp")
                        .with_behaviour(|key| RelayServer {
                            relay: relay::Behaviour::new(key.public().to_peer_id(), relay::Config::default()),
                            identify: identify::Behaviour::new(identify::Config::new(
                                IDENTIFY_PROTOCOL_VERSION.into(),
                                key.public(),
                            )),
                        })
                        .expect("behaviour")
                        .build();
                    swarm.listen_on("/ip4/127.0.0.1/tcp/0".parse().expect("addr")).expect("listen");
                    let mut ready = Some(tx);
                    let mut tick = tokio::time::interval(Duration::from_millis(100));
                    while !stop_t.load(Ordering::Relaxed) {
                        tokio::select! {
                            _ = tick.tick() => {}
                            event = swarm.select_next_some() => {
                                if let SwarmEvent::NewListenAddr { address, .. } = event {
                                    // A relay hands its reachable addresses to the
                                    // peers that reserve on it.
                                    swarm.add_external_address(address.clone());
                                    if let Some(tx) = ready.take() {
                                        let _ = tx.send(address);
                                    }
                                }
                            }
                        }
                    }
                });
            });
            let addr = rx.recv_timeout(Duration::from_secs(10)).expect("relay listening");
            Self { addr: format!("{addr}/p2p/{peer_id}"), peer_id: peer_id.to_string(), stop, thread: Some(thread) }
        }
    }

    impl Drop for LocalRelay {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    // A3-1: a node that peers can only reach through a relay holds a
    // reservation there, and a peer that knows only its relayed address
    // connects, identifies and exchanges gossip with it.
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "integration: Circuit Relay v2 through a local relay — enable the p2p-integration feature or run with --ignored"
    )]
    fn nat_node_is_reached_through_a_local_relay() {
        use super::super::messages::{ANNOUNCEMENTS_TOPIC, encode_announcement};

        let relay = LocalRelay::spawn();
        let dir = tempfile::tempdir().expect("temp dir");
        let start = |name: &str, c: NetworkConfig| {
            let mut node = Node::with_paths(
                c,
                dir.path().join(format!("{name}.pem")),
                dir.path().join(format!("{name}-peers.json")),
            )
            .expect("build");
            node.start().expect("start");
            node
        };

        // The node "behind NAT": it advertises nothing anyone is told about
        // except its circuit address on the relay.
        let behind = start("behind", NetworkConfig { relays: vec![relay.addr.clone()], ..cfg(0) });
        let behind_id = behind.local_peer_id().0;
        assert!(
            wait_until(15, || behind.nat_traversal().relay_reservations.contains(&relay.peer_id)),
            "the relay must accept a reservation (state: {:?})",
            behind.nat_traversal()
        );

        // The dialler is given only the relayed address.
        let circuit = format!("{}/p2p-circuit/p2p/{behind_id}", relay.addr);
        let dialer = start("dialer", NetworkConfig { bootstrap_peers: vec![circuit], ..cfg(0) });
        assert!(
            wait_until(15, || dialer.identified_peers().contains(&behind_id)),
            "the dialler must reach and identify the node through the relay"
        );
        assert!(
            behind.nat_traversal().relayed_inbound >= 1,
            "the connection must have arrived as a relay circuit (state: {:?})",
            behind.nat_traversal()
        );

        // Useful traffic crosses: a valid announcement from the node behind
        // NAT reaches the dialler, authenticated as its publisher.
        behind.subscribe(ANNOUNCEMENTS_TOPIC).expect("subscribe");
        dialer.subscribe(ANNOUNCEMENTS_TOPIC).expect("subscribe");
        let gene_id = format!("v2:{}", "cd".repeat(32));
        let delivered = wait_until(20, || {
            let payload = encode_announcement(&super::super::GeneAnnouncement {
                gene_id: gene_id.clone(),
                name: "behind-nat".into(),
                domain: "test".into(),
                fidelity: "Wrapped".into(),
                ir_spec: String::new(),
                version: "1.0.0".into(),
                timestamp_ms: wall_clock_ms(),
            });
            let _ = behind.publish(ANNOUNCEMENTS_TOPIC, &payload);
            dialer
                .received_announcements()
                .iter()
                .any(|(a, from)| a.gene_id == gene_id && from == &behind_id)
        });
        assert!(delivered, "an announcement from the node behind NAT must reach the dialler");

        // DCUtR then replaces the relayed connection with a direct one. Both
        // ends try at once and one attempt wins, so at least one side reports
        // success; on loopback the direct path always exists.
        assert!(
            wait_until(15, || behind.nat_traversal().hole_punch_succeeded + dialer.nat_traversal().hole_punch_succeeded >= 1),
            "the relayed connection must be upgraded by hole punching (behind: {:?}, dialer: {:?})",
            behind.nat_traversal(),
            dialer.nat_traversal()
        );
    }

    // A3-1: a relay entry that cannot be used fails `start` loudly.
    #[test]
    fn a_relay_without_a_peer_id_fails_start() {
        let dir = tempfile::tempdir().expect("temp dir");
        for bad in ["/ip4/127.0.0.1/tcp/4001", "not a multiaddr"] {
            let c = NetworkConfig { relays: vec![bad.into()], ..cfg(0) };
            let mut node = Node::with_keypair_path(c, dir.path().join("id.pem")).expect("build");
            match node.start() {
                Err(NetworkError::Transport(msg)) => assert!(msg.contains(bad), "error names the entry: {msg}"),
                other => panic!("relay {bad:?} must fail start, got {other:?}"),
            }
        }
    }

    // -----------------------------------------------------------------
    // T-231 PR-① — the relay server role (B2 design §2.2–§2.3, §8.1)
    // -----------------------------------------------------------------

    /// A free loopback TCP port. Tests run one at a time, so nothing takes it
    /// between this probe and the node binding it.
    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0").expect("probe").local_addr().expect("addr").port()
    }

    /// A started node with the relay server set to `limits` (`None` = the
    /// default, off) and, if `announce`, its loopback address declared.
    struct RelayUnderTest {
        node: Node,
        /// `/ip4/127.0.0.1/tcp/<port>/p2p/<PeerId>`
        addr: String,
        peer_id: String,
    }

    fn relay_node(dir: &tempfile::TempDir, name: &str, limits: Option<RelayServerLimits>, announce: bool) -> RelayUnderTest {
        let port = free_port();
        let c = NetworkConfig {
            relay_server: limits,
            announce: if announce { vec![format!("/ip4/127.0.0.1/tcp/{port}")] } else { Vec::new() },
            ..cfg(port)
        };
        let mut node = Node::with_paths(c, dir.path().join(format!("{name}.id")), dir.path().join(format!("{name}-peers.json")))
            .expect("build")
            .with_announce_loopback();
        node.start().expect("start");
        let peer_id = node.local_peer_id().0;
        RelayUnderTest { addr: format!("/ip4/127.0.0.1/tcp/{port}/p2p/{peer_id}"), node, peer_id }
    }

    /// A node built from `c` with its own files in `dir`, not started.
    fn test_node(dir: &tempfile::TempDir, name: &str, c: NetworkConfig) -> Node {
        Node::with_paths(c, dir.path().join(format!("{name}.id")), dir.path().join(format!("{name}-peers.json")))
            .expect("build")
    }

    /// A started node that asks `relay` for a reservation.
    fn relay_client(dir: &tempfile::TempDir, name: &str, relay: &str) -> Node {
        let mut node = test_node(dir, name, NetworkConfig { relays: vec![relay.to_string()], ..cfg(0) });
        node.start().expect("start");
        node
    }

    fn reserved(client: &Node, relay: &RelayUnderTest) -> bool {
        client.nat_traversal().relay_reservations.contains(&relay.peer_id)
    }

    /// T-231 PR-② (design §5.3, X10): the event loop stamps the time once a
    /// second while it runs; after the loop ends the stamp stops, the node
    /// says it is not running, and queries the loop answers fail.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: a real loopback node")]
    fn event_loop_heartbeat_stops_when_the_loop_ends() {
        let dir = tempfile::tempdir().expect("temp dir");
        let mut node = test_node(&dir, "beat", cfg(0));
        assert_eq!(node.event_loop_last_tick_ms(), 0, "no stamp before start");
        assert!(!node.event_loop_running(), "not running before start");
        node.start().expect("start");
        assert!(wait_until(3, || node.event_loop_last_tick_ms() > 0), "first stamp");
        let first = node.event_loop_last_tick_ms();
        assert!(wait_until(3, || node.event_loop_last_tick_ms() > first), "the stamp moves while the loop runs");
        assert!(node.event_loop_running());
        assert!(node.connection_counts().is_ok(), "the loop answers");

        node.end_event_loop_for_test().expect("end the loop");
        assert!(wait_until(3, || !node.event_loop_running()), "the node sees its loop ended");
        let last = node.event_loop_last_tick_ms();
        std::thread::sleep(Duration::from_millis(2_200));
        assert_eq!(node.event_loop_last_tick_ms(), last, "no stamp after the loop ended");
        assert!(node.connection_counts().is_err(), "nothing answers queries any more");
    }

    /// T-231 PR-②: a node that has the relay as its bootstrap peer too
    /// (`-b R --relay R`, how users will point at a B2 public node) still
    /// holds a reservation on it.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn relay_that_is_also_the_bootstrap_peer_takes_the_reservation() {
        let dir = tempfile::tempdir().expect("temp dir");
        let relay = relay_node(&dir, "relay", Some(RelayServerLimits::default()), true);
        let mut client = test_node(
            &dir,
            "client",
            NetworkConfig { relays: vec![relay.addr.clone()], bootstrap_peers: vec![relay.addr.clone()], ..cfg(0) },
        );
        client.start().expect("start");
        assert!(
            wait_until(10, || reserved(&client, &relay)),
            "no reservation: client {:?}, relay {:?}",
            client.nat_traversal(),
            relay.node.relay_server_stats()
        );
    }

    /// T-231 PR-②: when the connection to the relay drops, the reservation
    /// goes with it; once the keeper has reconnected, the node reserves again.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn reservation_is_taken_again_after_the_relay_connection_drops() {
        let dir = tempfile::tempdir().expect("temp dir");
        let relay = relay_node(&dir, "relay", Some(RelayServerLimits::default()), true);
        let mut client = test_node(
            &dir,
            "client",
            NetworkConfig { relays: vec![relay.addr.clone()], bootstrap_peers: vec![relay.addr.clone()], ..cfg(0) },
        );
        client.start().expect("start");
        assert!(wait_until(10, || reserved(&client, &relay)), "first reservation");
        client.disconnect(relay.peer_id.parse().expect("peer id")).expect("disconnect");
        assert!(wait_until(5, || !reserved(&client, &relay)), "the reservation goes with the connection");
        assert!(
            wait_until(30, || reserved(&client, &relay)),
            "reserved again after the keeper reconnects (client {:?}, relay {:?})",
            client.nat_traversal(),
            relay.node.relay_server_stats()
        );
    }

    /// T-231 PR-②: a node with `--relay R` whose bootstrap address goes
    /// through R (`-b R/p2p-circuit/p2p/A`) reaches A through R on its first
    /// dial, and also holds its own reservation on R. A second dial to R at
    /// startup would make the swarm refuse libp2p's relay-client dial and
    /// fail the circuit, leaving it to the keeper's retry (5 s or later).
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn relay_client_dials_its_bootstrap_circuit_through_the_same_relay_at_once() {
        let dir = tempfile::tempdir().expect("temp dir");
        let relay = relay_node(&dir, "relay", Some(RelayServerLimits::default()), true);
        let behind = relay_client(&dir, "behind", &relay.addr);
        assert!(wait_until(15, || reserved(&behind, &relay)));
        let circuit = format!("{}/p2p-circuit/p2p/{}", relay.addr, behind.local_peer_id().0);
        let mut dialer = test_node(
            &dir,
            "dialer",
            NetworkConfig { relays: vec![relay.addr.clone()], bootstrap_peers: vec![circuit], ..cfg(0) },
        );
        dialer.start().expect("start");
        assert!(
            wait_until(4, || relay.node.relay_server_stats().circuits_accepted >= 1),
            "the first dial must go through the relay (relay: {:?})",
            relay.node.relay_server_stats()
        );
        assert!(
            wait_until(10, || reserved(&dialer, &relay)),
            "the dialler holds a reservation too (dialer: {:?})",
            dialer.nat_traversal()
        );
    }

    /// Test 1: a node built with the default config relays for nobody.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn relay_server_is_off_by_default() {
        let dir = tempfile::tempdir().expect("temp dir");
        // Everything a relay needs except the switch: an announced address.
        let relay = relay_node(&dir, "relay", NetworkConfig::default().relay_server, true);
        let client = relay_client(&dir, "client", &relay.addr);
        assert!(
            wait_until(5, || client.identified_peers().contains(&relay.peer_id)),
            "precondition: the client reaches the node"
        );
        assert!(!wait_until(5, || reserved(&client, &relay)), "a default node must refuse reservations");
        assert_eq!(relay.node.relay_server_stats(), RelayServerStats::default(), "nothing to count");
    }

    /// Test 2: the relay serves only once it has an announced address.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn relay_server_serves_only_with_an_announced_address() {
        let dir = tempfile::tempdir().expect("temp dir");
        let silent = relay_node(&dir, "silent", Some(RelayServerLimits::default()), false);
        let c1 = relay_client(&dir, "c1", &silent.addr);
        assert!(wait_until(5, || c1.identified_peers().contains(&silent.peer_id)), "precondition: connected");
        assert!(!wait_until(5, || reserved(&c1, &silent)), "no announced address: no reservation");
        assert!(!silent.node.relay_server_stats().advertising);

        let relay = relay_node(&dir, "relay", Some(RelayServerLimits::default()), true);
        assert!(wait_until(5, || relay.node.relay_server_stats().advertising), "an announced address turns it on");
        let c2 = relay_client(&dir, "c2", &relay.addr);
        assert!(
            wait_until(15, || reserved(&c2, &relay)),
            "the relay must accept a reservation (stats: {:?})",
            relay.node.relay_server_stats()
        );
        let s = relay.node.relay_server_stats();
        assert_eq!((s.reservations_accepted, s.reservations_active, s.reservations_denied), (1, 1, 0), "{s:?}");
    }

    /// Test 3: `max_reservations` caps reservations held at once.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn relay_server_refuses_reservations_over_the_cap() {
        let dir = tempfile::tempdir().expect("temp dir");
        let limits = RelayServerLimits { max_reservations: 2, ..RelayServerLimits::default() };
        let relay = relay_node(&dir, "relay", Some(limits), true);
        let c1 = relay_client(&dir, "c1", &relay.addr);
        assert!(wait_until(15, || reserved(&c1, &relay)));
        let c2 = relay_client(&dir, "c2", &relay.addr);
        assert!(wait_until(15, || reserved(&c2, &relay)));
        let c3 = relay_client(&dir, "c3", &relay.addr);
        assert!(
            wait_until(10, || relay.node.relay_server_stats().reservations_denied == 1),
            "the third reservation must be refused (stats: {:?})",
            relay.node.relay_server_stats()
        );
        assert!(!reserved(&c3, &relay));
        let s = relay.node.relay_server_stats();
        assert_eq!((s.reservations_accepted, s.reservations_active, s.reservations_denied_per_ip), (2, 2, 0), "{s:?}");
    }

    /// Test 4: the global circuit bucket caps circuits, whoever asks.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn global_circuit_bucket_caps_circuits() {
        let dir = tempfile::tempdir().expect("temp dir");
        let limits = RelayServerLimits {
            circuits_global: relay_server::TokenBucket { capacity: 2, refill_secs: 3600 },
            // Loopback is one IP: keep the per-IP bucket out of the way.
            circuits_per_ip: relay_server::TokenBucket { capacity: 1000, refill_secs: 1 },
            ..RelayServerLimits::default()
        };
        let relay = relay_node(&dir, "relay", Some(limits), true);
        let behind = relay_client(&dir, "behind", &relay.addr);
        assert!(wait_until(15, || reserved(&behind, &relay)));
        let circuit = format!("{}/p2p-circuit/p2p/{}", relay.addr, behind.local_peer_id().0);
        let mut dialers = Vec::new();
        for i in 0..3u64 {
            let mut d = test_node(&dir, &format!("d{i}"), NetworkConfig { bootstrap_peers: vec![circuit.clone()], ..cfg(0) });
            d.start().expect("start");
            wait_until(10, || {
                let s = relay.node.relay_server_stats();
                s.circuits_accepted + s.circuits_denied > i
            });
            dialers.push(d);
        }
        assert!(
            wait_until(10, || relay.node.relay_server_stats().circuits_denied_global >= 1),
            "a circuit past the global bucket must be refused (stats: {:?})",
            relay.node.relay_server_stats()
        );
        let s = relay.node.relay_server_stats();
        assert_eq!(s.circuits_accepted, 2, "the bucket held 2 tokens: {s:?}");
        assert_eq!(s.circuits_denied_global_sources, 1, "all from loopback: {s:?}");
    }

    /// Test 5 (review R2): renewals take per-IP tokens too, so one IP keeps
    /// `refill rate ÷ renewal rate` reservations. Reservations last 8 s and
    /// are renewed after 6 s; the bucket gives one token back every 3 s: two
    /// reservations. Three are granted at first (the bucket holds 3); after
    /// two renewal rounds two remain, and the third was refused on renewal.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn per_ip_bucket_counts_renewals() {
        let dir = tempfile::tempdir().expect("temp dir");
        let limits = RelayServerLimits {
            reservation_duration_secs: 8,
            reservations_per_ip: relay_server::TokenBucket { capacity: 3, refill_secs: 3 },
            ..RelayServerLimits::default()
        };
        let relay = relay_node(&dir, "relay", Some(limits), true);
        let clients: Vec<Node> = (0..3).map(|i| relay_client(&dir, &format!("c{i}"), &relay.addr)).collect();
        assert!(
            wait_until(15, || relay.node.relay_server_stats().reservations_accepted == 3),
            "the bucket's 3 tokens admit all three (stats: {:?})",
            relay.node.relay_server_stats()
        );
        // Each client listens on its circuit address through the relay.
        let on_circuit = |c: &Node| {
            c.listen_addrs().iter().any(|a| a.contains("/p2p-circuit") && a.contains(&relay.peer_id))
        };
        assert!(
            wait_until(5, || clients.iter().all(on_circuit)),
            "precondition: every client lists its relay circuit address ({:?})",
            clients.iter().map(|c| c.listen_addrs()).collect::<Vec<_>>()
        );
        // Two renewal rounds (6 s apart) plus the refused one timing out (8 s).
        assert!(
            wait_until(30, || {
                let s = relay.node.relay_server_stats();
                s.reservations_renewed >= 4 && s.reservations_active == 2
            }),
            "after two renewal rounds two reservations remain (stats: {:?})",
            relay.node.relay_server_stats()
        );
        // And stay two through another round.
        std::thread::sleep(Duration::from_secs(7));
        let s = relay.node.relay_server_stats();
        assert_eq!(s.reservations_active, 2, "steady state: {s:?}");
        assert_eq!(s.reservations_accepted, 3, "the refused client does not come back: {s:?}");
        assert!(s.reservations_denied_per_ip >= 1, "the third renewal was refused per IP: {s:?}");
        assert_eq!(s.reservations_denied, s.reservations_denied_per_ip, "and for no other cause: {s:?}");
        let holding = clients.iter().filter(|c| reserved(c, &relay)).count();
        assert_eq!(holding, 2, "two clients still hold a reservation");
        // The refused one no longer lists the circuit address it lost.
        let refused = clients.iter().find(|c| !reserved(c, &relay)).expect("one client was refused");
        assert!(
            !on_circuit(refused),
            "a lost reservation's circuit address must leave listen_addrs: {:?}",
            refused.listen_addrs()
        );
        assert!(clients.iter().filter(|c| reserved(c, &relay)).all(on_circuit), "the holders keep theirs");
    }

    /// Test 6: two nodes reach each other through the product relay server
    /// with its default limits (2 min, 128 KiB per circuit) while Identify,
    /// Kademlia and GossipSub run on the circuit, and hole punching then
    /// connects them directly.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn hole_punch_through_the_product_relay_server() {
        use super::super::messages::ANNOUNCEMENTS_TOPIC;

        let dir = tempfile::tempdir().expect("temp dir");
        let relay = relay_node(&dir, "relay", Some(RelayServerLimits::default()), true);
        let behind = relay_client(&dir, "behind", &relay.addr);
        behind.subscribe(ANNOUNCEMENTS_TOPIC).expect("subscribe");
        assert!(wait_until(15, || reserved(&behind, &relay)));
        let behind_id = behind.local_peer_id().0;
        let circuit = format!("{}/p2p-circuit/p2p/{behind_id}", relay.addr);
        let mut dialer = test_node(&dir, "dialer", NetworkConfig { bootstrap_peers: vec![circuit], ..cfg(0) });
        dialer.start().expect("start");
        dialer.subscribe(ANNOUNCEMENTS_TOPIC).expect("subscribe");
        assert!(
            wait_until(15, || dialer.identified_peers().contains(&behind_id)),
            "the dialler must reach and identify the node through the relay"
        );
        assert!(behind.nat_traversal().relayed_inbound >= 1, "it arrived as a circuit: {:?}", behind.nat_traversal());
        assert!(relay.node.relay_server_stats().circuits_accepted >= 1);
        assert!(
            wait_until(15, || behind.nat_traversal().hole_punch_succeeded + dialer.nat_traversal().hole_punch_succeeded >= 1),
            "hole punching must succeed within the circuit limits (behind: {:?}, dialer: {:?}, relay: {:?})",
            behind.nat_traversal(),
            dialer.nat_traversal(),
            relay.node.relay_server_stats()
        );
    }

    /// Test 7: a circuit is cut once `max_circuit_bytes` crossed it (here
    /// 4 KiB).
    ///
    /// Start-up traffic alone is not enough (T-253): on loopback the two ends
    /// hole-punch a direct connection almost every run, and GossipSub then
    /// sends on either connection (one queue per peer), so in about 1 run in
    /// 400 the circuit stayed under 4 KiB for 15 s and was never cut (main
    /// run 45919613412). So the dialer publishes 8 KiB messages, one a
    /// second until the cut: one of them on the circuit is enough, as it
    /// cannot cross 4 KiB whole. At most 8 (64 KiB with start-up traffic),
    /// well under the 128 KiB default, so a relay that ignored the 4 KiB
    /// setting would not cut this circuit either.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn relay_server_cuts_a_circuit_at_its_byte_limit() {
        use super::super::messages::ANNOUNCEMENTS_TOPIC;

        let dir = tempfile::tempdir().expect("temp dir");
        let limits = RelayServerLimits { max_circuit_bytes: 4 * 1024, ..RelayServerLimits::default() };
        let relay = relay_node(&dir, "relay", Some(limits), true);
        let behind = relay_client(&dir, "behind", &relay.addr);
        behind.subscribe(ANNOUNCEMENTS_TOPIC).expect("subscribe");
        assert!(wait_until(15, || reserved(&behind, &relay)));
        let circuit = format!("{}/p2p-circuit/p2p/{}", relay.addr, behind.local_peer_id().0);
        let mut dialer = test_node(&dir, "dialer", NetworkConfig { bootstrap_peers: vec![circuit], ..cfg(0) });
        dialer.start().expect("start");
        dialer.subscribe(ANNOUNCEMENTS_TOPIC).expect("subscribe");
        let payload = vec![0u8; 8 * 1024];
        let mut polls = 0u32;
        let mut published = 0u32;
        let cut = wait_until(15, || {
            if relay.node.relay_server_stats().circuits_closed_over_bytes >= 1 {
                return true;
            }
            // One message a second: GossipSub drops a publish made before it
            // knows the circuit and `behind`'s subscription, so the first
            // ones may go nowhere.
            if polls % 10 == 0 && published < 8 {
                let _ = dialer.publish(ANNOUNCEMENTS_TOPIC, &payload);
                published += 1;
            }
            polls += 1;
            false
        });
        assert!(
            cut,
            "the circuit must be cut at 4 KiB after {published} messages of 8 KiB (stats: {:?}, behind: {:?}, dialer: {:?})",
            relay.node.relay_server_stats(),
            behind.nat_traversal(),
            dialer.nat_traversal()
        );
        let s = relay.node.relay_server_stats();
        assert!(s.circuits_accepted >= 1, "{s:?}");
    }

    /// Test 9 (review R1): with 128 handshake slots, 20 half-open
    /// connections from one IP leave room for a real peer; with the default
    /// 20 they crowd it out, and the refusal is counted as a pending one.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn half_open_connections_do_not_fill_128_handshake_slots() {
        let dir = tempfile::tempdir().expect("temp dir");
        let run = |name: &str, max_pending: u32| -> (bool, ConnectionDenials) {
            let mut target = test_node(&dir, name, NetworkConfig { max_pending_connections: max_pending, ..cfg(0) });
            target.start().expect("start");
            let addr = target.listen_addrs().into_iter().next().expect("listen addr");
            let port: u16 = addr.rsplit('/').next().expect("port").parse().expect("port number");
            // TCP connections that never start the handshake.
            let half_open: Vec<std::net::TcpStream> =
                (0..20).map(|_| std::net::TcpStream::connect(("127.0.0.1", port)).expect("tcp connect")).collect();
            std::thread::sleep(Duration::from_millis(500));
            let target_id = target.local_peer_id().0;
            let mut peer = test_node(
                &dir,
                &format!("{name}-peer"),
                NetworkConfig { bootstrap_peers: vec![format!("{addr}/p2p/{target_id}")], ..cfg(0) },
            );
            peer.start().expect("start");
            // Well inside the handshake timeout, while the 20 still hang.
            let connected = wait_until(4, || peer.identified_peers().contains(&target_id));
            let denials = target.connection_denials();
            drop(half_open);
            (connected, denials)
        };

        let (connected, d) = run("roomy", 128);
        assert!(connected, "a real peer must get a handshake slot ({d:?})");
        assert_eq!(d.pending_inbound_limit, 0, "{d:?}");

        let (connected, d) = run("tight", 20);
        assert!(!connected, "20 half-open connections fill 20 slots ({d:?})");
        assert!(d.pending_inbound_limit >= 1, "the refusal counts as a pending one: {d:?}");
        assert_eq!(d.inbound_limit, d.pending_inbound_limit, "every refusal here was a pending one: {d:?}");
    }

    /// A peer that asks a relay for a reservation, then resets the stream
    /// before the answer can be written (review X5).
    mod raw_hop {
        use std::convert::Infallible;
        use std::future::Future;
        use std::pin::Pin;
        use std::task::{Context, Poll};

        use libp2p::core::upgrade::{DeniedUpgrade, ReadyUpgrade};
        use libp2p::futures::AsyncWriteExt;
        use libp2p::swarm::handler::{ConnectionEvent, FullyNegotiatedOutbound};
        use libp2p::swarm::{
            ConnectionDenied, ConnectionHandler, ConnectionHandlerEvent, ConnectionId, FromSwarm, NetworkBehaviour,
            SubstreamProtocol, THandler, THandlerInEvent, THandlerOutEvent, ToSwarm,
        };
        use libp2p::{Multiaddr, PeerId, StreamProtocol, relay};

        pub(super) struct Behaviour;

        pub(super) struct Handler {
            requested: bool,
            send: Option<Pin<Box<dyn Future<Output = ()> + Send>>>,
        }

        impl ConnectionHandler for Handler {
            type FromBehaviour = Infallible;
            type ToBehaviour = Infallible;
            type InboundProtocol = DeniedUpgrade;
            type OutboundProtocol = ReadyUpgrade<StreamProtocol>;
            type InboundOpenInfo = ();
            type OutboundOpenInfo = ();

            fn listen_protocol(&self) -> SubstreamProtocol<DeniedUpgrade, ()> {
                SubstreamProtocol::new(DeniedUpgrade, ())
            }

            // Keep the connection open, as a peer holding the slot would.
            fn connection_keep_alive(&self) -> bool {
                true
            }

            fn poll(&mut self, cx: &mut Context<'_>) -> Poll<ConnectionHandlerEvent<Self::OutboundProtocol, (), Infallible>> {
                if !self.requested {
                    self.requested = true;
                    return Poll::Ready(ConnectionHandlerEvent::OutboundSubstreamRequest {
                        protocol: SubstreamProtocol::new(ReadyUpgrade::new(relay::HOP_PROTOCOL_NAME), ()),
                    });
                }
                if let Some(send) = self.send.as_mut()
                    && send.as_mut().poll(cx).is_ready()
                {
                    self.send = None;
                }
                Poll::Pending
            }

            fn on_behaviour_event(&mut self, event: Infallible) {
                match event {}
            }

            fn on_connection_event(&mut self, event: ConnectionEvent<DeniedUpgrade, ReadyUpgrade<StreamProtocol>, (), ()>) {
                if let ConnectionEvent::FullyNegotiatedOutbound(FullyNegotiatedOutbound { protocol: mut stream, .. }) = event {
                    self.send = Some(Box::pin(async move {
                        // HopMessage { type: RESERVE }, length-prefixed.
                        let _ = stream.write_all(&[0x02, 0x08, 0x00]).await;
                        let _ = stream.flush().await;
                        // Dropped without closing: yamux resets the stream.
                        drop(stream);
                    }));
                }
            }
        }

        impl NetworkBehaviour for Behaviour {
            type ConnectionHandler = Handler;
            type ToSwarm = Infallible;

            fn handle_established_inbound_connection(
                &mut self,
                _: ConnectionId,
                _: PeerId,
                _: &Multiaddr,
                _: &Multiaddr,
            ) -> Result<THandler<Self>, ConnectionDenied> {
                Ok(Handler { requested: true, send: None })
            }

            fn handle_established_outbound_connection(
                &mut self,
                _: ConnectionId,
                _: PeerId,
                _: &Multiaddr,
                _: libp2p::core::Endpoint,
                _: libp2p::core::transport::PortUse,
            ) -> Result<THandler<Self>, ConnectionDenied> {
                Ok(Handler { requested: false, send: None })
            }

            fn on_swarm_event(&mut self, _: FromSwarm) {}

            fn on_connection_handler_event(&mut self, _: PeerId, _: ConnectionId, event: THandlerOutEvent<Self>) {
                match event {}
            }

            fn poll(&mut self, _: &mut Context<'_>) -> Poll<ToSwarm<Infallible, THandlerInEvent<Self>>> {
                Poll::Pending
            }
        }
    }

    /// A raw-hop peer on its own thread; `closed` turns true when its
    /// connection to the relay is gone.
    struct GhostPeer {
        closed: Arc<std::sync::atomic::AtomicBool>,
        stop: Arc<std::sync::atomic::AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl GhostPeer {
        fn spawn(relay: &str) -> Self {
            use libp2p::swarm::NetworkBehaviour;

            #[derive(NetworkBehaviour)]
            struct Ghost {
                hop: raw_hop::Behaviour,
                // Identifies as a Rotifer node so the relay keeps it.
                identify: identify::Behaviour,
            }

            let relay: Multiaddr = relay.parse().expect("relay addr");
            let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (closed_t, stop_t) = (Arc::clone(&closed), Arc::clone(&stop));
            let thread = std::thread::spawn(move || {
                let rt = tokio::runtime::Runtime::new().expect("runtime");
                rt.block_on(async move {
                    let mut swarm = libp2p::SwarmBuilder::with_new_identity()
                        .with_tokio()
                        .with_tcp(libp2p::tcp::Config::default(), libp2p::noise::Config::new, libp2p::yamux::Config::default)
                        .expect("tcp")
                        .with_behaviour(|key| Ghost {
                            hop: raw_hop::Behaviour,
                            identify: identify::Behaviour::new(identify::Config::new(
                                IDENTIFY_PROTOCOL_VERSION.into(),
                                key.public(),
                            )),
                        })
                        .expect("behaviour")
                        .build();
                    swarm.dial(relay).expect("dial");
                    let mut tick = tokio::time::interval(Duration::from_millis(100));
                    while !stop_t.load(Ordering::Relaxed) {
                        tokio::select! {
                            _ = tick.tick() => {}
                            event = swarm.select_next_some() => {
                                if let SwarmEvent::ConnectionClosed { num_established: 0, .. } = event {
                                    closed_t.store(true, Ordering::Relaxed);
                                }
                            }
                        }
                    }
                });
            });
            Self { closed, stop, thread: Some(thread) }
        }
    }

    impl Drop for GhostPeer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    /// Review X5: libp2p marks a reservation slot taken before writing the
    /// acceptance and does not free it when the write fails, so a peer that
    /// resets the stream and keeps its connection would hold the slot. The
    /// relay closes that peer's connection, freeing the slot at once: with a
    /// single slot, an honest node reserves right after.
    #[test]
    #[cfg_attr(not(feature = "p2p-integration"), ignore = "integration: relay server on real loopback nodes")]
    fn reservation_left_by_a_reset_stream_is_freed() {
        let dir = tempfile::tempdir().expect("temp dir");
        let limits = RelayServerLimits { max_reservations: 1, ..RelayServerLimits::default() };
        let relay = relay_node(&dir, "relay", Some(limits), true);
        assert!(wait_until(5, || relay.node.relay_server_stats().advertising));
        let ghost = GhostPeer::spawn(&relay.addr);
        assert!(
            wait_until(10, || relay.node.relay_server_stats().reservations_accept_failed >= 1),
            "precondition: the reset leaves a reservation granted but not delivered (stats: {:?})",
            relay.node.relay_server_stats()
        );
        assert!(wait_until(3, || ghost.closed.load(Ordering::Relaxed)), "the relay must close the ghost's connection at once");
        let honest = relay_client(&dir, "honest", &relay.addr);
        assert!(
            wait_until(5, || reserved(&honest, &relay)),
            "the slot must be free for an honest node (stats: {:?})",
            relay.node.relay_server_stats()
        );
    }

    // A3-1: AutoNAT asks a connected peer to dial it back, and a node the
    // peer could dial is judged Public. (A refused dial-back still completes
    // the handshake first, so loopback cannot stage Private; the mapping is
    // pinned by `autonat_verdicts_map_to_reachability`.)
    //
    // Loopback is not a global IP, so this only works with the test-only
    // relaxation. The second half pins that a node built the production way
    // keeps libp2p's rule of trusting only global IPs: it neither answers a
    // loopback peer's probe nor probes through one.
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "integration: AutoNAT dial-back on loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn autonat_judges_a_dialable_node_public() {
        let dir = tempfile::tempdir().expect("temp dir");
        let id = |name: &str| dir.path().join(format!("{name}.id"));

        // A separate pair, started first so it is watched the whole time:
        // `asker` probes at the test pace, and its only peer is `production`,
        // built without `with_autonat_on_loopback`.
        let mut production = Node::with_keypair_path(cfg(0), id("production")).expect("build");
        production.start().expect("start");
        let production_id = production.local_peer_id().0;
        let production_addr = format!("{}/p2p/{production_id}", production.listen_addrs()[0]);
        let c = NetworkConfig { bootstrap_peers: vec![production_addr], ..cfg(0) };
        let mut asker = Node::with_keypair_path(c, id("asker")).expect("build").with_autonat_on_loopback();
        asker.start().expect("start");
        let pair_started = std::time::Instant::now();

        let mut server = Node::with_keypair_path(cfg(0), id("server")).expect("build").with_autonat_on_loopback();
        server.start().expect("start");
        let server_addr = format!("{}/p2p/{}", server.listen_addrs()[0], server.local_peer_id().0);
        let c = NetworkConfig { bootstrap_peers: vec![server_addr], ..cfg(0) };
        let mut node = Node::with_keypair_path(c, id("node")).expect("build").with_autonat_on_loopback();
        assert_eq!(node.nat_status(), Reachability::Unknown, "unknown before any probe");
        node.start().expect("start");
        assert!(
            wait_until(20, || node.nat_status() == Reachability::Public),
            "a node the server can dial back must be judged Public (state: {:?})",
            node.nat_traversal()
        );

        assert!(
            asker.identified_peers().contains(&production_id),
            "asker must be connected to the production node"
        );
        // A production node that trusted loopback would answer asker's probes
        // and asker would turn Public within seconds. Watch for 25 s: past
        // libp2p's 15 s boot delay, in case a change to `build_swarm` drops
        // the test pace along with the global-IP rule.
        let remaining = Duration::from_secs(25).saturating_sub(pair_started.elapsed()).as_secs();
        assert!(
            !wait_until(remaining, || asker.nat_status() != Reachability::Unknown
                || production.nat_status() != Reachability::Unknown),
            "a node built the production way must keep AutoNAT's global-IP rule \
             (asker: {:?}, production: {:?})",
            asker.nat_traversal(),
            production.nat_traversal()
        );
    }

    #[test]
    fn autonat_keeps_libp2p_defaults_outside_tests() {
        // Only test code relaxes AutoNAT (`with_autonat_on_loopback` is
        // `#[cfg(test)]`); a node built normally uses libp2p's defaults,
        // which trust only peers seen at global IPs.
        let dir = tempfile::tempdir().expect("temp dir");
        let node = Node::with_keypair_path(cfg(0), dir.path().join("n.id")).expect("build");
        assert!(!node.autonat_on_loopback);
        let used = autonat_config(node.autonat_on_loopback);
        let libp2p = autonat::Config::default();
        assert!(used.only_global_ips);
        assert_eq!(
            (used.boot_delay, used.retry_interval, used.refresh_interval, used.throttle_server_period, used.confidence_max),
            (libp2p.boot_delay, libp2p.retry_interval, libp2p.refresh_interval, libp2p.throttle_server_period, libp2p.confidence_max)
        );
        assert_eq!(
            (used.throttle_clients_global_max, used.throttle_clients_peer_max, used.max_peer_addresses),
            (libp2p.throttle_clients_global_max, libp2p.throttle_clients_peer_max, libp2p.max_peer_addresses)
        );
        assert_eq!(node.nat_status(), Reachability::Unknown);
    }

    // A3-2: the total established cap is inbound + outbound (100 by default)
    // and follows the config. Read off the swarm `start` builds: the per-way
    // caps hide the total in any connection test.
    #[test]
    fn total_connection_cap_is_inbound_plus_outbound() {
        let dir = tempfile::tempdir().expect("temp dir");
        let limits_of = |name: &str, c: NetworkConfig| {
            let node = Node::with_keypair_path(c, dir.path().join(format!("{name}.id"))).expect("build");
            let options = node.swarm_options().expect("options");
            let mut swarm = build_swarm(node.keypair.clone(), &options).expect("swarm");
            format!("{:?}", swarm.behaviour_mut().connection_limits.limits_mut())
        };
        let no_mdns = NetworkConfig { mdns_enabled: false, ..cfg(0) };

        let defaults = limits_of("defaults", no_mdns.clone());
        for field in [
            "max_established_total: Some(100)",
            "max_established_incoming: Some(50)",
            "max_established_outgoing: Some(50)",
        ] {
            assert!(defaults.contains(field), "default limits must have {field}: {defaults}");
        }

        let c = NetworkConfig { max_inbound_connections: 3, max_outbound_connections: 4, ..no_mdns };
        let custom = limits_of("custom", c);
        for field in [
            "max_established_total: Some(7)",
            "max_established_incoming: Some(3)",
            "max_established_outgoing: Some(4)",
        ] {
            assert!(custom.contains(field), "limits must follow the config ({field}): {custom}");
        }
    }

    #[test]
    fn autonat_verdicts_map_to_reachability() {
        let addr: Multiaddr = "/ip4/203.0.113.7/tcp/4001".parse().expect("addr");
        assert_eq!(reachability_of(&autonat::NatStatus::Public(addr)), Reachability::Public);
        assert_eq!(reachability_of(&autonat::NatStatus::Private), Reachability::Private);
        assert_eq!(reachability_of(&autonat::NatStatus::Unknown), Reachability::Unknown);
    }

    // A3-2: refusals are counted by direction and cause, and the outbound cap
    // from the config is enforced.
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "integration: outbound connection cap over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn outbound_cap_refuses_dials_and_counts_them() {
        let dir = tempfile::tempdir().expect("temp dir");
        let mut target = Node::with_keypair_path(cfg(0), dir.path().join("target.pem")).expect("build");
        target.start().expect("start");
        let target_addr = format!("{}/p2p/{}", target.listen_addrs()[0], target.local_peer_id().0);
        let target_id = target.local_peer_id().0;

        let c = NetworkConfig { bootstrap_peers: vec![target_addr], max_outbound_connections: 0, ..cfg(0) };
        let mut capped = Node::with_keypair_path(c, dir.path().join("capped.pem")).expect("build");
        capped.start().expect("start");

        assert!(
            wait_until(10, || capped.connection_denials().outbound_limit >= 1),
            "the dial must be refused by the outbound cap (denials: {:?})",
            capped.connection_denials()
        );
        let d = capped.connection_denials();
        assert_eq!((d.inbound_limit, d.memory), (0, 0), "counted under its own cause only: {d:?}");
        assert_eq!(capped.rejected_connections(), d.total());
        assert!(!capped.identified_peers().contains(&target_id), "no connection was made");
    }

    // A connection refused by a limit must leave no trace in the other
    // behaviours. libp2p asks behaviours in field order; one that records a
    // connection before a later limit refuses it keeps a stale entry, and
    // request-response (under AutoNAT) then panics in the event loop when the
    // peer's real connection closes. The limits are listed first for this.
    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "integration: refused connection and AutoNAT over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn a_refused_connection_does_not_crash_the_event_loop() {
        let dir = tempfile::tempdir().expect("temp dir");
        let id = |name: &str| dir.path().join(format!("{name}.id"));
        let mut prober = Node::with_keypair_path(cfg(0), id("prober")).expect("build").with_autonat_on_loopback();
        prober.start().expect("start");
        let prober_addr = format!("{}/p2p/{}", prober.listen_addrs()[0], prober.local_peer_id().0);

        // Connects out to the prober, then refuses the prober's AutoNAT
        // dial-back under its zero inbound cap.
        let c = NetworkConfig { bootstrap_peers: vec![prober_addr], ..cfg(0) };
        let mut node = Node::with_keypair_path(c, id("node"))
            .expect("build")
            .with_autonat_on_loopback()
            .with_max_established_incoming(0);
        node.start().expect("start");
        assert!(
            wait_until(20, || node.connection_denials().inbound_limit >= 1),
            "precondition: the dial-back must be refused (denials: {:?})",
            node.connection_denials()
        );

        // Closing the real connection is what tripped the stale entry.
        prober.stop().expect("stop");
        std::thread::sleep(Duration::from_secs(2));
        assert!(
            node.subscribe("/rotifer/p2p/1/announcements").is_ok(),
            "the event loop must still be running after a refused connection"
        );
    }

    // -----------------------------------------------------------------
    // A1 — heartbeats with proof of registration (ADR-300 contract v2)
    // -----------------------------------------------------------------

    #[test]
    fn set_attestation_refuses_tokens_that_would_brand_this_node_a_forger() {
        use super::super::por::tests::{claims, header, sign};
        let dir = tempfile::tempdir().expect("temp dir");
        let node = Node::with_keypair_path(cfg(0), dir.path().join("n.id")).expect("build");
        let kp = libp2p::identity::ed25519::Keypair::generate();
        let me = node.local_peer_id().0;
        let mine = sign(&kp, &header("k1"), &claims(&me, 1_800_000_000));
        let theirs = sign(&kp, &header("k1"), &claims("12D3KooWSomeoneElse", 1_800_000_000));
        assert!(node.set_attestation(Some(mine)).is_ok());
        assert!(matches!(node.set_attestation(Some(theirs)), Err(NetworkError::Config(_))));
        assert!(matches!(node.set_attestation(Some("not a token".into())), Err(NetworkError::Config(_))));
        assert!(node.set_attestation(None).is_ok());
    }

    #[test]
    fn peer_score_params_are_the_ruled_ones() {
        // The parameters the swarm is built with (CEO 〔T-140〕 E7), not
        // libp2p's defaults: if either side drifts, this fails.
        let (params, thresholds) = peer_score_params();
        assert_eq!(params.app_specific_weight, 1.0);
        assert!(params.topics.is_empty(), "no topic scores: P1–P4 stay off");
        assert_eq!(
            (thresholds.gossip_threshold, thresholds.publish_threshold, thresholds.graylist_threshold),
            (-10.0, -50.0, -80.0)
        );
    }

    #[test]
    fn p5_carries_the_same_ip_penalty_but_only_por_blocks() {
        // K10 (T-158; ADR-304 revision C6 ①): P5 = PoR + P6; blocking on PoR.
        let graylist = peer_score_params().1.graylist_threshold;
        assert_eq!(p5_and_block(0.0, 0.0, graylist), (0.0, false));
        assert_eq!(p5_and_block(por::REGISTERED_BONUS, -5.0, graylist), (por::REGISTERED_BONUS - 5.0, false));
        // Sixteen peers on one IP: −180 from P6 alone is far below the
        // graylist threshold, and still no block.
        assert_eq!(p5_and_block(0.0, -180.0, graylist), (-180.0, false));
        // A forgery blocks, with or without a shared IP.
        assert_eq!(p5_and_block(-100.0, 0.0, graylist), (-100.0, true));
        assert_eq!(p5_and_block(-100.0, -5.0, graylist), (-105.0, true));
        assert!(p5_and_block(graylist, 0.0, graylist).1, "at the threshold, as before");
    }

    #[test]
    fn connection_events_refresh_scores_at_most_once_a_second() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        // A lone event refreshes at once.
        let mut g = ScoreRefreshGate::default();
        assert!(g.poke(at(0)));
        assert_eq!(g.due(), None);
        // One 300 ms later is held until 1 s after the last refresh.
        assert!(!g.poke(at(300)));
        assert_eq!(g.due(), Some(at(1000)));
        assert!(!g.fire(at(999)));
        assert!(g.fire(at(1000)), "the held event is answered within 1 s");
        assert_eq!(g.due(), None);
        // After a quiet second, the next one refreshes at once again.
        assert!(g.poke(at(2500)));

        // Bursts: events every `events_ms` within [0, span) (an event every
        // 2 ms for 5 s, ...), with the held refresh fired when it is due, as
        // the event loop's timer does. Refreshes are at least 1 s apart and the
        // last comes less than 1 s after the last event, so at most
        // ⌈span⌉ + 1 of them.
        for (events_ms, span_ms) in [(2u64, 5_000u64), (50, 7_300), (999, 10_000), (1, 400)] {
            let mut g = ScoreRefreshGate::default();
            let mut refreshes = 0;
            let mut t = 0;
            while t < span_ms {
                if let Some(due) = g.due()
                    && due <= at(t)
                {
                    assert!(g.fire(due));
                    refreshes += 1;
                }
                if g.poke(at(t)) {
                    refreshes += 1;
                }
                t += events_ms;
            }
            if let Some(due) = g.due() {
                assert!(g.fire(due), "the last held event is answered too");
                refreshes += 1;
            }
            let bound = span_ms.div_ceil(1000) + 1;
            assert!(
                refreshes <= bound,
                "{} events over {span_ms} ms: {refreshes} refreshes, at most {bound}",
                span_ms.div_ceil(events_ms)
            );
            assert!(refreshes >= 1);
        }
    }

    #[test]
    fn peer_score_ip_colocation_is_explicit() {
        // P6 is stated, not inherited (A6 design v3 §3): if libp2p's default
        // or ours drifts, this fails. Since K10 (T-158) the node applies it
        // through P5 from its own count, so GossipSub's own P6 is off; the
        // curve is still libp2p's default. No IP is exempt outside tests.
        let (params, _) = peer_score_params();
        assert_eq!((outbound::P6_WEIGHT, outbound::P6_THRESHOLD), (-5.0, 10.0));
        assert_eq!(params.ip_colocation_factor_weight, 0.0, "GossipSub's P6 off, or it counts twice");
        assert!(params.ip_colocation_factor_whitelist.is_empty());
        let default = gossipsub::PeerScoreParams::default();
        assert_eq!(
            (default.ip_colocation_factor_weight, default.ip_colocation_factor_threshold),
            (outbound::P6_WEIGHT, outbound::P6_THRESHOLD),
            "the values are libp2p's defaults, kept on the evidence (§3.2)"
        );
        // And the swarm's GossipSub keeps three self-dialled mesh peers.
        assert_eq!(gossipsub_config().mesh_outbound_min(), 3);
        assert_eq!(PolicyOptions::default().mesh_outbound_min, 3);
        assert!(!PolicyOptions::default().p6_loopback_whitelist);
        // The test-only backoffs leave production at libp2p's defaults.
        assert_eq!(gossipsub_config().prune_backoff(), Duration::from_secs(60));
        assert_eq!(gossipsub_config().unsubscribe_backoff(), Duration::from_secs(10));
        assert_eq!(
            (PolicyOptions::default().prune_backoff, PolicyOptions::default().unsubscribe_backoff),
            (None, None)
        );
    }

    #[test]
    fn kad_replication_republication_and_caching_stay_off() {
        // T20: the forgery charge assumes a PUT comes from the node that chose
        // to send it. Turning any of these back on breaks that premise.
        let config = format!("{:?}", kad_config());
        // Each field's own value, read up to the next delimiter: a field
        // whose name ends another's (record_ttl, provider_record_ttl) cannot
        // stand in for it.
        let field = |name: &str| -> Option<&str> {
            [", ", "{ "].iter().find_map(|lead| {
                let start = config.find(&format!("{lead}{name}: "))? + lead.len() + name.len() + 2;
                let rest = &config[start..];
                Some(&rest[..rest.find([',', ' ']).unwrap_or(rest.len())])
            })
        };
        for (name, value) in [
            ("record_replication_interval", "None"),
            ("record_publication_interval", "None"),
            ("provider_publication_interval", "None"),
            ("caching", "Disabled"),
            ("record_ttl", "Some(86400s)"),
            ("provider_record_ttl", "Some(86400s)"),
            ("max_packet_size", "65536"),
            ("record_filtering", "FilterBoth"),
        ] {
            assert_eq!(field(name), Some(value), "{name} in {config}");
        }
        assert!(config.contains("protocol_names: [\"/rotifer/gene-discovery/1.0.0\"]"), "{config}");
    }

    #[test]
    fn kademlia_is_fed_at_most_eight_short_addresses_per_peer() {
        let id = Libp2pPeerId::random();
        let mut kademlia = kad::Behaviour::with_config(id, GeneStore::new(id), kad_config());
        let peer = Libp2pPeerId::random();
        let long: Multiaddr = format!("/dns4/{}.example/tcp/1", "a".repeat(120)).parse().unwrap();
        feed_kad(&mut kademlia, &peer, long);
        assert!(kademlia.kbucket(peer).is_none_or(|b| b.iter().all(|e| e.node.key.preimage() != &peer)), "a long address is not fed");
        for port in 1..=12u16 {
            feed_kad(&mut kademlia, &peer, format!("/ip4/10.0.0.1/tcp/{port}").parse().unwrap());
        }
        let count = kademlia.kbucket(peer).and_then(|b| b.iter().find(|e| e.node.key.preimage() == &peer).map(|e| e.node.value.len()));
        assert_eq!(count, Some(KAD_ADDRS_PER_PEER));
    }

    #[test]
    fn generic_put_refuses_gene_record_keys() {
        // Refused before reaching the event loop, so an unstarted node shows
        // it; any other key gets as far as "not connected".
        let node_dir = tempfile::tempdir().expect("temp dir");
        let node = isolated(&node_dir, cfg(0)).expect("build");
        let gene_key = super::super::gene_record::record_key(&format!("v2:{}", "ab".repeat(32)), &Libp2pPeerId::random());
        assert!(matches!(node.put_record(&gene_key, b"x"), Err(NetworkError::ReservedKey(_))));
        assert!(matches!(node.put_record(b"/rotifer/gene/", b"x"), Err(NetworkError::ReservedKey(_))));
        assert!(matches!(node.put_record(b"other/key", b"x"), Err(NetworkError::NotConnected)));
    }

    /// CEO 〔T-156〕: a peer that does not speak Rotifer's DHT never enters
    /// the heard-of level, whether we dialled it or it listed addresses.
    #[test]
    fn a_peer_without_the_dht_is_not_heard_of() {
        let (dht, plain) = (Libp2pPeerId::random(), Libp2pPeerId::random());
        let dialled: Multiaddr = "/ip4/192.0.2.1/tcp/4001".parse().unwrap();
        let listen: Vec<Multiaddr> = vec!["/ip4/192.0.2.2/tcp/4001".parse().unwrap()];
        let (mut met, mut unconfirmed) = (Vec::new(), HashMap::new());
        note_unconfirmed_dial(&mut unconfirmed, plain, dialled.clone());
        note_unconfirmed_dial(&mut unconfirmed, dht, dialled.clone());
        assert!(met.is_empty(), "nothing is heard of before Identify");
        record_heard_of(&mut met, &mut unconfirmed, &plain, false, &listen);
        assert!(met.is_empty(), "no DHT: neither the dialled nor the listen address is recorded");
        record_heard_of(&mut met, &mut unconfirmed, &dht, true, &listen);
        assert_eq!(met, vec![format!("{dialled}/p2p/{dht}"), format!("{}/p2p/{dht}", listen[0])]);
        assert!(unconfirmed.is_empty(), "Identify settles every held address");
    }

    #[test]
    fn a_peer_that_stops_offering_the_dht_leaves_the_heard_of_level() {
        let (keep, gone) = (Libp2pPeerId::random(), Libp2pPeerId::random());
        let listen: Vec<Multiaddr> = vec!["/ip4/192.0.2.3/tcp/4001".parse().unwrap()];
        let (mut met, mut unconfirmed) = (Vec::new(), HashMap::new());
        record_heard_of(&mut met, &mut unconfirmed, &keep, true, &listen);
        record_heard_of(&mut met, &mut unconfirmed, &gone, true, &listen);
        assert_eq!(met.len(), 2);
        record_heard_of(&mut met, &mut unconfirmed, &gone, false, &listen);
        assert_eq!(met, vec![format!("{}/p2p/{keep}", listen[0])]);
    }

    /// A node whose identity and peer store live in `dir`, never in
    /// `~/.rotifer`: a test must not read or write the user's own node state
    /// (the restart-time peer-store feed made one test depend on it).
    fn isolated(dir: &tempfile::TempDir, config: NetworkConfig) -> Result<Node, NetworkError> {
        Node::with_paths(config, dir.path().join("identity.pem"), dir.path().join("peers.json"))
    }

    #[test]
    fn peer_lists_are_empty_before_start_and_after_stop() {
        let node_dir = tempfile::tempdir().expect("temp dir");
        let mut node = isolated(&node_dir, cfg(0)).expect("build");
        assert!(node.dht_peers().is_empty());
        assert!(node.connected_peers().is_empty());
        node.start().expect("start");
        assert!(node.dht_peers().is_empty(), "a lone node has no DHT peers");
        assert!(node.connected_peers().is_empty(), "a lone node has no connections");
        node.stop().expect("stop");
        assert!(node.dht_peers().is_empty());
        assert!(node.connected_peers().is_empty());
    }

    #[test]
    fn provider_api_refuses_gene_ids_that_are_not_v2() {
        // Refused before reaching the event loop, so an unstarted node shows
        // it; a v2 ID gets as far as "not connected".
        let node_dir = tempfile::tempdir().expect("temp dir");
        let node = isolated(&node_dir, cfg(0)).expect("build");
        for bad in ["v1:abc", "gene-name", "v2:XYZ", "", &format!("v2:{}", "ab".repeat(31))] {
            assert!(matches!(node.start_providing_gene(bad), Err(NetworkError::NotV2GeneId(ref g)) if g == bad), "{bad:?}");
            assert!(matches!(node.find_gene_providers(bad), Err(NetworkError::NotV2GeneId(ref g)) if g == bad), "{bad:?}");
        }
        let good = format!("v2:{}", "ab".repeat(32));
        assert!(matches!(node.start_providing_gene(&good), Err(NetworkError::NotConnected)));
        assert!(matches!(node.find_gene_providers(&good), Err(NetworkError::NotConnected)));
    }

    #[test]
    fn generic_put_refuses_provider_keys() {
        // A provider key holds provider records only (v1 §2.2), so the
        // generic put refuses it before reaching the event loop.
        let node_dir = tempfile::tempdir().expect("temp dir");
        let node = isolated(&node_dir, cfg(0)).expect("build");
        let provider_key = super::super::gene_record::provider_key(&format!("v2:{}", "ab".repeat(32))).unwrap();
        assert!(matches!(node.put_record(&provider_key, b"x"), Err(NetworkError::ReservedKey(_))));
        // Same length, different multihash prefix: not a provider key.
        let mut other = provider_key.clone();
        other[0] = 0x13;
        assert!(matches!(node.put_record(&other, b"x"), Err(NetworkError::NotConnected)));
    }

    #[test]
    fn a_bad_trust_anchor_fails_start() {
        let dir = tempfile::tempdir().expect("temp dir");
        let anchors = vec![super::super::por::TrustAnchor {
            iss: "https://rotifer.dev".into(),
            jwks_url: "http://rotifer.dev/.well-known/jwks.json".into(),
        }];
        let mut node = Node::with_keypair_path(NetworkConfig { trust_anchors: anchors, ..cfg(0) }, dir.path().join("n.id"))
            .expect("build");
        assert!(matches!(node.start(), Err(NetworkError::Config(_))));
        assert!(!node.listening);
    }

    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "two-node integration: heartbeat attestation over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn heartbeats_carry_a_checked_attestation_between_two_nodes() {
        use super::super::por::tests::{JwksServer, claims, header, jwks_json, sign};
        use super::super::por::{AttestationStatus, DEFAULT_ISSUER, TrustAnchor};
        let issuer = libp2p::identity::ed25519::Keypair::generate();
        let server = JwksServer::serve(jwks_json(&issuer, "k1", ""));
        let anchors = vec![TrustAnchor { iss: DEFAULT_ISSUER.into(), jwks_url: server.url.clone() }];
        let dir = tempfile::tempdir().expect("temp dir");

        let mut a = Node::with_keypair_path(cfg(0), dir.path().join("a.id"))
            .expect("build")
            .with_heartbeat_interval(Duration::from_secs(2));
        let iat = wall_clock_ms() / 1000 - 60;
        a.set_attestation(Some(sign(&issuer, &header("k1"), &claims(&a.local_peer_id().0, iat)))).expect("attest");
        a.start().expect("start");
        let a_addr = a.listen_addrs()[0].clone();
        let c = NetworkConfig { bootstrap_peers: vec![a_addr], trust_anchors: anchors, ..cfg(0) };
        let mut b = Node::with_keypair_path(c, dir.path().join("b.id"))
            .expect("build")
            .with_heartbeat_interval(Duration::from_secs(2));
        b.start().expect("start");

        let a_id = a.local_peer_id().0;
        let b_id = b.local_peer_id().0;
        assert!(
            wait_until(30, || b.peer_attestation(&a_id).is_some_and(|p| p.status == AttestationStatus::Valid)),
            "B must see A as registered (A: {:?}, stats {:?}, JWKS fetches {})",
            b.peer_attestation(&a_id),
            b.heartbeat_stats(),
            server.hits.load(Ordering::Relaxed)
        );
        let seen = b.peer_attestation(&a_id).unwrap();
        assert_eq!(seen.iss.as_deref(), Some(DEFAULT_ISSUER));
        assert_eq!(seen.forged, 0);
        assert!(
            wait_until(20, || a.peer_attestation(&b_id).is_some()),
            "A must hear B's anonymous heartbeat too"
        );
        assert_eq!(a.peer_attestation(&b_id).unwrap().status, AttestationStatus::None);
        assert_eq!(server.hits.load(Ordering::Relaxed), 1, "keys are fetched once and cached");
        assert!(dir.path().join("jwks-cache.json").exists(), "and kept on disk for offline restarts");
        assert!(
            !b.received_messages().iter().any(|m| m.topic == HEARTBEATS_TOPIC),
            "heartbeats are not surfaced as gossip messages"
        );
        assert_eq!(b.invalid_message_count(), 0);
    }

    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "two-node integration: peer scores over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn peer_scores_follow_registration_between_two_nodes() {
        use super::super::por::tests::{JwksServer, claims, header, jwks_json, sign};
        use super::super::por::{DEFAULT_ISSUER, REGISTERED_BONUS, TrustAnchor};
        let issuer = libp2p::identity::ed25519::Keypair::generate();
        let server = JwksServer::serve(jwks_json(&issuer, "k1", ""));
        let anchors = vec![TrustAnchor { iss: DEFAULT_ISSUER.into(), jwks_url: server.url.clone() }];
        let dir = tempfile::tempdir().expect("temp dir");
        let mut a = Node::with_keypair_path(NetworkConfig { trust_anchors: anchors.clone(), ..cfg(0) }, dir.path().join("a.id"))
            .expect("build")
            .with_heartbeat_interval(Duration::from_secs(2));
        let iat = wall_clock_ms() / 1000 - 60;
        a.set_attestation(Some(sign(&issuer, &header("k1"), &claims(&a.local_peer_id().0, iat)))).expect("attest");
        a.start().expect("start");
        let c = NetworkConfig { bootstrap_peers: vec![a.listen_addrs()[0].clone()], trust_anchors: anchors, ..cfg(0) };
        let mut b = Node::with_keypair_path(c, dir.path().join("b.id"))
            .expect("build")
            .with_heartbeat_interval(Duration::from_secs(2));
        b.start().expect("start");
        let (a_id, b_id) = (a.local_peer_id().0, b.local_peer_id().0);
        assert!(
            wait_until(30, || b.peer_score(&a_id) == Some(REGISTERED_BONUS)),
            "B must score registered A at +20 (score {:?}, A: {:?})",
            b.peer_score(&a_id),
            b.peer_attestation(&a_id)
        );
        assert!(
            wait_until(20, || a.peer_attestation(&b_id).is_some()),
            "A must hear B's anonymous heartbeat"
        );
        assert_eq!(a.peer_score(&b_id), Some(0.0), "anonymous: a full participant at 0");
        assert_eq!(b.peer_score("12D3KooWNotConnected"), None);
    }

    #[test]
    #[cfg_attr(
        not(feature = "p2p-integration"),
        ignore = "cross-layer: the Cloud issuer's code under Deno, two nodes over loopback — enable the p2p-integration feature or run with --ignored"
    )]
    fn cross_layer_a_node_registered_by_the_real_issuer_is_seen_as_registered() {
        use super::super::por::tests::DenoIssuer;
        use super::super::por::{AttestationStatus, DEFAULT_ISSUER, TrustAnchor};
        let dir = tempfile::tempdir().expect("temp dir");
        let mut a = Node::with_keypair_path(cfg(0), dir.path().join("a.id"))
            .expect("build")
            .with_heartbeat_interval(Duration::from_secs(2));
        let a_id = a.local_peer_id().0;
        let Some(issuer) = DenoIssuer::start(&a_id, "12D3KooWDoesNotMatterHere") else { return };
        a.set_attestation(Some(issuer.token("valid"))).expect("attest");
        a.start().expect("start");
        let anchors = vec![TrustAnchor { iss: DEFAULT_ISSUER.into(), jwks_url: issuer.url.clone() }];
        let c = NetworkConfig { bootstrap_peers: vec![a.listen_addrs()[0].clone()], trust_anchors: anchors, ..cfg(0) };
        let mut b = Node::with_keypair_path(c, dir.path().join("b.id")).expect("build");
        b.start().expect("start");
        assert!(
            wait_until(30, || b.peer_attestation(&a_id).is_some_and(|p| p.status == AttestationStatus::Valid)),
            "B must see A as registered (A: {:?}, stats {:?})",
            b.peer_attestation(&a_id),
            b.heartbeat_stats()
        );
        assert_eq!(b.peer_attestation(&a_id).unwrap().sub.as_deref(), Some(issuer.sub.as_str()));
    }
}
