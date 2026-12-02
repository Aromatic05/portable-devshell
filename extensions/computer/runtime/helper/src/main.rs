#[cfg(target_os = "linux")]
mod wayland_vkbd;
mod wire;
#[cfg(target_os = "linux")]
mod x11_fallback;

use std::io::Cursor;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::io::{stdin, stdout, Stdout};
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::wire::{
    encode_frame, encode_message, read_record, write_packet, FRAME_ENCODING_JPEG, WIRE_KIND_MESSAGE,
};

#[derive(Debug, Deserialize)]
struct WireRequest {
    id: u64,
    op: String,
    #[serde(default)]
    args: Value,
}

struct HelperState {
    #[cfg(target_os = "linux")]
    backend: computer_use_linux::bridge::LinuxBackend,
    #[cfg(target_os = "linux")]
    viewer_input: Mutex<computer_use_linux::bridge::ViewerInput>,
    artifact_dir: PathBuf,
    shot_seq: AtomicU64,
    casting: Arc<AtomicBool>,
    cast_task: Mutex<Option<JoinHandle<()>>>,
}

impl HelperState {
    fn new() -> Result<Self> {
        let artifact_dir = std::env::temp_dir().join(format!(
            "devshell-computer-artifacts-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&artifact_dir)?;
        Ok(Self {
            #[cfg(target_os = "linux")]
            backend: computer_use_linux::bridge::LinuxBackend::default(),
            #[cfg(target_os = "linux")]
            viewer_input: Mutex::new(computer_use_linux::bridge::ViewerInput::default()),
            artifact_dir,
            shot_seq: AtomicU64::new(1),
            casting: Arc::new(AtomicBool::new(false)),
            cast_task: Mutex::new(None),
        })
    }

    #[cfg(target_os = "linux")]
    async fn release_viewer_input(&self) -> Result<(), String> {
        self.backend.viewer_input(
            &mut *self.viewer_input.lock().await,
            &json!({"type": "releaseAll"}),
        ).await?;
        Ok(())
    }

    async fn stop_cast(&self) {
        self.casting.store(false, Ordering::SeqCst);
        if let Some(handle) = self.cast_task.lock().await.take() {
            handle.abort();
            let _ = handle.await;
        }
    }
}

fn parse_ref_index(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let digits = trimmed.strip_prefix('e').unwrap_or(trimmed);
    digits.parse::<u64>().ok()
}

fn extract_window_id(obj: &Map<String, Value>) -> Option<String> {
    match obj.get("windowId") {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

fn coord_i32(value: Option<&Value>) -> Option<i32> {
    value
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .map(|v| v.round() as i32)
}

fn as_obj(value: &Value) -> &Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    value
        .as_object()
        .unwrap_or_else(|| EMPTY.get_or_init(Map::new))
}

fn parse_jpeg_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    while i + 4 <= data.len() {
        while i < data.len() && data[i] != 0xFF {
            i += 1;
        }
        while i < data.len() && data[i] == 0xFF {
            i += 1;
        }
        if i >= data.len() {
            break;
        }
        let marker = data[i];
        i += 1;
        // Standalone markers without length
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            continue;
        }
        if i + 2 > data.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([data[i], data[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > data.len() {
            break;
        }
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && seg_len >= 7 {
            let height = u16::from_be_bytes([data[i + 3], data[i + 4]]) as u32;
            let width = u16::from_be_bytes([data[i + 5], data[i + 6]]) as u32;
            if width > 0 && height > 0 {
                return Some((width, height));
            }
        }
        i += seg_len;
    }
    None
}

#[cfg(target_os = "linux")]
async fn read_displays_linux() -> Value {
    // Native X11 sessions query root display dimensions directly via x11rb.
    if x11_fallback::is_native_x11() {
        if let Ok(Ok(displays)) = tokio::task::spawn_blocking(x11_fallback::read_displays).await {
            return displays;
        }
    }

    // Prefer native niri JSON output when running inside a niri Wayland session.
    if !x11_fallback::is_native_x11() && std::env::var_os("NIRI_SOCKET").is_some() {
        let mut cmd = Command::new("niri");
        cmd.args(["msg", "-j", "outputs"]).kill_on_drop(true);
        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await {
            if out.status.success() {
                if let Ok(parsed) = serde_json::from_slice::<Value>(&out.stdout) {
                    if let Some(map) = parsed.as_object() {
                        let mut displays = Vec::new();
                        for (idx, (name, info)) in map.iter().enumerate() {
                            let logical = info.get("logical");
                            let width = logical
                                .and_then(|l| l.get("width"))
                                .and_then(Value::as_u64)
                                .unwrap_or(0);
                            let height = logical
                                .and_then(|l| l.get("height"))
                                .and_then(Value::as_u64)
                                .unwrap_or(0);
                            let scale = logical
                                .and_then(|l| l.get("scale"))
                                .and_then(Value::as_f64)
                                .unwrap_or(1.0);
                            displays.push(json!({
                                "id": name,
                                "name": name,
                                "width": width,
                                "height": height,
                                "scale": scale,
                                "primary": idx == 0,
                            }));
                        }
                        return Value::Array(displays);
                    }
                }
            }
        }
    }

    // Fallback: inspect raw screenshot capture dimensions as a single logical display.
    if let Ok(raw) = computer_use_linux::screenshot::capture_screenshot_raw().await {
        return json!([{
            "id": "default",
            "name": raw.source,
            "width": raw.width,
            "height": raw.height,
            "scale": 1.0,
            "primary": true,
        }]);
    }

    json!([])
}

#[cfg(target_os = "linux")]
async fn primary_display_scale_linux() -> f64 {
    let displays = read_displays_linux().await;
    displays
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .find(|d| d.get("primary").and_then(Value::as_bool) == Some(true))
                .or_else(|| arr.first())
        })
        .and_then(|d| d.get("scale"))
        .and_then(Value::as_f64)
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0)
}

#[cfg(target_os = "linux")]
async fn handle_clipboard_linux(args: &Map<String, Value>) -> Result<Value, String> {
    let op = args
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| "clipboard requires op: 'get' | 'set'".to_string())?;
    let is_wayland = !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some();
    match op {
        "get" => {
            let mut cmd = if is_wayland {
                let mut c = Command::new("wl-paste");
                c.arg("--no-newline");
                c
            } else {
                let mut c = Command::new("xclip");
                c.args(["-o", "-selection", "clipboard"]);
                c
            };
            cmd.kill_on_drop(true);
            let output = tokio::time::timeout(Duration::from_secs(5), cmd.output())
                .await
                .map_err(|_| "clipboard get timed out".to_string())?
                .map_err(|e| format!("clipboard get failed: {e}"))?;
            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
            }
            Ok(json!({ "text": String::from_utf8_lossy(&output.stdout).to_string() }))
        }
        "set" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "clipboard set requires text".to_string())?;
            let mut child = if is_wayland {
                Command::new("wl-copy")
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| format!("wl-copy failed: {e}"))?
            } else {
                Command::new("xclip")
                    .args(["-i", "-selection", "clipboard"])
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| format!("xclip failed: {e}"))?
            };
            if let Some(mut stdin) = child.stdin.take() {
                use tokio::io::AsyncWriteExt;
                tokio::time::timeout(Duration::from_secs(5), stdin.write_all(text.as_bytes()))
                    .await
                    .map_err(|_| "clipboard write timed out".to_string())?
                    .map_err(|e| format!("clipboard write failed: {e}"))?;
            }
            let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
                .await
                .map_err(|_| "clipboard set timed out".to_string())?
                .map_err(|e| format!("clipboard wait failed: {e}"))?;
            if !status.success() {
                return Err("clipboard set exited non-zero".to_string());
            }
            Ok(json!({ "ok": true }))
        }
        other => Err(format!("unknown clipboard op: {other}")),
    }
}

