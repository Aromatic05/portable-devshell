use super::*;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

#[test]
fn byte_reservations_stay_charged_until_the_owner_drops() {
    let budget = Arc::new(OutputBudget::default());
    let credit = budget.reserve(OUTPUT_BUFFER_BYTES).unwrap();
    let (started, ready) = mpsc::channel();
    let (events, receiver) = mpsc::channel();
    let producer_budget = Arc::clone(&budget);
    let producer = thread::spawn(move || {
        started.send(()).unwrap();
        events.send(producer_budget.reserve(1)).unwrap();
    });
    ready.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(receiver.recv_timeout(Duration::from_millis(100)).is_err());
    assert_eq!(budget.reserved_bytes(), OUTPUT_BUFFER_BYTES);
    drop(credit);
    let resumed = receiver
        .recv_timeout(Duration::from_secs(2))
        .unwrap()
        .unwrap();
    assert_eq!(budget.reserved_bytes(), 1);
    drop(resumed);
    producer.join().unwrap();
    assert_eq!(budget.reserved_bytes(), 0);
}

#[test]
fn cancellation_wakes_a_full_budget_without_releasing_pending_output() {
    let budget = Arc::new(OutputBudget::default());
    let pending_credit = budget.reserve(OUTPUT_BUFFER_BYTES).unwrap();
    let (started, ready) = mpsc::channel();
    let (events, receiver) = mpsc::channel();
    let producer_budget = Arc::clone(&budget);
    let producer = thread::spawn(move || {
        started.send(()).unwrap();
        events.send(producer_budget.reserve(1).is_none()).unwrap();
    });
    ready.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(receiver.recv_timeout(Duration::from_millis(100)).is_err());
    budget.cancel();
    assert!(receiver.recv_timeout(Duration::from_secs(2)).unwrap());
    producer.join().unwrap();
    assert_eq!(budget.reserved_bytes(), OUTPUT_BUFFER_BYTES);
    assert!(budget.reserve(1).is_none());
    drop(pending_credit);
    assert_eq!(budget.reserved_bytes(), 0);
}

#[test]
fn shrink_releases_unused_reservation_for_short_reads() {
    let budget = Arc::new(OutputBudget::default());
    let mut credit = budget.reserve_up_to(64 * 1024).unwrap();
    assert_eq!(credit.bytes, 64 * 1024);
    assert_eq!(budget.reserved_bytes(), 64 * 1024);
    credit.shrink(128);
    assert_eq!(credit.bytes, 128);
    assert_eq!(budget.reserved_bytes(), 128);
    let rest = budget.reserve_up_to(OUTPUT_BUFFER_BYTES).unwrap();
    assert_eq!(rest.bytes, OUTPUT_BUFFER_BYTES - 128);
    assert_eq!(budget.reserved_bytes(), OUTPUT_BUFFER_BYTES);
    drop(rest);
    drop(credit);
    assert_eq!(budget.reserved_bytes(), 0);
}
