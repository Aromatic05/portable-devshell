//! Platform-agnostic helpers shared across the Linux, macOS, and Windows
//! desktop backends.

#![allow(dead_code)]

use std::collections::{HashMap, VecDeque};
use std::io::Cursor;
use std::time::Duration;

use image::RgbaImage;
use serde_json::{json, Map, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use super::{coord_i32, RegionRect};

#[derive(Debug, PartialEq, Eq)]
pub enum TypeSegment<'a> {
    Text(&'a str),
    Return,
    Tab,
}

/// Split typed text into literal runs and explicit Return / Tab control keys,
/// normalizing `\r\n` and `\r` to a single `Return`.
pub fn split_type_segments(text: &str) -> Vec<TypeSegment<'_>> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                if i > start {
                    out.push(TypeSegment::Text(&text[start..i]));
                }
                out.push(TypeSegment::Return);
                i += if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    2
                } else {
                    1
                };
                start = i;
            }
            b'\n' => {
                if i > start {
                    out.push(TypeSegment::Text(&text[start..i]));
                }
                out.push(TypeSegment::Return);
                i += 1;
                start = i;
            }
            b'\t' => {
                if i > start {
                    out.push(TypeSegment::Text(&text[start..i]));
                }
                out.push(TypeSegment::Tab);
                i += 1;
                start = i;
            }
            _ => i += 1,
        }
    }
    if start < bytes.len() {
        out.push(TypeSegment::Text(&text[start..]));
    }
    out
}

/// Strip single-character DOM `KeyboardEvent.code` prefixes (`KeyA` -> `A`,
/// `Digit0` -> `0`) while leaving other names untouched.
pub fn strip_dom_key_prefix(key: &str) -> &str {
    let trimmed = key.trim();
    if let Some(ch) = trimmed.strip_prefix("Key") {
        if ch.len() == 1 {
            return ch;
        }
    }
    if let Some(d) = trimmed.strip_prefix("Digit") {
        if d.len() == 1 {
            return d;
        }
    }
    trimmed
}

pub fn extract_observe_limits(obj: &Map<String, Value>) -> (usize, usize) {
    let max_depth = obj
        .get("maxDepth")
        .and_then(Value::as_u64)
        .unwrap_or(10)
        .min(32) as usize;
    let max_nodes = obj
        .get("maxNodes")
        .and_then(Value::as_u64)
        .unwrap_or(200)
        .min(1000) as usize;
    (max_depth, max_nodes)
}

