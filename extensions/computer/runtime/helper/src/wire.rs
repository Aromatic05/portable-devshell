use anyhow::{bail, Result};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const WIRE_KIND_MESSAGE: u8 = 0;
pub const WIRE_KIND_FRAME: u8 = 1;
pub const FRAME_ENCODING_JPEG: u8 = 0;
const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireRecord {
    pub kind: u8,
    pub data: Vec<u8>,
}

pub fn encode_record(kind: u8, data: &[u8]) -> Result<Vec<u8>> {
    if data.len() > MAX_RECORD_BYTES {
        bail!("wire record exceeds maximum size");
    }
    let mut out = Vec::with_capacity(5 + data.len());
    out.push(kind);
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(data);
    Ok(out)
}

pub fn encode_message(value: &Value) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(value)?;
    encode_record(WIRE_KIND_MESSAGE, &bytes)
}

pub fn encode_frame(
    width: u32,
    height: u32,
    scale: f32,
    encoding: u8,
    payload: &[u8],
) -> Result<Vec<u8>> {
    let scale_milli = ((scale.max(0.1)) * 1000.0).round() as u32;
    let mut data = Vec::with_capacity(13 + payload.len());
    data.extend_from_slice(&width.to_be_bytes());
    data.extend_from_slice(&height.to_be_bytes());
    data.extend_from_slice(&scale_milli.to_be_bytes());
    data.push(encoding);
    data.extend_from_slice(payload);
    encode_record(WIRE_KIND_FRAME, &data)
}

pub async fn read_record<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<WireRecord>> {
    let mut header = [0u8; 5];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err.into()),
    }
    let kind = header[0];
    let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if len > MAX_RECORD_BYTES {
        bail!("incoming wire record length {len} exceeds limit");
    }
    let mut data = vec![0u8; len];
    reader.read_exact(&mut data).await?;
    Ok(Some(WireRecord { kind, data }))
}

pub async fn write_packet<W: AsyncWrite + Unpin>(writer: &mut W, packet: &[u8]) -> Result<()> {
    writer.write_all(packet).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn round_trips_message_and_frame_records() {
        let msg = encode_message(&json!({"id": 7, "op": "probe"})).unwrap();
        let frame = encode_frame(1920, 1080, 1.25, FRAME_ENCODING_JPEG, &[0xff, 0xd8]).unwrap();
        let mut combined = Vec::new();
        combined.extend_from_slice(&msg);
        combined.extend_from_slice(&frame);

        let mut cursor = std::io::Cursor::new(combined);
        let r1 = read_record(&mut cursor).await.unwrap().unwrap();
        assert_eq!(r1.kind, WIRE_KIND_MESSAGE);
        let parsed: Value = serde_json::from_slice(&r1.data).unwrap();
        assert_eq!(parsed["id"], 7);

        let r2 = read_record(&mut cursor).await.unwrap().unwrap();
        assert_eq!(r2.kind, WIRE_KIND_FRAME);
        assert_eq!(u32::from_be_bytes(r2.data[0..4].try_into().unwrap()), 1920);
        assert_eq!(u32::from_be_bytes(r2.data[4..8].try_into().unwrap()), 1080);
        assert_eq!(u32::from_be_bytes(r2.data[8..12].try_into().unwrap()), 1250);
        assert_eq!(r2.data[12], FRAME_ENCODING_JPEG);
        assert_eq!(&r2.data[13..], &[0xff, 0xd8]);
        assert!(read_record(&mut cursor).await.unwrap().is_none());
    }
}
