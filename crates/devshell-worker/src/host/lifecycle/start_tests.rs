use super::*;
use crate::transport::reverse::state::DirectProbeSummary;
use std::time::{Duration, Instant};

fn state_fixture(
    generation: u64,
    state: &str,
    link_mode: Option<&str>,
    probe_outcome: Option<&str>,
) -> ReverseConnectionState {
    ReverseConnectionState {
        state: state.to_string(),
        generation,
        pid: 42,
        transport: Some("wss".to_string()),
        link_mode: link_mode.map(ToString::to_string),
        endpoint_scope: (link_mode == Some("direct")).then(|| "lan".to_string()),
        endpoint: Some("192.168.50.200:17890".to_string()),
        rtt_ms: Some(3),
        last_error: None,
        last_probe: probe_outcome.map(|outcome| DirectProbeSummary {
            outcome: outcome.to_string(),
            reason: None,
            relay_rtt_ms: Some(30),
            winner_endpoint: None,
            winner_rtt_ms: None,
            candidates: Vec::new(),
            updated_at_ms: 1,
        }),
        updated_at_ms: 1,
    }
}

#[test]
fn relay_waits_for_direct_probe_then_completes_immediately_on_direct_upgrade() {
    let budget = DirectSettleBudget {
        announce_wait: Duration::from_millis(1_500),
        probe_wait: Duration::from_secs(8),
    };
    let t0 = Instant::now();
    let mut tracker = RelaySettleTracker::default();

    // Initial relay connection waits for announcement window.
    let relay = state_fixture(10, "connected", Some("relay"), None);
    assert!(!tracker.evaluate(&relay, 0, t0, budget));
    assert_eq!(tracker.relay_generation, Some(10));

    // Probe starts before announce timeout -> extends wait to probe_wait.
    let probing = state_fixture(10, "connected", Some("relay"), Some("probing"));
    assert!(!tracker.evaluate(&probing, 0, t0 + Duration::from_millis(500), budget));
    assert!(tracker.probe_observed);
    assert!(!tracker.evaluate(&probing, 0, t0 + Duration::from_secs(3), budget));

    // Direct promotion completes immediately.
    let direct = state_fixture(11, "connected", Some("direct"), Some("upgraded"));
    assert!(tracker.evaluate(&direct, 0, t0 + Duration::from_secs(4), budget));
}

#[test]
fn relay_completes_immediately_when_probe_finishes_without_direct_winner() {
    let budget = DirectSettleBudget {
        announce_wait: Duration::from_millis(1_500),
        probe_wait: Duration::from_secs(8),
    };
    let t0 = Instant::now();
    let mut tracker = RelaySettleTracker::default();

    let probing = state_fixture(10, "connected", Some("relay"), Some("probing"));
    assert!(!tracker.evaluate(&probing, 0, t0, budget));

    let no_winner = state_fixture(10, "connected", Some("relay"), Some("no_winner"));
    assert!(tracker.evaluate(&no_winner, 0, t0 + Duration::from_millis(900), budget));
}

#[test]
fn relay_without_direct_announcement_exits_after_announce_wait() {
    let budget = DirectSettleBudget {
        announce_wait: Duration::from_millis(1_500),
        probe_wait: Duration::from_secs(8),
    };
    let t0 = Instant::now();
    let mut tracker = RelaySettleTracker::default();

    let relay = state_fixture(10, "connected", Some("relay"), None);
    assert!(!tracker.evaluate(&relay, 0, t0, budget));
    assert!(!tracker.evaluate(&relay, 0, t0 + Duration::from_millis(1_400), budget));
    assert!(tracker.evaluate(&relay, 0, t0 + Duration::from_millis(1_500), budget));
}