pub fn extract_include_bounds(obj: &Map<String, Value>) -> bool {
    obj.get("includeBounds")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

pub fn strip_observe_bounds(val: &mut Value) {
    if let Some(obj) = val.as_object_mut() {
        for key in ["accessibility_tree", "elements", "nodes"] {
            if let Some(arr) = obj.get_mut(key).and_then(Value::as_array_mut) {
                for item in arr {
                    if let Some(node) = item.as_object_mut() {
                        node.remove("bounds");
                    }
                }
            }
        }
    }
}

const DEFAULT_WINDOW_CACHE_KEY: &str = "__default__";
const MAX_CACHED_WINDOWS: usize = 16;

/// Bounded per-window element cache so interleaved `observe()` calls across
/// different windows do not overwrite each other's element refs.
pub struct WindowElementCache<T> {
    by_window: HashMap<String, Vec<T>>,
    order: VecDeque<String>,
    last_window: Option<String>,
}

impl<T> Default for WindowElementCache<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> WindowElementCache<T> {
    pub fn new() -> Self {
        Self {
            by_window: HashMap::new(),
            order: VecDeque::new(),
            last_window: None,
        }
    }

    pub fn insert(&mut self, window_key: Option<String>, elements: Vec<T>) {
        let key = window_key.unwrap_or_else(|| DEFAULT_WINDOW_CACHE_KEY.to_string());
        if let Some(pos) = self.order.iter().position(|k| k == &key) {
            self.order.remove(pos);
        } else if self.by_window.len() >= MAX_CACHED_WINDOWS {
            if let Some(oldest) = self.order.pop_front() {
                self.by_window.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.by_window.insert(key.clone(), elements);
        self.last_window = Some(key);
    }

    pub fn find<F>(&self, window_key: Option<&str>, predicate: F) -> Option<&T>
    where
        F: Fn(&T) -> bool,
    {
        let key = match window_key {
            Some(k) => k,
            None => self.last_window.as_deref()?,
        };
        self.by_window.get(key)?.iter().find(|item| predicate(item))
    }
}

pub fn bounds_to_json(bounds: Option<(f64, f64, f64, f64)>) -> Option<Value> {
    bounds.map(|(x, y, w, h)| {
        json!({
            "x": x.round() as i64,
            "y": y.round() as i64,
            "width": w.round() as i64,
            "height": h.round() as i64,
        })
    })
}

pub fn bounds_center_f64((x, y, w, h): (f64, f64, f64, f64)) -> (f64, f64) {
    (x + w / 2.0, y + h / 2.0)
}

pub fn bounds_center_i32(bounds: (f64, f64, f64, f64)) -> (i32, i32) {
    let (cx, cy) = bounds_center_f64(bounds);
    (cx.round() as i32, cy.round() as i32)
}

pub fn is_interactive_role(role: &str) -> bool {
    matches!(
        role,
        "button"
            | "text_field"
            | "text_area"
            | "check_box"
            | "radio_button"
            | "pop_up_button"
            | "combo_box"
            | "menu_item"
            | "tab_group"
            | "tab"
            | "link"
            | "slider"
            | "window"
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_window_record_json(
    id: String,
    app: String,
    title: String,
    pid: i64,
    focused: bool,
    x: i64,
    y: i64,
    width: i64,
    height: i64,
) -> Value {
    json!({
        "id": id,
        "window_id": id,
        "app_id": app,
        "app": app,
        "title": title,
        "pid": pid,
        "focused": focused,
        "bounds": {
            "x": x,
            "y": y,
            "width": width,
            "height": height,
        }
    })
}

#[allow(clippy::too_many_arguments)]
pub fn build_observe_element_json(
    idx: u64,
    role: &str,
    name: &str,
    value: Value,
    bounds: Option<(f64, f64, f64, f64)>,
    enabled: bool,
    focused: bool,
    actions: &[String],
    depth: usize,
) -> Value {
    json!({
        "index": idx,
        "ref": format!("e{idx}"),
        "role": role,
        "name": name,
        "value": value,
        "bounds": bounds_to_json(bounds),
        "enabled": enabled,
        "focused": focused,
        "actions": actions,
        "depth": depth,
    })
}

pub fn build_observe_snapshot_json(
    backend: &str,
    window_id: Option<String>,
    app: String,
    title: String,
    elements: Vec<Value>,
) -> Value {
    json!({
        "backend": backend,
        "window": {
            "id": window_id,
            "app": app,
            "title": title,
        },
        "elementCount": elements.len(),
        "elements": elements,
    })
}

pub fn extract_act_args(obj: &Map<String, Value>) -> Result<(&str, &str, Option<String>), String> {
    let raw_ref = obj
        .get("ref")
        .and_then(Value::as_str)
        .ok_or_else(|| "act requires ref".to_string())?;
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "act requires action".to_string())?;
    let value = obj.get("value").and_then(Value::as_str).map(String::from);
    Ok((raw_ref, action, value))
}

pub fn extract_button_arg(obj: &Map<String, Value>) -> String {
    obj.get("button")
        .and_then(Value::as_str)
        .unwrap_or("left")
        .to_string()
}

pub fn extract_click_button_and_count(obj: &Map<String, Value>) -> (String, u64) {
    (
        extract_button_arg(obj),
        obj.get("count").and_then(Value::as_u64).unwrap_or(1),
    )
}

pub fn resolve_click_target<F>(
    obj: &Map<String, Value>,
    resolve_ref_bounds: F,
) -> Result<(f64, f64), String>
where
    F: FnOnce(&str) -> Option<Option<(f64, f64, f64, f64)>>,
{
    if let Some(raw_ref) = obj.get("ref").and_then(Value::as_str) {
        let bounds = resolve_ref_bounds(raw_ref)
            .ok_or_else(|| format!("element ref '{raw_ref}' not found; call observe() first"))?
            .ok_or_else(|| format!("element ref '{raw_ref}' has no bounds"))?;
        Ok(bounds_center_f64(bounds))
    } else {
        let x = coord_i32(obj.get("x"))
            .ok_or_else(|| "click requires ref or x/y coordinates".to_string())?
            as f64;
        let y = coord_i32(obj.get("y"))
            .ok_or_else(|| "click requires ref or x/y coordinates".to_string())?
            as f64;
        Ok((x, y))
    }
}

pub fn extract_drag_args(
    obj: &Map<String, Value>,
) -> Result<(i32, i32, i32, i32, String, usize), String> {
    let from = obj
        .get("from")
        .and_then(Value::as_object)
        .ok_or_else(|| "drag requires from".to_string())?;
    let to = obj
        .get("to")
        .and_then(Value::as_object)
        .ok_or_else(|| "drag requires to".to_string())?;
    let steps = obj
        .get("steps")
        .and_then(Value::as_u64)
        .unwrap_or(12)
        .clamp(1, 200) as usize;
    Ok((
        coord_i32(from.get("x")).unwrap_or(0),
        coord_i32(from.get("y")).unwrap_or(0),
        coord_i32(to.get("x")).unwrap_or(0),
        coord_i32(to.get("y")).unwrap_or(0),
        extract_button_arg(obj),
        steps,
    ))
}

pub fn extract_scroll_args(obj: &Map<String, Value>) -> (Option<i32>, Option<i32>, f64, f64) {
    (
        coord_i32(obj.get("x")),
        coord_i32(obj.get("y")),
        obj.get("dx").and_then(Value::as_f64).unwrap_or(0.0),
        obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0),
    )
}

pub fn extract_type_args(obj: &Map<String, Value>) -> Result<(String, bool), String> {
    let text = obj
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| "type requires text".to_string())?
        .to_string();
    let submit = obj.get("submit").and_then(Value::as_bool) == Some(true);
    Ok((text, submit))
}

pub fn extract_combo_arg(obj: &Map<String, Value>, err: &str) -> Result<String, String> {
    obj.get("combo")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| err.to_string())
}

pub fn extract_viewer_mouse_pos(obj: &Map<String, Value>) -> (i32, i32) {
    (
        coord_i32(obj.get("x")).unwrap_or(0),
        coord_i32(obj.get("y")).unwrap_or(0),
    )
}

pub fn extract_viewer_key_candidates<'a>(
    obj: &'a Map<String, Value>,
    kind: &str,
) -> Result<(&'a str, Option<&'a str>), String> {
    let primary = obj
        .get("code")
        .and_then(Value::as_str)
        .or_else(|| obj.get("key").and_then(Value::as_str))
        .ok_or_else(|| format!("{kind} requires code or key"))?;
    let fallback = obj.get("key").and_then(Value::as_str);
    Ok((primary, fallback))
}

