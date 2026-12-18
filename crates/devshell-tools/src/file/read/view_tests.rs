use super::{parse_selector, remaining_selector};

#[test]
fn byte_pagination_preserves_the_current_window_before_the_next_window() {
    let selector = parse_selector(Some("1"), 10_000).unwrap();
    assert_eq!(selector.ranges, vec![(1, 203)]);
    assert_eq!(selector.next_selector.as_deref(), Some("204:raw"));

    let next =
        remaining_selector(&selector.ranges, 50, selector.next_selector.as_deref()).unwrap();
    assert_eq!(next, "50-203:raw;next=204:raw");

    let continued = parse_selector(Some(&next), 10_000).unwrap();
    assert_eq!(continued.ranges, vec![(50, 203)]);
    assert_eq!(continued.next_selector.as_deref(), Some("204:raw"));
    assert!(continued.truncated);
}

#[test]
fn parse_selector_accepts_optional_l_prefix() {
    let selector = parse_selector(Some("L95-L260:raw"), 500).unwrap();
    assert_eq!(selector.ranges, vec![(95, 260)]);
    assert!(!selector.truncated);

    let single = parse_selector(Some("l10+5:raw"), 500).unwrap();
    assert_eq!(single.ranges, vec![(10, 14)]);
}
