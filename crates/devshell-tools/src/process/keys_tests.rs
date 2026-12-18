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
        "enter", "end", "up", "down", "tab", "space", "echo End", "C-style", "M-100", "C-3PO",
        "C-1", "C-C-a", "C-", "M-", "S-",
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
        encode_tokens(
            &tokens(&["i", "line 1\nline 2", "Escape", ":wq", "Enter"]),
            false
        ),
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
