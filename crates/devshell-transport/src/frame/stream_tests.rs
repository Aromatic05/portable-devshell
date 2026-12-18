use super::*;

#[test]
fn receive_credit_bounds_buffering() {
    let mut stream = StreamState::new(true, 0, 2);
    stream.push_data(vec![1, 2]).expect("within credit");
    assert!(stream.push_data(vec![3]).is_err());
    let data = stream.pop_data().expect("queued data");
    assert_eq!(data, vec![1, 2]);
    stream.restore_receive_credit(2).expect("return credit");
    stream.push_data(vec![3]).expect("credit restored");
}
