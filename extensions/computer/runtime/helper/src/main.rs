mod backend;
#[cfg(target_os = "linux")]
mod wayland_vkbd;
mod webrtc;
mod wire;
#[cfg(target_os = "linux")]
mod x11_fallback;

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_RETAINED_SCREENSHOTS: usize = 16;

use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::io::{stdin, stdout, Stdout};
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;

use crate::backend::{as_obj, extract_window_id, ActiveBackend, DesktopBackend};
use crate::webrtc::WebRtcHub;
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
    backend: Arc<ActiveBackend>,
    artifact_dir: PathBuf,
    shot_seq: AtomicU64,
    recent_screenshots: Mutex<VecDeque<PathBuf>>,
    closing: AtomicBool,
    casting: Arc<AtomicBool>,
    cast_relay: Arc<AtomicBool>,
    cast_task: Mutex<Option<JoinHandle<()>>>,
    cast_credits: Arc<AtomicUsize>,
    cast_credit_notify: Arc<Notify>,
    cast_ack_seen: Arc<AtomicBool>,
    webrtc: Arc<WebRtcHub>,
}

fn create_restricted_artifact_dir(dir: &PathBuf) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir)?;
    }
    Ok(())
}

impl Drop for HelperState {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.artifact_dir);
    }
}

impl HelperState {
    fn new() -> Result<Self> {
        let artifact_dir = std::env::temp_dir().join(format!(
            "devshell-computer-artifacts-{}",
            std::process::id()
        ));
        create_restricted_artifact_dir(&artifact_dir)?;
        let backend = Arc::new(ActiveBackend::new());
        backend.hydrate_env();
        Ok(Self {
            backend,
            artifact_dir,
            shot_seq: AtomicU64::new(1),
            recent_screenshots: Mutex::new(VecDeque::new()),
            closing: AtomicBool::new(false),
            casting: Arc::new(AtomicBool::new(false)),
            cast_relay: Arc::new(AtomicBool::new(false)),
            cast_task: Mutex::new(None),
            cast_credits: Arc::new(AtomicUsize::new(0)),
            cast_credit_notify: Arc::new(Notify::new()),
            cast_ack_seen: Arc::new(AtomicBool::new(false)),
            webrtc: Arc::new(WebRtcHub::new()),
        })
    }

    async fn record_and_prune_screenshot(&self, path: PathBuf) {
        let mut evicted = Vec::new();
        {
            let mut ring = self.recent_screenshots.lock().await;
            ring.push_back(path);
            while ring.len() > MAX_RETAINED_SCREENSHOTS {
                if let Some(old) = ring.pop_front() {
                    evicted.push(old);
                }
            }
        }
        for old in evicted {
            let _ = tokio::fs::remove_file(old).await;
        }
    }

    fn cleanup_artifacts(&self) {
        let _ = std::fs::remove_dir_all(&self.artifact_dir);
    }

    async fn stop_cast(&self) {
        self.casting.store(false, Ordering::SeqCst);
        self.cast_relay.store(false, Ordering::SeqCst);
        self.cast_credit_notify.notify_waiters();
        if let Some(handle) = self.cast_task.lock().await.take() {
            handle.abort();
            let _ = handle.await;
        }
        self.backend.on_cast_stop().await;
    }

    fn grant_cast_credit(&self) {
        self.cast_ack_seen.store(true, Ordering::Relaxed);
        let _ = self
            .cast_credits
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |c| Some((c + 1).min(2)));
        self.cast_credit_notify.notify_one();
    }
}

fn field_contains_lc(value: Option<&Value>, needle: &str) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| s.to_lowercase().contains(needle))
}

