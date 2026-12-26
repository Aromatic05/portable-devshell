use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::backend::common::{
    drag_interpolation_points, extract_drag_args, extract_include_bounds, run_clipboard_get_cmd,
    run_clipboard_set_cmd, strip_observe_bounds,
};
use crate::backend::{
    coord_i32, crop_screenshot_region, encode_jpeg_frame, extract_region, extract_window_id,
    filter_windows, parse_jpeg_dimensions, parse_ref_index, DesktopBackend, RawScreenshot,
    RegionRect,
};
use crate::{wayland_vkbd, x11_fallback};

pub struct LinuxDesktopBackend {
    backend: computer_use_linux::bridge::LinuxBackend,
    viewer_input: Mutex<computer_use_linux::bridge::ViewerInput>,
}

impl LinuxDesktopBackend {
    async fn type_text_with_fallback(
        &self,
        params: Map<String, Value>,
        text: &str,
    ) -> Result<Value, String> {
        match self
            .backend
            .dispatch("type_text", Value::Object(params))
            .await
        {
            Ok(res) => Ok(res),
            Err(primary_err) => {
                if !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some() {
                    let owned = text.to_string();
                    let vkbd_res =
                        tokio::task::spawn_blocking(move || wayland_vkbd::type_text(&owned))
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

    async fn press_key_with_fallback(
        &self,
        params: Map<String, Value>,
        combo: &str,
    ) -> Result<Value, String> {
        match self
            .backend
            .dispatch("press_key", Value::Object(params))
            .await
        {
            Ok(res) => Ok(res),
            Err(primary_err) => {
                if !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some() {
                    let owned = combo.to_string();
                    let vkbd_res =
                        tokio::task::spawn_blocking(move || wayland_vkbd::press_key(&owned))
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
}

impl DesktopBackend for LinuxDesktopBackend {
    fn new() -> Self {
        Self {
            backend: computer_use_linux::bridge::LinuxBackend::default(),
            viewer_input: Mutex::new(computer_use_linux::bridge::ViewerInput::default()),
        }
    }

    fn hydrate_env(&self) {
        computer_use_linux::diagnostics::hydrate_session_bus_env();
    }

    fn probe(&self) -> Value {
        json!({
            "backend": "linux",
            "helperVersion": env!("CARGO_PKG_VERSION"),
            "vendor": "computer-use-linux@0.7.66",
            "rawViewerInput": true,
        })
    }

    async fn has_held_viewer_input(&self) -> bool {
        self.viewer_input.lock().await.has_held_input()
    }

    async fn release_viewer_input(&self) -> Result<(), String> {
        self.backend
            .viewer_input(
                &mut *self.viewer_input.lock().await,
                &json!({"type": "releaseAll"}),
            )
            .await?;
        Ok(())
    }

    fn shutdown(&self) {
        self.backend.shutdown();
    }

    async fn doctor(&self) -> Result<Value, String> {
        let mut report = self.backend.dispatch("doctor", json!({})).await?;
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
                if let Some(blockers) = readiness.get_mut("blockers").and_then(Value::as_array_mut)
                {
                    blockers.retain(|b| {
                        !b.as_str().is_some_and(|s| {
                            s.contains("Development keyboard input is unavailable")
                        })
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

    async fn setup_accessibility(&self) -> Result<Value, String> {
        self.backend
            .dispatch("setup_accessibility", json!({}))
            .await
    }

    async fn displays(&self) -> Value {
        if x11_fallback::is_native_x11() {
            if let Ok(Ok(displays)) = tokio::task::spawn_blocking(x11_fallback::read_displays).await
            {
                return displays;
            }
        }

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

    async fn windows(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let raw_res = self.backend.dispatch("list_windows", json!({})).await;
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
        Ok(filter_windows(res, obj))
    }

    async fn focus(&self, window_id: &str) -> Result<Value, String> {
        match self
            .backend
            .dispatch("activate_window", json!({ "window_id": window_id }))
            .await
        {
            Ok(res) => Ok(res),
            Err(err) => {
                if x11_fallback::is_native_x11() {
                    let wid = window_id.to_string();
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

    async fn observe(&self, obj: &Map<String, Value>) -> Result<Value, String> {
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
        let mut res = self
            .backend
            .dispatch("get_app_state", Value::Object(params))
            .await?;
        if !extract_include_bounds(obj) {
            strip_observe_bounds(&mut res);
        }
        Ok(res)
    }

    async fn act(&self, obj: &Map<String, Value>) -> Result<Value, String> {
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
            self.backend
                .dispatch("set_value", Value::Object(params))
                .await
        } else {
            params.insert("action".to_string(), json!(action));
            self.backend
                .dispatch("perform_action", Value::Object(params))
                .await
        }
    }

    async fn click(&self, obj: &Map<String, Value>) -> Result<Value, String> {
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
        self.backend.dispatch("click", Value::Object(params)).await
    }

    async fn drag(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let (sx, sy, ex, ey, button, steps) = extract_drag_args(obj)?;
        if obj.get("steps").and_then(Value::as_u64).is_some() && extract_window_id(obj).is_none() {
            let mut input = self.viewer_input.lock().await;
            if self
                .backend
                .viewer_input(&mut input, &json!({ "type": "move", "x": sx, "y": sy }))
                .await
                .is_ok()
            {
                let res: Result<(), String> = async {
                    self.backend
                        .viewer_input(
                            &mut input,
                            &json!({ "type": "down", "x": sx, "y": sy, "button": button }),
                        )
                        .await?;
                    for (cx, cy) in
                        drag_interpolation_points(sx as f64, sy as f64, ex as f64, ey as f64, steps)
                    {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        self.backend
                            .viewer_input(
                                &mut input,
                                &json!({
                                    "type": "move",
                                    "x": cx.round() as i32,
                                    "y": cy.round() as i32,
                                }),
                            )
                            .await?;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    self.backend
                        .viewer_input(
                            &mut input,
                            &json!({ "type": "up", "x": ex, "y": ey, "button": button }),
                        )
                        .await?;
                    Ok(())
                }
                .await;
                if let Err(err) = res {
                    let _ = self
                        .backend
                        .viewer_input(&mut input, &json!({ "type": "releaseAll" }))
                        .await;
                    return Err(err);
                }
                return Ok(json!({ "ok": true, "steps": steps }));
            }
        }
        let mut params = Map::new();
        params.insert("start_x".to_string(), json!(sx));
        params.insert("start_y".to_string(), json!(sy));
        params.insert("end_x".to_string(), json!(ex));
        params.insert("end_y".to_string(), json!(ey));
        if let Some(button) = obj.get("button").and_then(Value::as_str) {
            params.insert("button".to_string(), json!(button));
        }
        if let Some(wid) = extract_window_id(obj) {
            params.insert("window_id".to_string(), json!(wid));
        }
        self.backend.dispatch("drag", Value::Object(params)).await
    }

    async fn scroll(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let dy = obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
        let dx = obj.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
        let direction = if dy.abs() >= dx.abs() {
            if dy >= 0.0 {
                "down"
            } else {
                "up"
            }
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
        self.backend.dispatch("scroll", Value::Object(params)).await
    }

    async fn type_text(&self, obj: &Map<String, Value>) -> Result<Value, String> {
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
        let res = self.type_text_with_fallback(params, text).await?;
        if obj.get("submit").and_then(Value::as_bool) == Some(true) {
            let mut key_params = Map::new();
            key_params.insert("key".to_string(), json!("Return"));
            if let Some(wid) = extract_window_id(obj) {
                key_params.insert("window_id".to_string(), json!(wid));
            }
            self.press_key_with_fallback(key_params, "Return").await?;
        }
        Ok(res)
    }

    async fn press_key(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let combo = obj
            .get("combo")
            .and_then(Value::as_str)
            .ok_or_else(|| "key requires combo".to_string())?;
        let mut params = Map::new();
        params.insert("key".to_string(), json!(combo));
        if let Some(wid) = extract_window_id(obj) {
            params.insert("window_id".to_string(), json!(wid));
        }
        self.press_key_with_fallback(params, combo).await
    }

    async fn capture_screenshot(&self, obj: &Map<String, Value>) -> Result<RawScreenshot, String> {
        let region = extract_region(obj)?;
        let display_id = obj
            .get("display")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let window_id = extract_window_id(obj);

        let mut shot = if let Some(disp) = display_id {
            if !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some() {
                let mut cmd = Command::new("grim");
                cmd.args(["-o", disp, "-"]).kill_on_drop(true);
                match tokio::time::timeout(Duration::from_secs(10), cmd.output()).await {
                    Ok(Ok(out)) if out.status.success() && !out.stdout.is_empty() => {
                        let img = image::load_from_memory(&out.stdout)
                            .map_err(|e| format!("failed to decode grim output: {e}"))?;
                        RawScreenshot {
                            width: img.width(),
                            height: img.height(),
                            bytes: out.stdout,
                            mime_type: "image/png".to_string(),
                            source: "grim".to_string(),
                        }
                    }
                    _ => {
                        let raw = computer_use_linux::screenshot::capture_screenshot_raw()
                            .await
                            .map_err(|e| format!("screenshot capture failed: {e:#}"))?;
                        RawScreenshot {
                            bytes: raw.bytes,
                            width: raw.width,
                            height: raw.height,
                            mime_type: raw.mime_type,
                            source: raw.source,
                        }
                    }
                }
            } else {
                let raw = computer_use_linux::screenshot::capture_screenshot_raw()
                    .await
                    .map_err(|e| format!("screenshot capture failed: {e:#}"))?;
                let full = RawScreenshot {
                    bytes: raw.bytes,
                    width: raw.width,
                    height: raw.height,
                    mime_type: raw.mime_type,
                    source: raw.source,
                };
                let displays = self.displays().await;
                if let Some(d) = displays.as_array().and_then(|arr| {
                    arr.iter().find(|entry| {
                        entry.get("id").and_then(Value::as_str) == Some(disp)
                            || entry.get("name").and_then(Value::as_str) == Some(disp)
                    })
                }) {
                    if let (Some(x), Some(y), Some(w), Some(h)) = (
                        d.get("x").and_then(Value::as_f64),
                        d.get("y").and_then(Value::as_f64),
                        d.get("width").and_then(Value::as_f64),
                        d.get("height").and_then(Value::as_f64),
                    ) {
                        if w > 0.0 && h > 0.0 {
                            let scale = d.get("scale").and_then(Value::as_f64).unwrap_or(1.0);
                            crop_screenshot_region(
                                full,
                                RegionRect {
                                    x,
                                    y,
                                    width: w,
                                    height: h,
                                },
                                scale,
                            )?
                        } else {
                            full
                        }
                    } else {
                        full
                    }
                } else {
                    full
                }
            }
        } else {
            let raw = computer_use_linux::screenshot::capture_screenshot_raw()
                .await
                .map_err(|e| format!("screenshot capture failed: {e:#}"))?;
            RawScreenshot {
                bytes: raw.bytes,
                width: raw.width,
                height: raw.height,
                mime_type: raw.mime_type,
                source: raw.source,
            }
        };

        let scale = self.primary_display_scale().await;
        if let Some(wid) = window_id {
            if let Ok(wins) = self.windows(&Map::new()).await {
                let list = wins
                    .get("windows")
                    .and_then(Value::as_array)
                    .or_else(|| wins.as_array());
                if let Some(win) = list.and_then(|arr| {
                    arr.iter().find(|w| {
                        w.get("id")
                            .or_else(|| w.get("window_id"))
                            .and_then(|v| {
                                v.as_str()
                                    .map(str::to_string)
                                    .or_else(|| v.as_i64().map(|n| n.to_string()))
                            })
                            .as_deref()
                            == Some(wid.as_str())
                    })
                }) {
                    if let Some(b) = win.get("bounds").and_then(Value::as_object) {
                        if let (Some(x), Some(y), Some(w), Some(h)) = (
                            b.get("x").and_then(Value::as_f64),
                            b.get("y").and_then(Value::as_f64),
                            b.get("width").and_then(Value::as_f64),
                            b.get("height").and_then(Value::as_f64),
                        ) {
                            if w > 0.0 && h > 0.0 {
                                shot = crop_screenshot_region(
                                    shot,
                                    RegionRect {
                                        x,
                                        y,
                                        width: w,
                                        height: h,
                                    },
                                    scale,
                                )?;
                            }
                        }
                    }
                }
            }
        }

        if let Some(rect) = region {
            shot = crop_screenshot_region(shot, rect, scale)?;
        }

        Ok(shot)
    }

    async fn capture_cast_jpeg(&self) -> Option<(u32, u32, Vec<u8>)> {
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

    async fn clipboard(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let op = args
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| "clipboard requires op: 'get' | 'set'".to_string())?;
        let is_wayland =
            !x11_fallback::is_native_x11() && std::env::var_os("WAYLAND_DISPLAY").is_some();
        match op {
            "get" => {
                let (prog, cmd_args): (&str, &[&str]) = if is_wayland {
                    ("wl-paste", &["--no-newline"])
                } else {
                    ("xclip", &["-o", "-selection", "clipboard"])
                };
                run_clipboard_get_cmd(prog, cmd_args, None, "clipboard get").await
            }
            "set" => {
                let text = args
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "clipboard set requires text".to_string())?;
                let (prog, cmd_args): (&str, &[&str]) = if is_wayland {
                    ("wl-copy", &[])
                } else {
                    ("xclip", &["-i", "-selection", "clipboard"])
                };
                run_clipboard_set_cmd(prog, cmd_args, None, text, prog, "clipboard").await
            }
            other => Err(format!("unknown clipboard op: {other}")),
        }
    }

    async fn viewer_input(&self, args: &Value) -> Result<Value, String> {
        let obj = crate::backend::as_obj(args);
        let kind = obj
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "input requires type".to_string())?;
        match kind {
            "move" | "down" | "up" | "keyDown" | "keyUp" | "releaseAll" => {
                self.backend
                    .viewer_input(&mut *self.viewer_input.lock().await, args)
                    .await
            }
            "wheel" => {
                let dy = obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
                let direction = if dy >= 0.0 { "down" } else { "up" };
                let x = coord_i32(obj.get("x")).unwrap_or(0);
                let y = coord_i32(obj.get("y")).unwrap_or(0);
                self.backend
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
                self.press_key_with_fallback(params, combo).await
            }
            other => Err(format!("unsupported viewer input type: {other}")),
        }
    }
}
