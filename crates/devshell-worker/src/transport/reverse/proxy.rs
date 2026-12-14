pub(crate) mod deadline;
mod http;
mod socks;

use std::fmt;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Instant;

use rustls::{ClientConfig, ClientConnection, StreamOwned};
use rustls_pki_types::ServerName;
use ureq::config::ConfigBuilder;
use ureq::tls::TlsConfig;
use ureq::typestate::AgentScope;
use ureq::unversioned::resolver::DefaultResolver;
use ureq::unversioned::transport::{
    Buffers, ConnectProxyConnector, ConnectionDetails, Connector, Either, LazyBuffers, NextTimeout,
    SocksConnector, TcpConnector, Transport, TransportAdapter,
};
use ureq::{Agent, Error as UreqError, Proxy};
use url::Url;

pub(crate) fn parse_proxy_url(value: &str) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|error| format!("invalid reverse proxy URL: {error}"))?;
    match url.scheme() {
        "http" | "socks5" | "socks5h" => {}
        scheme => {
            return Err(format!("unsupported reverse proxy URL scheme: {scheme}"));
        }
    }
    if url.host_str().is_none() {
        return Err("reverse proxy URL requires a host".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("reverse proxy URL userinfo is not supported".to_string());
    }
    if !matches!(url.path(), "" | "/") || url.query().is_some() || url.fragment().is_some() {
        return Err("reverse proxy URL must not contain path, query, or fragment".to_string());
    }
    Ok(url)
}

pub(crate) fn validate_proxy_url(value: &str) -> Result<(), String> {
    parse_proxy_url(value).map(|_| ())
}

#[allow(deprecated)] // Intentionally use `ring` to avoid linking `aws-lc-sys` alongside `ring`.
pub(crate) fn default_tls_config() -> TlsConfig {
    TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .build()
}

pub(crate) fn apply_http_client_proxy(
    builder: ConfigBuilder<AgentScope>,
    proxy_url: Option<&str>,
) -> Result<ConfigBuilder<AgentScope>, String> {
    let Some(proxy_url) = proxy_url else {
        return Ok(builder);
    };
    parse_proxy_url(proxy_url)?;
    let proxy = Proxy::new(proxy_url)
        .map_err(|error| format!("invalid reverse proxy URL: {error}"))?;
    Ok(builder.proxy(Some(proxy)))
}

pub(crate) fn build_pinned_agent(
    config: ureq::config::Config,
    tls_config: ClientConfig,
) -> Agent {
    let connector = ()
        .chain(SocksConnector::default())
        .chain(ConnectProxyConnector::default())
        .chain(TcpConnector::default())
        .chain(PinnedRustlsConnector {
            config: Arc::new(tls_config),
        });
    Agent::with_parts(config, connector, DefaultResolver::default())
}

struct PinnedRustlsConnector {
    config: Arc<ClientConfig>,
}

impl fmt::Debug for PinnedRustlsConnector {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PinnedRustlsConnector").finish()
    }
}

impl<In: Transport> Connector<In> for PinnedRustlsConnector {
    type Out = Either<In, PinnedRustlsTransport>;

    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<In>,
    ) -> Result<Option<Self::Out>, UreqError> {
        let Some(transport) = chained else {
            return Err(UreqError::ConnectionFailed);
        };
        if !details.needs_tls() || transport.is_tls() {
            return Ok(Some(Either::A(transport)));
        }
        let host = details
            .uri
            .authority()
            .ok_or(UreqError::Tls("missing URI authority for pinned TLS"))?
            .host();
        let bare_host = host.trim_start_matches('[').trim_end_matches(']');
        let name = ServerName::try_from(bare_host)
            .map_err(|_| UreqError::Tls("invalid server name for pinned TLS"))?
            .to_owned();

        let mut conn = ClientConnection::new(Arc::clone(&self.config), name)?;
        let mut sock = TransportAdapter::new(transport.boxed(), details.current_time.clone());
        sock.set_timeout(details.timeout);
        conn.complete_io(&mut sock)?;
        let stream = StreamOwned { conn, sock };

        let buffers = LazyBuffers::new(
            details.config.input_buffer_size(),
            details.config.output_buffer_size(),
        );
        Ok(Some(Either::B(PinnedRustlsTransport { buffers, stream })))
    }
}

struct PinnedRustlsTransport {
    buffers: LazyBuffers,
    stream: StreamOwned<ClientConnection, TransportAdapter>,
}

impl fmt::Debug for PinnedRustlsTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PinnedRustlsTransport").finish()
    }
}

