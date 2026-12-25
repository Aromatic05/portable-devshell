use std::sync::{Arc, Condvar, Mutex};

// Reservations follow producer bytes through the event queue and encoded pending
// output. Only a completed Frame write releases them back to the reader.
pub const OUTPUT_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Default)]
pub struct OutputBudget {
    state: Mutex<(usize, bool)>,
    changed: Condvar,
}

impl OutputBudget {
    pub fn reserve(self: &Arc<Self>, bytes: usize) -> Option<OutputCredit> {
        let mut state = self.state.lock().unwrap();
        while !state.1 && state.0 + bytes > OUTPUT_BUFFER_BYTES {
            state = self.changed.wait(state).unwrap();
        }
        if state.1 {
            return None;
        }
        state.0 += bytes;
        Some(OutputCredit {
            budget: Arc::clone(self),
            bytes,
        })
    }

    pub fn reserve_up_to(self: &Arc<Self>, max_bytes: usize) -> Option<OutputCredit> {
        let mut state = self.state.lock().unwrap();
        while !state.1 && state.0 >= OUTPUT_BUFFER_BYTES {
            state = self.changed.wait(state).unwrap();
        }
        if state.1 {
            return None;
        }
        let bytes = (OUTPUT_BUFFER_BYTES - state.0).min(max_bytes);
        state.0 += bytes;
        Some(OutputCredit {
            budget: Arc::clone(self),
            bytes,
        })
    }

    pub fn reserved_bytes(&self) -> usize {
        self.state.lock().unwrap().0
    }

    pub fn cancel(&self) {
        self.state.lock().unwrap().1 = true;
        self.changed.notify_all();
    }
}

pub struct OutputCredit {
    budget: Arc<OutputBudget>,
    pub bytes: usize,
}

impl OutputCredit {
    pub fn shrink(&mut self, actual: usize) {
        if actual < self.bytes {
            let released = self.bytes - actual;
            self.bytes = actual;
            self.budget.state.lock().unwrap().0 -= released;
            self.budget.changed.notify_all();
        }
    }
}

impl Drop for OutputCredit {
    fn drop(&mut self) {
        self.budget.state.lock().unwrap().0 -= self.bytes;
        self.budget.changed.notify_all();
    }
}

#[cfg(test)]
#[path = "output_budget_tests.rs"]
mod tests;
