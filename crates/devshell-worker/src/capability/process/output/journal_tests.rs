use super::*;

#[test]
fn bounded_history_reports_evicted_sequences_without_consuming_output() {
    let mut journal = OutputJournal::default();
    let chunk = vec![b'x'; READ_CHUNK];
    let retained_chunks = RETAIN_BYTES / READ_CHUNK;
    for _ in 0..=retained_chunks {
        journal.append(OutputChannel::Stdout, &chunk);
    }
    let first = journal.read_after(0);
    assert!(first.gap);
    assert_eq!(first.oldest_seq, 2);
    assert_eq!(first.latest_seq, retained_chunks as u64 + 1);
    assert_eq!(first.frames[0].seq, 2);
    assert_eq!(first.frames.len(), PAGE_BYTES / READ_CHUNK);
    let second = journal.read_after(0);
    assert_eq!(second.frames[0].seq, first.frames[0].seq);
    let next = journal.read_after(first.frames.last().unwrap().seq);
    assert!(!next.gap);
    assert_eq!(next.frames[0].seq, first.frames.last().unwrap().seq + 1);
}
