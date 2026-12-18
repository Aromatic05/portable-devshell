use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;

use super::connect;

#[test]
fn http_connect_establishes_a_raw_tunnel_without_consuming_tunnel_bytes() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let proxy = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut request = Vec::new();
        let mut byte = [0_u8; 1];
        while !request.ends_with(b"\r\n\r\n") {
            socket.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
            assert!(request.len() < 16 * 1024);
        }
        assert_eq!(
            String::from_utf8(request).unwrap(),
            "CONNECT target.example:443 HTTP/1.1\r\nHost: target.example:443\r\n\r\n"
        );
        socket
            .write_all(b"HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\n")
            .unwrap();
        let mut payload = [0_u8; 4];
        socket.read_exact(&mut payload).unwrap();
        assert_eq!(&payload, b"ping");
        socket.write_all(b"pong").unwrap();
    });

    let mut stream = TcpStream::connect(address).unwrap();
    connect(&mut stream, "target.example", 443).unwrap();
    stream.write_all(b"ping").unwrap();
    let mut response = [0_u8; 4];
    stream.read_exact(&mut response).unwrap();
    assert_eq!(&response, b"pong");
    proxy.join().unwrap();
}