#[test]
fn progress_formatting_includes_probe_and_direct_details() {
    let probing = state_fixture(10, "connected", Some("relay"), Some("probing"));
    assert!(
        format_reverse_progress("chrome-windows", &probing)
            .contains("relay 192.168.50.200:17890 3ms (probing direct endpoints...)")
    );

    let direct = state_fixture(11, "connected", Some("direct"), Some("upgraded"));
    assert_eq!(
        format_reverse_progress("chrome-windows", &direct),
        "Reverse Worker chrome-windows: connected via wss · direct (lan) 192.168.50.200:17890 3ms"
    );
}

#[test]
fn fast_direct_probe_allocating_next_generation_before_first_poll_does_not_hang() {
    let budget = DirectSettleBudget {
        announce_wait: Duration::from_millis(1_500),
        probe_wait: Duration::from_secs(8),
    };
    let t0 = Instant::now();
    let mut tracker = RelaySettleTracker::default();

    // Relay connected at G=10 (> previous_generation=9), then a fast Direct probe
    // allocated G+1=11 in `reverse-generation` and failed before the first poll.
    let settled_relay = state_fixture(10, "connected", Some("relay"), Some("no_winner"));
    assert!(matches_reverse_connection(
        &settled_relay,
        42,
        11,
        9,
        true,
        tracker.relay_generation,
    ));
    assert!(tracker.evaluate(&settled_relay, 9, t0, budget));

    // Pre-reconnect stale connected state (G == previous_generation) must still be ignored.
    let stale_connected = state_fixture(9, "connected", Some("relay"), Some("no_winner"));
    assert!(!matches_reverse_connection(
        &stale_connected,
        42,
        10,
        9,
        false,
        None,
    ));

    // Stale failed state from an earlier generation while G+1 is dialing must be ignored.
    let stale_failed = state_fixture(10, "failed", Some("relay"), None);
    assert!(!matches_reverse_connection(
        &stale_failed,
        42,
        11,
        9,
        true,
        None,
    ));

    // Mismatched PID must always be ignored.
    assert!(!matches_reverse_connection(
        &settled_relay,
        99,
        11,
        9,
        true,
        None,
    ));
}

#[test]
fn missing_connection_or_replaced_daemon_never_falsely_reports_ready() {
    let budget = DirectSettleBudget {
        announce_wait: Duration::from_millis(1_500),
        probe_wait: Duration::from_secs(8),
    };
    let t0 = Instant::now();
    let mut tracker = RelaySettleTracker::default();

    // Observe initial relay connection on PID 42.
    let relay = state_fixture(10, "connected", Some("relay"), None);
    assert!(
        tracker
            .evaluate_poll(Some(&relay), 42, 0, t0, budget)
            .is_none()
    );
    assert_eq!(tracker.relay_pid, Some(42));
    assert_eq!(tracker.relay_generation, Some(10));

    // Even well past the settle deadline, an unreadable/missing/filtered connection
    // must NOT falsely return Ok(()).
    assert!(
        tracker
            .evaluate_poll(None, 42, 0, t0 + Duration::from_secs(30), budget)
            .is_none()
    );

    // If the daemon is replaced (PID changes from 42 to 99), the settle tracker
    // resets and must not carry over the old daemon's relay generation or deadline.
    assert!(
        tracker
            .evaluate_poll(None, 99, 0, t0 + Duration::from_secs(30), budget)
            .is_none()
    );
    assert_eq!(tracker.relay_pid, None);
    assert_eq!(tracker.relay_generation, None);

    // A new relay connection on PID 99 starts its own fresh settle window.
    let mut replacement = state_fixture(11, "connected", Some("relay"), None);
    replacement.pid = 99;
    let t1 = t0 + Duration::from_secs(31);
    assert!(
        tracker
            .evaluate_poll(Some(&replacement), 99, 0, t1, budget)
            .is_none()
    );
    assert!(matches!(
        tracker.evaluate_poll(
            Some(&replacement),
            99,
            0,
            t1 + Duration::from_millis(1_500),
            budget
        ),
        Some(Ok(()))
    ));
}