fn encode_jpeg_frame(raw_bytes: &[u8], mime_type: &str) -> Option<(u32, u32, Vec<u8>)> {
    if mime_type == "image/jpeg" {
        if let Some((w, h)) = parse_jpeg_dimensions(raw_bytes) {
            return Some((w, h, raw_bytes.to_vec()));
        }
    }
    let img = image::load_from_memory(raw_bytes).ok()?;
    let width = img.width();
    let height = img.height();
    let rgb = img.to_rgb8();
    let mut out = Cursor::new(Vec::new());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 70);
    encoder.encode_image(&rgb).ok()?;
    Some((width, height, out.into_inner()))
}

#[cfg(target_os = "linux")]
async fn capture_cast_jpeg_linux() -> Option<(u32, u32, Vec<u8>)> {
    // Fast path on wlroots/niri Wayland: grim encodes JPEG directly in C (libjpeg-turbo),
    // skipping PNG encoding and Rust decode/re-encode completely.
    if !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some() {
        let mut cmd = Command::new("grim");
        cmd.args(["-t", "jpeg", "-q", "70", "-"]).kill_on_drop(true);
        if let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await
        {
            if output.status.success() {
                if let Some((w, h)) = parse_jpeg_dimensions(&output.stdout) {
                    return Some((w, h, output.stdout));
                }
            }
        }
    }
    let raw = computer_use_linux::screenshot::capture_screenshot_raw()
        .await
        .ok()?;
    encode_jpeg_frame(&raw.bytes, &raw.mime_type)
}

