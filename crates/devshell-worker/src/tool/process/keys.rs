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
mod tests {
    use super::{encode_key, encode_tokens};

    fn tokens(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

    #[test]
    fn encodes_standard_tmux_named_keys() {
        assert_eq!(encode_key("Enter"), Some(b"\r".to_vec()));
        assert_eq!(encode_key("Tab"), Some(b"\t".to_vec()));
        assert_eq!(encode_key("BTab"), Some(b"\x1b[Z".to_vec()));
        assert_eq!(encode_key("S-Tab"), Some(b"\x1b[Z".to_vec()));
        assert_eq!(encode_key("Space"), Some(b" ".to_vec()));
        assert_eq!(encode_key("BSpace"), Some(vec![0x7f]));
        assert_eq!(encode_key("Backspace"), Some(vec![0x7f]));
        assert_eq!(encode_key("Escape"), Some(vec![0x1b]));
        assert_eq!(encode_key("Esc"), Some(vec![0x1b]));
        assert_eq!(encode_key("Up"), Some(b"\x1b[A".to_vec()));
        assert_eq!(encode_key("Down"), Some(b"\x1b[B".to_vec()));
        assert_eq!(encode_key("Right"), Some(b"\x1b[C".to_vec()));
        assert_eq!(encode_key("Left"), Some(b"\x1b[D".to_vec()));
        assert_eq!(encode_key("Home"), Some(b"\x1b[H".to_vec()));
        assert_eq!(encode_key("End"), Some(b"\x1b[F".to_vec()));
        assert_eq!(encode_key("Insert"), Some(b"\x1b[2~".to_vec()));
        assert_eq!(encode_key("IC"), Some(b"\x1b[2~".to_vec()));
        assert_eq!(encode_key("Delete"), Some(b"\x1b[3~".to_vec()));
        assert_eq!(encode_key("DC"), Some(b"\x1b[3~".to_vec()));
        assert_eq!(encode_key("PPage"), Some(b"\x1b[5~".to_vec()));
        assert_eq!(encode_key("PageUp"), Some(b"\x1b[5~".to_vec()));
        assert_eq!(encode_key("NPage"), Some(b"\x1b[6~".to_vec()));
        assert_eq!(encode_key("PageDown"), Some(b"\x1b[6~".to_vec()));
        assert_eq!(encode_key("F1"), Some(b"\x1bOP".to_vec()));
        assert_eq!(encode_key("F4"), Some(b"\x1bOS".to_vec()));
        assert_eq!(encode_key("F5"), Some(b"\x1b[15~".to_vec()));
        assert_eq!(encode_key("F12"), Some(b"\x1b[24~".to_vec()));
    }

    #[test]
    fn encodes_ctrl_meta_shift_modifiers() {
        assert_eq!(encode_key("C-c"), Some(vec![0x03]));
        assert_eq!(encode_key("C-C"), Some(vec![0x03]));
        assert_eq!(encode_key("C-d"), Some(vec![0x04]));
        assert_eq!(encode_key("C-j"), Some(vec![0x0a]));
        assert_eq!(encode_key("C-m"), Some(vec![0x0d]));
        assert_eq!(encode_key("C-u"), Some(vec![0x15]));
        assert_eq!(encode_key("C-z"), Some(vec![0x1a]));
        assert_eq!(encode_key("C-@"), Some(vec![0x00]));
        assert_eq!(encode_key("C-Space"), Some(vec![0x00]));
        assert_eq!(encode_key("C-["), Some(vec![0x1b]));
        assert_eq!(encode_key("C-\\"), Some(vec![0x1c]));
        assert_eq!(encode_key("C-]"), Some(vec![0x1d]));
        assert_eq!(encode_key("C-^"), Some(vec![0x1e]));
        assert_eq!(encode_key("C-_"), Some(vec![0x1f]));
        assert_eq!(encode_key("C-?"), Some(vec![0x7f]));
        assert_eq!(encode_key("M-b"), Some(b"\x1bb".to_vec()));
        assert_eq!(encode_key("M-1"), Some(b"\x1b1".to_vec()));
        assert_eq!(encode_key("M-Enter"), Some(b"\x1b\r".to_vec()));
        assert_eq!(encode_key("M-BSpace"), Some(vec![0x1b, 0x7f]));
        assert_eq!(encode_key("C-BSpace"), Some(vec![0x08]));
        assert_eq!(encode_key("C-M-x"), Some(vec![0x1b, 0x18]));
        assert_eq!(encode_key("M-C-x"), Some(vec![0x1b, 0x18]));
        assert_eq!(encode_key("C-Left"), Some(b"\x1b[1;5D".to_vec()));
        assert_eq!(encode_key("S-Up"), Some(b"\x1b[1;2A".to_vec()));
        assert_eq!(encode_key("M-Right"), Some(b"\x1b[1;3C".to_vec()));
        assert_eq!(encode_key("C-S-F1"), Some(b"\x1b[1;6P".to_vec()));
        assert_eq!(encode_key("C-Delete"), Some(b"\x1b[3;5~".to_vec()));
    }

    #[test]
    fn preserves_case_sensitivity_and_non_key_literals() {
        for literal in [
            "enter",
            "end",
            "up",
            "down",
            "tab",
            "space",
            "echo End",
            "C-style",
            "M-100",
            "C-3PO",
            "C-1",
            "C-C-a",
            "C-",
            "M-",
            "S-",
        ] {
            assert_eq!(encode_key(literal), None, "should stay literal: {literal}");
        }
    }

    #[test]
    fn interleaves_text_and_keys_without_inserting_spaces() {
        assert_eq!(
            encode_tokens(&tokens(&["echo 'a b'", "Enter"]), false),
            b"echo 'a b'\r"
        );
        assert_eq!(
            encode_tokens(&tokens(&["i", "line 1\nline 2", "Escape", ":wq", "Enter"]), false),
            b"iline 1\nline 2\x1b:wq\r"
        );
        assert_eq!(
            encode_tokens(&tokens(&["", "Down", "", "Enter"]), false),
            b"\x1b[B\r"
        );
    }

    #[test]
    fn literal_mode_skips_all_key_lookups() {
        assert_eq!(
            encode_tokens(&tokens(&["Enter", "C-c", "Up"]), true),
            b"EnterC-cUp"
        );
    }
}
