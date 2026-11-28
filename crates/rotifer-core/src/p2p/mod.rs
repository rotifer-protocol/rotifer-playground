//! P2P gene network foundation.
//!
//! v0.5 defined the protocol identifiers, message types, and a `StubNetwork`.
//! v0.9 adds the real libp2p networking in [`node`]: a Swarm with Kademlia
//! (peer discovery + a distributed record store) and GossipSub (announcement
//! broadcast). Earlier single-node `discovery`/`gossip` placeholders were
//! folded into [`node`] once the real multi-node implementation landed.
//!
//! Supporting submodules: `messages` (wire format), `security` (peer
//! validation + rate limiting), `cloud_sync` (Cloud<->P2P consistency),
//! `heartbeat` and `por` (node heartbeats and their proof of registration),
//! `gene_record` (the signed DHT gene record, frozen v1).

use serde::{Deserialize, Serialize};

pub mod cloud_sync;
pub mod discover;
pub mod gene_record;
pub mod gene_store;
pub mod heartbeat;
pub mod memory;
pub mod messages;
pub mod node;
pub mod outbound;
pub mod peerstore;
pub mod por;
pub mod relay_server;
pub mod security;

// Exploratory two-node connectivity spike (test-only).
#[cfg(test)]
mod spike;

// Attacks on a real node over loopback (test-only, p2p-integration).
#[cfg(test)]
mod adversarial;

// A1-2 attack report (v0.9.5): forged announcements, Eclipse, Sybil.
#[cfg(test)]
mod attack_a1_2;

// A6 connection policy acceptance (v0.9.5): self-chosen outbound peers,
// bootstrap keeper, P6.
#[cfg(test)]
mod attack_a6;

/// Protocol identifier for gene discovery.
pub const GENE_DISCOVERY_PROTOCOL: &str = "/rotifer/gene-discovery/1.0.0";

/// Protocol identifier for gene metadata gossip.
pub const GENE_GOSSIP_PROTOCOL: &str = "/rotifer/gene-gossip/1.0.0";

/// A peer in the Rotifer P2P network.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct PeerId(pub String);

/// Multiaddr-like address for a peer.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerAddr {
    pub peer_id: PeerId,
    pub address: String,
    pub last_seen: u64,
}

/// Gene announcement broadcast via GossipSub — the frozen wire record
/// (`proto/p2p-wire-v1.proto`). The publisher is not a field: it is the
/// GossipSub-authenticated source of the message, which cannot be forged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GeneAnnouncement {
    /// Content-derived v2 gene ID (`docs/gene-id-v2.md`).
    pub gene_id: String,
    /// Display only, as claimed by the announcing node.
    pub name: String,
    pub domain: String,
    /// `Native` | `Wrapped` | `Hybrid`.
    pub fidelity: String,
    /// IR spec version of a compiled gene; empty for Wrapped.
    pub ir_spec: String,
    /// SemVer label — display only, as claimed by the announcing node. Not
    /// part of the identity and not a basis for trust.
    pub version: String,
    /// Unix milliseconds.
    pub timestamp_ms: u64,
}

/// Discovery query for finding genes by domain or keyword.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveryQuery {
    pub query: String,
    pub domain: Option<String>,
    pub max_results: u32,
    pub requester: PeerId,
}

/// Response to a discovery query.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveryResponse {
    pub announcements: Vec<GeneAnnouncement>,
    pub responder: PeerId,
    pub total_known: u32,
}

