//! The memory P2P RFC §9.1 budgets at 50 MB: "routing table, message cache,
//! and DHT store" (T-252 ①). Whole-process memory also holds the runtime,
//! the libraries and their allocators, which the budget does not cover; it
//! is reported apart, by whoever reads the process (RSS, PSS).
//!
//! Counted from what the node holds:
//! - routing table: its reserved capacity ([`routing_table_reserve`], about
//!   1.7 MB however few peers it knows) plus each entry's address bytes;
//! - DHT store: [`super::gene_store::GeneStore::memory`];
//! - received buffer: the announcements kept for the API, payload plus struct.
//!
//! Estimated, because libp2p's GossipSub does not expose its caches: from the
//! messages GossipSub handed the node in the last seconds, times a per-entry
//! size read off libp2p-gossipsub 0.50's structs (see each constant). Own
//! publishes are not counted (one heartbeat per 5 minutes plus the node's own
//! announcements).

use std::time::{Duration, Instant};

/// Buckets in libp2p-kad's routing table (`kbucket.rs` `NUM_BUCKETS`). Every
/// one is built with the table, empty or not.
pub const KBUCKETS: usize = 256;

/// The routing table's own allocation, held from the moment the node starts:
/// libp2p-kad 0.49 builds all [`KBUCKETS`] buckets at once, each reserving
/// `bucket_size` entries (`Vec::with_capacity`), each entry a
/// `Node<KBucketKey<PeerId>, Addresses>` with up to 6 addresses inline.
/// On top come the bucket structs themselves (node vector, capacity, first
/// connected position, an optional pending entry, its timeout), which are
/// libp2p-private, so their size is put together from their fields.
/// Addresses beyond the inline ones' heap bytes are counted per entry by the
/// caller. `tests/p2p_memory_heap.rs` checks this against what
/// `kad::Behaviour::new` allocates.
pub fn routing_table_reserve(bucket_size: usize) -> usize {
    use libp2p::{PeerId, kad};
    let node = size_of::<(kad::KBucketKey<PeerId>, kad::Addresses)>();
    // PendingNode: the node, its status (one byte) and when it may replace one.
    let pending = (node + size_of::<Instant>() + 1).next_multiple_of(align_of::<(kad::KBucketKey<PeerId>, Instant)>());
    let bucket =
        size_of::<Vec<u8>>() + size_of::<usize>() + size_of::<Option<usize>>() + pending + size_of::<Duration>();
    KBUCKETS * (bucket + bucket_size * node)
}

/// GossipSub message cache (`mcache`) entry beyond the payload: the message id
/// (about 72 bytes, base58 PeerId plus sequence number) kept twice, the
/// `RawMessage` (source, sequence number, 64-byte signature, topic), the
/// per-message peer set. Estimated.
pub const MCACHE_ENTRY: usize = 640;

/// How long a message stays in the message cache: `history_length` (5) ×
/// `heartbeat_interval` (1 s), libp2p's defaults, which the node keeps.
pub const MCACHE_SECS: u64 = 5;

/// Duplicate ("seen") cache entry: the message id in a set and in the expiry
/// queue. Estimated.
pub const SEEN_ENTRY: usize = 224;

/// Peer-score delivery record: message id, status, first-seen time, the peers
/// that delivered it. Estimated.
pub const DELIVERY_ENTRY: usize = 240;

/// How long peer scoring keeps a delivery record (libp2p-gossipsub's
/// `TIME_CACHE_DURATION`).
pub const DELIVERY_SECS: u64 = 120;

/// What [`super::node::Node::memory`] reports. Bytes are this node's own
/// accounting, not the allocator's: slack and spare capacity are not counted.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct P2pMemory {
    pub routing_entries: usize,
    pub routing_bytes: usize,
    pub dht_records: usize,
    pub dht_providers: usize,
    pub dht_bytes: usize,
    pub received_messages: usize,
    pub received_bytes: usize,
    /// Messages still in GossipSub's duplicate cache (the longest window).
    pub gossip_messages: usize,
    /// GossipSub's message cache, duplicate cache and delivery records, estimated.
    pub gossip_bytes_estimate: usize,
}

impl P2pMemory {
    /// The three budgeted parts together, the estimated GossipSub part included.
    pub fn total_bytes(&self) -> usize {
        self.routing_bytes + self.dht_bytes + self.received_bytes + self.gossip_bytes_estimate
    }
}

