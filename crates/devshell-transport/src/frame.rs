mod codec;
mod stream;

#[cfg(test)]
pub use codec::RESET_CANCELLED;
pub use codec::{
    FRAME_MAX_DATA_SIZE, Frame, FrameDecoder, RESET_UNSUPPORTED_SERVICE, encode_frame,
};
use stream::StreamState;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameRole {
    Opener,
    Acceptor,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FrameEvent {
    Open {
        stream_id: u32,
        service: String,
        metadata: Vec<u8>,
    },
    Data {
        stream_id: u32,
    },
    Fin {
        stream_id: u32,
    },
    Reset {
        stream_id: u32,
        code: u16,
        message: String,
    },
}

#[cfg(test)]
type FrameRead = Option<(Vec<u8>, Option<Frame>)>;

#[derive(Debug)]
pub struct FrameProtocol {
    role: FrameRole,
    active_stream_id: Option<u32>,
    stream: Option<StreamState>,
    retired_stream_id: Option<u32>,
    opened: bool,
}

impl FrameProtocol {
    pub fn new(role: FrameRole) -> Self {
        Self {
            role,
            active_stream_id: None,
            stream: None,
            retired_stream_id: None,
            opened: false,
        }
    }

    pub fn open(
        &mut self,
        service: String,
        metadata: Vec<u8>,
        receive_window: u32,
    ) -> Result<(u32, Frame), String> {
        if self.role != FrameRole::Opener {
            return Err("Only the Frame opener can open a Service stream.".to_string());
        }
        if receive_window == 0 {
            return Err("Frame receive window must be positive.".to_string());
        }
        if self.opened {
            return Err("Frame Service stream is already open.".to_string());
        }
        let stream_id = 1;
        self.opened = true;
        self.active_stream_id = Some(stream_id);
        self.stream = Some(StreamState::new(true, 0, receive_window));
        Ok((
            stream_id,
            Frame::Open {
                stream_id,
                receive_window,
                service,
                metadata,
            },
        ))
    }

    pub fn accept_open(&mut self, stream_id: u32, receive_window: u32) -> Result<Frame, String> {
        let stream = self.stream_mut(stream_id)?;
        stream.accept(receive_window)?;
        Ok(Frame::Window {
            stream_id,
            credit_delta: receive_window,
        })
    }

    pub fn reject_open(
        &mut self,
        stream_id: u32,
        code: u16,
        message: String,
    ) -> Result<Frame, String> {
        self.stream_mut(stream_id)?;
        self.stream = None;
        self.active_stream_id = None;
        self.retired_stream_id = Some(stream_id);
        Ok(Frame::Reset {
            stream_id,
            code,
            message,
        })
    }

    pub fn accept_frame(&mut self, frame: Frame) -> Result<Option<FrameEvent>, String> {
        if let Frame::Open {
            stream_id,
            receive_window,
            service,
            metadata,
        } = frame
        {
            if self.role != FrameRole::Acceptor {
                return Err("Frame opener received an OPEN frame.".to_string());
            }
            if self.opened {
                return Err("Frame Service stream is already open.".to_string());
            }
            self.opened = true;
            self.active_stream_id = Some(stream_id);
            self.stream = Some(StreamState::new(false, receive_window, 0));
            return Ok(Some(FrameEvent::Open {
                stream_id,
                service,
                metadata,
            }));
        }

        let stream_id = frame.stream_id();
        if self.stream.is_none() {
            if self.retired_stream_id == Some(stream_id) {
                return Ok(None);
            }
            return Err(format!("Frame references unknown stream {stream_id}."));
        }
        if self.active_stream_id != Some(stream_id) {
            return Err(format!("Frame references unknown stream {stream_id}."));
        }
        let accepted = self.stream.as_ref().expect("stream exists").accepted;
        if !accepted {
            match frame {
                Frame::Fin { .. } => {
                    self.stream
                        .as_mut()
                        .expect("stream exists")
                        .mark_remote_fin()?;
                    return Ok(Some(FrameEvent::Fin { stream_id }));
                }
                Frame::Reset { code, message, .. } => {
                    self.stream = None;
                    self.active_stream_id = None;
                    self.retired_stream_id = Some(stream_id);
                    return Ok(Some(FrameEvent::Reset {
                        stream_id,
                        code,
                        message,
                    }));
                }
                _ => {}
            }
            return Err(format!("Frame stream {stream_id} is not accepted yet."));
        }
        let stream = self.stream.as_mut().expect("stream exists");

        match frame {
            Frame::Data { data, .. } => {
                stream.push_data(data)?;
                Ok(Some(FrameEvent::Data { stream_id }))
            }
            Frame::Window { credit_delta, .. } => {
                stream.grant_send_credit(credit_delta)?;
                Ok(None)
            }
            Frame::Fin { .. } => {
                stream.mark_remote_fin()?;
                let event = FrameEvent::Fin { stream_id };
                self.cleanup(stream_id);
                Ok(Some(event))
            }
            Frame::Reset { code, message, .. } => {
                self.stream = None;
                self.active_stream_id = None;
                self.retired_stream_id = Some(stream_id);
                Ok(Some(FrameEvent::Reset {
                    stream_id,
                    code,
                    message,
                }))
            }
            Frame::Open { .. } => unreachable!(),
        }
    }

    pub fn is_accepted(&self, stream_id: u32) -> bool {
        self.active_stream_id == Some(stream_id)
            && self.stream.as_ref().is_some_and(|stream| stream.accepted)
    }

    pub fn next_data_frame(
        &mut self,
        stream_id: u32,
        data: &[u8],
    ) -> Result<Option<(usize, Frame)>, String> {
        let stream = self.stream_mut(stream_id)?;
        if !stream.accepted {
            return Err("Frame stream is not accepted.".to_string());
        }
        if stream.local_fin {
            return Err("Frame stream write side is closed.".to_string());
        }
        if data.is_empty() || stream.send_credit == 0 {
            return Ok(None);
        }
        let byte_len = stream.take_send_credit(FRAME_MAX_DATA_SIZE.min(data.len()));
        if byte_len == 0 {
            return Ok(None);
        }
        Ok(Some((
            byte_len,
            Frame::Data {
                stream_id,
                data: data[..byte_len].to_vec(),
            },
        )))
    }

    pub fn read_data(&mut self, stream_id: u32) -> Result<Option<Vec<u8>>, String> {
        let stream = self.stream_mut(stream_id)?;
        Ok(stream.pop_data())
    }

    pub fn consume(&mut self, stream_id: u32, byte_len: u32) -> Result<Option<Frame>, String> {
        if byte_len == 0 {
            return Ok(None);
        }
        let stream = self.stream_mut(stream_id)?;
        let window = if stream.remote_fin {
            None
        } else {
            stream.restore_receive_credit(byte_len)?;
            Some(Frame::Window {
                stream_id,
                credit_delta: byte_len,
            })
        };
        self.cleanup(stream_id);
        Ok(window)
    }

    #[cfg(test)]
    pub fn read(&mut self, stream_id: u32) -> Result<FrameRead, String> {
        let Some(data) = self.read_data(stream_id)? else {
            return Ok(None);
        };
        let byte_len =
            u32::try_from(data.len()).map_err(|_| "Frame DATA length exceeds u32.".to_string())?;
        let window = self.consume(stream_id, byte_len)?;
        Ok(Some((data, window)))
    }

    #[cfg(test)]
    pub fn finish(&mut self, stream_id: u32) -> Result<Frame, String> {
        let stream = self.stream_mut(stream_id)?;
        if stream.local_fin {
            return Err("Frame stream write side is already closed.".to_string());
        }
        stream.local_fin = true;
        let frame = Frame::Fin { stream_id };
        self.cleanup(stream_id);
        Ok(frame)
    }

    #[cfg(test)]
    pub fn reset(&mut self, stream_id: u32, code: u16, message: String) -> Result<Frame, String> {
        self.stream_mut(stream_id)?;
        self.stream = None;
        self.active_stream_id = None;
        self.retired_stream_id = Some(stream_id);
        Ok(Frame::Reset {
            stream_id,
            code,
            message,
        })
    }

    #[cfg(test)]
    pub fn stream_open(&self, stream_id: u32) -> bool {
        self.active_stream_id == Some(stream_id) && self.stream.is_some()
    }

    #[cfg(test)]
    pub fn remote_finished(&self, stream_id: u32) -> Result<bool, String> {
        if self.active_stream_id != Some(stream_id) {
            return Err(format!("Frame references unknown stream {stream_id}."));
        }
        Ok(self.stream.as_ref().expect("stream exists").remote_fin)
    }

    fn stream_mut(&mut self, stream_id: u32) -> Result<&mut StreamState, String> {
        if self.active_stream_id != Some(stream_id) {
            return Err(format!("Frame references unknown stream {stream_id}."));
        }
        self.stream
            .as_mut()
            .ok_or_else(|| format!("Frame references unknown stream {stream_id}."))
    }

    fn cleanup(&mut self, stream_id: u32) {
        if self.active_stream_id == Some(stream_id)
            && self.stream.as_ref().is_some_and(StreamState::closed)
        {
            self.stream = None;
            self.active_stream_id = None;
            self.retired_stream_id = Some(stream_id);
        }
    }
}

#[cfg(test)]
mod tests;