/// Network configuration for a Rotifer P2P node.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkConfig {
    pub node_id: String,
    /// Listen interface for the libp2p TCP/QUIC transport. Defaults to
    /// `127.0.0.1` (loopback only); set to `0.0.0.0` to accept connections from
    /// other hosts on the network (LAN / internet — needed for multi-machine).
    pub listen_host: String,
    pub listen_port: u16,
    pub bootstrap_peers: Vec<String>,
    pub enabled: bool,
    /// mDNS LAN discovery (P2P RFC §4.4 `mdns_enabled`, §5.1). On by default,
    /// but it only runs when `listen_host` is not loopback: mDNS announces a
    /// node at the source IP of its multicast packet, so a loopback-only node
    /// could not be reached and would only expose its PeerId to the LAN. Turn
    /// it off on untrusted networks (§5.1.2, `rotifer network start --no-mdns`).
    /// Absent in configs written before it existed, which read as on.
    #[serde(default = "default_mdns_enabled")]
    pub mdns_enabled: bool,
    /// Maximum simultaneous inbound connections (P2P RFC §4.1.4). Connections
    /// that reach this node through a relay count as inbound, so a relay can
    /// never fill more than this share of the node's connections (§8.5).
    #[serde(default = "default_max_inbound_connections")]
    pub max_inbound_connections: u32,
    /// Maximum simultaneous outbound connections (P2P RFC §4.1.4).
    #[serde(default = "default_max_outbound_connections")]
    pub max_outbound_connections: u32,
    /// Maximum connections still being set up (P2P RFC §4.1.4), applied to
    /// each direction separately.
    #[serde(default = "default_max_pending_connections")]
    pub max_pending_connections: u32,
    /// Circuit Relay v2 relays to hold a reservation on, so peers that cannot
    /// dial this node directly (it is behind NAT) can reach it through them
    /// (ADR-304 D1). Each entry is a multiaddr ending in `/p2p/<relay PeerId>`.
    /// Empty by default and never hardcoded: no relay is deployed yet, and
    /// running one is the founder's call (ADR-304 D3). A relay sees the IP
    /// addresses of both ends of every circuit through it (§8.7).
    #[serde(default)]
    pub relays: Vec<String>,
    /// Serve as a Circuit Relay v2 relay for other nodes, with these limits
    /// (ADR-304 D3; T-231 B2 design §2.2). `None`, the default, is off: a
    /// relay sees both ends' IP addresses (§8.7) and spends outbound traffic,
    /// so only an operator who chose to run one turns it on. It serves only
    /// while the node has an `announce` address (libp2p offers the relay
    /// protocol only with a confirmed external address). Absent in older
    /// configs, which read as off.
    #[serde(default)]
    pub relay_server: Option<relay_server::RelayServerLimits>,
    /// This node's public addresses, as its operator declares them (design
    /// §2.3): each exactly `/ip4/<public IPv4>/tcp/<port>`; DNS names, private
    /// and loopback addresses fail `start`. They are taken as confirmed
    /// external addresses: peers learn them through Identify, and a relay
    /// server hands them to the nodes that reserve on it. Empty by default.
    #[serde(default)]
    pub announce: Vec<String>,
    /// Issuers whose proof-of-registration tokens this node checks in other
    /// nodes' heartbeats, each with the address of its published keys
    /// (ADR-300 locked contract v2, "信任锚"). Defaults to
    /// `https://rotifer.dev` alone; a self-hosted issuer is added here, and
    /// removing the default stops trusting it. Absent in older configs, which
    /// read as the default.
    #[serde(default = "por::default_trust_anchors")]
    pub trust_anchors: Vec<por::TrustAnchor>,
}

fn default_mdns_enabled() -> bool {
    true
}

/// P2P RFC §4.1.4 defaults: 50 in, 50 out, 20 pending.
pub const DEFAULT_MAX_INBOUND_CONNECTIONS: u32 = node::MAX_ESTABLISHED_INCOMING;
pub const DEFAULT_MAX_OUTBOUND_CONNECTIONS: u32 = node::MAX_ESTABLISHED_OUTGOING;
pub const DEFAULT_MAX_PENDING_CONNECTIONS: u32 = node::MAX_PENDING;

fn default_max_inbound_connections() -> u32 {
    DEFAULT_MAX_INBOUND_CONNECTIONS
}

fn default_max_outbound_connections() -> u32 {
    DEFAULT_MAX_OUTBOUND_CONNECTIONS
}

fn default_max_pending_connections() -> u32 {
    DEFAULT_MAX_PENDING_CONNECTIONS
}

impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            node_id: uuid::Uuid::new_v4().to_string(),
            listen_host: "127.0.0.1".to_string(),
            listen_port: 9878,
            // No default bootstrap peer. The previous default,
            // `/dns4/bootstrap.rotifer.dev/tcp/9878`, was a placeholder that
            // could never work: the host does not resolve (NXDOMAIN), and
            // `/dns4/` needs a DNS-resolving transport, which this build
            // deliberately omits (libp2p's `dns` feature pulls hickory-proto and
            // its open advisories). Dial failures are best-effort and silent, so
            // it looked like bootstrapping while nothing connected.
            //
            // The official public nodes are online; their addresses are
            // published only on rotifer.dev, on the CLI `network` docs page
            // (https://rotifer.dev/docs/cli/network/), not here (ADR-313 R1).
            // This default list stays empty until milestone B5. Pass peers
            // explicitly (`rotifer network start -b <multiaddr>`) and prefer
            // `/ip4/` addresses; adding a `/dns4/` default again also means
            // re-enabling DNS in the transport.
            bootstrap_peers: Vec::new(),
            enabled: false,
            mdns_enabled: default_mdns_enabled(),
            max_inbound_connections: DEFAULT_MAX_INBOUND_CONNECTIONS,
            max_outbound_connections: DEFAULT_MAX_OUTBOUND_CONNECTIONS,
            max_pending_connections: DEFAULT_MAX_PENDING_CONNECTIONS,
            relays: Vec::new(),
            relay_server: None,
            announce: Vec::new(),
            trust_anchors: por::default_trust_anchors(),
        }
    }
}

/// Trait for P2P network operations.
/// Implementations will use libp2p in v0.6+.
pub trait GeneNetwork: Send + Sync {
    /// Announce a gene to the network.
    fn announce(&self, announcement: GeneAnnouncement) -> Result<(), NetworkError>;

    /// Search for genes matching a query.
    fn discover(&self, query: DiscoveryQuery) -> Result<DiscoveryResponse, NetworkError>;

    /// List connected peers.
    fn peers(&self) -> Vec<PeerAddr>;

    /// Check if the node is connected to the network.
    fn is_connected(&self) -> bool;
}

/// Errors from P2P network operations.
#[derive(Debug, thiserror::Error)]
pub enum NetworkError {
    #[error("node not connected")]
    NotConnected,
    #[error("peer not found: {0}")]
    PeerNotFound(String),
    #[error("timeout waiting for response")]
    Timeout,
    #[error("network error: {0}")]
    Transport(String),
    #[error("topic has no registered validator: {0}")]
    UnregisteredTopic(String),
    #[error("key is reserved for gene records: {0}")]
    ReservedKey(String),
    /// Provider records are kept only under a v2 gene ID's multihash (v1
    /// §2.2); any other ID has no provider key.
    #[error("not a v2 gene ID, so it has no provider key: {0}")]
    NotV2GeneId(String),
    #[error("invalid configuration: {0}")]
    Config(String),
}

/// Stub implementation for v0.5 — logs operations but doesn't connect.
pub struct StubNetwork {
    config: NetworkConfig,
}

impl StubNetwork {
    pub fn new(config: NetworkConfig) -> Self {
        Self { config }
    }
}

impl GeneNetwork for StubNetwork {
    fn announce(&self, _announcement: GeneAnnouncement) -> Result<(), NetworkError> {
        if !self.config.enabled {
            return Err(NetworkError::NotConnected);
        }
        Ok(())
    }

    fn discover(&self, _query: DiscoveryQuery) -> Result<DiscoveryResponse, NetworkError> {
        if !self.config.enabled {
            return Err(NetworkError::NotConnected);
        }
        Ok(DiscoveryResponse {
            announcements: vec![],
            responder: PeerId(self.config.node_id.clone()),
            total_known: 0,
        })
    }

    fn peers(&self) -> Vec<PeerAddr> {
        self.config
            .bootstrap_peers
            .iter()
            .map(|addr| PeerAddr {
                peer_id: PeerId("bootstrap".to_string()),
                address: addr.clone(),
                last_seen: 0,
            })
            .collect()
    }