impl Transport for PinnedRustlsTransport {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), UreqError> {
        self.stream.get_mut().set_timeout(timeout);
        let output = &self.buffers.output()[..amount];
        self.stream.write_all(output)?;
        Ok(())
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, UreqError> {
        self.stream.get_mut().set_timeout(timeout);
        let input = self.buffers.input_append_buf();
        let amount = self.stream.read(input)?;
        self.buffers.input_appended(amount);
        Ok(amount > 0)
    }

    fn is_open(&mut self) -> bool {
        self.stream.get_mut().get_mut().is_open()
    }

    fn is_tls(&self) -> bool {
        true
    }
}

pub(crate) fn connect_tcp(
    proxy_url: Option<&str>,
    target: &Url,
    deadline: Instant,
    stopping: impl Fn() -> bool + Send + 'static,
) -> Result<(TcpStream, deadline::SocketDeadline), String> {
    let proxy = proxy_url.map(parse_proxy_url).transpose()?;
    let destination = proxy.as_ref().unwrap_or(target);
    let proxy_host_raw = destination
        .host_str()
        .ok_or_else(|| "reverse connection URL requires a host".to_string())?;
    let proxy_host = proxy_host_raw.trim_start_matches('[').trim_end_matches(']');
    let proxy_port = destination.port().unwrap_or(match destination.scheme() {
        "http" | "ws" => 80,
        "https" | "wss" => 443,
        "socks5" | "socks5h" => 1080,
        _ => unreachable!(),
    });
    let target_host = target
        .host_str()
        .ok_or_else(|| "reverse target URL requires a host".to_string())?;
    let target_port = target.port().unwrap_or(match target.scheme() {
        "ws" | "http" => 80,
        "wss" | "https" => 443,
        scheme => return Err(format!("unsupported reverse target URL scheme: {scheme}")),
    });

    // OS DNS resolution (including SOCKS5 local target DNS) is synchronous:
    // socket shutdown cannot bound it. TCP connect uses the remaining attempt
    // time; stop can interrupt established sockets within the 50ms poll, but
    // a connect in progress may take the remaining attempt time to return.
    let mut last_error = None;
    let mut stream = None;
    for address in (proxy_host, proxy_port)
        .to_socket_addrs()
        .map_err(|error| {
            format!("failed to resolve reverse connection {proxy_host}:{proxy_port}: {error}")
        })?
    {
        if stopping() {
            return Err("reverse websocket attempt stopped".into());
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| "reverse websocket attempt timed out".to_string())?;
        match TcpStream::connect_timeout(&address, remaining) {
            Ok(candidate) => {
                stream = Some(candidate);
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let mut stream = stream.ok_or_else(|| {
        format!(
            "failed to connect reverse connection {proxy_host}:{proxy_port}: {}",
            last_error
                .map(|error| error.to_string())
                .unwrap_or_else(|| "connection host did not resolve to an address".to_string())
        )
    })?;
    let guard = deadline::SocketDeadline::new(&stream, deadline, stopping)?;
    if let Some(proxy) = proxy {
        match proxy.scheme() {
            "http" => http::connect(&mut stream, target_host, target_port)?,
            "socks5" => socks::connect(&mut stream, target_host, target_port, false)?,
            "socks5h" => socks::connect(&mut stream, target_host, target_port, true)?,
            _ => unreachable!(),
        }
    }

    stream
        .set_nodelay(true)
        .map_err(|error| format!("failed to enable reverse TCP_NODELAY: {error}"))?;
    Ok((stream, guard))
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    use ureq::Agent;

    use super::{apply_http_client_proxy, default_tls_config};

    // The server holds every socket until the client finishes; failures must
    // come from the attempt deadline, never from fixture EOF.
    fn stalled_attempt(proxy_scheme: Option<&str>, target_scheme: &str, tunnel: bool) {
        use std::sync::mpsc;
        use std::time::Instant;
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let (release, wait) = mpsc::channel();
        let proxy_scheme_owned = proxy_scheme.map(str::to_string);
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            if tunnel {
                match proxy_scheme_owned.as_deref().unwrap() {
                    "http" => {
                        let mut header = Vec::new();
                        let mut byte = [0];
                        while !header.ends_with(b"\r\n\r\n") {
                            socket.read_exact(&mut byte).unwrap();
                            header.push(byte[0]);
                        }
                        socket.write_all(b"HTTP/1.1 200 OK\r\n\r\n").unwrap();
                    }
                    "socks5h" => {
                        let mut greeting = [0; 3];
                        socket.read_exact(&mut greeting).unwrap();
                        assert_eq!(greeting, [5, 1, 0]);
                        socket.write_all(&[5, 0]).unwrap();
                        let mut header = [0; 5];
                        socket.read_exact(&mut header).unwrap();
                        assert_eq!(&header[..4], &[5, 1, 0, 3]);
                        let mut rest = vec![0; header[4] as usize + 2];
                        socket.read_exact(&mut rest).unwrap();
                        socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).unwrap();
                    }
                    _ => unreachable!(),
                }
            }
            wait.recv_timeout(Duration::from_secs(4)).unwrap();
        });
        let target = url::Url::parse(&format!(
            "{target_scheme}://localhost:{}/stall",
            address.port()
        ))
        .unwrap();
        let proxy_url =
            proxy_scheme.map(|scheme| format!("{scheme}://127.0.0.1:{}", address.port()));
        let started = Instant::now();
        let result = super::connect_tcp(
            proxy_url.as_deref(),
            &target,
            started + Duration::from_millis(300),
            || false,
        )
        .and_then(|(stream, guard)| {
            let result =
                tungstenite::client_tls(target.as_str(), stream).map_err(|error| error.to_string());
            drop(guard);
            result.map(|_| ())
        });
        let elapsed = started.elapsed();
        release.send(()).unwrap();
        server.join().unwrap();
        assert!(result.is_err());
        assert!(elapsed >= Duration::from_millis(250), "{elapsed:?}");
        assert!(elapsed < Duration::from_secs(3), "{elapsed:?}");
    }

    #[test]
    fn direct_upgrade_stall_obeys_attempt_deadline() {
        stalled_attempt(None, "ws", false);
    }

    #[test]
    fn http_connect_stall_obeys_attempt_deadline() {
        stalled_attempt(Some("http"), "wss", false);
    }

    #[test]
    fn http_connect_success_then_tls_blackhole_obeys_attempt_deadline() {
        stalled_attempt(Some("http"), "wss", true);
    }

    #[test]
    fn socks_connect_success_then_tls_blackhole_obeys_attempt_deadline() {
        stalled_attempt(Some("socks5h"), "wss", true);
    }

    #[test]
    fn proxy_upgrade_stall_obeys_attempt_deadline() {
        stalled_attempt(Some("http"), "ws", true);
    }

    #[test]
    fn explicit_proxy_routes_blocking_http_requests() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let proxy = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut connect_request = Vec::new();
            let mut byte = [0_u8; 1];
            while !connect_request.ends_with(b"\r\n\r\n") {
                socket.read_exact(&mut byte).unwrap();
                connect_request.push(byte[0]);
                assert!(connect_request.len() < 16 * 1024);
            }
            let connect_request = String::from_utf8(connect_request).unwrap();
            assert!(
                connect_request.starts_with("CONNECT target.invalid:80 HTTP/1.1\r\n"),
                "unexpected proxy request: {connect_request}"
            );
            socket
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .unwrap();

            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                socket.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
                assert!(request.len() < 16 * 1024);
            }
            let request = String::from_utf8(request).unwrap();
            assert!(
                request.starts_with("GET /probe HTTP/1.1\r\n"),
                "unexpected tunneled request: {request}"
            );
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .unwrap();
        });

        let builder = Agent::config_builder()
            .tls_config(default_tls_config())
            .timeout_global(Some(Duration::from_secs(2)));
        let client: Agent = apply_http_client_proxy(
            builder,
            Some(&format!("http://127.0.0.1:{}", address.port())),
        )
        .unwrap()
        .build()
        .into();
        assert_eq!(
            client
                .get("http://target.invalid/probe")
                .call()
                .unwrap()
                .body_mut()
                .read_to_string()
                .unwrap(),
            "ok"
        );
        proxy.join().unwrap();
    }

    #[test]
    fn connect_tcp_supports_bracketed_ipv6_urls() {
        let Ok(listener) = TcpListener::bind(("::1", 0)) else {
            // Skip cleanly on hosts without IPv6 loopback enabled.
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
        });
        let target = url::Url::parse(&format!("wss://[::1]:{port}/reverse/v1/connect")).unwrap();
        let (stream, guard) = super::connect_tcp(
            None,
            &target,
            std::time::Instant::now() + Duration::from_secs(2),
            || false,
        )
        .unwrap();
        assert!(stream.peer_addr().unwrap().is_ipv6());
        drop(guard);
        drop(stream);
        server.join().unwrap();
    }
}