/// Convert a pixel scroll delta into clamped discrete wheel ticks/notches.
pub fn scroll_notches(delta: f64, step: f64, invert: bool) -> i32 {
    if delta.abs() <= 0.0 {
        return 0;
    }
    let mag = ((delta.abs() / step).ceil() as i32).clamp(1, 20);
    let positive = delta > 0.0;
    if positive ^ invert {
        mag
    } else {
        -mag
    }
}

/// Compute intermediate coordinates along a linear drag gesture.
pub fn drag_interpolation_points(
    sx: f64,
    sy: f64,
    ex: f64,
    ey: f64,
    steps: usize,
) -> Vec<(f64, f64)> {
    (1..=steps)
        .map(|i| {
            let t = i as f64 / steps as f64;
            (sx + (ex - sx) * t, sy + (ey - sy) * t)
        })
        .collect()
}

/// Clamp a requested `RegionRect` relative to `(base_x, base_y, base_w, base_h)`
/// and reject empty/out-of-bounds intersections.
pub fn clamp_capture_region(
    base_x: i32,
    base_y: i32,
    base_w: i32,
    base_h: i32,
    reg: RegionRect,
) -> Result<(i32, i32, i32, i32), String> {
    let rx = base_x + reg.x.round() as i32;
    let ry = base_y + reg.y.round() as i32;
    let rx2 = (rx + reg.width.round() as i32).min(base_x + base_w);
    let ry2 = (ry + reg.height.round() as i32).min(base_y + base_h);
    let cx = rx.max(base_x);
    let cy = ry.max(base_y);
    let cw = rx2 - cx;
    let ch = ry2 - cy;
    if cw <= 0 || ch <= 0 {
        return Err(format!(
            "screenshot region ({}, {}, {}x{}) is outside target bounds ({base_w}x{base_h})",
            reg.x, reg.y, reg.width, reg.height
        ));
    }
    Ok((cx, cy, cw, ch))
}

