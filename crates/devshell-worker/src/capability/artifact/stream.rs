use std::io::Read;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Deserialize;
use serde_json::Value;

use crate::capability::artifact::payload::{ArtifactPayloadReader, ArtifactPayloadStore};
use crate::capability::artifact::receive::ArtifactReceiveStore;
use crate::transport::endpoint::{
    EndpointError, StreamReader, StreamService, StreamServiceFactory, StreamWriter,
};

pub struct ArtifactStreamFactory {
    payloads: Arc<ArtifactPayloadStore>,
    receives: Arc<ArtifactReceiveStore>,
}

impl ArtifactStreamFactory {
    pub fn new(
        payloads: Arc<ArtifactPayloadStore>,
        receives: Arc<ArtifactReceiveStore>,
    ) -> Arc<Self> {
        Arc::new(Self { payloads, receives })
    }
}

impl StreamServiceFactory for ArtifactStreamFactory {
    fn open(
        &self,
        port: &str,
        name: &str,
        message: Value,
    ) -> Option<Result<Box<dyn StreamService>, EndpointError>> {
        match (port, name) {
            ("artifact", "payload.read") => Some(self.open_payload_read(message)),
            ("artifact", "receive.write") => Some(self.open_receive_write(message)),
            _ => None,
        }
    }
}

impl ArtifactStreamFactory {
    fn open_payload_read(&self, message: Value) -> Result<Box<dyn StreamService>, EndpointError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Input {
            max_bytes: usize,
            offset_bytes: u64,
            payload_id: String,
        }

        let input: Input = serde_json::from_value(message)
            .map_err(|error| EndpointError::from(error.to_string()))?;
        let reader = self
            .payloads
            .open_reader(&input.payload_id, input.offset_bytes, input.max_bytes)
            .map_err(|e| EndpointError::from(crate::capability::rpc::error::RpcError::from(e)))?;
        let total_bytes = reader.total_bytes();
        let offset = usize::try_from(input.offset_bytes)
            .map_err(|error| EndpointError::from(error.to_string()))?;
        let returned_bytes = total_bytes.saturating_sub(offset).min(input.max_bytes);
        Ok(Box::new(ArtifactPayloadReadService {
            eof: offset.saturating_add(returned_bytes) >= total_bytes,
            offset_bytes: input.offset_bytes,
            payload_id: input.payload_id,
            reader: Some(reader),
            returned_bytes,
            total_bytes,
        }))
    }

    fn open_receive_write(&self, message: Value) -> Result<Box<dyn StreamService>, EndpointError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Input {
            offset_bytes: u64,
            receive_id: String,
        }

        let input: Input = serde_json::from_value(message)
            .map_err(|error| EndpointError::from(error.to_string()))?;
        Ok(Box::new(ArtifactReceiveWriteService {
            finished: false,
            offset_bytes: Arc::new(AtomicU64::new(input.offset_bytes)),
            receive_id: input.receive_id,
            receives: Arc::clone(&self.receives),
        }))
    }
}

struct ArtifactPayloadReadService {
    eof: bool,
    offset_bytes: u64,
    payload_id: String,
    reader: Option<ArtifactPayloadReader>,
    returned_bytes: usize,
    total_bytes: usize,
}

impl StreamService for ArtifactPayloadReadService {
    fn take_input(&mut self) -> Result<Box<dyn StreamWriter>, EndpointError> {
        Ok(Box::new(PayloadReadWriter))
    }

    fn take_output(&mut self) -> Result<Box<dyn StreamReader>, EndpointError> {
        self.reader
            .take()
            .map(|reader| Box::new(PayloadReadOutput(reader)) as Box<dyn StreamReader>)
            .ok_or_else(|| EndpointError::from("artifact payload reader is already taken."))
    }

    fn close_message(&self) -> Option<Value> {
        let next_offset_bytes = self.offset_bytes.saturating_add(self.returned_bytes as u64);
        Some(serde_json::json!({
            "eof": self.eof,
            "nextOffsetBytes": if self.eof {
                Value::Null
            } else {
                serde_json::json!(next_offset_bytes)
            },
            "offsetBytes": self.offset_bytes,
            "payloadId": self.payload_id,
            "returnedBytes": self.returned_bytes,
            "totalBytes": self.total_bytes,
        }))
    }
}

struct PayloadReadWriter;

impl StreamWriter for PayloadReadWriter {
    fn write(&mut self, _data: &[u8]) -> Result<(), EndpointError> {
        Err(EndpointError::from(
            "artifact.payload.read does not accept input.",
        ))
    }
}

struct PayloadReadOutput(ArtifactPayloadReader);

impl StreamReader for PayloadReadOutput {
    fn read(&mut self, buffer: &mut [u8]) -> Result<usize, EndpointError> {
        self.0
            .read(buffer)
            .map_err(|error| EndpointError::from(format!("artifact.payload.read failed: {error}")))
    }
}

struct ArtifactReceiveWriteService {
    finished: bool,
    offset_bytes: Arc<AtomicU64>,
    receive_id: String,
    receives: Arc<ArtifactReceiveStore>,
}

impl StreamService for ArtifactReceiveWriteService {
    fn take_input(&mut self) -> Result<Box<dyn StreamWriter>, EndpointError> {
        Ok(Box::new(ReceiveWriteInput {
            offset_bytes: Arc::clone(&self.offset_bytes),
            receive_id: self.receive_id.clone(),
            receives: Arc::clone(&self.receives),
        }))
    }

    fn take_output(&mut self) -> Result<Box<dyn StreamReader>, EndpointError> {
        Ok(Box::new(ReceiveWriteOutput))
    }

    fn output_complete(&mut self) -> Result<bool, EndpointError> {
        Ok(self.finished)
    }

    fn input_finished(&mut self) {
        self.finished = true;
    }

    fn close_message(&self) -> Option<Value> {
        let offset_bytes = self.offset_bytes.load(Ordering::SeqCst);
        Some(serde_json::json!({
            "nextOffsetBytes": offset_bytes,
            "receivedBytes": offset_bytes,
            "receiveId": self.receive_id,
        }))
    }
}

struct ReceiveWriteInput {
    offset_bytes: Arc<AtomicU64>,
    receive_id: String,
    receives: Arc<ArtifactReceiveStore>,
}

impl StreamWriter for ReceiveWriteInput {
    fn write(&mut self, data: &[u8]) -> Result<(), EndpointError> {
        let offset = self.offset_bytes.load(Ordering::SeqCst);
        let result = self
            .receives
            .write_bytes(&self.receive_id, offset, data)
            .map_err(|e| EndpointError::from(crate::capability::rpc::error::RpcError::from(e)))?;
        self.offset_bytes
            .store(result.next_offset_bytes, Ordering::SeqCst);
        Ok(())
    }
}

struct ReceiveWriteOutput;

impl StreamReader for ReceiveWriteOutput {
    fn read(&mut self, _buffer: &mut [u8]) -> Result<usize, EndpointError> {
        Ok(0)
    }
}
