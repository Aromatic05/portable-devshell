use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::tool::ToolProgressEmitter;
use serde_json::Value;

pub const DEFAULT_MAX_NOTIFICATION_BYTES: usize = 4 * 1024 * 1024;

/// Map Tool progress to the existing RPC notification format and sequence.
pub fn tool_progress_emitter(
    operation_id: String,
    notifications: Arc<WorkerNotificationQueue>,
) -> ToolProgressEmitter {
    let sequence = AtomicU64::new(0);
    ToolProgressEmitter::new(move |value| {
        let sequence = sequence.fetch_add(1, Ordering::SeqCst) + 1;
        let notification = serde_json::json!({
            "type": "notification",
            "method": "tool.progress",
            "params": {
                "operationId": operation_id,
                "sequence": sequence,
                "value": value,
            }
        });
        let _ = notifications.push_lossy_json(&notification);
    })
}

pub struct WorkerNotificationQueue {
    inner: Mutex<WorkerNotificationQueueState>,
    max_bytes: usize,
}

type NotificationWaker = Arc<dyn Fn() + Send + Sync>;

struct WorkerNotificationQueueState {
    bytes: usize,
    notifications: VecDeque<WorkerNotification>,
    next_waker_id: u64,
    wakers: Vec<(u64, NotificationWaker)>,
}

pub struct NotificationWakeGuard {
    queue: Arc<WorkerNotificationQueue>,
    id: u64,
}

impl Drop for NotificationWakeGuard {
    fn drop(&mut self) {
        self.queue.unregister_waker(self.id);
    }
}

struct WorkerNotification {
    value: Value,
    bytes: usize,
    lossy: bool,
}

impl WorkerNotificationQueue {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(WorkerNotificationQueueState {
                bytes: 0,
                notifications: VecDeque::new(),
                next_waker_id: 1,
                wakers: Vec::new(),
            }),
            max_bytes,
        }
    }

    pub fn register_waker(
        self: &Arc<Self>,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> NotificationWakeGuard {
        let mut inner = self.inner.lock().unwrap();
        let id = inner.next_waker_id;
        inner.next_waker_id += 1;
        inner.wakers.push((id, Arc::new(wake)));
        NotificationWakeGuard {
            queue: Arc::clone(self),
            id,
        }
    }

    fn unregister_waker(&self, id: u64) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.wakers.retain(|(entry_id, _)| *entry_id != id);
        }
    }

    pub fn push_json(&self, notification: &Value) -> Result<(), String> {
        self.push(notification.clone(), false)
    }

    pub fn push_lossy_json(&self, notification: &Value) -> Result<(), String> {
        self.push(notification.clone(), true)
    }

    fn push(&self, value: Value, lossy: bool) -> Result<(), String> {
        let bytes = serde_json::to_vec(&value)
            .map_err(|error| error.to_string())?
            .len();
        let wakers = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "notification queue lock poisoned".to_string())?;
            inner.bytes += bytes;
            inner.notifications.push_back(WorkerNotification {
                value,
                bytes,
                lossy,
            });
            while inner.bytes > self.max_bytes && inner.notifications.len() > 1 {
                if let Some(index) = inner
                    .notifications
                    .iter()
                    .position(|notification| notification.lossy)
                {
                    if let Some(notification) = inner.notifications.remove(index) {
                        inner.bytes = inner.bytes.saturating_sub(notification.bytes);
                    }
                    continue;
                }
                if let Some(notification) = inner.notifications.pop_front() {
                    inner.bytes = inner.bytes.saturating_sub(notification.bytes);
                }
            }
            inner
                .wakers
                .iter()
                .map(|(_, wake)| Arc::clone(wake))
                .collect::<Vec<_>>()
        };
        for wake in wakers {
            wake();
        }
        Ok(())
    }

    pub fn try_pop(&self) -> Result<Option<Value>, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "notification queue lock poisoned".to_string())?;
        let notification = inner.notifications.pop_front();
        if let Some(notification) = &notification {
            inner.bytes = inner.bytes.saturating_sub(notification.bytes);
        }
        Ok(notification.map(|notification| notification.value))
    }


}

#[cfg(test)]
mod tests {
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
}
