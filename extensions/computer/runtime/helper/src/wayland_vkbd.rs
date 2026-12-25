#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::io::{Seek, SeekFrom, Write};
use std::os::fd::AsFd;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use wayland_client::protocol::wl_keyboard::KeymapFormat;
use wayland_client::protocol::wl_registry;
use wayland_client::protocol::wl_seat::WlSeat;
use wayland_client::{Connection, Dispatch, QueueHandle};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1;
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1;

const MOD_SHIFT: u32 = 1 << 0;
const MOD_CTRL: u32 = 1 << 2;
const MOD_ALT: u32 = 1 << 3;
const MOD_SUPER: u32 = 1 << 6;

#[derive(Default)]
struct VkbdApp {
    seat: Option<WlSeat>,
    manager: Option<ZwpVirtualKeyboardManagerV1>,
}

impl Dispatch<wl_registry::WlRegistry, ()> for VkbdApp {
    fn event(
        state: &mut Self,
        registry: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if let wl_registry::Event::Global {
            name,
            interface,
            version,
        } = event
        {
            if interface == "wl_seat" && state.seat.is_none() {
                state.seat = Some(registry.bind::<WlSeat, _, _>(name, version.min(7), qh, ()));
            } else if interface == "zwp_virtual_keyboard_manager_v1" && state.manager.is_none() {
                state.manager = Some(registry.bind::<ZwpVirtualKeyboardManagerV1, _, _>(
                    name,
                    version.min(1),
                    qh,
                    (),
                ));
            }
        }
    }
}

