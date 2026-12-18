use super::{drain_buffered_output, next_unacknowledged_frame, retire_acknowledged_frames};
use std::collections::VecDeque;
use std::sync::mpsc;

#[test]
fn acknowledged_frames_retire_only_within_the_current_transport() {
    let mut inflight = VecDeque::from([(1_u64, b"one".to_vec()), (2_u64, b"two".to_vec())]);
    assert_eq!(next_unacknowledged_frame(&inflight, 0).unwrap().0, 1);
    retire_acknowledged_frames(&mut inflight, 1);
    assert_eq!(next_unacknowledged_frame(&inflight, 0).unwrap().0, 2);
    retire_acknowledged_frames(&mut inflight, 2);
    assert!(inflight.is_empty());
}

#[test]
fn buffered_responses_survive_bridge_receiver_replacement_in_order() {
    let (send, recv) = mpsc::sync_channel(64);
    send.send(Ok(vec![1, 2, 3])).unwrap();
    send.send(Ok(vec![4, 5])).unwrap();
    drop(send);
    assert_eq!(
        drain_buffered_output(recv).into_iter().collect::<Vec<_>>(),
        vec![vec![1, 2, 3], vec![4, 5]]
    );
}