fn node_matches_wait_for(
    node: &Map<String, Value>,
    role: Option<&str>,
    name: Option<&str>,
    text: Option<&str>,
) -> bool {
    let role_ok = role.is_none_or(|r| {
        field_contains_lc(node.get("role"), r) || field_contains_lc(node.get("rawRole"), r)
    });
    if !role_ok {
        return false;
    }
    let name_ok = name.is_none_or(|n| {
        field_contains_lc(node.get("name"), n)
            || field_contains_lc(node.get("title"), n)
            || field_contains_lc(node.get("label"), n)
    });
    if !name_ok {
        return false;
    }
    let text_ok = text.is_none_or(|t| {
        let text_field = match node.get("text") {
            Some(Value::String(s)) => s.to_lowercase().contains(t),
            Some(Value::Object(m)) => field_contains_lc(m.get("content"), t),
            _ => false,
        };
        let value_field = match node.get("value") {
            Some(Value::String(s)) => s.to_lowercase().contains(t),
            Some(Value::Object(m)) => field_contains_lc(m.get("text"), t),
            _ => false,
        };
        text_field
            || value_field
            || field_contains_lc(node.get("name"), t)
            || field_contains_lc(node.get("description"), t)
            || field_contains_lc(node.get("placeholder"), t)
    });
    text_ok
}

fn slice_matches_wait_for(
    nodes: &[Value],
    role: Option<&str>,
    name: Option<&str>,
    text: Option<&str>,
) -> bool {
    for item in nodes {
        let Some(node) = item.as_object() else {
            continue;
        };
        if node_matches_wait_for(node, role, name, text) {
            return true;
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            if slice_matches_wait_for(children, role, name, text) {
                return true;
            }
        }
    }
    false
}

fn state_matches_wait_for(
    state_val: &Value,
    role: Option<&str>,
    name: Option<&str>,
    text: Option<&str>,
) -> bool {
    if role.is_none() && name.is_none() && text.is_none() {
        return true;
    }
    if let Some(arr) = state_val.as_array() {
        return slice_matches_wait_for(arr, role, name, text);
    }
    if let Some(obj) = state_val.as_object() {
        for key in ["elements", "accessibility_tree", "nodes"] {
            if let Some(arr) = obj.get(key).and_then(Value::as_array) {
                if slice_matches_wait_for(arr, role, name, text) {
                    return true;
                }
            }
        }
    }
    false
}

