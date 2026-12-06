//! T-252 ①: the P2P memory metric against what the heap actually holds.
//!
//! A counting allocator (this test binary's own) measures the net bytes a
//! piece of code leaves allocated on the current thread, so tests running in
//! parallel do not disturb each other. Two parts of `Node::memory()` are
//! checked against it:
//! - the routing table's reserve (`memory::routing_table_reserve`) against a
//!   fresh `kad::Behaviour`, which allocates its 256 buckets up front;
//! - `GeneStore::memory` against admitting records into a store.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::time::Instant;

use libp2p::identity::Keypair;
use libp2p::kad::{self, Record};
use libp2p::PeerId;
use rotifer_core::p2p::gene_record;
use rotifer_core::p2p::gene_store::{Admission, GeneStore, Holder};
use rotifer_core::p2p::memory::routing_table_reserve;
use rotifer_core::p2p::GeneAnnouncement;

struct Counting;

thread_local! {
    static ON: Cell<bool> = const { Cell::new(false) };
    static NET: Cell<isize> = const { Cell::new(0) };
}

fn count(delta: isize) {
    // `try_with`: the allocator also runs while thread locals are torn down.
    if ON.try_with(Cell::get).unwrap_or(false) {
        let _ = NET.try_with(|n| n.set(n.get() + delta));
    }
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() {
            count(layout.size() as isize);
        }
        p
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc_zeroed(layout) };
        if !p.is_null() {
            count(layout.size() as isize);
        }
        p
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        count(-(layout.size() as isize));
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let p = unsafe { System.realloc(ptr, layout, new_size) };
        if !p.is_null() {
            count(new_size as isize - layout.size() as isize);
        }
        p
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// Run `f` and return its result with the heap bytes it left allocated on
/// this thread (what the result holds, plus anything else it kept).
fn measure<T>(f: impl FnOnce() -> T) -> (T, usize) {
    NET.with(|n| n.set(0));
    ON.with(|o| o.set(true));
    let out = f();
    ON.with(|o| o.set(false));
    (out, NET.with(Cell::get).max(0) as usize)
}

#[test]
fn the_routing_table_reserve_is_what_a_fresh_kademlia_allocates() {
    let id = PeerId::random();
    let (behaviour, heap) = measure(|| kad::Behaviour::new(id, GeneStore::new(id)));
    let reserve = routing_table_reserve(kad::K_VALUE.get());
    eprintln!("routing table: reserve {reserve} B, fresh kad::Behaviour heap {heap} B");
    // The reserve is most of what a fresh Kademlia allocates (the rest: its
    // config, protocol names, query pool), and never more than it.
    assert!(reserve <= heap, "reserve {reserve} > heap {heap}");
    assert!(reserve * 100 >= heap * 97, "reserve {reserve} < 97% of heap {heap}");
    assert!(reserve >= 1_500_000, "{reserve}");
    drop(behaviour);
}

#[test]
fn gene_store_memory_matches_the_heap_it_takes() {
    const KEYS: u32 = 16;
    const PER_KEY: u32 = 32;
    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let keys: Vec<Keypair> = (0..KEYS).map(|_| Keypair::generate_ed25519()).collect();
    let local = PeerId::random();
    let mut store = GeneStore::new(local);
    let ((), heap) = measure(|| {
        for (k, key) in keys.iter().enumerate() {
            for i in 0..PER_KEY {
                let n = k as u32 * PER_KEY + i;
                let ann = GeneAnnouncement {
                    gene_id: format!("v2:{n:064x}"),
                    name: format!("gene-{n}"),
                    domain: "test".into(),
                    fidelity: "Wrapped".into(),
                    ir_spec: String::new(),
                    version: "1.0.0".into(),
                    timestamp_ms: now_ms - 1000,
                };
                let value =
                    gene_record::sign_record(key, &gene_record::encode_announcement_message(&ann)).expect("signs");
                let rec = Record::new(gene_record::record_key(&ann.gene_id, &key.public().to_peer_id()), value);
                let admitted = store.admit_record(rec, now_ms, Instant::now(), |p| Holder::Anonymous(*p));
                assert_eq!(admitted, Admission::Stored, "record {n}");
            }
        }
    });
    let counted = store.memory().bytes;
    eprintln!("DHT store, {} records: counted {counted} B, heap {heap} B", KEYS * PER_KEY);
    // Within 10%: the metric counts payloads and structs, not the maps'
    // spare capacity or the allocator's rounding.
    assert!(counted * 10 >= heap * 9 && counted * 10 <= heap * 11, "counted {counted}, heap {heap}");
}
