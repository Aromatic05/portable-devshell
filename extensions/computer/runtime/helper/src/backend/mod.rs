pub mod common;
#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "windows")]
pub mod windows;

use std::future::Future;
use std::io::Cursor;

use serde_json::{json, Map, Value};

#[cfg(target_os = "linux")]
pub type ActiveBackend = linux::LinuxDesktopBackend;

#[cfg(target_os = "macos")]
pub type ActiveBackend = macos::MacosDesktopBackend;

#[cfg(target_os = "windows")]
pub type ActiveBackend = windows::WindowsDesktopBackend;

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub type ActiveBackend = UnsupportedBackend;

#[derive(Debug, Clone)]
pub struct RawScreenshot {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub mime_type: String,
    pub source: String,
}

#[allow(dead_code)]
pub trait DesktopBackend: Send + Sync + 'static {
    fn new() -> Self;

    fn hydrate_env(&self) {}

    fn probe(&self) -> Value;

    fn has_held_viewer_input(&self) -> impl Future<Output = bool> + Send;

    fn release_viewer_input(&self) -> impl Future<Output = Result<(), String>> + Send;

    fn shutdown(&self) {}

    fn doctor(&self) -> impl Future<Output = Result<Value, String>> + Send;

    fn setup_accessibility(&self) -> impl Future<Output = Result<Value, String>> + Send;

    fn displays(&self) -> impl Future<Output = Value> + Send;

    fn primary_display_scale(&self) -> impl Future<Output = f64> + Send {
        async {
            let displays = self.displays().await;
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
    }

    fn windows(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send;

    fn focus(&self, window_id: &str) -> impl Future<Output = Result<Value, String>> + Send;

    fn observe(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send;

    fn act(&self, args: &Map<String, Value>) -> impl Future<Output = Result<Value, String>> + Send;

    fn click(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send;

    fn drag(&self, args: &Map<String, Value>)
        -> impl Future<Output = Result<Value, String>> + Send;

    fn scroll(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send;

    fn type_text(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send;

    fn press_key(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send;

    fn capture_screenshot(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<RawScreenshot, String>> + Send;

    fn capture_cast_jpeg(&self) -> impl Future<Output = Option<(u32, u32, Vec<u8>)>> + Send;

    fn on_cast_start(&self, _fps: u64) -> impl Future<Output = ()> + Send {
        async {}
    }

    fn on_cast_stop(&self) -> impl Future<Output = ()> + Send {
        async {}
    }

    fn capture_cast_frame(&self) -> impl Future<Output = Option<(u32, u32, f32, Vec<u8>)>> + Send {
        async {
            let (w, h, jpeg) = self.capture_cast_jpeg().await?;
            let scale = self.primary_display_scale().await as f32;
            Some((w, h, scale, jpeg))
        }
    }

    fn clipboard(
        &self,
        args: &Map<String, Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send;

    fn viewer_input(&self, args: &Value) -> impl Future<Output = Result<Value, String>> + Send;
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
#[derive(Default)]
pub struct UnsupportedBackend;

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
impl DesktopBackend for UnsupportedBackend {
    fn new() -> Self {
        Self
    }

    fn probe(&self) -> Value {
        json!({
            "backend": "unsupported",
            "helperVersion": env!("CARGO_PKG_VERSION"),
            "rawViewerInput": false,
        })
    }

    async fn has_held_viewer_input(&self) -> bool {
        false
    }

    async fn release_viewer_input(&self) -> Result<(), String> {
        Ok(())
    }

    async fn doctor(&self) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn setup_accessibility(&self) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn displays(&self) -> Value {
        json!([])
    }

    async fn windows(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn focus(&self, _window_id: &str) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn observe(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn act(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn click(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn drag(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn scroll(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn type_text(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn press_key(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn capture_screenshot(
        &self,
        _args: &Map<String, Value>,
    ) -> Result<RawScreenshot, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn capture_cast_jpeg(&self) -> Option<(u32, u32, Vec<u8>)> {
        None
    }

    async fn clipboard(&self, _args: &Map<String, Value>) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }

    async fn viewer_input(&self, _args: &Value) -> Result<Value, String> {
        Err("Only Linux and macOS backends are implemented in this build.".to_string())
    }
}

pub fn parse_ref_index(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let digits = trimmed.strip_prefix('e').unwrap_or(trimmed);
    digits.parse::<u64>().ok()
}

pub fn extract_window_id(obj: &Map<String, Value>) -> Option<String> {
    match obj.get("windowId") {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

pub fn coord_i32(value: Option<&Value>) -> Option<i32> {
    value
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .map(|v| v.round() as i32)
}

pub fn as_obj(value: &Value) -> &Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    value
        .as_object()
        .unwrap_or_else(|| EMPTY.get_or_init(Map::new))
}

pub fn filter_windows(res: Value, obj: &Map<String, Value>) -> Value {
    let app_filter = obj
        .get("appId")
        .and_then(Value::as_str)
        .map(str::to_lowercase);
    let title_filter = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_lowercase);
    if app_filter.is_none() && title_filter.is_none() {
        return res;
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
                    .or_else(|| w.get("app"))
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
    Value::Array(filtered)
}

pub fn parse_jpeg_dimensions(data: &[u8]) -> Option<(u32, u32)> {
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

#[allow(dead_code)]
pub fn encode_jpeg_frame(raw_bytes: &[u8], mime_type: &str) -> Option<(u32, u32, Vec<u8>)> {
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

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RegionRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub fn extract_region(obj: &Map<String, Value>) -> Result<Option<RegionRect>, String> {
    let Some(val) = obj.get("region") else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let reg = val
        .as_object()
        .ok_or_else(|| "screenshot region must be an object { x, y, width, height }".to_string())?;
    let read_finite = |k: &str| -> Result<f64, String> {
        reg.get(k)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .ok_or_else(|| format!("screenshot region.{k} must be a finite number"))
    };
    let x = read_finite("x")?;
    let y = read_finite("y")?;
    let width = read_finite("width")?;
    let height = read_finite("height")?;
    if width <= 0.0 || height <= 0.0 {
        return Err("screenshot region width and height must be positive".to_string());
    }
    Ok(Some(RegionRect {
        x,
        y,
        width,
        height,
    }))
}

#[allow(dead_code)]
pub fn crop_screenshot_region(
    raw: RawScreenshot,
    region: RegionRect,
    scale: f64,
) -> Result<RawScreenshot, String> {
    let eff_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let img = image::load_from_memory(&raw.bytes)
        .map_err(|e| format!("failed to decode screenshot for region crop: {e}"))?;
    let img_w = img.width();
    let img_h = img.height();
    let x0 = (region.x * eff_scale).round() as i64;
    let y0 = (region.y * eff_scale).round() as i64;
    let x1 = ((region.x + region.width) * eff_scale).round() as i64;
    let y1 = ((region.y + region.height) * eff_scale).round() as i64;
    let cx0 = x0.clamp(0, img_w as i64) as u32;
    let cy0 = y0.clamp(0, img_h as i64) as u32;
    let cx1 = x1.clamp(0, img_w as i64) as u32;
    let cy1 = y1.clamp(0, img_h as i64) as u32;
    if cx1 <= cx0 || cy1 <= cy0 {
        return Err(format!(
            "screenshot region ({}, {}, {}x{}) is outside captured bounds ({img_w}x{img_h})",
            region.x, region.y, region.width, region.height
        ));
    }
    let cropped = img.crop_imm(cx0, cy0, cx1 - cx0, cy1 - cy0);
    let out_w = cropped.width();
    let out_h = cropped.height();
    let mut out = Cursor::new(Vec::new());
    let mime_type = if raw.mime_type == "image/jpeg" {
        let rgb = cropped.to_rgb8();
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
        enc.encode_image(&rgb)
            .map_err(|e| format!("failed to encode cropped JPEG: {e}"))?;
        "image/jpeg".to_string()
    } else {
        cropped
            .write_to(&mut out, image::ImageFormat::Png)
            .map_err(|e| format!("failed to encode cropped PNG: {e}"))?;
        "image/png".to_string()
    };
    Ok(RawScreenshot {
        bytes: out.into_inner(),
        width: out_w,
        height: out_h,
        mime_type,
        source: raw.source,
    })
}

#[allow(dead_code)]
pub fn placeholder_json_ok() -> Value {
    json!({ "ok": true })
}
