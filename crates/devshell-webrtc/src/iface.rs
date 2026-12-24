//! Local IPv4 interface enumeration and virtual adapter filtering for ICE host
//! candidate discovery.

use std::collections::HashSet;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};

pub fn collect_local_ipv4s(
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Vec<Ipv4Addr> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |ip: Ipv4Addr| {
        if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_multicast() {
            return;
        }
        if seen.insert(ip) {
            out.push(ip);
        }
    };

    #[cfg(unix)]
    collect_unix_ipv4s(include_interfaces, exclude_interfaces, &mut push);
    #[cfg(windows)]
    collect_windows_ipv4s(include_interfaces, exclude_interfaces, &mut push);
    #[cfg(not(any(unix, windows)))]
    let _ = (include_interfaces, exclude_interfaces, &mut push);

    if out.is_empty() {
        for probe_target in ["8.8.8.8:80", "192.168.0.1:80", "10.0.0.1:80"] {
            if let Ok(sock) = UdpSocket::bind("0.0.0.0:0")
                && sock.connect(probe_target).is_ok()
                && let Ok(SocketAddr::V4(v4)) = sock.local_addr()
            {
                let ip = *v4.ip();
                if !ip.is_loopback()
                    && !ip.is_link_local()
                    && !ip.is_unspecified()
                    && !ip.is_multicast()
                    && !out.contains(&ip)
                {
                    out.push(ip);
                }
            }
        }
    }

    out
}

#[cfg(unix)]
fn collect_unix_ipv4s(
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    push: &mut impl FnMut(Ipv4Addr),
) {
    use std::ffi::CStr;
    let include: HashSet<&str> = include_interfaces
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let exclude: HashSet<&str> = exclude_interfaces
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();

    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    unsafe {
        if libc::getifaddrs(&mut ifap) != 0 {
            return;
        }
        let mut cur = ifap;
        while !cur.is_null() {
            let ifa = &*cur;
            cur = ifa.ifa_next;
            if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
                continue;
            }
            if (*ifa.ifa_addr).sa_family as i32 != libc::AF_INET {
                continue;
            }
            let name = CStr::from_ptr(ifa.ifa_name).to_string_lossy();
            if exclude.contains(name.as_ref()) {
                continue;
            }
            if !include.is_empty() {
                if !include.contains(name.as_ref()) {
                    continue;
                }
            } else if is_excluded_iface(&name) {
                continue;
            }
            let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
            let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
            push(ip);
        }
        libc::freeifaddrs(ifap);
    }
}

