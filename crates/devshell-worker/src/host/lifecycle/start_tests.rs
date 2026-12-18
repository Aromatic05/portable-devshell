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