pub fn encode_rgba_png(rgba: RgbaImage) -> Result<Vec<u8>, String> {
    let mut png_bytes = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(rgba)
        .write_to(&mut png_bytes, image::ImageFormat::Png)
        .map_err(|e| format!("failed to encode PNG: {e}"))?;
    Ok(png_bytes.into_inner())
}

pub fn downscale_cast_rgba_to_jpeg(
    rgba: RgbaImage,
    max_dim: u32,
    quality: u8,
) -> Option<(u32, u32, f32, Vec<u8>)> {
    let phys_w = rgba.width();
    let phys_h = rgba.height();
    let max_edge = phys_w.max(phys_h);
    let dyn_img = image::DynamicImage::ImageRgba8(rgba);
    let final_img = if max_edge > max_dim {
        let ratio = (max_dim as f64) / (max_edge as f64);
        let nw = ((phys_w as f64) * ratio).round().max(1.0) as u32;
        let nh = ((phys_h as f64) * ratio).round().max(1.0) as u32;
        dyn_img.resize_exact(nw, nh, image::imageops::FilterType::Triangle)
    } else {
        dyn_img
    };
    let out_w = final_img.width();
    let out_h = final_img.height();
    let rgb = final_img.to_rgb8();
    let mut out = Cursor::new(Vec::new());
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality);
    enc.encode_image(&rgb).ok()?;
    let eff_scale = if phys_w > 0 {
        (out_w as f32) / (phys_w as f32)
    } else {
        1.0
    };
    Some((out_w, out_h, eff_scale, out.into_inner()))
}