async fn dispatch_op(
    state: &Arc<HelperState>,
    writer: &Arc<Mutex<Stdout>>,
    op: &str,
    args: Value,
) -> Result<Value, String> {
    let obj = as_obj(&args);
    // In shared mode do not inject a model action in the middle of a human
    // drag or held keyboard chord.
    if matches!(
        op,
        "act" | "click" | "drag" | "focus" | "key" | "scroll" | "type" | "clipboard"
    ) && (op != "clipboard" || obj.get("op").and_then(Value::as_str) == Some("set"))
        && state.backend.has_held_viewer_input().await
    {
        return Err("Release the viewer's held input before performing a desktop write.".into());
    }

    match op {
        "probe" => Ok(state.backend.probe()),
        "close" => {
            state.closing.store(true, Ordering::SeqCst);
            state.webrtc.close_all().await;
            state.stop_cast().await;
            state.backend.release_viewer_input().await?;
            state.backend.shutdown();
            state.cleanup_artifacts();
            Ok(json!({ "ok": true }))
        }
        "doctor" => state.backend.doctor().await,
        "setupAccessibility" => state.backend.setup_accessibility().await,
        "displays" => Ok(state.backend.displays().await),
        "windows" => state.backend.windows(obj).await,
        "focus" => {
            let window_id =
                extract_window_id(obj).ok_or_else(|| "focus requires windowId".to_string())?;
            state.backend.focus(&window_id).await
        }
        "observe" => state.backend.observe(obj).await,
        "act" => state.backend.act(obj).await,
        "click" => state.backend.click(obj).await,
        "drag" => state.backend.drag(obj).await,
        "scroll" => state.backend.scroll(obj).await,
        "type" => state.backend.type_text(obj).await,
        "key" => state.backend.press_key(obj).await,
        "waitFor" => {
            let timeout_ms = obj
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(5_000)
                .min(60_000);
            let needle_role = obj
                .get("role")
                .and_then(Value::as_str)
                .map(str::to_lowercase);
            let needle_name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_lowercase);
            let needle_text = obj
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_lowercase);
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            loop {
                if state.closing.load(Ordering::SeqCst) {
                    return Err("computer helper is closing".to_string());
                }
                let mut params = Map::new();
                if let Some(wid) = extract_window_id(obj) {
                    params.insert("windowId".to_string(), json!(wid));
                }
                if let Ok(state_val) = state.backend.observe(&params).await {
                    if state_matches_wait_for(
                        &state_val,
                        needle_role.as_deref(),
                        needle_name.as_deref(),
                        needle_text.as_deref(),
                    ) {
                        return Ok(json!({ "matched": true }));
                    }
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Ok(json!({ "matched": false }));
                }
                tokio::time::sleep(Duration::from_millis(250).min(remaining)).await;
            }
        }
        "screenshot" => {
            let seq = state.shot_seq.fetch_add(1, Ordering::Relaxed);
            let scale = state.backend.primary_display_scale().await;
            let raw = state.backend.capture_screenshot(obj).await?;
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
            state.record_and_prune_screenshot(full_path).await;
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
        "clipboard" => state.backend.clipboard(obj).await,
        "input" => state.backend.viewer_input(&args).await,
        "webrtcOffer" => {
            if state.closing.load(Ordering::SeqCst) {
                return Err("computer helper is closing".to_string());
            }
            let viewer_id = obj
                .get("viewerId")
                .and_then(Value::as_str)
                .ok_or_else(|| "webrtcOffer requires viewerId".to_string())?
                .to_string();
            let sdp = obj
                .get("sdp")
                .and_then(Value::as_str)
                .ok_or_else(|| "webrtcOffer requires sdp".to_string())?;
            let advertise_ips: Vec<String> = obj
                .get("advertiseIps")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let stun_servers: Vec<String> = obj
                .get("stunServers")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let notify = Arc::clone(&state.cast_credit_notify);
            let closed_writer = Arc::clone(writer);
            let (answer_sdp, session_id) = state
                .webrtc
                .accept_offer(
                    viewer_id.clone(),
                    sdp,
                    &advertise_ips,
                    &stun_servers,
                    Arc::new(move || notify.notify_one()),
                    Arc::new(move |closed_vid, closed_sid| {
                        let w = Arc::clone(&closed_writer);
                        tokio::spawn(async move {
                            if let Ok(packet) = encode_message(&json!({
                                "event": "webrtc_viewer_closed",
                                "viewerId": closed_vid,
                                "sessionId": closed_sid,
                            })) {
                                let mut locked = w.lock().await;
                                let _ = write_packet(&mut *locked, &packet).await;
                            }
                        });
                    }),
                )
                .await?;
            if state.closing.load(Ordering::SeqCst) {
                state.webrtc.close_viewer(&viewer_id).await;
                return Err("computer helper is closing".to_string());
            }
            let fps = obj
                .get("fps")
                .and_then(Value::as_u64)
                .unwrap_or(10)
                .clamp(1, 30);
            ensure_cast_loop(state, writer, fps).await;
            if state.closing.load(Ordering::SeqCst) {
                state.webrtc.close_viewer(&viewer_id).await;
                state.stop_cast().await;
                return Err("computer helper is closing".to_string());
            }
            Ok(json!({ "viewerId": viewer_id, "sessionId": session_id, "sdp": answer_sdp }))
        }
        "webrtcClose" => {
            let viewer_id = obj
                .get("viewerId")
                .and_then(Value::as_str)
                .ok_or_else(|| "webrtcClose requires viewerId".to_string())?;
            state.webrtc.close_viewer(viewer_id).await;
            if !state.cast_relay.load(Ordering::SeqCst) && !state.webrtc.has_viewers().await {
                state.stop_cast().await;
            }
            Ok(json!({ "closed": true }))
        }
        "cast" => {
            let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            if !enabled {
                state.cast_relay.store(false, Ordering::SeqCst);
                if state.webrtc.has_viewers().await {
                    return Ok(json!({ "enabled": true, "relay": false }));
                }
                state.stop_cast().await;
                state.backend.release_viewer_input().await?;
                return Ok(json!({ "enabled": false }));
            }
            state.cast_relay.store(true, Ordering::SeqCst);
            if state.casting.swap(true, Ordering::SeqCst) {
                state.cast_credits.store(2, Ordering::SeqCst);
                state.cast_ack_seen.store(false, Ordering::SeqCst);
                state.cast_credit_notify.notify_one();
                return Ok(json!({ "enabled": true, "relay": true, "acked": true }));
            }
            let fps = obj
                .get("fps")
                .and_then(Value::as_u64)
                .unwrap_or(10)
                .clamp(1, 30);
            let scale = state.backend.primary_display_scale().await;
            spawn_cast_loop(state, writer, fps).await;
            Ok(json!({ "enabled": true, "fps": fps, "scale": scale, "acked": true }))
        }
        other => Err(format!("unknown computer helper op: {other}")),
    }
}

