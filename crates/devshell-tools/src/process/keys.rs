//! `tmux send-keys`-style token encoder for `task_input`.
//!
//! Each array element in `task_input.input` is checked as an exact key name
//! (unless `literal` is true). Recognized key names encode to their terminal
//! byte sequences; all other strings are written verbatim as UTF-8 bytes with
//! no implicit separator between elements.

/// Encode `task_input` tokens into raw bytes to write to a PTY.
pub(crate) fn encode_tokens(tokens: &[String], literal: bool) -> Vec<u8> {
    let mut out = Vec::new();
    for token in tokens {
        if token.is_empty() {
            continue;
        }
        if !literal && let Some(encoded) = encode_key(token) {
            out.extend_from_slice(&encoded);
        } else {
            out.extend_from_slice(token.as_bytes());
        }
    }
    out
}

/// Parse a single `tmux send-keys` token into its terminal byte sequence.
///
/// Returns `None` when `token` is not a recognized key specification so the
/// caller writes the token verbatim as UTF-8 bytes.
pub(crate) fn encode_key(token: &str) -> Option<Vec<u8>> {
    if token.is_empty() {
        return None;
    }

    let mut ctrl = false;
    let mut meta = false;
    let mut shift = false;
    let mut rest = token;

    loop {
        if let Some(after) = rest.strip_prefix("C-") {
            if ctrl {
                return None;
            }
            ctrl = true;
            rest = after;
        } else if let Some(after) = rest.strip_prefix("M-") {
            if meta {
                return None;
            }
            meta = true;
            rest = after;
        } else if let Some(after) = rest.strip_prefix("S-") {
            if shift {
                return None;
            }
            shift = true;
            rest = after;
        } else {
            break;
        }
    }

    if rest.is_empty() {
        return None;
    }

    let has_mod = ctrl || meta || shift;
    let csi_mod = 1u8 + u8::from(shift) + (u8::from(meta) * 2) + (u8::from(ctrl) * 4);

    if let Some(bytes) = encode_special_key(rest, ctrl, meta, shift, csi_mod) {
        return Some(bytes);
    }

    if !has_mod {
        return None;
    }

    // Single ASCII character with modifier(s).
    let bytes = rest.as_bytes();
    if bytes.len() != 1 {
        return None;
    }
    let ch = bytes[0];

    if ctrl {
        if shift {
            return None;
        }
        let ctrl_byte = encode_ctrl_ascii(ch)?;
        if meta {
            return Some(vec![0x1b, ctrl_byte]);
        }
        return Some(vec![ctrl_byte]);
    }

    if meta && !shift && (0x21..=0x7e).contains(&ch) {
        return Some(vec![0x1b, ch]);
    }

    None
}

fn encode_ctrl_ascii(ch: u8) -> Option<u8> {
    match ch {
        b'a'..=b'z' => Some(ch - b'a' + 1),
        b'A'..=b'Z' => Some(ch - b'A' + 1),
        b'@' => Some(0x00),
        b'[' => Some(0x1b),
        b'\\' => Some(0x1c),
        b']' => Some(0x1d),
        b'^' => Some(0x1e),
        b'_' => Some(0x1f),
        b'?' => Some(0x7f),
        _ => None,
    }
}

fn encode_special_key(
    base: &str,
    ctrl: bool,
    meta: bool,
    shift: bool,
    csi_mod: u8,
) -> Option<Vec<u8>> {
    // Simple non-CSI keys.
    match base {
        "Enter" => {
            if ctrl || shift {
                return None;
            }
            return Some(if meta { vec![0x1b, b'\r'] } else { vec![b'\r'] });
        }
        "Escape" | "Esc" => {
            if ctrl || shift {
                return None;
            }
            return Some(if meta { vec![0x1b, 0x1b] } else { vec![0x1b] });
        }
        "Tab" => {
            if ctrl {
                return None;
            }
            return Some(match (meta, shift) {
                (false, false) => vec![b'\t'],
                (true, false) => vec![0x1b, b'\t'],
                (false, true) => b"\x1b[Z".to_vec(),
                (true, true) => b"\x1b\x1b[Z".to_vec(),
            });
        }
        "BTab" => {
            if ctrl || shift {
                return None;
            }
            return Some(if meta {
                b"\x1b\x1b[Z".to_vec()
            } else {
                b"\x1b[Z".to_vec()
            });
        }
        "Space" => {
            if shift {
                return None;
            }
            let byte = if ctrl { 0x00 } else { b' ' };
            return Some(if meta { vec![0x1b, byte] } else { vec![byte] });
        }
        "BSpace" | "Backspace" => {
            if shift {
                return None;
            }
            let byte = if ctrl { 0x08 } else { 0x7f };
            return Some(if meta { vec![0x1b, byte] } else { vec![byte] });
        }
        _ => {}
    }

    // CSI cursor / navigation keys: \x1b[<final> or \x1b[1;<mod><final>.
    if let Some(final_byte) = match base {
        "Up" => Some(b'A'),
        "Down" => Some(b'B'),
        "Right" => Some(b'C'),
        "Left" => Some(b'D'),
        "Home" => Some(b'H'),
        "End" => Some(b'F'),
        _ => None,
    } {
        return Some(if csi_mod == 1 {
            vec![0x1b, b'[', final_byte]
        } else {
            format!("\x1b[1;{csi_mod}{}", final_byte as char).into_bytes()
        });
    }

    // SS3 F1-F4: \x1bO<final> or \x1b[1;<mod><final>.
    if let Some(final_byte) = match base {
        "F1" => Some(b'P'),
        "F2" => Some(b'Q'),
        "F3" => Some(b'R'),
        "F4" => Some(b'S'),
        _ => None,
    } {
        return Some(if csi_mod == 1 {
            vec![0x1b, b'O', final_byte]
        } else {
            format!("\x1b[1;{csi_mod}{}", final_byte as char).into_bytes()
        });
    }

    // Tilde keys: \x1b[<code>~ or \x1b[<code>;<mod>~.
    if let Some(code) = match base {
        "Insert" | "IC" => Some(2u8),
        "Delete" | "DC" => Some(3u8),
        "PPage" | "PageUp" | "PgUp" => Some(5u8),
        "NPage" | "PageDown" | "PgDn" => Some(6u8),
        "F5" => Some(15u8),
        "F6" => Some(17u8),
        "F7" => Some(18u8),
        "F8" => Some(19u8),
        "F9" => Some(20u8),
        "F10" => Some(21u8),
        "F11" => Some(23u8),
        "F12" => Some(24u8),
        _ => None,
    } {
        return Some(if csi_mod == 1 {
            format!("\x1b[{code}~").into_bytes()
        } else {
            format!("\x1b[{code};{csi_mod}~").into_bytes()
        });
    }

    None
}

#[cfg(test)]
#[path = "keys_tests.rs"]
mod tests;
