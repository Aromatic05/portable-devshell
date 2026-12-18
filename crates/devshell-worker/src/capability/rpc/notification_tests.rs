use std::sync::Arc;

use serde_json::Value;

use super::{WorkerNotificationQueue, tool_progress_emitter};

#[test]
fn tool_progress_preserves_wire_format_and_monotonic_sequence() {
    let queue = Arc::new(WorkerNotificationQueue::new(4096));
    let progress = tool_progress_emitter("operation-a".into(), Arc::clone(&queue));
    progress.emit(serde_json::json!({"status": "running"}));
    progress.clone().emit(serde_json::json!({"status": "done"}));

    assert_eq!(
        queue.try_pop().unwrap().unwrap(),
        serde_json::json!({
            "type": "notification",
            "method": "tool.progress",
            "params": {
                "operationId": "operation-a",
                "sequence": 1,
                "value": {"status": "running"}
            }
        })
    );
    assert_eq!(queue.try_pop().unwrap().unwrap()["params"]["sequence"], 2);
    assert_eq!(queue.try_pop().unwrap(), None);
}

#[test]
fn bounded_queue_drops_oldest_notifications() {
    let queue = WorkerNotificationQueue::new(15);
    queue.push(Value::String("first".into()), false).unwrap();
    queue.push(Value::String("second".into()), false).unwrap();
    queue.push(Value::String("third".into()), false).unwrap();

    assert_eq!(
        queue.try_pop().unwrap(),
        Some(Value::String("second".into()))
    );
    assert_eq!(
        queue.try_pop().unwrap(),
        Some(Value::String("third".into()))
    );
    assert_eq!(queue.try_pop().unwrap(), None);
}

#[test]
fn lossy_progress_is_evicted_before_terminal_notifications() {
    let queue = WorkerNotificationQueue::new(18);
    queue.push(Value::String("term-a".into()), false).unwrap();
    queue.push(Value::String("progress".into()), true).unwrap();
    queue.push(Value::String("term-b".into()), false).unwrap();

    assert_eq!(
        queue.try_pop().unwrap(),
        Some(Value::String("term-a".into()))
    );
    assert_eq!(
        queue.try_pop().unwrap(),
        Some(Value::String("term-b".into()))
    );
    assert_eq!(queue.try_pop().unwrap(), None);
}

#[test]
fn registered_waker_fires_on_push_and_unregisters_on_drop() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let queue = Arc::new(WorkerNotificationQueue::new(4096));
    let wakes = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&wakes);
    let guard = queue.register_waker(move || {
        counter.fetch_add(1, Ordering::SeqCst);
    });

    queue.push_json(&Value::String("a".into())).unwrap();
    queue.push_lossy_json(&Value::String("b".into())).unwrap();
    assert_eq!(wakes.load(Ordering::SeqCst), 2);

    drop(guard);
    queue.push_json(&Value::String("c".into())).unwrap();
    assert_eq!(wakes.load(Ordering::SeqCst), 2);
}