async fn ensure_cast_loop(state: &Arc<HelperState>, writer: &Arc<Mutex<Stdout>>, fps: u64) {
    if state.closing.load(Ordering::SeqCst) {
        return;
    }
    if !state.casting.swap(true, Ordering::SeqCst) {
        if state.closing.load(Ordering::SeqCst) {
            state.casting.store(false, Ordering::SeqCst);
            return;
        }
        spawn_cast_loop(state, writer, fps).await;
    }
}

async fn spawn_cast_loop(state: &Arc<HelperState>, writer: &Arc<Mutex<Stdout>>, fps: u64) {
    let frame_period = Duration::from_millis((1000 / fps).max(33));
    state.cast_credits.store(2, Ordering::SeqCst);
    state.cast_ack_seen.store(false, Ordering::SeqCst);
    state.backend.on_cast_start(fps).await;
    let casting_flag = Arc::clone(&state.casting);
    let relay_flag = Arc::clone(&state.cast_relay);
    let webrtc_ref = Arc::clone(&state.webrtc);
    let backend_ref = Arc::clone(&state.backend);
    let out_writer = Arc::clone(writer);
    let credits = Arc::clone(&state.cast_credits);
    let credit_notify = Arc::clone(&state.cast_credit_notify);
    let ack_seen = Arc::clone(&state.cast_ack_seen);
    let handle = tokio::spawn(async move {
        let mut interval = tokio::time::interval(frame_period);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while casting_flag.load(Ordering::SeqCst) {
            interval.tick().await;
            if !relay_flag.load(Ordering::SeqCst) && !webrtc_ref.has_viewers().await {
                if !relay_flag.load(Ordering::SeqCst) && !webrtc_ref.has_viewers().await {
                    casting_flag.store(false, Ordering::SeqCst);
                    backend_ref.on_cast_stop().await;
                    break;
                }
            }
            while casting_flag.load(Ordering::SeqCst) && relay_flag.load(Ordering::SeqCst) {
                let cur = credits.load(Ordering::SeqCst);
                if cur > 0 {
                    if credits
                        .compare_exchange(cur, cur - 1, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                    {
                        break;
                    }
                    continue;
                }
                let wait_ms = if ack_seen.load(Ordering::Relaxed) {
                    1500
                } else {
                    400
                };
                let timed_out =
                    tokio::time::timeout(Duration::from_millis(wait_ms), credit_notify.notified())
                        .await
                        .is_err();
                if timed_out {
                    break;
                }
            }
            if !casting_flag.load(Ordering::SeqCst) {
                break;
            }
            if let Some((w, h, frame_scale, jpeg)) = backend_ref.capture_cast_frame().await {
                if let Ok(packet) = encode_frame(w, h, frame_scale, FRAME_ENCODING_JPEG, &jpeg) {
                    webrtc_ref.broadcast_frame(&packet).await;
                    if relay_flag.load(Ordering::SeqCst) {
                        let mut locked = out_writer.lock().await;
                        if write_packet(&mut *locked, &packet).await.is_err() {
                            break;
                        }
                    }
                }
            } else if relay_flag.load(Ordering::SeqCst) {
                let _ = credits
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |c| Some((c + 1).min(2)));
            }
        }
    });
    *state.cast_task.lock().await = Some(handle);
}

