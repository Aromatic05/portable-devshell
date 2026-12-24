#![cfg(target_os = "linux")]

use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConfigureWindowAux, ConnectionExt, InputFocus, MapState, StackMode, Window,
};
use x11rb::rust_connection::RustConnection;

pub fn is_native_x11() -> bool {
    let display = std::env::var("DISPLAY")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    if display.is_none() {
        return false;
    }
    match std::env::var("XDG_SESSION_TYPE")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("x11") => true,
        Some("wayland") => false,
        _ => std::env::var("WAYLAND_DISPLAY")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .is_none(),
    }
}

fn intern_atom(conn: &RustConnection, name: &[u8]) -> Option<Atom> {
    conn.intern_atom(false, name)
        .ok()?
        .reply()
        .ok()
        .map(|r| r.atom)
        .filter(|&a| a != x11rb::NONE)
}

fn read_string_prop(
    conn: &RustConnection,
    win: Window,
    prop: Atom,
    prop_type: Atom,
) -> Option<String> {
    let reply = conn
        .get_property(false, win, prop, prop_type, 0, 1024)
        .ok()?
        .reply()
        .ok()?;
    if reply.value.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&reply.value)
        .trim_end_matches('\0')
        .to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn read_wm_class(conn: &RustConnection, win: Window) -> (Option<String>, Option<String>) {
    let Ok(cookie) = conn.get_property(false, win, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 256)
    else {
        return (None, None);
    };
    let Ok(reply) = cookie.reply() else {
        return (None, None);
    };
    if reply.value.is_empty() {
        return (None, None);
    }
    let parts: Vec<String> = reply
        .value
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).to_string())
        .collect();
    match parts.as_slice() {
        [instance, class, ..] => (Some(instance.clone()), Some(class.clone())),
        [single] => (Some(single.clone()), Some(single.clone())),
        [] => (None, None),
    }
}

fn read_u32_prop(conn: &RustConnection, win: Window, prop: Atom) -> Option<u32> {
    let reply = conn
        .get_property(false, win, prop, AtomEnum::CARDINAL, 0, 1)
        .ok()?
        .reply()
        .ok()?;
    let value = reply.value32()?.next();
    value
}

fn read_window_list_prop(conn: &RustConnection, root: Window, prop: Atom) -> Vec<Window> {
    let Ok(cookie) = conn.get_property(false, root, prop, AtomEnum::WINDOW, 0, 1024) else {
        return Vec::new();
    };
    let Ok(reply) = cookie.reply() else {
        return Vec::new();
    };
    reply
        .value32()
        .map(|iter| iter.collect())
        .unwrap_or_default()
}

pub fn read_displays() -> Result<Value> {
    let (conn, screen_num) = RustConnection::connect(None).context("connect X11 display")?;
    let screen = &conn.setup().roots[screen_num];
    Ok(json!([{
        "id": std::env::var("DISPLAY").unwrap_or_else(|_| ":0".to_string()),
        "name": "x11-root",
        "width": screen.width_in_pixels,
        "height": screen.height_in_pixels,
        "scale": 1.0,
        "primary": true,
    }]))
}