pub async fn run_clipboard_get_cmd(
    program: &str,
    args: &[&str],
    env: Option<(&str, &str)>,
    label: &str,
) -> Result<Value, String> {
    let mut cmd = Command::new(program);
    cmd.args(args).kill_on_drop(true);
    if let Some((k, v)) = env {
        cmd.env(k, v);
    }
    let output = tokio::time::timeout(Duration::from_secs(5), cmd.output())
        .await
        .map_err(|_| format!("{label} timed out"))?
        .map_err(|e| format!("{label} failed: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(json!({ "text": String::from_utf8_lossy(&output.stdout).to_string() }))
}

pub async fn run_clipboard_set_cmd(
    program: &str,
    args: &[&str],
    env: Option<(&str, &str)>,
    text: &str,
    spawn_label: &str,
    op_label: &str,
) -> Result<Value, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    if let Some((k, v)) = env {
        cmd.env(k, v);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{spawn_label} failed: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        tokio::time::timeout(Duration::from_secs(5), stdin.write_all(text.as_bytes()))
            .await
            .map_err(|_| format!("{op_label} write timed out"))?
            .map_err(|e| format!("{op_label} write failed: {e}"))?;
    }
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .map_err(|_| format!("{op_label} timed out"))?
        .map_err(|e| format!("{op_label} wait failed: {e}"))?;
    if !status.success() {
        return Err(format!("{op_label} exited non-zero"));
    }
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_type_segments_and_strips_dom_key_prefixes() {
        assert_eq!(
            split_type_segments("hello\tworld\nline2\r\nend"),
            vec![
                TypeSegment::Text("hello"),
                TypeSegment::Tab,
                TypeSegment::Text("world"),
                TypeSegment::Return,
                TypeSegment::Text("line2"),
                TypeSegment::Return,
                TypeSegment::Text("end"),
            ]
        );
        assert_eq!(strip_dom_key_prefix("KeyA"), "A");
        assert_eq!(strip_dom_key_prefix("Digit5"), "5");
        assert_eq!(strip_dom_key_prefix("ArrowUp"), "ArrowUp");
        assert_eq!(strip_dom_key_prefix("Key"), "Key");
    }

    #[test]
    fn clamps_capture_region_and_computes_scroll_notches() {
        let reg = RegionRect {
            x: 10.0,
            y: 20.0,
            width: 500.0,
            height: 400.0,
        };
        assert_eq!(
            clamp_capture_region(100, 50, 200, 150, reg),
            Ok((110, 70, 190, 130))
        );
        assert!(clamp_capture_region(
            0,
            0,
            100,
            100,
            RegionRect {
                x: 200.0,
                y: 200.0,
                width: 10.0,
                height: 10.0,
            }
        )
        .is_err());

        assert_eq!(scroll_notches(0.0, 40.0, true), 0);
        assert_eq!(scroll_notches(80.0, 40.0, true), -2);
        assert_eq!(scroll_notches(-80.0, 40.0, true), 2);
        assert_eq!(scroll_notches(120.0, 120.0, false), 1);
    }

    #[test]
    fn downscales_rgba_cast_frame_when_larger_than_max_dim() {
        let img = RgbaImage::from_pixel(2560, 1440, image::Rgba([20, 40, 60, 255]));
        let (w, h, scale, jpeg) = downscale_cast_rgba_to_jpeg(img, 1280, 55).unwrap();
        assert_eq!((w, h), (1280, 720));
        assert!((scale - 0.5).abs() < 0.01);
        assert!(jpeg.starts_with(&[0xFF, 0xD8]));
    }

    #[test]
    fn honors_drag_steps_and_include_bounds() {
        let base = json!({
            "from": { "x": 10, "y": 20 },
            "to": { "x": 110, "y": 220 },
        });
        assert_eq!(
            extract_drag_args(base.as_object().unwrap()).unwrap(),
            (10, 20, 110, 220, "left".to_string(), 12)
        );
        let custom = json!({
            "from": { "x": 10, "y": 20 },
            "to": { "x": 110, "y": 220 },
            "steps": 5,
            "button": "right",
        });
        assert_eq!(
            extract_drag_args(custom.as_object().unwrap()).unwrap(),
            (10, 20, 110, 220, "right".to_string(), 5)
        );
        let clamped = json!({
            "from": { "x": 0, "y": 0 },
            "to": { "x": 10, "y": 10 },
            "steps": 9999,
        });
        assert_eq!(
            extract_drag_args(clamped.as_object().unwrap()).unwrap().5,
            200
        );

        assert!(extract_include_bounds(&Map::new()));
        assert!(!extract_include_bounds(
            json!({ "includeBounds": false }).as_object().unwrap()
        ));
        let mut snap = json!({
            "elements": [{ "ref": "e1", "bounds": { "x": 1, "y": 2, "width": 3, "height": 4 } }],
            "accessibility_tree": [{ "index": 1, "bounds": { "x": 5, "y": 6, "width": 7, "height": 8 } }],
        });
        strip_observe_bounds(&mut snap);
        assert!(snap["elements"][0].get("bounds").is_none());
        assert!(snap["accessibility_tree"][0].get("bounds").is_none());
    }

    #[test]
    fn scopes_window_element_cache_by_window_id() {
        let mut cache = WindowElementCache::new();
        cache.insert(Some("win-a".to_string()), vec![(1u64, "Save")]);
        cache.insert(Some("win-b".to_string()), vec![(1u64, "Delete")]);

        assert_eq!(cache.find(Some("win-a"), |e| e.0 == 1), Some(&(1, "Save")));
        assert_eq!(
            cache.find(Some("win-b"), |e| e.0 == 1),
            Some(&(1, "Delete"))
        );
        // Unscoped lookup uses the most recently observed window.
        assert_eq!(cache.find(None, |e| e.0 == 1), Some(&(1, "Delete")));
        // Explicit unobserved window must not fall back to another window's refs.
        assert_eq!(cache.find(Some("win-c"), |e| e.0 == 1), None);
    }
}