#[tokio::main]
async fn main() -> Result<()> {
    let state = Arc::new(HelperState::new()?);
    let mut reader = stdin();
    let writer = Arc::new(Mutex::new(stdout()));

    while let Some(record) = read_record(&mut reader).await? {
        if record.kind != WIRE_KIND_MESSAGE {
            continue;
        }
        let req: WireRequest = match serde_json::from_slice(&record.data) {
            Ok(req) => req,
            Err(err) => {
                let packet = encode_message(&json!({
                    "id": 0,
                    "ok": false,
                    "error": format!("invalid wire request: {err}"),
                }))?;
                let mut locked = writer.lock().await;
                write_packet(&mut *locked, &packet).await?;
                continue;
            }
        };
        if req.op == "castAck" {
            state.grant_cast_credit();
            continue;
        }
        if matches!(req.op.as_str(), "webrtcOffer" | "waitFor") {
            // Run long-lived WebRTC negotiation and waitFor polling off the
            // stdin loop so castAck, viewer input, cast, and close stay responsive.
            let state = Arc::clone(&state);
            let writer = Arc::clone(&writer);
            tokio::spawn(async move {
                let response = match dispatch_op(&state, &writer, &req.op, req.args).await {
                    Ok(result) => json!({ "id": req.id, "ok": true, "result": result }),
                    Err(error) => json!({ "id": req.id, "ok": false, "error": error }),
                };
                if let Ok(packet) = encode_message(&response) {
                    let mut locked = writer.lock().await;
                    let _ = write_packet(&mut *locked, &packet).await;
                }
            });
            continue;
        }
        let is_close = req.op == "close";
        let response = match dispatch_op(&state, &writer, &req.op, req.args).await {
            Ok(result) => json!({ "id": req.id, "ok": true, "result": result }),
            Err(error) => json!({ "id": req.id, "ok": false, "error": error }),
        };
        let packet = encode_message(&response)?;
        {
            let mut locked = writer.lock().await;
            write_packet(&mut *locked, &packet).await?;
        }
        if is_close {
            break;
        }
    }

    state.closing.store(true, Ordering::SeqCst);
    state.webrtc.close_all().await;
    state.stop_cast().await;
    if let Err(error) = state.backend.release_viewer_input().await {
        eprintln!("Failed to release viewer input on exit: {error}");
    }
    state.backend.shutdown();
    state.cleanup_artifacts();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::state_matches_wait_for;
    #[cfg(unix)]
    use super::{create_restricted_artifact_dir, MAX_RETAINED_SCREENSHOTS};
    use crate::backend::{
        crop_screenshot_region, extract_region, extract_window_id, parse_jpeg_dimensions,
        parse_ref_index, RawScreenshot,
    };
    use serde_json::{json, Map};
    use std::io::Cursor;

    #[test]
    fn parses_element_refs() {
        assert_eq!(parse_ref_index("e12"), Some(12));
        assert_eq!(parse_ref_index("7"), Some(7));
        assert_eq!(parse_ref_index("btn_save"), None);
    }

    #[test]
    fn extracts_string_and_numeric_window_ids() {
        let mut m = Map::new();
        m.insert("windowId".to_string(), json!(42));
        assert_eq!(extract_window_id(&m).as_deref(), Some("42"));
        m.insert("windowId".to_string(), json!("  win-1 "));
        assert_eq!(extract_window_id(&m).as_deref(), Some("win-1"));
    }

    #[test]
    fn parses_jpeg_sof_dimensions() {
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08];
        jpeg.extend_from_slice(&1080u16.to_be_bytes());
        jpeg.extend_from_slice(&1920u16.to_be_bytes());
        jpeg.extend_from_slice(&[0u8; 10]);
        jpeg.extend_from_slice(&[0xFF, 0xD9]);
        assert_eq!(parse_jpeg_dimensions(&jpeg), Some((1920, 1080)));
        assert_eq!(parse_jpeg_dimensions(&[0x89, 0x50, 0x4E, 0x47]), None);
    }

    #[test]
    fn crops_screenshot_to_validated_region() {
        let mut png = Cursor::new(Vec::new());
        let img = image::RgbaImage::from_pixel(100, 80, image::Rgba([10, 20, 30, 255]));
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let raw = RawScreenshot {
            bytes: png.into_inner(),
            width: 100,
            height: 80,
            mime_type: "image/png".to_string(),
            source: "test".to_string(),
        };

        let mut args = Map::new();
        args.insert(
            "region".to_string(),
            json!({ "x": 10, "y": 5, "width": 20, "height": 15 }),
        );
        let rect = extract_region(&args).unwrap().unwrap();
        let cropped = crop_screenshot_region(raw.clone(), rect, 2.0).unwrap();
        assert_eq!((cropped.width, cropped.height), (40, 30));

        let mut bad = Map::new();
        bad.insert(
            "region".to_string(),
            json!({ "x": 0, "y": 0, "width": 0, "height": 10 }),
        );
        assert!(extract_region(&bad).is_err());

        let mut oob = Map::new();
        oob.insert(
            "region".to_string(),
            json!({ "x": 500, "y": 500, "width": 20, "height": 20 }),
        );
        let oob_rect = extract_region(&oob).unwrap().unwrap();
        assert!(crop_screenshot_region(raw, oob_rect, 1.0).is_err());
    }

    #[test]
    fn matches_wait_for_structurally_on_same_node() {
        let mac_snap = json!({
            "backend": "macos-axuielement",
            "elements": [
                { "ref": "e1", "role": "button", "name": "Cancel", "value": null },
                { "ref": "e2", "role": "static_text", "name": "Save", "value": null },
                { "ref": "e3", "role": "text_field", "name": "Query", "value": "hello world" }
            ]
        });
        // Must NOT match across two different nodes (e1 has role=button, e2 has name=Save).
        assert!(!state_matches_wait_for(
            &mac_snap,
            Some("button"),
            Some("save"),
            None
        ));
        // Must NOT match JSON structural keys like "elements" or "macos-axuielement".
        assert!(!state_matches_wait_for(
            &mac_snap,
            None,
            Some("elements"),
            None
        ));
        assert!(!state_matches_wait_for(
            &mac_snap,
            None,
            None,
            Some("axuielement")
        ));
        // Matches when role, name, and text/value belong to the same node.
        assert!(state_matches_wait_for(
            &mac_snap,
            Some("text_field"),
            Some("query"),
            Some("hello")
        ));
        assert!(state_matches_wait_for(
            &mac_snap,
            Some("button"),
            Some("cancel"),
            None
        ));

        let linux_snap = json!({
            "accessibility_tree": [
                {
                    "index": 1,
                    "role": "push button",
                    "name": "Submit",
                    "text": { "character_count": 6, "content": "Submit form" }
                },
                {
                    "index": 2,
                    "role": "slider",
                    "name": "Volume",
                    "value": { "current": 75.0, "text": "75%" }
                }
            ]
        });
        assert!(state_matches_wait_for(
            &linux_snap,
            Some("button"),
            Some("submit"),
            Some("submit form")
        ));
        assert!(state_matches_wait_for(
            &linux_snap,
            Some("slider"),
            Some("volume"),
            Some("75%")
        ));
        assert!(!state_matches_wait_for(
            &linux_snap,
            Some("text"),
            Some("submit"),
            None
        ));
    }

    #[cfg(unix)]
    #[test]
    fn creates_artifact_dir_with_0700_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "devshell-computer-perm-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        create_restricted_artifact_dir(&dir).unwrap();
        let mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        assert_eq!(MAX_RETAINED_SCREENSHOTS, 16);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