pub fn list_windows() -> Result<Value> {
    let (conn, screen_num) = RustConnection::connect(None).context("connect X11 display")?;
    let root = conn.setup().roots[screen_num].root;

    let net_client_list = intern_atom(&conn, b"_NET_CLIENT_LIST");
    let net_active_window = intern_atom(&conn, b"_NET_ACTIVE_WINDOW");
    let net_wm_name = intern_atom(&conn, b"_NET_WM_NAME");
    let utf8_string = intern_atom(&conn, b"UTF8_STRING");
    let net_wm_pid = intern_atom(&conn, b"_NET_WM_PID");

    let active_window: Option<Window> = net_active_window
        .and_then(|atom| {
            conn.get_property(false, root, atom, AtomEnum::WINDOW, 0, 1)
                .ok()?
                .reply()
                .ok()?
                .value32()?
                .next()
        })
        .filter(|&w| w != 0)
        .or_else(|| {
            conn.get_input_focus()
                .ok()?
                .reply()
                .ok()
                .map(|r| r.focus)
                .filter(|&w| w > 1 && w != root)
        });

    let mut candidate_ids = net_client_list
        .map(|atom| read_window_list_prop(&conn, root, atom))
        .unwrap_or_default();
    let from_ewmh = !candidate_ids.is_empty();
    if candidate_ids.is_empty() {
        if let Ok(tree) = conn.query_tree(root).and_then(|c| Ok(c.reply())) {
            if let Ok(reply) = tree {
                candidate_ids = reply.children;
            }
        }
    }

    let mut windows = Vec::new();
    for wid in candidate_ids {
        let Ok(attrs) = conn.get_window_attributes(wid).and_then(|c| Ok(c.reply())) else {
            continue;
        };
        let Ok(attrs) = attrs else { continue };
        if !from_ewmh && (attrs.map_state != MapState::VIEWABLE || attrs.override_redirect) {
            continue;
        }
        let Ok(geom) = conn.get_geometry(wid).and_then(|c| Ok(c.reply())) else {
            continue;
        };
        let Ok(geom) = geom else { continue };
        if geom.width <= 1 || geom.height <= 1 {
            continue;
        }
        let (abs_x, abs_y) = conn
            .translate_coordinates(wid, root, 0, 0)
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|r| (r.dst_x as i32, r.dst_y as i32))
            .unwrap_or((geom.x as i32, geom.y as i32));

        let title = net_wm_name
            .zip(utf8_string)
            .and_then(|(prop, ty)| read_string_prop(&conn, wid, prop, ty))
            .or_else(|| {
                read_string_prop(
                    &conn,
                    wid,
                    AtomEnum::WM_NAME.into(),
                    AtomEnum::STRING.into(),
                )
            })
            .unwrap_or_default();
        let (instance, wm_class) = read_wm_class(&conn, wid);
        if !from_ewmh && title.is_empty() && wm_class.is_none() {
            continue;
        }
        let pid = net_wm_pid.and_then(|atom| read_u32_prop(&conn, wid, atom));
        let app_id = wm_class.clone().or(instance);

        windows.push(json!({
            "window_id": format!("0x{wid:x}"),
            "title": title,
            "app_id": app_id,
            "wm_class": wm_class,
            "pid": pid,
            "focused": active_window == Some(wid),
            "hidden": attrs.map_state != MapState::VIEWABLE,
            "backend": "x11-x11rb",
            "bounds": {
                "x": abs_x,
                "y": abs_y,
                "width": geom.width,
                "height": geom.height,
            },
        }));
    }

    Ok(json!({
        "backend": "x11-x11rb",
        "error": null,
        "windows": windows,
    }))
}

pub fn parse_x11_window_id(raw: &str) -> Result<Window> {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u32::from_str_radix(hex, 16).map_err(|e| anyhow!("invalid hex window id {raw}: {e}"))
    } else {
        trimmed
            .parse::<u32>()
            .map_err(|e| anyhow!("invalid numeric window id {raw}: {e}"))
    }
}

pub fn focus_window(window_id: &str) -> Result<Value> {
    let wid = parse_x11_window_id(window_id)?;
    let (conn, _screen_num) = RustConnection::connect(None).context("connect X11 display")?;
    conn.configure_window(wid, &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE))
        .context("raise X11 window")?;
    conn.set_input_focus(InputFocus::POINTER_ROOT, wid, x11rb::CURRENT_TIME)
        .context("focus X11 window")?;
    conn.flush().context("flush X11 focus")?;
    Ok(json!({
        "ok": true,
        "backend": "x11-x11rb",
        "window_id": format!("0x{wid:x}"),
    }))
}
