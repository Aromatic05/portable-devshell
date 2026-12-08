use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LandlockProbe {
    pub supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub abi_version: Option<i32>,
    pub network_tcp_supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeatbeltProbe {
    pub supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BubblewrapProbe {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxProbeReport {
    pub os: String,
    pub arch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kernel_release: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended_driver: Option<String>,
    pub landlock: LandlockProbe,
    pub seatbelt: SeatbeltProbe,
    pub bubblewrap: BubblewrapProbe,
}

pub fn probe_sandbox() -> SandboxProbeReport {
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let kernel_release = detect_kernel_release();
    let landlock = probe_landlock();
    let seatbelt = probe_seatbelt();
    let bubblewrap = probe_bubblewrap();

    let recommended_driver = if landlock.supported {
        Some("landlock".to_string())
    } else if seatbelt.supported {
        Some("seatbelt".to_string())
    } else if bubblewrap.available {
        Some("bubblewrap".to_string())
    } else {
        None
    };

    SandboxProbeReport {
        os,
        arch,
        kernel_release,
        recommended_driver,
        landlock,
        seatbelt,
        bubblewrap,
    }
}

fn detect_kernel_release() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = std::fs::read_to_string("/proc/sys/kernel/osrelease") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = std::process::Command::new("uname").arg("-r").output() {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !text.is_empty() {
                    return Some(text);
                }
            }
        }
    }
    None
}

fn probe_landlock() -> LandlockProbe {
    #[cfg(target_os = "linux")]
    {
        match super::landlock::probe_landlock_abi() {
            Ok(abi) => LandlockProbe {
                supported: true,
                abi_version: Some(abi),
                network_tcp_supported: abi >= 4,
                network_scope: if abi >= 4 {
                    Some("tcp-only".to_string())
                } else {
                    None
                },
                reason: None,
            },
            Err(err) => LandlockProbe {
                supported: false,
                abi_version: None,
                network_tcp_supported: false,
                network_scope: None,
                reason: Some(err),
            },
        }
    }
    #[cfg(target_os = "android")]
    {
        LandlockProbe {
            supported: false,
            abi_version: None,
            network_tcp_supported: false,
            network_scope: None,
            reason: Some("OS-level process sandbox is unavailable on Android".to_string()),
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        LandlockProbe {
            supported: false,
            abi_version: None,
            network_tcp_supported: false,
            network_scope: None,
            reason: Some("landlock is only supported on Linux".to_string()),
        }
    }
}

fn probe_seatbelt() -> SeatbeltProbe {
    #[cfg(target_os = "macos")]
    {
        let path = std::path::Path::new("/usr/bin/sandbox-exec");
        if path.is_file() {
            SeatbeltProbe {
                supported: true,
                executable: Some(path.to_string_lossy().into_owned()),
                reason: None,
            }
        } else {
            SeatbeltProbe {
                supported: false,
                executable: None,
                reason: Some("/usr/bin/sandbox-exec was not found".to_string()),
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        SeatbeltProbe {
            supported: false,
            executable: None,
            reason: Some("seatbelt is only supported on macOS".to_string()),
        }
    }
}

fn probe_bubblewrap() -> BubblewrapProbe {
    #[cfg(target_os = "linux")]
    {
        match find_executable_in_path("bwrap") {
            Some(path) => BubblewrapProbe {
                available: true,
                executable: Some(path.to_string_lossy().into_owned()),
            },
            None => BubblewrapProbe {
                available: false,
                executable: None,
            },
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        BubblewrapProbe {
            available: false,
            executable: None,
        }
    }
}

#[cfg(target_os = "linux")]
fn find_executable_in_path(name: &str) -> Option<std::path::PathBuf> {
    use std::os::unix::fs::PermissionsExt;

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if let Ok(meta) = std::fs::metadata(&candidate)
            && meta.is_file()
            && (meta.permissions().mode() & 0o111 != 0)
        {
            return Some(candidate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::probe_sandbox;

    #[test]
    fn probe_sandbox_returns_consistent_os_and_driver_report() {
        let report = probe_sandbox();
        assert_eq!(report.os, std::env::consts::OS);
        assert_eq!(report.arch, std::env::consts::ARCH);
        #[cfg(target_os = "linux")]
        {
            assert!(!report.seatbelt.supported);
            if report.landlock.supported {
                assert_eq!(report.recommended_driver.as_deref(), Some("landlock"));
                assert!(report.landlock.abi_version.unwrap_or(0) >= 1);
            }
        }
        #[cfg(target_os = "macos")]
        {
            assert!(!report.landlock.supported);
            if report.seatbelt.supported {
                assert_eq!(report.recommended_driver.as_deref(), Some("seatbelt"));
            }
        }
    }
}