#[cfg(target_os = "linux")]
async fn type_text_with_fallback(state: &Arc<HelperState>, params: Map<String, Value>, text: &str) -> Result<Value, String> {
    match state.backend.dispatch("type_text", Value::Object(params)).await {
        Ok(res) => Ok(res),
        Err(primary_err) => {
            if !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some() {
                let owned = text.to_string();
                let vkbd_res = tokio::task::spawn_blocking(move || wayland_vkbd::type_text(&owned))
                    .await
                    .map_err(|e| format!("wayland virtual keyboard task failed: {e}"))?;
                if vkbd_res.is_ok() {
                    return Ok(json!({
                        "ok": true,
                        "backend": "wayland_virtual_keyboard",
                    }));
                }
            }
            Err(primary_err)
        }
    }
}

#[cfg(target_os = "linux")]
async fn press_key_with_fallback(state: &Arc<HelperState>, params: Map<String, Value>, combo: &str) -> Result<Value, String> {
    match state.backend.dispatch("press_key", Value::Object(params)).await {
        Ok(res) => Ok(res),
        Err(primary_err) => {
            if !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some() {
                let owned = combo.to_string();
                let vkbd_res = tokio::task::spawn_blocking(move || wayland_vkbd::press_key(&owned))
                    .await
                    .map_err(|e| format!("wayland virtual keyboard task failed: {e}"))?;
                if vkbd_res.is_ok() {
                    return Ok(json!({
                        "ok": true,
                        "backend": "wayland_virtual_keyboard",
                        "key": combo,
                    }));
                }
            }
            Err(primary_err)
        }
    }
}