/// Messages GossipSub handed the node, per second, over the duplicate cache's
/// window: a fixed ring, so it costs the same whatever the traffic.
#[derive(Debug)]
pub struct GossipTraffic {
    origin: Instant,
    /// `(second since origin, messages, payload bytes)`, indexed by second
    /// modulo the window.
    buckets: Vec<(u64, usize, usize)>,
    seen_secs: u64,
}

impl GossipTraffic {
    /// Remember traffic for `seen_window`, the duplicate cache's lifetime.
    pub fn new(seen_window: Duration, origin: Instant) -> Self {
        let seen_secs = seen_window.as_secs().max(MCACHE_SECS).max(DELIVERY_SECS);
        Self { origin, buckets: vec![(u64::MAX, 0, 0); seen_secs as usize], seen_secs }
    }

    fn second(&self, at: Instant) -> u64 {
        at.saturating_duration_since(self.origin).as_secs()
    }

    /// One message of `payload` bytes (data plus topic) arrived at `at`.
    pub fn record(&mut self, at: Instant, payload: usize) {
        let sec = self.second(at);
        let slot = &mut self.buckets[(sec % self.seen_secs) as usize];
        if slot.0 != sec {
            *slot = (sec, 0, 0);
        }
        slot.1 += 1;
        slot.2 += payload;
    }

    /// Messages and payload bytes that arrived in the last `secs` seconds
    /// before `now`, this second included.
    fn since(&self, now: Instant, secs: u64) -> (usize, usize) {
        let now_sec = self.second(now);
        let from = now_sec.saturating_sub(secs.saturating_sub(1));
        self.buckets
            .iter()
            .filter(|(sec, _, _)| *sec != u64::MAX && *sec >= from && *sec <= now_sec)
            .fold((0, 0), |(n, b), (_, m, p)| (n + m, b + p))
    }

    /// `(messages in the duplicate cache, estimated bytes of all three caches)`.
    pub fn estimate(&self, now: Instant) -> (usize, usize) {
        let (mcache, mcache_payload) = self.since(now, MCACHE_SECS);
        let (seen, _) = self.since(now, self.seen_secs);
        let (deliveries, _) = self.since(now, DELIVERY_SECS);
        (seen, mcache * MCACHE_ENTRY + mcache_payload + seen * SEEN_ENTRY + deliveries * DELIVERY_ENTRY)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_received_estimates_nothing() {
        let t0 = Instant::now();
        assert_eq!(GossipTraffic::new(Duration::from_secs(600), t0).estimate(t0), (0, 0));
    }

    #[test]
    fn each_cache_keeps_a_message_for_its_own_window() {
        let t0 = Instant::now();
        let mut traffic = GossipTraffic::new(Duration::from_secs(600), t0);
        traffic.record(t0, 500);
        let full = MCACHE_ENTRY + 500 + SEEN_ENTRY + DELIVERY_ENTRY;
        assert_eq!(traffic.estimate(t0), (1, full));
        assert_eq!(traffic.estimate(t0 + Duration::from_secs(4)), (1, full));
        // Out of the message cache after 5 s, out of the delivery records after 120 s.
        assert_eq!(traffic.estimate(t0 + Duration::from_secs(5)), (1, SEEN_ENTRY + DELIVERY_ENTRY));
        assert_eq!(traffic.estimate(t0 + Duration::from_secs(120)), (1, SEEN_ENTRY));
        assert_eq!(traffic.estimate(t0 + Duration::from_secs(599)), (1, SEEN_ENTRY));
        assert_eq!(traffic.estimate(t0 + Duration::from_secs(600)), (0, 0));
    }

    #[test]
    fn a_reused_slot_forgets_the_old_second() {
        let t0 = Instant::now();
        let mut traffic = GossipTraffic::new(Duration::from_secs(600), t0);
        traffic.record(t0, 100);
        traffic.record(t0 + Duration::from_secs(600), 100);
        traffic.record(t0 + Duration::from_secs(600), 100);
        assert_eq!(traffic.estimate(t0 + Duration::from_secs(600)).0, 2);
    }

    #[test]
    fn the_total_adds_the_three_parts() {
        let m = P2pMemory { routing_bytes: 1, dht_bytes: 20, received_bytes: 300, gossip_bytes_estimate: 4000, ..P2pMemory::default() };
        assert_eq!(m.total_bytes(), 4321);
    }
}
