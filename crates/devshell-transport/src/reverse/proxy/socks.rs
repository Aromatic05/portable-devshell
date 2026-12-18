use std::io::{Read, Write};
use std::net::{IpAddr, TcpStream, ToSocketAddrs};

pub(super) fn connect(
    stream: &mut TcpStream,
    host: &str,
    port: u16,
    remote_dns: bool,
) -> Result<(), String> {
    stream
        .write_all(&[0x05, 0x01, 0x00])
        .map_err(|error| format!("failed to write SOCKS5 greeting: {error}"))?;
    let mut greeting = [0_u8; 2];
    stream
        .read_exact(&mut greeting)
        .map_err(|error| format!("failed to read SOCKS5 greeting response: {error}"))?;
    if greeting != [0x05, 0x00] {
        return Err("SOCKS5 proxy does not accept anonymous authentication".to_string());
    }

    let target = if remote_dns {
        host.parse::<IpAddr>()
            .map(Target::Ip)
            .unwrap_or_else(|_| Target::Domain(host.to_string()))
    } else {
        let address = (host, port)
            .to_socket_addrs()
            .map_err(|error| format!("failed to resolve SOCKS5 target {host}:{port}: {error}"))?
            .next()
            .ok_or_else(|| format!("SOCKS5 target {host}:{port} did not resolve"))?;
        Target::Ip(address.ip())
    };

    let mut request = vec![0x05, 0x01, 0x00];
    match target {
        Target::Ip(IpAddr::V4(address)) => {
            request.push(0x01);
            request.extend_from_slice(&address.octets());
        }
        Target::Ip(IpAddr::V6(address)) => {
            request.push(0x04);
            request.extend_from_slice(&address.octets());
        }
        Target::Domain(name) => {
            let bytes = name.as_bytes();
            let length = u8::try_from(bytes.len())
                .map_err(|_| "SOCKS5 target host exceeds 255 bytes".to_string())?;
            request.push(0x03);
            request.push(length);
            request.extend_from_slice(bytes);
        }
    }
    request.extend_from_slice(&port.to_be_bytes());
    stream
        .write_all(&request)
        .map_err(|error| format!("failed to write SOCKS5 CONNECT request: {error}"))?;

    let mut header = [0_u8; 4];
    stream
        .read_exact(&mut header)
        .map_err(|error| format!("failed to read SOCKS5 CONNECT response: {error}"))?;
    if header[0] != 0x05 || header[2] != 0x00 {
        return Err("SOCKS5 proxy returned an invalid CONNECT response".to_string());
    }
    if header[1] != 0x00 {
        return Err(format!(
            "SOCKS5 proxy CONNECT rejected with code {}",
            header[1]
        ));
    }
    discard_address(stream, header[3])?;
    let mut bound_port = [0_u8; 2];
    stream
        .read_exact(&mut bound_port)
        .map_err(|error| format!("failed to read SOCKS5 bound port: {error}"))?;
    Ok(())
}

enum Target {
    Ip(IpAddr),
    Domain(String),
}

fn discard_address(stream: &mut TcpStream, address_type: u8) -> Result<(), String> {
    let byte_length = match address_type {
        0x01 => 4,
        0x04 => 16,
        0x03 => {
            let mut length = [0_u8; 1];
            stream
                .read_exact(&mut length)
                .map_err(|error| format!("failed to read SOCKS5 bound host length: {error}"))?;
            usize::from(length[0])
        }
        other => {
            return Err(format!(
                "SOCKS5 proxy returned unknown address type {other}"
            ));
        }
    };
    let mut address = vec![0_u8; byte_length];
    stream
        .read_exact(&mut address)
        .map_err(|error| format!("failed to read SOCKS5 bound address: {error}"))
}

#[cfg(test)]
#[path = "socks_tests.rs"]
mod tests;