    fn is_connected(&self) -> bool {
        self.config.enabled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config() {
        let config = NetworkConfig::default();
        assert_eq!(config.listen_port, 9878);
        assert!(!config.enabled);
        // Ships with no bootstrap peer: official infrastructure is not deployed,
        // and a `/dns4/` placeholder would silently fail to dial (no DNS
        // transport in this build). Peers are supplied explicitly instead.
        assert!(config.bootstrap_peers.is_empty());
    }

    #[test]
    fn stub_not_connected_by_default() {
        let net = StubNetwork::new(NetworkConfig::default());
        assert!(!net.is_connected());
    }

    #[test]
    fn stub_announce_fails_when_disconnected() {
        let net = StubNetwork::new(NetworkConfig::default());
        let ann = GeneAnnouncement {
            gene_id: "test".into(),
            name: "test-gene".into(),
            domain: "test".into(),
            version: "0.1.0".into(),
            fidelity: "Native".into(),
            ir_spec: "".into(),
            timestamp_ms: 0,
        };
        assert!(net.announce(ann).is_err());
    }

    #[test]
    fn stub_announce_succeeds_when_connected() {
        let config = NetworkConfig {
            enabled: true,
            ..Default::default()
        };
        let net = StubNetwork::new(config);
        let ann = GeneAnnouncement {
            gene_id: "test".into(),
            name: "test-gene".into(),
            domain: "test".into(),
            version: "0.1.0".into(),
            fidelity: "Native".into(),
            ir_spec: "".into(),
            timestamp_ms: 0,
        };
        assert!(net.announce(ann).is_ok());
    }

    #[test]
    fn stub_discover_returns_empty() {
        let config = NetworkConfig {
            enabled: true,
            ..Default::default()
        };
        let net = StubNetwork::new(config);
        let query = DiscoveryQuery {
            query: "search".into(),
            domain: None,
            max_results: 10,
            requester: PeerId("me".into()),
        };
        let resp = net.discover(query).unwrap();
        assert!(resp.announcements.is_empty());
        assert_eq!(resp.total_known, 0);
    }

    #[test]
    fn stub_peers_returns_bootstrap() {
        // Configure peers explicitly — the default is now empty, so relying on
        // it would assert 0 == 0 and stop testing the mapping at all.
        let config = NetworkConfig {
            bootstrap_peers: vec![
                "/ip4/127.0.0.1/tcp/4001".into(),
                "/ip4/127.0.0.1/tcp/4002".into(),
            ],
            ..NetworkConfig::default()
        };
        let bootstrap_count = config.bootstrap_peers.len();
        let net = StubNetwork::new(config);
        assert_eq!(net.peers().len(), bootstrap_count);
    }

    #[test]
    fn peer_id_equality() {
        let a = PeerId("abc".into());
        let b = PeerId("abc".into());
        let c = PeerId("xyz".into());
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn gene_announcement_serde() {
        let ann = GeneAnnouncement {
            gene_id: "id-123".into(),
            name: "my-gene".into(),
            domain: "search.web".into(),
            version: "0.1.0".into(),
            fidelity: "Native".into(),
            ir_spec: "".into(),
            timestamp_ms: 1000,
        };
        let json = serde_json::to_string(&ann).unwrap();
        let decoded: GeneAnnouncement = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded.gene_id, "id-123");
        assert_eq!(decoded.name, "my-gene");
        assert_eq!(decoded, ann);
    }

    #[test]
    fn network_config_serde() {
        let config = NetworkConfig {
            node_id: "node-1".into(),
            listen_host: "0.0.0.0".into(),
            listen_port: 4001,
            bootstrap_peers: vec!["/ip4/127.0.0.1/tcp/4001".into()],
            enabled: true,
            mdns_enabled: true,
            ..NetworkConfig::default()
        };
        let json = serde_json::to_string(&config).unwrap();
        let decoded: NetworkConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded.node_id, "node-1");
        assert_eq!(decoded.listen_host, "0.0.0.0");
        assert_eq!(decoded.listen_port, 4001);
        assert!(decoded.enabled);
    }

