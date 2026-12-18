use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;

use super::connect;

#[test]
fn socks5h_connect_delegates_dns_to_the_proxy_and_keeps_the_tunnel_raw() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let proxy = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut greeting = [0_u8; 3];
        socket.read_exact(&mut greeting).unwrap();
        assert_eq!(greeting, [0x05, 0x01, 0x00]);
        socket.write_all(&[0x05, 0x00]).unwrap();

        let mut header = [0_u8; 5];
        socket.read_exact(&mut header).unwrap();
        assert_eq!(&header[..4], &[0x05, 0x01, 0x00, 0x03]);
        let name_len = usize::from(header[4]);
        let mut name = vec![0_u8; name_len];
        socket.read_exact(&mut name).unwrap();
        assert_eq!(&name, b"target.example");
        let mut port = [0_u8; 2];
        socket.read_exact(&mut port).unwrap();
        assert_eq!(u16::from_be_bytes(port), 443);

        socket
            .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90])
            .unwrap();
        let mut payload = [0_u8; 4];
        socket.read_exact(&mut payload).unwrap();
        assert_eq!(&payload, b"ping");
        socket.write_all(b"pong").unwrap();
    });

    let mut stream = TcpStream::connect(address).unwrap();
    connect(&mut stream, "target.example", 443, true).unwrap();
    stream.write_all(b"ping").unwrap();
    let mut response = [0_u8; 4];
    stream.read_exact(&mut response).unwrap();
    assert_eq!(&response, b"pong");
    proxy.join().unwrap();
}