#[cfg(target_os = "linux")]
async fn dispatch_op(
    state: &Arc<HelperState>,
    writer: &Arc<Mutex<Stdout>>,
    op: &str,
    args: Value,
) -> Result<Value, String> {
    let obj = as_obj(&args);
    // In shared mode do not inject a model action in the middle of a human
    // drag or held keyboard chord.
    if matches!(op, "act" | "click" | "drag" | "focus" | "key" | "scroll" | "type" | "clipboard")
        && (op != "clipboard" || obj.get("op").and_then(Value::as_str) == Some("set"))
        && state.viewer_input.lock().await.has_held_input()
    {
        return Err("Release the viewer's held input before performing a desktop write.".into());
    }
    match op {
        "probe" => Ok(json!({
            "backend": "linux",
            "helperVersion": env!("CARGO_PKG_VERSION"),
            "vendor": "computer-use-linux@0.7.66",
            "rawViewerInput": true,
        })),
        "close" => {
            state.stop_cast().await;
            state.release_viewer_input().await?;
            state.backend.shutdown();
            Ok(json!({ "ok": true }))
        }
        "doctor" => {
            let mut report = state.backend.dispatch("doctor", json!({})).await?;
            let vkbd_ok = tokio::task::spawn_blocking(wayland_vkbd::probe_available)
                .await
                .unwrap_or(false);
            if vkbd_ok {
                if let Some(input) = report.get_mut("input").and_then(Value::as_object_mut) {
                    input.insert(
                        "wayland_virtual_keyboard".to_string(),
                        json!({
                            "ok": true,
                            "detail": "zwp_virtual_keyboard_manager_v1 available (native helper client)",
                        }),
                    );
                }
                if let Some(caps) = report
                    .get_mut("capabilities")
                    .and_then(Value::as_object_mut)
                {
                    if let Some(list) = caps.get_mut("input").and_then(Value::as_array_mut) {
                        if !list
                            .iter()
                            .any(|v| v.as_str() == Some("wayland_virtual_keyboard"))
                        {
                            list.push(json!("wayland_virtual_keyboard"));
                        }
                    }
                }
                if let Some(readiness) = report.get_mut("readiness").and_then(Value::as_object_mut) {
                    readiness.insert("can_send_development_input".to_string(), json!(true));
                    if let Some(blockers) =
                        readiness.get_mut("blockers").and_then(Value::as_array_mut)
                    {
                        blockers.retain(|b| {
                            !b.as_str()
                                .is_some_and(|s| s.contains("Development keyboard input is unavailable"))
                        });
                    }
                }
            }
            if x11_fallback::is_native_x11() {
                if let Some(windowing) = report.get_mut("windowing").and_then(Value::as_object_mut) {
                    if windowing.get("can_list_windows").and_then(Value::as_bool) != Some(true) {
                        windowing.insert("can_list_windows".to_string(), json!(true));
                        windowing.insert("can_focus_windows".to_string(), json!(true));
                        windowing.insert(
                            "x11_x11rb_fallback".to_string(),
                            json!({
                                "ok": true,
                                "detail": "native x11rb query_tree / _NET_CLIENT_LIST fallback active",
                            }),
                        );
                    }
                }
            }
            Ok(report)
        }
        "setupAccessibility" => {
            state
                .backend
                .dispatch("setup_accessibility", json!({}))
                .await
        }
        "displays" => Ok(read_displays_linux().await),
        "windows" => {
            let raw_res = state.backend.dispatch("list_windows", json!({})).await;
            let res = match raw_res {
                Ok(val) => {
                    let has_error = val.get("error").is_some_and(|e| !e.is_null());
                    let is_empty = val
                        .get("windows")
                        .and_then(Value::as_array)
                        .is_some_and(Vec::is_empty);
                    if x11_fallback::is_native_x11() && (has_error || is_empty) {
                        tokio::task::spawn_blocking(x11_fallback::list_windows)
                            .await
                            .ok()
                            .and_then(Result::ok)
                            .unwrap_or(val)
                    } else {
                        val
                    }
                }
                Err(err) => {
                    if x11_fallback::is_native_x11() {
                        tokio::task::spawn_blocking(x11_fallback::list_windows)
                            .await
                            .map_err(|e| format!("x11rb window listing task failed: {e}"))?
                            .map_err(|e| format!("{err}; x11rb fallback failed: {e:#}"))?
                    } else {
                        return Err(err);
                    }
                }
            };

            let app_filter = obj.get("appId").and_then(Value::as_str).map(str::to_lowercase);
            let title_filter = obj.get("title").and_then(Value::as_str).map(str::to_lowercase);
            if app_filter.is_none() && title_filter.is_none() {
                return Ok(res);
            }
            let list = res
                .get("windows")
                .and_then(Value::as_array)
                .cloned()
                .or_else(|| res.as_array().cloned())
                .unwrap_or_default();
            let filtered: Vec<Value> = list
                .into_iter()
                .filter(|w| {
                    let app_ok = app_filter.as_ref().is_none_or(|needle| {
                        w.get("app_id")
                            .or_else(|| w.get("wm_class"))
                            .and_then(Value::as_str)
                            .is_some_and(|s| s.to_lowercase().contains(needle))
                    });
                    let title_ok = title_filter.as_ref().is_none_or(|needle| {
                        w.get("title")
                            .and_then(Value::as_str)
                            .is_some_and(|s| s.to_lowercase().contains(needle))
                    });
                    app_ok && title_ok
                })
                .collect();
            Ok(Value::Array(filtered))
        }
        "focus" => {
            let window_id =
                extract_window_id(obj).ok_or_else(|| "focus requires windowId".to_string())?;
            match state
                .backend
                .dispatch("activate_window", json!({ "window_id": window_id }))
                .await
            {
                Ok(res) => Ok(res),
                Err(err) => {
                    if x11_fallback::is_native_x11() {
                        let wid = window_id.clone();
                        tokio::task::spawn_blocking(move || x11_fallback::focus_window(&wid))
                            .await
                            .map_err(|e| format!("x11rb focus task failed: {e}"))?
                            .map_err(|e| format!("{err}; x11rb focus fallback failed: {e:#}"))
                    } else {
                        Err(err)
                    }
                }
            }
        }
        "observe" => {
            let mut params = Map::new();
            params.insert("include_screenshot".to_string(), json!(false));
            if let Some(wid) = extract_window_id(obj) {
                params.insert("window_id".to_string(), json!(wid));
            }
            if let Some(depth) = obj.get("maxDepth").and_then(Value::as_u64) {
                params.insert("max_depth".to_string(), json!(depth));
            }
            if let Some(nodes) = obj.get("maxNodes").and_then(Value::as_u64) {
                params.insert("max_nodes".to_string(), json!(nodes));
            }
            state
                .backend
                .dispatch("get_app_state", Value::Object(params))
                .await
        }
        "act" => {
            let raw_ref = obj
                .get("ref")
                .and_then(Value::as_str)
                .ok_or_else(|| "act requires ref".to_string())?;
            let action = obj
                .get("action")
                .and_then(Value::as_str)
                .ok_or_else(|| "act requires action".to_string())?;
            let mut params = Map::new();
            if let Some(idx) = parse_ref_index(raw_ref) {
                params.insert("element_index".to_string(), json!(idx));
            } else {
                params.insert("element_identifier".to_string(), json!(raw_ref));
            }
            if let Some(wid) = extract_window_id(obj) {
                params.insert("window_id".to_string(), json!(wid));
            }
            if action == "setValue" || action == "set_value" {
                let val = obj
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "act setValue requires value".to_string())?;
                params.insert("value".to_string(), json!(val));
                state
                    .backend
                    .dispatch("set_value", Value::Object(params))
                    .await
            } else {
                params.insert("action".to_string(), json!(action));
                state
                    .backend
                    .dispatch("perform_action", Value::Object(params))
                    .await
            }
        }
        "click" => {
            let mut params = Map::new();
            if let Some(raw_ref) = obj.get("ref").and_then(Value::as_str) {
                if let Some(idx) = parse_ref_index(raw_ref) {
                    params.insert("element_index".to_string(), json!(idx));
                } else {
                    params.insert("element_identifier".to_string(), json!(raw_ref));
                }
            } else {
                if let Some(x) = coord_i32(obj.get("x")) {
                    params.insert("x".to_string(), json!(x));
                }
                if let Some(y) = coord_i32(obj.get("y")) {
                    params.insert("y".to_string(), json!(y));
                }
            }
            if let Some(button) = obj.get("button").and_then(Value::as_str) {
                params.insert("button".to_string(), json!(button));
            }
            if let Some(count) = obj.get("count").and_then(Value::as_u64) {
                params.insert("click_count".to_string(), json!(count));
            }
            if let Some(wid) = extract_window_id(obj) {
                params.insert("window_id".to_string(), json!(wid));
            }
            state.backend.dispatch("click", Value::Object(params)).await
        }
        "drag" => {
            let from = obj
                .get("from")
                .and_then(Value::as_object)
                .ok_or_else(|| "drag requires from".to_string())?;
            let to = obj
                .get("to")
                .and_then(Value::as_object)
                .ok_or_else(|| "drag requires to".to_string())?;
            let mut params = Map::new();
            params.insert("start_x".to_string(), json!(coord_i32(from.get("x")).unwrap_or(0)));
            params.insert("start_y".to_string(), json!(coord_i32(from.get("y")).unwrap_or(0)));
            params.insert("end_x".to_string(), json!(coord_i32(to.get("x")).unwrap_or(0)));
            params.insert("end_y".to_string(), json!(coord_i32(to.get("y")).unwrap_or(0)));
            if let Some(button) = obj.get("button").and_then(Value::as_str) {
                params.insert("button".to_string(), json!(button));
            }
            state.backend.dispatch("drag", Value::Object(params)).await
        }
        "scroll" => {
            let dy = obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
            let dx = obj.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
            let direction = if dy.abs() >= dx.abs() {
                if dy >= 0.0 { "down" } else { "up" }
            } else if dx >= 0.0 {
                "right"
            } else {
                "left"
            };
            let amount = ((dy.abs().max(dx.abs()) / 120.0).ceil() as u64).max(1);
            let mut params = Map::new();
            params.insert("direction".to_string(), json!(direction));
            params.insert("amount".to_string(), json!(amount));
            if let Some(x) = coord_i32(obj.get("x")) {
                params.insert("x".to_string(), json!(x));
            }
            if let Some(y) = coord_i32(obj.get("y")) {
                params.insert("y".to_string(), json!(y));
            }
            if let Some(wid) = extract_window_id(obj) {
                params.insert("window_id".to_string(), json!(wid));
            }
            state.backend.dispatch("scroll", Value::Object(params)).await
        }
        "type" => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "type requires text".to_string())?;
            let mut params = Map::new();
            params.insert("text".to_string(), json!(text));
            if let Some(raw_ref) = obj.get("ref").and_then(Value::as_str) {
                if let Some(idx) = parse_ref_index(raw_ref) {
                    params.insert("element_index".to_string(), json!(idx));
                }
            }
            if let Some(wid) = extract_window_id(obj) {
                params.insert("window_id".to_string(), json!(wid));
            }
            let res = type_text_with_fallback(state, params, text).await?;
            if obj.get("submit").and_then(Value::as_bool) == Some(true) {
                let mut key_params = Map::new();
                key_params.insert("key".to_string(), json!("Return"));
                let _ = press_key_with_fallback(state, key_params, "Return").await;
            }
            Ok(res)
        }
        "key" => {
            let combo = obj
                .get("combo")
                .and_then(Value::as_str)
                .ok_or_else(|| "key requires combo".to_string())?;
            let mut params = Map::new();
            params.insert("key".to_string(), json!(combo));
            if let Some(wid) = extract_window_id(obj) {
                params.insert("window_id".to_string(), json!(wid));
            }
            press_key_with_fallback(state, params, combo).await
        }
        "waitFor" => {
            let timeout_ms = obj
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(5_000)
                .min(60_000);
            let needle_role = obj.get("role").and_then(Value::as_str).map(str::to_lowercase);
            let needle_name = obj.get("name").and_then(Value::as_str).map(str::to_lowercase);
            let needle_text = obj.get("text").and_then(Value::as_str).map(str::to_lowercase);
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            loop {
                let mut params = Map::new();
                params.insert("include_screenshot".to_string(), json!(false));
                if let Some(wid) = extract_window_id(obj) {
                    params.insert("window_id".to_string(), json!(wid));
                }
                if let Ok(state_val) = state
                    .backend
                    .dispatch("get_app_state", Value::Object(params))
                    .await
                {
                    let serialized = state_val.to_string().to_lowercase();
                    let role_ok = needle_role.as_ref().is_none_or(|r| serialized.contains(r));
                    let name_ok = needle_name.as_ref().is_none_or(|n| serialized.contains(n));
                    let text_ok = needle_text.as_ref().is_none_or(|t| serialized.contains(t));
                    if role_ok && name_ok && text_ok {
                        return Ok(json!({ "matched": true }));
                    }
                }
                if Instant::now() >= deadline {
                    return Ok(json!({ "matched": false }));
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
        "screenshot" => {
            let seq = state.shot_seq.fetch_add(1, Ordering::Relaxed);
            let scale = primary_display_scale_linux().await;
            let raw = computer_use_linux::screenshot::capture_screenshot_raw()
                .await
                .map_err(|e| format!("screenshot capture failed: {e:#}"))?;
            let ext = if raw.mime_type == "image/jpeg" {
                "jpg"
            } else {
                "png"
            };
            let file = format!("screenshot-{seq}.{ext}");
            let full_path = state.artifact_dir.join(&file);
            tokio::fs::write(&full_path, &raw.bytes)
                .await
                .map_err(|e| format!("failed to write screenshot artifact: {e}"))?;
            Ok(json!({
                "file": file,
                "artifactDir": state.artifact_dir.to_string_lossy(),
                "width": raw.width,
                "height": raw.height,
                "scale": scale,
                "source": raw.source,
                "mimeType": raw.mime_type,
            }))
        }
        "clipboard" => handle_clipboard_linux(obj).await,
        "input" => {
            let kind = obj
                .get("type")
                .and_then(Value::as_str)
                .ok_or_else(|| "input requires type".to_string())?;
            match kind {
                "move" | "down" | "up" | "keyDown" | "keyUp" | "releaseAll" => {
                    state.backend.viewer_input(&mut *state.viewer_input.lock().await, &args).await
                }
                "wheel" => {
                    let dy = obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
                    let direction = if dy >= 0.0 { "down" } else { "up" };
                    let x = coord_i32(obj.get("x")).unwrap_or(0);
                    let y = coord_i32(obj.get("y")).unwrap_or(0);
                    state
                        .backend
                        .dispatch(
                            "scroll",
                            json!({ "x": x, "y": y, "direction": direction, "amount": 1 }),
                        )
                        .await
                }
                "combo" => {
                    let combo = obj
                        .get("combo")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "combo input requires combo".to_string())?;
                    let mut params = Map::new();
                    params.insert("key".to_string(), json!(combo));
                    press_key_with_fallback(state, params, combo).await
                }
                other => Err(format!("unsupported viewer input type: {other}")),
            }
        }
        "cast" => {
            let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            if !enabled {
                state.stop_cast().await;
                state.release_viewer_input().await?;
                return Ok(json!({ "enabled": false }));
            }
            if state.casting.swap(true, Ordering::SeqCst) {
                return Ok(json!({ "enabled": true }));
            }
            let fps = obj
                .get("fps")
                .and_then(Value::as_u64)
                .unwrap_or(10)
                .clamp(1, 30);
            let frame_period = Duration::from_millis((1000 / fps).max(33));
            let scale = primary_display_scale_linux().await;
            let casting_flag = Arc::clone(&state.casting);
            let out_writer = Arc::clone(writer);
            let handle = tokio::spawn(async move {
                let mut interval = tokio::time::interval(frame_period);
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                while casting_flag.load(Ordering::SeqCst) {
                    interval.tick().await;
                    if let Some((w, h, jpeg)) = capture_cast_jpeg_linux().await {
                        if let Ok(packet) =
                            encode_frame(w, h, scale as f32, FRAME_ENCODING_JPEG, &jpeg)
                        {
                            let mut locked = out_writer.lock().await;
                            if write_packet(&mut *locked, &packet).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            *state.cast_task.lock().await = Some(handle);
            Ok(json!({ "enabled": true, "fps": fps, "scale": scale }))
        }
        other => Err(format!("unknown computer helper op: {other}")),
    }
}

#[cfg(not(target_os = "linux"))]
async fn dispatch_op(
    _state: &Arc<HelperState>,
    _writer: &Arc<Mutex<Stdout>>,
    op: &str,
    _args: Value,
) -> Result<Value, String> {
    if op == "probe" {
        return Ok(json!({ "backend": "unsupported", "helperVersion": env!("CARGO_PKG_VERSION") }));
    }
    Err("Only Linux backend is implemented in this milestone.".to_string())
}

#[tokio::main]
async fn main() -> Result<()> {
    #[cfg(target_os = "linux")]
    computer_use_linux::diagnostics::hydrate_session_bus_env();

    let state = Arc::new(HelperState::new()?);
    let mut reader = stdin();
    let writer = Arc::new(Mutex::new(stdout()));

    let result: Result<()> = async {
        while let Some(record) = read_record(&mut reader).await? {
            if record.kind != WIRE_KIND_MESSAGE {
                continue;
            }
            let req: WireRequest = match serde_json::from_slice(&record.data) {
                Ok(r) => r,
                Err(err) => {
                    let pkt = encode_message(&json!({ "error": format!("invalid request: {err}") }))?;
                    let mut locked = writer.lock().await;
                    write_packet(&mut *locked, &pkt).await?;
                    continue;
                }
            };
            let is_close = req.op == "close";
            let response = match dispatch_op(&state, &writer, &req.op, req.args).await {
                Ok(result) => json!({ "id": req.id, "result": result }),
                Err(error) => json!({ "id": req.id, "error": error }),
            };
            let pkt = encode_message(&response)?;
            {
                let mut locked = writer.lock().await;
                write_packet(&mut *locked, &pkt).await?;
            }
            if is_close {
                break;
            }
        }
        Ok(())
    }.await;

    state.stop_cast().await;
    #[cfg(target_os = "linux")]
    {
        if let Err(error) = state.release_viewer_input().await {
            eprintln!("Failed to release viewer input on exit: {error}");
        }
        state.backend.shutdown();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_element_refs() {
        assert_eq!(parse_ref_index("e12"), Some(12));
        assert_eq!(parse_ref_index("42"), Some(42));
        assert_eq!(parse_ref_index("btn_ok"), None);
    }

    #[test]
    fn extracts_string_and_numeric_window_ids() {
        let s = json!({ "windowId": "0x2a" });
        let n = json!({ "windowId": 830 });
        assert_eq!(extract_window_id(as_obj(&s)).as_deref(), Some("0x2a"));
        assert_eq!(extract_window_id(as_obj(&n)).as_deref(), Some("830"));
    }

    #[test]
    fn parses_jpeg_sof_dimensions() {
        // Minimal valid JPEG SOI + SOF0 segment (width=1280, height=720)
        let bytes = [
            0xFF, 0xD8, // SOI
            0xFF, 0xC0, 0x00, 0x0B, // SOF0, len=11
            0x08, // precision
            0x02, 0xD0, // height = 720
            0x05, 0x00, // width = 1280
            0x03, 0x01, 0x11, 0x00, // components
            0xFF, 0xD9, // EOI
        ];
        assert_eq!(parse_jpeg_dimensions(&bytes), Some((1280, 720)));
    }
}
