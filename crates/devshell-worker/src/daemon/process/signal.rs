//! Process-wide SIGTERM / SIGINT signal handling shared by the worker daemon
//! server and native OS service supervisor.

#[cfg(unix)]
mod imp {
    use std::sync::atomic::{AtomicI32, Ordering};

    use nix::libc;
    use nix::sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, sigaction};

    static RECEIVED_SIGNAL: AtomicI32 = AtomicI32::new(0);

    extern "C" fn handle_termination_signal(signal: libc::c_int) {
        let _ = RECEIVED_SIGNAL.compare_exchange(0, signal, Ordering::SeqCst, Ordering::SeqCst);
    }

    pub(crate) struct TerminationSignalGuard {
        previous_sigterm: Option<SigAction>,
        previous_sigint: Option<SigAction>,
    }

    impl TerminationSignalGuard {
        pub(crate) fn install() -> Self {
            RECEIVED_SIGNAL.store(0, Ordering::SeqCst);
            let action = SigAction::new(
                SigHandler::Handler(handle_termination_signal),
                SaFlags::empty(),
                SigSet::empty(),
            );
            let previous_sigterm = unsafe { sigaction(Signal::SIGTERM, &action) }.ok();
            let previous_sigint = unsafe { sigaction(Signal::SIGINT, &action) }.ok();
            Self {
                previous_sigterm,
                previous_sigint,
            }
        }
    }

    impl Drop for TerminationSignalGuard {
        fn drop(&mut self) {
            if let Some(previous) = self.previous_sigterm {
                let _ = unsafe { sigaction(Signal::SIGTERM, &previous) };
            }
            if let Some(previous) = self.previous_sigint {
                let _ = unsafe { sigaction(Signal::SIGINT, &previous) };
            }
        }
    }

    pub(crate) fn received_termination_signal() -> Option<&'static str> {
        match RECEIVED_SIGNAL.load(Ordering::SeqCst) {
            0 => None,
            libc::SIGTERM => Some("SIGTERM"),
            libc::SIGINT => Some("SIGINT"),
            _ => Some("signal"),
        }
    }
}

#[cfg(not(unix))]
mod imp {
    pub(crate) struct TerminationSignalGuard;

    impl TerminationSignalGuard {
        pub(crate) fn install() -> Self {
            Self
        }
    }

    pub(crate) fn received_termination_signal() -> Option<&'static str> {
        None
    }
}

pub(crate) use self::imp::{TerminationSignalGuard, received_termination_signal};