impl Dispatch<WlSeat, ()> for VkbdApp {
    fn event(
        _: &mut Self,
        _: &WlSeat,
        _: <WlSeat as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZwpVirtualKeyboardManagerV1, ()> for VkbdApp {
    fn event(
        _: &mut Self,
        _: &ZwpVirtualKeyboardManagerV1,
        _: <ZwpVirtualKeyboardManagerV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZwpVirtualKeyboardV1, ()> for VkbdApp {
    fn event(
        _: &mut Self,
        _: &ZwpVirtualKeyboardV1,
        _: <ZwpVirtualKeyboardV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

pub fn probe_available() -> bool {
    if std::env::var_os("WAYLAND_DISPLAY").is_none() {
        return false;
    }
    let Ok(conn) = Connection::connect_to_env() else {
        return false;
    };
    let mut queue = conn.new_event_queue();
    let qh = queue.handle();
    let _registry = conn.display().get_registry(&qh, ());
    let mut app = VkbdApp::default();
    if queue.roundtrip(&mut app).is_err() {
        return false;
    }
    app.seat.is_some() && app.manager.is_some()
}

fn char_to_xkb_keysym(ch: char) -> String {
    match ch {
        '\n' | '\r' => "Return".to_string(),
        '\t' => "Tab".to_string(),
        ' ' => "space".to_string(),
        '!' => "exclam".to_string(),
        '"' => "quotedbl".to_string(),
        '#' => "numbersign".to_string(),
        '$' => "dollar".to_string(),
        '%' => "percent".to_string(),
        '&' => "ampersand".to_string(),
        '\'' => "apostrophe".to_string(),
        '(' => "parenleft".to_string(),
        ')' => "parenright".to_string(),
        '*' => "asterisk".to_string(),
        '+' => "plus".to_string(),
        ',' => "comma".to_string(),
        '-' => "minus".to_string(),
        '.' => "period".to_string(),
        '/' => "slash".to_string(),
        ':' => "colon".to_string(),
        ';' => "semicolon".to_string(),
        '<' => "less".to_string(),
        '=' => "equal".to_string(),
        '>' => "greater".to_string(),
        '?' => "question".to_string(),
        '@' => "at".to_string(),
        '[' => "bracketleft".to_string(),
        '\\' => "backslash".to_string(),
        ']' => "bracketright".to_string(),
        '^' => "asciicircum".to_string(),
        '_' => "underscore".to_string(),
        '`' => "grave".to_string(),
        '{' => "braceleft".to_string(),
        '|' => "bar".to_string(),
        '}' => "braceright".to_string(),
        '~' => "asciitilde".to_string(),
        c if c.is_ascii_alphanumeric() => c.to_string(),
        c => format!("U{:04X}", c as u32),
    }
}

fn is_valid_xkb_keysym(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn normalize_named_key(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        bail!("empty key name");
    }
    let lower = trimmed.to_ascii_lowercase();
    let mapped = match lower.as_str() {
        "return" | "enter" => "Return",
        "tab" => "Tab",
        "esc" | "escape" => "Escape",
        "backspace" | "bs" => "BackSpace",
        "delete" | "del" => "Delete",
        "space" => "space",
        "up" | "arrowup" => "Up",
        "down" | "arrowdown" => "Down",
        "left" | "arrowleft" => "Left",
        "right" | "arrowright" => "Right",
        "home" => "Home",
        "end" => "End",
        "pageup" | "page_up" | "prior" => "Prior",
        "pagedown" | "page_down" | "next" => "Next",
        "insert" | "ins" => "Insert",
        "shift" | "shift_l" => "Shift_L",
        "ctrl" | "control" | "control_l" => "Control_L",
        "alt" | "alt_l" => "Alt_L",
        "super" | "meta" | "logo" | "super_l" => "Super_L",
        "f1" => "F1",
        "f2" => "F2",
        "f3" => "F3",
        "f4" => "F4",
        "f5" => "F5",
        "f6" => "F6",
        "f7" => "F7",
        "f8" => "F8",
        "f9" => "F9",
        "f10" => "F10",
        "f11" => "F11",
        "f12" => "F12",
        _ => {
            let mut chars = trimmed.chars();
            if let (Some(ch), None) = (chars.next(), chars.next()) {
                return Ok(char_to_xkb_keysym(ch));
            }
            if !is_valid_xkb_keysym(trimmed) {
                bail!("invalid XKB key name: {trimmed}");
            }
            trimmed
        }
    };
    Ok(mapped.to_string())
}

pub fn parse_key_combo(combo: &str) -> Result<(u32, String)> {
    let parts: Vec<&str> = combo
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        bail!("empty key combo");
    }
    if parts.len() == 1 {
        return Ok((0, normalize_named_key(parts[0])?));
    }
    let mut mods = 0u32;
    for &part in &parts[..parts.len() - 1] {
        match part.to_ascii_lowercase().as_str() {
            "shift" | "shift_l" | "shift_r" => mods |= MOD_SHIFT,
            "ctrl" | "control" | "control_l" | "control_r" => mods |= MOD_CTRL,
            "alt" | "mod1" | "alt_l" | "alt_r" => mods |= MOD_ALT,
            "super" | "meta" | "logo" | "mod4" | "win" | "cmd" => mods |= MOD_SUPER,
            other => bail!("unknown key modifier: {other}"),
        }
    }
    let key = normalize_named_key(parts[parts.len() - 1])?;
    Ok((mods, key))
}

pub fn build_xkb_keymap(keysyms: &[String]) -> Result<(String, HashMap<String, u32>)> {
    let mut keycodes = String::new();
    let mut symbols = String::new();
    let mut map = HashMap::new();

    // Reserve keycodes 9..=12 for standard modifiers.
    let fixed = [
        (9u32, "Shift_L", Some("Shift")),
        (10u32, "Control_L", Some("Control")),
        (11u32, "Alt_L", Some("Mod1")),
        (12u32, "Super_L", Some("Mod4")),
    ];
    for (kc, sym, mod_name) in fixed {
        keycodes.push_str(&format!("        <K{kc}> = {kc};\n"));
        symbols.push_str(&format!("        key <K{kc}> {{ [ {sym} ] }};\n"));
        if let Some(m) = mod_name {
            symbols.push_str(&format!("        modifier_map {m} {{ <K{kc}> }};\n"));
        }
        map.insert(sym.to_string(), kc);
    }

    let mut next_kc = 13u32;
    for sym in keysyms {
        if !is_valid_xkb_keysym(sym) {
            bail!("invalid XKB keysym: {sym}");
        }
        if map.contains_key(sym) {
            continue;
        }
        if next_kc > 250 {
            bail!(
                "Wayland virtual keyboard keymap supports at most 238 unique keysyms per call; split text into smaller chunks"
            );
        }
        keycodes.push_str(&format!("        <K{next_kc}> = {next_kc};\n"));
        symbols.push_str(&format!("        key <K{next_kc}> {{ [ {sym} ] }};\n"));
        map.insert(sym.clone(), next_kc);
        next_kc += 1;
    }

    let keymap = format!(
        r#"xkb_keymap {{
    xkb_keycodes "(unnamed)" {{
        minimum = 8;
        maximum = 255;
{keycodes}    }};
    xkb_types "(unnamed)" {{
        virtual_modifiers Shift, Control, Mod1, Mod4;
        type "ONE_LEVEL" {{
            modifiers = none;
            map[none] = Level1;
            level_name[Level1] = "Any";
        }};
    }};
    xkb_compatibility "(unnamed)" {{
        interpret Any+AnyOf(all) {{
            action = SetMods(modifiers=modMapMods,clearLocks);
        }};
    }};
    xkb_symbols "(unnamed)" {{
{symbols}    }};
}};
"#
    );
    Ok((keymap, map))
}

fn create_keymap_file(keymap_bytes: &[u8]) -> Result<std::fs::File> {
    use std::ffi::CStr;
    use std::os::fd::FromRawFd;
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = {
        let name = CStr::from_bytes_with_nul(b"devshell-vkbd\0").expect("valid CStr");
        // SAFETY: valid NUL-terminated static name and standard MFD_CLOEXEC flag.
        let fd = unsafe { libc::memfd_create(name.as_ptr(), libc::MFD_CLOEXEC) };
        if fd >= 0 {
            // SAFETY: fd is a freshly created owned file descriptor.
            unsafe { std::fs::File::from_raw_fd(fd) }
        } else {
            let tmp_path = std::env::temp_dir().join(format!(
                "devshell-vkbd-{}-{}.xkb",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            let f = std::fs::OpenOptions::new()
                .create_new(true)
                .read(true)
                .write(true)
                .mode(0o600)
                .open(&tmp_path)
                .context("create temporary keymap file")?;
            let _ = std::fs::remove_file(&tmp_path);
            f
        }
    };
    file.write_all(keymap_bytes)?;
    file.seek(SeekFrom::Start(0))?;
    Ok(file)
}

fn send_sequence(events: &[(u32, String)]) -> Result<()> {
    let conn = Connection::connect_to_env().context("connect Wayland display")?;
    let mut queue = conn.new_event_queue();
    let qh = queue.handle();
    let _registry = conn.display().get_registry(&qh, ());
    let mut app = VkbdApp::default();
    queue
        .roundtrip(&mut app)
        .context("Wayland registry roundtrip")?;

    let seat = app
        .seat
        .as_ref()
        .ok_or_else(|| anyhow!("Wayland compositor has no wl_seat"))?;
    let manager = app.manager.as_ref().ok_or_else(|| {
        anyhow!("Wayland compositor does not advertise zwp_virtual_keyboard_manager_v1")
    })?;

    let unique_syms: Vec<String> = events.iter().map(|(_, sym)| sym.clone()).collect();
    let (keymap_str, sym_to_xkb) = build_xkb_keymap(&unique_syms)?;
    let mut keymap_bytes = keymap_str.into_bytes();
    keymap_bytes.push(0); // NUL terminator required by libxkbcommon.

    let file = create_keymap_file(&keymap_bytes)?;

    let vkbd = manager.create_virtual_keyboard(seat, &qh, ());
    vkbd.keymap(
        KeymapFormat::XkbV1.into(),
        file.as_fd(),
        keymap_bytes.len() as u32,
    );
    queue
        .roundtrip(&mut app)
        .context("upload virtual keyboard keymap")?;

    let mut ts_ms = 1u32;
    for (mods, sym) in events {
        let &xkb_kc = sym_to_xkb
            .get(sym)
            .ok_or_else(|| anyhow!("missing keycode in XKB keymap for keysym: {sym}"))?;
        let evdev_kc = xkb_kc.saturating_sub(8);
        if *mods != 0 {
            vkbd.modifiers(*mods, 0, 0, 0);
        }
        vkbd.key(ts_ms, evdev_kc, 1);
        queue.roundtrip(&mut app)?;
        std::thread::sleep(Duration::from_millis(8));
        ts_ms = ts_ms.wrapping_add(10);
        vkbd.key(ts_ms, evdev_kc, 0);
        if *mods != 0 {
            vkbd.modifiers(0, 0, 0, 0);
        }
        queue.roundtrip(&mut app)?;
        std::thread::sleep(Duration::from_millis(4));
        ts_ms = ts_ms.wrapping_add(10);
    }

    vkbd.destroy();
    let _ = queue.roundtrip(&mut app);
    Ok(())
}

pub fn type_text(text: &str) -> Result<()> {
    let events: Vec<(u32, String)> = text
        .chars()
        .map(|ch| (0u32, char_to_xkb_keysym(ch)))
        .collect();
    if events.is_empty() {
        return Ok(());
    }
    send_sequence(&events)
}

pub fn press_key(combo: &str) -> Result<()> {
    let parsed = parse_key_combo(combo)?;
    send_sequence(&[parsed])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_combos_and_builds_keymap() {
        let (mods, key) = parse_key_combo("Ctrl+Shift+c").unwrap();
        assert_eq!(mods, MOD_CTRL | MOD_SHIFT);
        assert_eq!(key, "c");

        let (mods2, key2) = parse_key_combo("Alt+Tab").unwrap();
        assert_eq!(mods2, MOD_ALT);
        assert_eq!(key2, "Tab");

        let (km, map) = build_xkb_keymap(&["c".to_string(), "U4E2D".to_string()]).unwrap();
        assert!(km.contains("key <K13> { [ c ] };"));
        assert!(km.contains("key <K14> { [ U4E2D ] };"));
        assert_eq!(map.get("c"), Some(&13));
        assert_eq!(map.get("U4E2D"), Some(&14));
    }

    #[test]
    fn rejects_invalid_xkb_key_names_and_overflow_beyond_238_unique_keysyms() {
        assert!(parse_key_combo("Return ] }; evil").is_err());
        assert!(parse_key_combo("Ctrl+foo\nbar").is_err());
        assert!(build_xkb_keymap(&["bad;sym".to_string()]).is_err());

        let max_ok: Vec<String> = (0..238).map(|i| format!("U{:04X}", 0x4E00 + i)).collect();
        assert!(build_xkb_keymap(&max_ok).is_ok());

        let overflow: Vec<String> = (0..239).map(|i| format!("U{:04X}", 0x4E00 + i)).collect();
        let err = build_xkb_keymap(&overflow).unwrap_err().to_string();
        assert!(err.contains("238"), "unexpected error: {err}");
    }

    #[test]
    fn creates_private_keymap_file_readable_from_start() {
        use std::io::Read;
        let payload = b"xkb_keymap { test };\0";
        let mut file = create_keymap_file(payload).unwrap();
        let mut read_back = Vec::new();
        file.read_to_end(&mut read_back).unwrap();
        assert_eq!(read_back, payload);
    }
}