    #[test]
    fn network_config_mdns_defaults_on_and_round_trips_off() {
        // RFC §4.4: `mdns_enabled` defaults to true. A config written before
        // the field existed must read as on, and an explicit off must survive.
        assert!(NetworkConfig::default().mdns_enabled);
        let legacy = r#"{"node_id":"n","listen_host":"127.0.0.1","listen_port":9878,"bootstrap_peers":[],"enabled":true}"#;
        assert!(serde_json::from_str::<NetworkConfig>(legacy).unwrap().mdns_enabled);
        let off = NetworkConfig { mdns_enabled: false, ..NetworkConfig::default() };
        let decoded: NetworkConfig = serde_json::from_str(&serde_json::to_string(&off).unwrap()).unwrap();
        assert!(!decoded.mdns_enabled);
    }

    #[test]
    fn network_config_connection_limits_follow_rfc_4_1_4() {
        // RFC §4.1.4: 50 inbound, 50 outbound, 20 pending. Configs written
        // before these fields existed read as those defaults, as do relays
        // (none). Explicit values survive a round trip.
        let d = NetworkConfig::default();
        assert_eq!((d.max_inbound_connections, d.max_outbound_connections, d.max_pending_connections), (50, 50, 20));
        assert!(d.relays.is_empty(), "no relay is hardcoded (ADR-304 D3)");
        let legacy = r#"{"node_id":"n","listen_host":"127.0.0.1","listen_port":9878,"bootstrap_peers":[],"enabled":true}"#;
        let old: NetworkConfig = serde_json::from_str(legacy).unwrap();
        assert_eq!((old.max_inbound_connections, old.max_outbound_connections, old.max_pending_connections), (50, 50, 20));
        assert!(old.relays.is_empty());
        let set = NetworkConfig {
            max_inbound_connections: 3,
            max_outbound_connections: 4,
            max_pending_connections: 5,
            relays: vec!["/ip4/10.0.0.1/tcp/4001/p2p/12D3KooWExample".into()],
            ..NetworkConfig::default()
        };
        let back: NetworkConfig = serde_json::from_str(&serde_json::to_string(&set).unwrap()).unwrap();
        assert_eq!((back.max_inbound_connections, back.max_outbound_connections, back.max_pending_connections), (3, 4, 5));
        assert_eq!(back.relays, set.relays);
    }

    // T-231 PR-①: the relay server and announced addresses are off by
    // default, configs written before they existed read as off, and set
    // values survive a round trip.
    #[test]
    fn relay_server_and_announce_are_off_by_default() {
        let d = NetworkConfig::default();
        assert!(d.relay_server.is_none(), "no node relays for others unless its operator says so");
        assert!(d.announce.is_empty());
        let legacy = r#"{"node_id":"n","listen_host":"127.0.0.1","listen_port":9878,"bootstrap_peers":[],"enabled":true}"#;
        let old: NetworkConfig = serde_json::from_str(legacy).unwrap();
        assert!(old.relay_server.is_none());
        assert!(old.announce.is_empty());
        let set = NetworkConfig {
            relay_server: Some(relay_server::RelayServerLimits { max_reservations: 2, ..Default::default() }),
            announce: vec!["/ip4/8.8.8.8/tcp/9878".into()],
            ..NetworkConfig::default()
        };
        let back: NetworkConfig = serde_json::from_str(&serde_json::to_string(&set).unwrap()).unwrap();
        assert_eq!(back.relay_server, set.relay_server);
        assert_eq!(back.announce, set.announce);
    }

    #[test]
    fn network_config_default_listen_host_is_loopback() {
        // Default stays loopback-only so same-machine tests + the integration
        // suite keep binding 127.0.0.1; 0.0.0.0 (LAN/internet) is opt-in.
        assert_eq!(NetworkConfig::default().listen_host, "127.0.0.1");
    }

    #[test]
    fn discovery_query_with_domain() {
        let query = DiscoveryQuery {
            query: "web search".into(),
            domain: Some("search.web".into()),
            max_results: 5,
            requester: PeerId("me".into()),
        };
        assert_eq!(query.domain.unwrap(), "search.web");
    }

    #[test]
    fn network_error_display() {
        let e = NetworkError::NotConnected;
        assert_eq!(e.to_string(), "node not connected");

        let e = NetworkError::PeerNotFound("abc".into());
        assert!(e.to_string().contains("abc"));

        let e = NetworkError::Timeout;
        assert_eq!(e.to_string(), "timeout waiting for response");
    }
}
