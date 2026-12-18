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
#[path = "notification_tests.rs"]
mod tests;