#[cfg(windows)]
fn collect_windows_ipv4s(
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    push: &mut impl FnMut(Ipv4Addr),
) {
    use std::ffi::CStr;
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
        GetAdaptersAddresses, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    const INITIAL_BUF_BYTES: u32 = 16 * 1024;
    const MAX_BUF_BYTES: u32 = 16 * 1024 * 1024;
    const MAX_ATTEMPTS: usize = 3;

    let include: HashSet<String> = include_interfaces
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let exclude: HashSet<String> = exclude_interfaces
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut buf_bytes = INITIAL_BUF_BYTES;
    let mut aligned_buf: Vec<u64> = Vec::new();

    for _ in 0..MAX_ATTEMPTS {
        if buf_bytes == 0 || buf_bytes > MAX_BUF_BYTES {
            return;
        }
        let words = (buf_bytes as usize).div_ceil(std::mem::size_of::<u64>());
        aligned_buf.resize(words, 0);
        let mut size = (aligned_buf.len() * std::mem::size_of::<u64>()) as u32;
        let status = unsafe {
            GetAdaptersAddresses(
                u32::from(AF_INET),
                flags,
                std::ptr::null(),
                aligned_buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>(),
                &mut size,
            )
        };
        if status == ERROR_SUCCESS {
            let mut cur = aligned_buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
            while !cur.is_null() {
                let adapter = unsafe { &*cur };
                cur = adapter.Next;
                if adapter.OperStatus != IfOperStatusUp
                    || adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK
                {
                    continue;
                }
                let friendly_name = unsafe { wide_ptr_to_string(adapter.FriendlyName) };
                let description = unsafe { wide_ptr_to_string(adapter.Description) };
                let adapter_name = if adapter.AdapterName.is_null() {
                    String::new()
                } else {
                    unsafe { CStr::from_ptr(adapter.AdapterName.cast()) }
                        .to_string_lossy()
                        .into_owned()
                };
                if !should_include_windows_adapter(
                    &friendly_name,
                    &description,
                    &adapter_name,
                    &include,
                    &exclude,
                ) {
                    continue;
                }
                let mut unicast = adapter.FirstUnicastAddress;
                while !unicast.is_null() {
                    let ua = unsafe { &*unicast };
                    unicast = ua.Next;
                    let sockaddr = ua.Address.lpSockaddr;
                    if sockaddr.is_null()
                        || (ua.Address.iSockaddrLength as usize)
                            < std::mem::size_of::<SOCKADDR_IN>()
                    {
                        continue;
                    }
                    if unsafe { (*sockaddr).sa_family } != AF_INET {
                        continue;
                    }
                    let sin = unsafe { &*sockaddr.cast::<SOCKADDR_IN>() };
                    let ip = Ipv4Addr::from(unsafe { sin.sin_addr.S_un.S_addr }.to_ne_bytes());
                    push(ip);
                }
            }
            return;
        }
        if status == ERROR_BUFFER_OVERFLOW {
            buf_bytes = size;
            continue;
        }
        return;
    }
}

#[cfg(windows)]
unsafe fn wide_ptr_to_string(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while len < 4096 && unsafe { *ptr.add(len) } != 0 {
        len += 1;
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    String::from_utf16_lossy(slice)
}

pub fn should_include_windows_adapter(
    friendly_name: &str,
    description: &str,
    adapter_name: &str,
    include: &HashSet<String>,
    exclude: &HashSet<String>,
) -> bool {
    let friendly = friendly_name.trim().to_ascii_lowercase();
    let adapter = adapter_name.trim().to_ascii_lowercase();
    if (!friendly.is_empty() && exclude.contains(&friendly))
        || (!adapter.is_empty() && exclude.contains(&adapter))
    {
        return false;
    }
    if !include.is_empty() {
        return (!friendly.is_empty() && include.contains(&friendly))
            || (!adapter.is_empty() && include.contains(&adapter));
    }
    !is_excluded_windows_iface(friendly_name, description)
}

pub fn is_excluded_windows_iface(friendly_name: &str, description: &str) -> bool {
    if is_excluded_iface(friendly_name) {
        return true;
    }
    let friendly = friendly_name.to_ascii_lowercase();
    let desc = description.to_ascii_lowercase();
    friendly.starts_with("vethernet")
        || friendly.contains("loopback")
        || friendly.contains("vmware")
        || friendly.contains("vmnet")
        || friendly.contains("virtualbox")
        || friendly.contains("vbox")
        || friendly.contains("npcap")
        || friendly.contains("bluetooth")
        || friendly.contains("蓝牙")
        || desc.contains("hyper-v virtual ethernet")
        || desc.contains("vmware")
        || desc.contains("virtualbox")
        || desc.contains("npcap")
        || desc.contains("loopback")
        || desc.contains("bluetooth")
        || desc.contains("wsl")
}

pub fn is_excluded_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "lo"
        || lower.starts_with("lo0")
        || lower.starts_with("docker")
        || lower.starts_with("br-")
        || lower.starts_with("veth")
        || lower.starts_with("virbr")
        || lower.starts_with("cni")
        || lower.starts_with("flannel")
        || lower.starts_with("kube")
        || lower.starts_with("podman")
        || lower.starts_with("cali")
}
