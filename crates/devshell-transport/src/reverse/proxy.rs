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

pub fn validate_proxy_url(value: &str) -> Result<(), String> {
    parse_proxy_url(value).map(|_| ())
}

#[allow(deprecated)] // Intentionally use `ring` to avoid linking `aws-lc-sys` alongside `ring`.
pub fn default_tls_config() -> TlsConfig {
    TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .build()
}

pub fn apply_http_client_proxy(
    builder: ConfigBuilder<AgentScope>,
    proxy_url: Option<&str>,
) -> Result<ConfigBuilder<AgentScope>, String> {
    let Some(proxy_url) = proxy_url else {
        return Ok(builder);
    };
    parse_proxy_url(proxy_url)?;
    let proxy =
        Proxy::new(proxy_url).map_err(|error| format!("invalid reverse proxy URL: {error}"))?;
    Ok(builder.proxy(Some(proxy)))
}

pub(crate) fn build_pinned_agent(config: ureq::config::Config, tls_config: ClientConfig) -> Agent {
    let connector =
        ().chain(SocksConnector::default())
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
mod tests;
