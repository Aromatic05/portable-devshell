use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_void, CStr};
use std::path::PathBuf;
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::process::Command;
use tokio::sync::Notify;

use crate::backend::{
    as_obj, coord_i32, crop_screenshot_region, extract_region, extract_window_id, filter_windows,
    parse_jpeg_dimensions, parse_ref_index, DesktopBackend, RawScreenshot,
};

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

// ---------------------------------------------------------------------------
// CoreFoundation / CoreGraphics / ApplicationServices FFI
// ---------------------------------------------------------------------------

type CFTypeRef = *const c_void;
type CFIndex = isize;
type Boolean = u8;
type CGDirectDisplayID = u32;
type CGWindowID = u32;
type CGError = i32;
type CGEventRef = *mut c_void;
type CGEventSourceRef = *const c_void;
type AXUIElementRef = CFTypeRef;
type AXError = i32;
type AXValueType = u32;

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_CF_NUMBER_SINT32_TYPE: CFIndex = 3;
const K_CF_NUMBER_SINT64_TYPE: CFIndex = 4;
const K_CF_NUMBER_FLOAT64_TYPE: CFIndex = 6;

const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
const K_CG_NULL_WINDOW_ID: CGWindowID = 0;

const K_CG_HID_EVENT_TAP: u32 = 0;
const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
const K_CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
const K_CG_EVENT_RIGHT_MOUSE_DRAGGED: u32 = 7;
const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;
const K_CG_EVENT_OTHER_MOUSE_DRAGGED: u32 = 27;

const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;
const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
const K_CG_MOUSE_BUTTON_CENTER: u32 = 2;

const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
const K_CG_SCROLL_EVENT_UNIT_LINE: u32 = 1;

const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;

const K_AX_ERROR_SUCCESS: AXError = 0;
const K_AX_VALUE_TYPE_CG_POINT: AXValueType = 1;
const K_AX_VALUE_TYPE_CG_SIZE: AXValueType = 2;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFBooleanTrue: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;

    fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
    fn CFRelease(cf: CFTypeRef);
    fn CFGetTypeID(cf: CFTypeRef) -> usize;

    fn CFStringGetTypeID() -> usize;
    fn CFNumberGetTypeID() -> usize;
    fn CFBooleanGetTypeID() -> usize;
    fn CFArrayGetTypeID() -> usize;
    fn CFDictionaryGetTypeID() -> usize;

    fn CFStringCreateWithBytes(
        alloc: CFTypeRef,
        bytes: *const u8,
        num_bytes: CFIndex,
        encoding: u32,
        is_external: Boolean,
    ) -> CFTypeRef;
    fn CFStringGetLength(the_string: CFTypeRef) -> CFIndex;
    fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
    fn CFStringGetCString(
        the_string: CFTypeRef,
        buffer: *mut c_char,
        buffer_size: CFIndex,
        encoding: u32,
    ) -> Boolean;

    fn CFNumberGetValue(number: CFTypeRef, the_type: CFIndex, value_ptr: *mut c_void) -> Boolean;
    fn CFBooleanGetValue(boolean: CFTypeRef) -> Boolean;

    fn CFArrayGetCount(the_array: CFTypeRef) -> CFIndex;
    fn CFArrayGetValueAtIndex(the_array: CFTypeRef, idx: CFIndex) -> CFTypeRef;

    fn CFDictionaryGetValue(the_dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
    fn CFDictionaryCreate(
        allocator: CFTypeRef,
        keys: *const CFTypeRef,
        values: *const CFTypeRef,
        num_values: CFIndex,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> CFTypeRef;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGMainDisplayID() -> CGDirectDisplayID;
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut CGDirectDisplayID,
        display_count: *mut u32,
    ) -> CGError;
    fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
    fn CGDisplayCopyDisplayMode(display: CGDirectDisplayID) -> CFTypeRef;
    fn CGDisplayModeGetWidth(mode: CFTypeRef) -> usize;
    fn CGDisplayModeGetPixelWidth(mode: CFTypeRef) -> usize;
    fn CGDisplayModeRelease(mode: CFTypeRef);

    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;

    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: CGWindowID) -> CFTypeRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFTypeRef, rect: *mut CGRect) -> bool;

    fn CGEventCreateMouseEvent(
        source: CGEventSourceRef,
        mouse_type: u32,
        mouse_cursor_position: CGPoint,
        mouse_button: u32,
    ) -> CGEventRef;
    fn CGEventCreateKeyboardEvent(
        source: CGEventSourceRef,
        virtual_key: u16,
        key_down: bool,
    ) -> CGEventRef;
    fn CGEventKeyboardSetUnicodeString(
        event: CGEventRef,
        string_length: usize,
        unicode_string: *const u16,
    );
    fn CGEventSetFlags(event: CGEventRef, flags: u64);
    fn CGEventSetIntegerValueField(event: CGEventRef, field: u32, value: i64);
    fn CGEventCreateScrollWheelEvent2(
        source: CGEventSourceRef,
        units: u32,
        wheel_count: u32,
        wheel1: i32,
        wheel2: i32,
        wheel3: i32,
    ) -> CGEventRef;
    fn CGEventPost(tap: u32, event: CGEventRef);
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: CFTypeRef) -> bool;

    fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFTypeRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: CFTypeRef,
        value: CFTypeRef,
    ) -> AXError;
    fn AXUIElementCopyActionNames(element: AXUIElementRef, names: *mut CFTypeRef) -> AXError;
    fn AXUIElementPerformAction(element: AXUIElementRef, action: CFTypeRef) -> AXError;
    fn AXValueGetValue(value: AXValueRef, the_type: AXValueType, value_ptr: *mut c_void) -> bool;
    fn _AXUIElementGetWindow(element: AXUIElementRef, window_id: *mut CGWindowID) -> AXError;
}

type AXValueRef = CFTypeRef;

// ---------------------------------------------------------------------------
// ScreenCaptureKit Persistent Stream Bridge (src/backend/macos_sck.m)
// ---------------------------------------------------------------------------

type DevshellSckFrameCallback = extern "C" fn(
    user_ctx: *mut c_void,
    width: u32,
    height: u32,
    scale: f32,
    jpeg_data: *const u8,
    jpeg_len: usize,
);

extern "C" {
    fn devshell_sck_start(
        fps: u32,
        cb: DevshellSckFrameCallback,
        user_ctx: *mut c_void,
    ) -> *mut c_void;
    fn devshell_sck_stop(handle: *mut c_void);
}

struct SckFrameSlot {
    latest: StdMutex<Option<(u32, u32, f32, Vec<u8>)>>,
    notify: Notify,
}

struct SckActiveStream {
    handle: usize,
    ctx_ptr: usize,
}

extern "C" fn on_sck_frame(
    user_ctx: *mut c_void,
    width: u32,
    height: u32,
    scale: f32,
    jpeg_data: *const u8,
    jpeg_len: usize,
) {
    if user_ctx.is_null() || jpeg_data.is_null() || jpeg_len == 0 {
        return;
    }
    unsafe {
        let slot = &*(user_ctx as *const SckFrameSlot);
        let bytes = std::slice::from_raw_parts(jpeg_data, jpeg_len).to_vec();
        if let Ok(mut guard) = slot.latest.lock() {
            *guard = Some((width, height, scale, bytes));
        }
        slot.notify.notify_one();
    }
}

// ---------------------------------------------------------------------------
// RAII CoreFoundation Handle
// ---------------------------------------------------------------------------

struct CfRef(CFTypeRef);

unsafe impl Send for CfRef {}
unsafe impl Sync for CfRef {}

impl CfRef {
    unsafe fn from_owned(ptr: CFTypeRef) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(ptr))
        }
    }

    unsafe fn from_borrowed(ptr: CFTypeRef) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(CFRetain(ptr)))
        }
    }

    fn as_ptr(&self) -> CFTypeRef {
        self.0
    }
}

impl Clone for CfRef {
    fn clone(&self) -> Self {
        unsafe { Self(CFRetain(self.0)) }
    }
}

impl Drop for CfRef {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) };
        }
    }
}

fn cf_string(s: &str) -> CfRef {
    unsafe {
        let ptr = CFStringCreateWithBytes(
            ptr::null(),
            s.as_ptr(),
            s.len() as CFIndex,
            K_CF_STRING_ENCODING_UTF8,
            0,
        );
        CfRef::from_owned(ptr).expect("CFStringCreateWithBytes failed")
    }
}

fn cf_to_string(ptr: CFTypeRef) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(ptr) != CFStringGetTypeID() {
            return None;
        }
        let len = CFStringGetLength(ptr);
        let max_size = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
        if max_size <= 0 {
            return Some(String::new());
        }
        let mut buf = vec![0u8; max_size as usize];
        if CFStringGetCString(
            ptr,
            buf.as_mut_ptr() as *mut c_char,
            max_size,
            K_CF_STRING_ENCODING_UTF8,
        ) != 0
        {
            let cstr = CStr::from_ptr(buf.as_ptr() as *const c_char);
            return Some(cstr.to_string_lossy().into_owned());
        }
        None
    }
}

fn cf_to_i64(ptr: CFTypeRef) -> Option<i64> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(ptr) != CFNumberGetTypeID() {
            return None;
        }
        let mut val: i64 = 0;
        if CFNumberGetValue(
            ptr,
            K_CF_NUMBER_SINT64_TYPE,
            (&mut val as *mut i64) as *mut c_void,
        ) != 0
        {
            return Some(val);
        }
        let mut val32: i32 = 0;
        if CFNumberGetValue(
            ptr,
            K_CF_NUMBER_SINT32_TYPE,
            (&mut val32 as *mut i32) as *mut c_void,
        ) != 0
        {
            return Some(val32 as i64);
        }
        let mut fval: f64 = 0.0;
        if CFNumberGetValue(
            ptr,
            K_CF_NUMBER_FLOAT64_TYPE,
            (&mut fval as *mut f64) as *mut c_void,
        ) != 0
        {
            return Some(fval.round() as i64);
        }
        None
    }
}

fn cf_to_bool(ptr: CFTypeRef) -> Option<bool> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(ptr) == CFBooleanGetTypeID() {
            return Some(CFBooleanGetValue(ptr) != 0);
        }
        cf_to_i64(ptr).map(|v| v != 0)
    }
}

fn dict_get(dict: CFTypeRef, key: &str) -> CFTypeRef {
    let k = cf_string(key);
    unsafe { CFDictionaryGetValue(dict, k.as_ptr()) }
}

// ---------------------------------------------------------------------------
// AXUIElement helpers
// ---------------------------------------------------------------------------

fn ax_copy_attr(elem: AXUIElementRef, attr: &str) -> Option<CfRef> {
    let key = cf_string(attr);
    let mut out: CFTypeRef = ptr::null();
    let err = unsafe { AXUIElementCopyAttributeValue(elem, key.as_ptr(), &mut out) };
    if err == K_AX_ERROR_SUCCESS {
        unsafe { CfRef::from_owned(out) }
    } else {
        None
    }
}

fn ax_attr_string(elem: AXUIElementRef, attr: &str) -> Option<String> {
    let val = ax_copy_attr(elem, attr)?;
    cf_to_string(val.as_ptr())
}

fn ax_attr_bool(elem: AXUIElementRef, attr: &str) -> Option<bool> {
    let val = ax_copy_attr(elem, attr)?;
    cf_to_bool(val.as_ptr())
}

fn ax_attr_value_json(elem: AXUIElementRef, attr: &str) -> Value {
    let Some(val) = ax_copy_attr(elem, attr) else {
        return Value::Null;
    };
    let ptr = val.as_ptr();
    if let Some(s) = cf_to_string(ptr) {
        return Value::String(s);
    }
    unsafe {
        if CFGetTypeID(ptr) == CFBooleanGetTypeID() {
            return Value::Bool(CFBooleanGetValue(ptr) != 0);
        }
        if CFGetTypeID(ptr) == CFNumberGetTypeID() {
            let mut fval: f64 = 0.0;
            if CFNumberGetValue(
                ptr,
                K_CF_NUMBER_FLOAT64_TYPE,
                (&mut fval as *mut f64) as *mut c_void,
            ) != 0
            {
                if fval.fract() == 0.0 && fval.abs() <= (i64::MAX as f64) {
                    return json!(fval as i64);
                }
                return json!(fval);
            }
        }
    }
    Value::Null
}

fn ax_attr_bounds(elem: AXUIElementRef) -> Option<(f64, f64, f64, f64)> {
    let pos_val = ax_copy_attr(elem, "AXPosition")?;
    let size_val = ax_copy_attr(elem, "AXSize")?;
    let mut pt = CGPoint::default();
    let mut sz = CGSize::default();
    let ok_pt = unsafe {
        AXValueGetValue(
            pos_val.as_ptr(),
            K_AX_VALUE_TYPE_CG_POINT,
            (&mut pt as *mut CGPoint) as *mut c_void,
        )
    };
    let ok_sz = unsafe {
        AXValueGetValue(
            size_val.as_ptr(),
            K_AX_VALUE_TYPE_CG_SIZE,
            (&mut sz as *mut CGSize) as *mut c_void,
        )
    };
    if ok_pt && ok_sz {
        Some((pt.x, pt.y, sz.width, sz.height))
    } else {
        None
    }
}

fn ax_action_names(elem: AXUIElementRef) -> Vec<String> {
    let mut names_ref: CFTypeRef = ptr::null();
    let err = unsafe { AXUIElementCopyActionNames(elem, &mut names_ref) };
    if err != K_AX_ERROR_SUCCESS || names_ref.is_null() {
        return Vec::new();
    }
    let Some(arr) = (unsafe { CfRef::from_owned(names_ref) }) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    unsafe {
        if CFGetTypeID(arr.as_ptr()) == CFArrayGetTypeID() {
            let count = CFArrayGetCount(arr.as_ptr());
            for i in 0..count {
                let item = CFArrayGetValueAtIndex(arr.as_ptr(), i);
                if let Some(s) = cf_to_string(item) {
                    out.push(s);
                }
            }
        }
    }
    out
}

fn ax_window_id(elem: AXUIElementRef) -> Option<u32> {
    let mut wid: CGWindowID = 0;
    let err = unsafe { _AXUIElementGetWindow(elem, &mut wid) };
    if err == K_AX_ERROR_SUCCESS && wid != 0 {
        Some(wid)
    } else {
        None
    }
}

fn normalize_ax_role(raw: &str) -> String {
    let stripped = raw.strip_prefix("AX").unwrap_or(raw);
    let mut out = String::with_capacity(stripped.len() + 4);
    for (i, ch) in stripped.chars().enumerate() {
        if ch.is_uppercase() {
            if i > 0 {
                out.push('_');
            }
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Cached Observe State & Viewer Input State
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct CachedAxElement {
    index: u64,
    element: CfRef,
    role: String,
    name: String,
    bounds: Option<(f64, f64, f64, f64)>,
}

#[derive(Default)]
struct MacViewerInput {
    held_buttons: HashSet<String>,
    held_keycodes: HashSet<u16>,
    held_flags: u64,
    last_pos: (f64, f64),
}

impl MacViewerInput {
    fn has_held_input(&self) -> bool {
        !self.held_buttons.is_empty() || !self.held_keycodes.is_empty()
    }

    fn update_modifier(&mut self, keycode: u16, is_down: bool) {
        let mask = modifier_mask_for_keycode(keycode);
        if mask == 0 {
            return;
        }
        if is_down {
            self.held_flags |= mask;
        } else {
            // Keep the flag set if the opposite left/right modifier is still held.
            let still_held = self
                .held_keycodes
                .iter()
                .any(|&kc| modifier_mask_for_keycode(kc) == mask);
            if !still_held {
                self.held_flags &= !mask;
            }
        }
    }
}

pub(crate) fn modifier_mask_for_keycode(keycode: u16) -> u64 {
    match keycode {
        0x37 | 0x36 => K_CG_EVENT_FLAG_MASK_COMMAND,
        0x38 | 0x3C => K_CG_EVENT_FLAG_MASK_SHIFT,
        0x3A | 0x3D => K_CG_EVENT_FLAG_MASK_ALTERNATE,
        0x3B | 0x3E => K_CG_EVENT_FLAG_MASK_CONTROL,
        _ => 0,
    }
}

pub struct MacosDesktopBackend {
    cached_elements: StdMutex<Vec<CachedAxElement>>,
    viewer_input: StdMutex<MacViewerInput>,
    cast_seq: AtomicU64,
    sck_slot: Arc<SckFrameSlot>,
    sck_stream: StdMutex<Option<SckActiveStream>>,
}

impl Drop for MacosDesktopBackend {
    fn drop(&mut self) {
        self.stop_sck_sync();
    }
}

#[derive(Debug, Clone)]
struct MacWindowRecord {
    id: u32,
    pid: i32,
    app: String,
    title: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn list_windows_native() -> Vec<MacWindowRecord> {
    let raw = unsafe {
        CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            K_CG_NULL_WINDOW_ID,
        )
    };
    let Some(arr) = (unsafe { CfRef::from_owned(raw) }) else {
        return Vec::new();
    };
    let mut windows = Vec::new();
    let ax_trusted = unsafe { AXIsProcessTrusted() };
    let mut ax_title_cache: HashMap<i32, HashMap<u32, String>> = HashMap::new();
    unsafe {
        if CFGetTypeID(arr.as_ptr()) != CFArrayGetTypeID() {
            return windows;
        }
        let count = CFArrayGetCount(arr.as_ptr());
        for i in 0..count {
            let dict = CFArrayGetValueAtIndex(arr.as_ptr(), i);
            if dict.is_null() || CFGetTypeID(dict) != CFDictionaryGetTypeID() {
                continue;
            }
            let layer = cf_to_i64(dict_get(dict, "kCGWindowLayer")).unwrap_or(-1);
            if layer != 0 {
                continue;
            }
            let id = cf_to_i64(dict_get(dict, "kCGWindowNumber")).unwrap_or(0) as u32;
            let pid = cf_to_i64(dict_get(dict, "kCGWindowOwnerPID")).unwrap_or(0) as i32;
            if id == 0 || pid <= 0 {
                continue;
            }
            let app = cf_to_string(dict_get(dict, "kCGWindowOwnerName")).unwrap_or_default();
            let mut title = cf_to_string(dict_get(dict, "kCGWindowName")).unwrap_or_default();
            if title.is_empty() && ax_trusted {
                let per_pid = ax_title_cache.entry(pid).or_insert_with(|| {
                    let mut map = HashMap::new();
                    if let Some(app_elem) = CfRef::from_owned(AXUIElementCreateApplication(pid)) {
                        if let Some(win_arr) = ax_copy_attr(app_elem.as_ptr(), "AXWindows") {
                            if CFGetTypeID(win_arr.as_ptr()) == CFArrayGetTypeID() {
                                let wcount = CFArrayGetCount(win_arr.as_ptr());
                                for wi in 0..wcount {
                                    let wptr = CFArrayGetValueAtIndex(win_arr.as_ptr(), wi);
                                    if let (Some(wid), Some(ax_t)) =
                                        (ax_window_id(wptr), ax_attr_string(wptr, "AXTitle"))
                                    {
                                        if !ax_t.is_empty() {
                                            map.insert(wid, ax_t);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    map
                });
                if let Some(ax_t) = per_pid.get(&id) {
                    title = ax_t.clone();
                }
            }
            let bounds_dict = dict_get(dict, "kCGWindowBounds");
            let mut rect = CGRect::default();
            if !bounds_dict.is_null() {
                CGRectMakeWithDictionaryRepresentation(bounds_dict, &mut rect);
            }
            if rect.size.width < 10.0 || rect.size.height < 10.0 {
                continue;
            }
            windows.push(MacWindowRecord {
                id,
                pid,
                app,
                title,
                x: rect.origin.x,
                y: rect.origin.y,
                width: rect.size.width,
                height: rect.size.height,
            });
        }
    }
    windows
}

fn read_displays_native() -> Value {
    let mut ids = [0 as CGDirectDisplayID; 16];
    let mut count: u32 = 0;
    let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if err != 0 || count == 0 {
        return json!([]);
    }
    let main_id = unsafe { CGMainDisplayID() };
    let mut out = Vec::with_capacity(count as usize);
    for (idx, &did) in ids.iter().take(count as usize).enumerate() {
        let bounds = unsafe { CGDisplayBounds(did) };
        let scale = unsafe {
            let mode = CGDisplayCopyDisplayMode(did);
            if mode.is_null() {
                1.0
            } else {
                let logical_w = CGDisplayModeGetWidth(mode) as f64;
                let pixel_w = CGDisplayModeGetPixelWidth(mode) as f64;
                CGDisplayModeRelease(mode);
                if logical_w > 0.0 && pixel_w > 0.0 {
                    (pixel_w / logical_w * 100.0).round() / 100.0
                } else {
                    1.0
                }
            }
        };
        out.push(json!({
            "id": did.to_string(),
            "name": format!("Display {}", idx + 1),
            "x": bounds.origin.x.round() as i64,
            "y": bounds.origin.y.round() as i64,
            "width": bounds.size.width.round() as u64,
            "height": bounds.size.height.round() as u64,
            "scale": scale,
            "primary": did == main_id,
        }));
    }
    Value::Array(out)
}

fn focused_application_element() -> Option<CfRef> {
    let sys = unsafe { CfRef::from_owned(AXUIElementCreateSystemWide()) }?;
    ax_copy_attr(sys.as_ptr(), "AXFocusedApplication")
}

fn find_ax_window(
    window_id_filter: Option<&str>,
) -> Result<(CfRef, Option<u32>, String, String), String> {
    if !unsafe { AXIsProcessTrusted() } {
        return Err(
            "macOS Accessibility permission (AXIsProcessTrusted) is not granted for this process."
                .to_string(),
        );
    }

    if let Some(raw_wid) = window_id_filter {
        let target_wid = raw_wid
            .parse::<u32>()
            .map_err(|_| format!("invalid macOS windowId: {raw_wid}"))?;
        let windows = list_windows_native();
        let rec = windows
            .into_iter()
            .find(|w| w.id == target_wid)
            .ok_or_else(|| format!("window {target_wid} not found"))?;
        let app_elem = unsafe { CfRef::from_owned(AXUIElementCreateApplication(rec.pid)) }
            .ok_or_else(|| format!("failed to open AXUIElement for pid {}", rec.pid))?;
        if let Some(win_arr) = ax_copy_attr(app_elem.as_ptr(), "AXWindows") {
            unsafe {
                if CFGetTypeID(win_arr.as_ptr()) == CFArrayGetTypeID() {
                    let count = CFArrayGetCount(win_arr.as_ptr());
                    let mut fallback_title_match: Option<CfRef> = None;
                    for i in 0..count {
                        let wptr = CFArrayGetValueAtIndex(win_arr.as_ptr(), i);
                        if ax_window_id(wptr) == Some(target_wid) {
                            if let Some(owned) = CfRef::from_borrowed(wptr) {
                                let title = ax_attr_string(owned.as_ptr(), "AXTitle")
                                    .unwrap_or_else(|| rec.title.clone());
                                return Ok((owned, Some(target_wid), rec.app, title));
                            }
                        }
                        if fallback_title_match.is_none() && !rec.title.is_empty() {
                            if ax_attr_string(wptr, "AXTitle").as_deref()
                                == Some(rec.title.as_str())
                            {
                                fallback_title_match = CfRef::from_borrowed(wptr);
                            }
                        }
                    }
                    if let Some(owned) = fallback_title_match {
                        return Ok((owned, Some(target_wid), rec.app, rec.title));
                    }
                }
            }
        }
        return Ok((app_elem, Some(target_wid), rec.app, rec.title));
    }

    // Default: focused application's focused window (or first window)
    if let Some(app_elem) = focused_application_element() {
        let app_title = ax_attr_string(app_elem.as_ptr(), "AXTitle").unwrap_or_default();
        if let Some(win) = ax_copy_attr(app_elem.as_ptr(), "AXFocusedWindow")
            .or_else(|| ax_copy_attr(app_elem.as_ptr(), "AXMainWindow"))
        {
            let wid = ax_window_id(win.as_ptr());
            let title = ax_attr_string(win.as_ptr(), "AXTitle").unwrap_or_default();
            return Ok((win, wid, app_title, title));
        }
        return Ok((app_elem, None, app_title, String::new()));
    }

    // Fallback: when SystemWide has no focused app (e.g. desktop/transition),
    // observe the frontmost on-screen layer-0 window.
    if let Some(top) = list_windows_native().into_iter().next() {
        let wid_str = top.id.to_string();
        return find_ax_window(Some(&wid_str));
    }

    Err("no focused macOS application or visible window found".to_string())
}

fn walk_ax_tree(
    root: &CfRef,
    max_depth: usize,
    max_nodes: usize,
) -> (Vec<Value>, Vec<CachedAxElement>) {
    let mut json_nodes = Vec::new();
    let mut cached = Vec::new();
    let mut stack: Vec<(CfRef, usize)> = vec![(root.clone(), 0)];
    let mut next_index: u64 = 1;

    while let Some((node, depth)) = stack.pop() {
        if json_nodes.len() >= max_nodes {
            break;
        }
        let raw_role =
            ax_attr_string(node.as_ptr(), "AXRole").unwrap_or_else(|| "AXUnknown".into());
        let role = normalize_ax_role(&raw_role);
        let subrole = ax_attr_string(node.as_ptr(), "AXSubrole").filter(|s| !s.is_empty());
        let title = ax_attr_string(node.as_ptr(), "AXTitle");
        let desc = ax_attr_string(node.as_ptr(), "AXDescription");
        let label = ax_attr_string(node.as_ptr(), "AXLabel");
        let value = ax_attr_value_json(node.as_ptr(), "AXValue");
        let placeholder =
            ax_attr_string(node.as_ptr(), "AXPlaceholderValue").filter(|s| !s.is_empty());
        let name = title
            .filter(|s| !s.is_empty())
            .or_else(|| desc.filter(|s| !s.is_empty()))
            .or_else(|| label.filter(|s| !s.is_empty()))
            .unwrap_or_default();
        let bounds = ax_attr_bounds(node.as_ptr());
        let enabled = ax_attr_bool(node.as_ptr(), "AXEnabled").unwrap_or(true);
        let focused = ax_attr_bool(node.as_ptr(), "AXFocused").unwrap_or(false);
        let selected = ax_attr_bool(node.as_ptr(), "AXSelected");
        let actions = ax_action_names(node.as_ptr());

        let has_value = match &value {
            Value::Null => false,
            Value::String(s) => !s.is_empty(),
            _ => true,
        };
        let interesting = depth == 0
            || !name.is_empty()
            || has_value
            || !actions.is_empty()
            || matches!(
                role.as_str(),
                "button"
                    | "text_field"
                    | "text_area"
                    | "check_box"
                    | "radio_button"
                    | "pop_up_button"
                    | "combo_box"
                    | "menu_item"
                    | "tab_group"
                    | "link"
                    | "slider"
                    | "window"
            );

        if interesting {
            let idx = next_index;
            next_index += 1;
            let bounds_json = bounds.map(|(x, y, w, h)| {
                json!({
                    "x": x.round() as i64,
                    "y": y.round() as i64,
                    "width": w.round() as i64,
                    "height": h.round() as i64,
                })
            });
            let mut node_obj = json!({
                "index": idx,
                "ref": format!("e{idx}"),
                "role": role,
                "rawRole": raw_role,
                "name": name,
                "value": value,
                "bounds": bounds_json,
                "enabled": enabled,
                "focused": focused,
                "actions": actions,
                "depth": depth,
            });
            if let Some(map) = node_obj.as_object_mut() {
                if let Some(sr) = subrole {
                    map.insert("subrole".to_string(), Value::String(sr));
                }
                if let Some(ph) = placeholder {
                    map.insert("placeholder".to_string(), Value::String(ph));
                }
                if let Some(sel) = selected {
                    map.insert("selected".to_string(), Value::Bool(sel));
                }
            }
            json_nodes.push(node_obj);
            cached.push(CachedAxElement {
                index: idx,
                element: node.clone(),
                role,
                name,
                bounds,
            });
        }

        if depth < max_depth {
            if let Some(children) = ax_copy_attr(node.as_ptr(), "AXChildren") {
                unsafe {
                    if CFGetTypeID(children.as_ptr()) == CFArrayGetTypeID() {
                        let count = CFArrayGetCount(children.as_ptr());
                        // Push in reverse so DFS visits children in natural order
                        for i in (0..count).rev() {
                            let child = CFArrayGetValueAtIndex(children.as_ptr(), i);
                            if let Some(owned) = CfRef::from_borrowed(child) {
                                stack.push((owned, depth + 1));
                            }
                        }
                    }
                }
            }
        }
    }

    (json_nodes, cached)
}

// ---------------------------------------------------------------------------
// CoreGraphics Mouse & Keyboard Synthesis
// ---------------------------------------------------------------------------

fn post_mouse_event_with_flags(
    event_type: u32,
    button: u32,
    x: f64,
    y: f64,
    click_state: i64,
    flags: u64,
) -> Result<(), String> {
    let pt = CGPoint { x, y };
    unsafe {
        let ev = CGEventCreateMouseEvent(ptr::null(), event_type, pt, button);
        if ev.is_null() {
            return Err("CGEventCreateMouseEvent failed".to_string());
        }
        if click_state > 0 {
            CGEventSetIntegerValueField(ev, K_CG_MOUSE_EVENT_CLICK_STATE, click_state);
        }
        if flags != 0 {
            CGEventSetFlags(ev, flags);
        }
        CGEventPost(K_CG_HID_EVENT_TAP, ev);
        CFRelease(ev as CFTypeRef);
    }
    Ok(())
}

fn post_mouse_event(
    event_type: u32,
    button: u32,
    x: f64,
    y: f64,
    click_state: i64,
) -> Result<(), String> {
    post_mouse_event_with_flags(event_type, button, x, y, click_state, 0)
}

fn button_spec(button: &str) -> (u32, u32, u32, u32) {
    match button.to_lowercase().as_str() {
        "right" => (
            K_CG_MOUSE_BUTTON_RIGHT,
            K_CG_EVENT_RIGHT_MOUSE_DOWN,
            K_CG_EVENT_RIGHT_MOUSE_UP,
            K_CG_EVENT_RIGHT_MOUSE_DRAGGED,
        ),
        "middle" => (
            K_CG_MOUSE_BUTTON_CENTER,
            K_CG_EVENT_OTHER_MOUSE_DOWN,
            K_CG_EVENT_OTHER_MOUSE_UP,
            K_CG_EVENT_OTHER_MOUSE_DRAGGED,
        ),
        _ => (
            K_CG_MOUSE_BUTTON_LEFT,
            K_CG_EVENT_LEFT_MOUSE_DOWN,
            K_CG_EVENT_LEFT_MOUSE_UP,
            K_CG_EVENT_LEFT_MOUSE_DRAGGED,
        ),
    }
}

fn send_click_native(x: f64, y: f64, button: &str, count: u64) -> Result<(), String> {
    let (cg_btn, down_ty, up_ty, _) = button_spec(button);
    let clicks = count.clamp(1, 3);
    post_mouse_event(K_CG_EVENT_MOUSE_MOVED, cg_btn, x, y, 0)?;
    for c in 1..=clicks {
        post_mouse_event(down_ty, cg_btn, x, y, c as i64)?;
        std::thread::sleep(Duration::from_millis(12));
        post_mouse_event(up_ty, cg_btn, x, y, c as i64)?;
        if c < clicks {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    Ok(())
}

fn send_drag_native(sx: f64, sy: f64, ex: f64, ey: f64, button: &str) -> Result<(), String> {
    let (cg_btn, down_ty, up_ty, drag_ty) = button_spec(button);
    post_mouse_event(K_CG_EVENT_MOUSE_MOVED, cg_btn, sx, sy, 0)?;
    std::thread::sleep(Duration::from_millis(10));
    post_mouse_event(down_ty, cg_btn, sx, sy, 1)?;
    let steps = 12;
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let cx = sx + (ex - sx) * t;
        let cy = sy + (ey - sy) * t;
        std::thread::sleep(Duration::from_millis(10));
        post_mouse_event(drag_ty, cg_btn, cx, cy, 0)?;
    }
    std::thread::sleep(Duration::from_millis(10));
    post_mouse_event(up_ty, cg_btn, ex, ey, 1)?;
    Ok(())
}

fn send_scroll_native(x: Option<f64>, y: Option<f64>, dx: f64, dy: f64) -> Result<(), String> {
    if let (Some(px), Some(py)) = (x, y) {
        post_mouse_event(K_CG_EVENT_MOUSE_MOVED, K_CG_MOUSE_BUTTON_LEFT, px, py, 0)?;
    }
    // CoreGraphics scroll wheel: positive wheel1 scrolls UP, negative scrolls DOWN.
    let lines_y = if dy.abs() > 0.0 {
        let mag = ((dy.abs() / 40.0).ceil() as i32).clamp(1, 20);
        if dy > 0.0 {
            -mag
        } else {
            mag
        }
    } else {
        0
    };
    let lines_x = if dx.abs() > 0.0 {
        let mag = ((dx.abs() / 40.0).ceil() as i32).clamp(1, 20);
        if dx > 0.0 {
            -mag
        } else {
            mag
        }
    } else {
        0
    };
    unsafe {
        let ev = CGEventCreateScrollWheelEvent2(
            ptr::null(),
            K_CG_SCROLL_EVENT_UNIT_LINE,
            2,
            lines_y,
            lines_x,
            0,
        );
        if ev.is_null() {
            return Err("CGEventCreateScrollWheelEvent2 failed".to_string());
        }
        CGEventPost(K_CG_HID_EVENT_TAP, ev);
        CFRelease(ev as CFTypeRef);
    }
    Ok(())
}

fn post_key_event(keycode: u16, flags: u64, key_down: bool) -> Result<(), String> {
    unsafe {
        let ev = CGEventCreateKeyboardEvent(ptr::null(), keycode, key_down);
        if ev.is_null() {
            return Err("CGEventCreateKeyboardEvent failed".to_string());
        }
        if flags != 0 {
            CGEventSetFlags(ev, flags);
        }
        CGEventPost(K_CG_HID_EVENT_TAP, ev);
        CFRelease(ev as CFTypeRef);
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TypeSegment<'a> {
    Text(&'a str),
    Return,
    Tab,
}

pub(crate) fn split_type_segments(text: &str) -> Vec<TypeSegment<'_>> {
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
                if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    i += 2;
                } else {
                    i += 1;
                }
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

fn send_unicode_text_native(text: &str) -> Result<(), String> {
    for seg in split_type_segments(text) {
        match seg {
            TypeSegment::Return => {
                post_key_event(0x24, 0, true)?;
                std::thread::sleep(Duration::from_millis(8));
                post_key_event(0x24, 0, false)?;
                std::thread::sleep(Duration::from_millis(8));
            }
            TypeSegment::Tab => {
                post_key_event(0x30, 0, true)?;
                std::thread::sleep(Duration::from_millis(8));
                post_key_event(0x30, 0, false)?;
                std::thread::sleep(Duration::from_millis(8));
            }
            TypeSegment::Text(slice) => {
                let utf16: Vec<u16> = slice.encode_utf16().collect();
                // CGEventKeyboardSetUnicodeString safely supports chunks up to ~20 UTF-16 code units.
                for chunk in utf16.chunks(16) {
                    unsafe {
                        let down = CGEventCreateKeyboardEvent(ptr::null(), 0, true);
                        if down.is_null() {
                            return Err("CGEventCreateKeyboardEvent (down) failed".to_string());
                        }
                        CGEventKeyboardSetUnicodeString(down, chunk.len(), chunk.as_ptr());
                        CGEventPost(K_CG_HID_EVENT_TAP, down);
                        CFRelease(down as CFTypeRef);

                        let up = CGEventCreateKeyboardEvent(ptr::null(), 0, false);
                        if !up.is_null() {
                            CGEventKeyboardSetUnicodeString(up, chunk.len(), chunk.as_ptr());
                            CGEventPost(K_CG_HID_EVENT_TAP, up);
                            CFRelease(up as CFTypeRef);
                        }
                    }
                    std::thread::sleep(Duration::from_millis(4));
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn map_macos_keycode(name: &str) -> Option<u16> {
    let key = name.trim();
    // Support DOM KeyboardEvent.code (KeyA, Digit0, ArrowUp, etc.) and friendly names.
    if let Some(ch) = key.strip_prefix("Key") {
        if ch.len() == 1 {
            return map_macos_keycode(ch);
        }
    }
    if let Some(d) = key.strip_prefix("Digit") {
        if d.len() == 1 {
            return map_macos_keycode(d);
        }
    }
    match key.to_lowercase().as_str() {
        "a" => Some(0x00),
        "s" => Some(0x01),
        "d" => Some(0x02),
        "f" => Some(0x03),
        "h" => Some(0x04),
        "g" => Some(0x05),
        "z" => Some(0x06),
        "x" => Some(0x07),
        "c" => Some(0x08),
        "v" => Some(0x09),
        "b" => Some(0x0B),
        "q" => Some(0x0C),
        "w" => Some(0x0D),
        "e" => Some(0x0E),
        "r" => Some(0x0F),
        "y" => Some(0x10),
        "t" => Some(0x11),
        "1" => Some(0x12),
        "2" => Some(0x13),
        "3" => Some(0x14),
        "4" => Some(0x15),
        "6" => Some(0x16),
        "5" => Some(0x17),
        "=" | "equal" => Some(0x18),
        "9" => Some(0x19),
        "7" => Some(0x1A),
        "-" | "minus" => Some(0x1B),
        "8" => Some(0x1C),
        "0" => Some(0x1D),
        "]" | "bracketright" => Some(0x1E),
        "o" => Some(0x1F),
        "u" => Some(0x20),
        "[" | "bracketleft" => Some(0x21),
        "i" => Some(0x22),
        "p" => Some(0x23),
        "return" | "enter" => Some(0x24),
        "l" => Some(0x25),
        "j" => Some(0x26),
        "'" | "quote" => Some(0x27),
        "k" => Some(0x28),
        ";" | "semicolon" => Some(0x29),
        "\\" | "backslash" => Some(0x2A),
        "," | "comma" => Some(0x2B),
        "/" | "slash" => Some(0x2C),
        "n" => Some(0x2D),
        "m" => Some(0x2E),
        "." | "period" => Some(0x2F),
        "tab" => Some(0x30),
        " " | "space" => Some(0x31),
        "`" | "backquote" => Some(0x32),
        "backspace" | "bspace" => Some(0x33),
        "escape" | "esc" => Some(0x35),
        "meta" | "metaleft" | "command" | "cmd" | "super" | "super_l" => Some(0x37),
        "shift" | "shiftleft" | "shift_l" => Some(0x38),
        "capslock" => Some(0x39),
        "alt" | "altleft" | "option" | "alt_l" => Some(0x3A),
        "control" | "controlleft" | "ctrl" | "control_l" => Some(0x3B),
        "shiftright" | "shift_r" => Some(0x3C),
        "altright" | "alt_r" => Some(0x3D),
        "controlright" | "control_r" => Some(0x3E),
        "metaright" => Some(0x36),
        "f1" => Some(0x7A),
        "f2" => Some(0x78),
        "f3" => Some(0x63),
        "f4" => Some(0x76),
        "f5" => Some(0x60),
        "f6" => Some(0x61),
        "f7" => Some(0x62),
        "f8" => Some(0x64),
        "f9" => Some(0x65),
        "f10" => Some(0x6D),
        "f11" => Some(0x67),
        "f12" => Some(0x6F),
        "home" => Some(0x73),
        "pageup" | "page_up" | "prior" => Some(0x74),
        "delete" | "forwarddelete" => Some(0x75),
        "end" => Some(0x77),
        "pagedown" | "page_down" | "next" => Some(0x79),
        "left" | "arrowleft" => Some(0x7B),
        "right" | "arrowright" => Some(0x7C),
        "down" | "arrowdown" => Some(0x7D),
        "up" | "arrowup" => Some(0x7E),
        _ => None,
    }
}

pub(crate) fn parse_key_combo(combo: &str) -> Result<(u16, u64), String> {
    let mut flags: u64 = 0;
    let mut main_key: Option<u16> = None;
    let mut last_modifier_code: Option<u16> = None;
    for raw_part in combo.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        match part.to_lowercase().as_str() {
            "cmd" | "command" | "super" | "meta" | "super_l" => {
                flags |= K_CG_EVENT_FLAG_MASK_COMMAND;
                last_modifier_code = Some(0x37);
            }
            "ctrl" | "control" | "control_l" => {
                flags |= K_CG_EVENT_FLAG_MASK_CONTROL;
                last_modifier_code = Some(0x3B);
            }
            "alt" | "option" | "alt_l" => {
                flags |= K_CG_EVENT_FLAG_MASK_ALTERNATE;
                last_modifier_code = Some(0x3A);
            }
            "shift" | "shift_l" => {
                flags |= K_CG_EVENT_FLAG_MASK_SHIFT;
                last_modifier_code = Some(0x38);
            }
            _ => {
                let code = map_macos_keycode(part)
                    .ok_or_else(|| format!("unsupported macOS key in combo '{combo}': {part}"))?;
                main_key = Some(code);
            }
        }
    }
    let keycode = match main_key {
        Some(code) => code,
        None => {
            let mod_code =
                last_modifier_code.ok_or_else(|| format!("key combo '{combo}' is empty"))?;
            flags = 0;
            mod_code
        }
    };
    Ok((keycode, flags))
}

fn send_key_combo_native(combo: &str) -> Result<(), String> {
    let (keycode, flags) = parse_key_combo(combo)?;
    post_key_event(keycode, flags, true)?;
    std::thread::sleep(Duration::from_millis(12));
    post_key_event(keycode, flags, false)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// DesktopBackend Implementation for macOS
// ---------------------------------------------------------------------------

impl MacosDesktopBackend {
    fn stop_sck_sync(&self) {
        let active = self.sck_stream.lock().ok().and_then(|mut g| g.take());
        if let Some(stream) = active {
            unsafe {
                devshell_sck_stop(stream.handle as *mut c_void);
                let _ = Arc::from_raw(stream.ctx_ptr as *const SckFrameSlot);
            }
        }
        if let Ok(mut latest) = self.sck_slot.latest.lock() {
            *latest = None;
        }
    }

    fn temp_capture_path(&self, ext: &str) -> PathBuf {
        let seq = self.cast_seq.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "devshell-mac-cap-{}-{seq}.{ext}",
            std::process::id()
        ))
    }

    fn resolve_cached_element(&self, raw_ref: &str) -> Option<CachedAxElement> {
        let idx = parse_ref_index(raw_ref)?;
        let guard = self.cached_elements.lock().ok()?;
        guard.iter().find(|e| e.index == idx).cloned()
    }
}

impl DesktopBackend for MacosDesktopBackend {
    fn new() -> Self {
        Self {
            cached_elements: StdMutex::new(Vec::new()),
            viewer_input: StdMutex::new(MacViewerInput::default()),
            cast_seq: AtomicU64::new(1),
            sck_slot: Arc::new(SckFrameSlot {
                latest: StdMutex::new(None),
                notify: Notify::new(),
            }),
            sck_stream: StdMutex::new(None),
        }
    }

    fn probe(&self) -> Value {
        json!({
            "backend": "macos",
            "helperVersion": env!("CARGO_PKG_VERSION"),
            "rawViewerInput": true,
        })
    }

    async fn has_held_viewer_input(&self) -> bool {
        self.viewer_input
            .lock()
            .map(|v| v.has_held_input())
            .unwrap_or(false)
    }

    async fn release_viewer_input(&self) -> Result<(), String> {
        let (buttons, keys, pos) = {
            let mut guard = self
                .viewer_input
                .lock()
                .map_err(|_| "viewer input lock poisoned".to_string())?;
            let buttons: Vec<String> = guard.held_buttons.drain().collect();
            let keys: Vec<u16> = guard.held_keycodes.drain().collect();
            guard.held_flags = 0;
            let pos = guard.last_pos;
            (buttons, keys, pos)
        };
        tokio::task::spawn_blocking(move || {
            for b in buttons {
                let (cg_btn, _, up_ty, _) = button_spec(&b);
                let _ = post_mouse_event(up_ty, cg_btn, pos.0, pos.1, 1);
            }
            for kc in keys {
                let _ = post_key_event(kc, 0, false);
            }
        })
        .await
        .map_err(|e| format!("release viewer input task failed: {e}"))?;
        Ok(())
    }

    async fn doctor(&self) -> Result<Value, String> {
        let (ax_trusted, screen_ok, displays) = tokio::task::spawn_blocking(|| {
            let ax = unsafe { AXIsProcessTrusted() };
            let screen = unsafe { CGPreflightScreenCaptureAccess() };
            let displays = read_displays_native();
            (ax, screen, displays)
        })
        .await
        .map_err(|e| format!("doctor probe failed: {e}"))?;

        let screencapture_ok = std::path::Path::new("/usr/sbin/screencapture").exists();
        let mut blockers: Vec<String> = Vec::new();
        if !ax_trusted {
            blockers.push(
                "macOS Accessibility permission is not granted (System Settings -> Privacy & Security -> Accessibility)."
                    .to_string(),
            );
        }
        if !screen_ok {
            blockers.push(
                "macOS Screen Recording permission is not granted (System Settings -> Privacy & Security -> Screen & System Audio Recording)."
                    .to_string(),
            );
        }

        Ok(json!({
            "platform": {
                "os": "macos",
                "arch": std::env::consts::ARCH,
                "displays": displays,
            },
            "accessibility": {
                "backend": "AXUIElement",
                "ok": ax_trusted,
                "detail": if ax_trusted {
                    "AXIsProcessTrusted() == true"
                } else {
                    "AXIsProcessTrusted() == false; grant Accessibility access to the host process."
                },
            },
            "windowing": {
                "backend": "CoreGraphics",
                "can_list_windows": true,
                "can_focus_windows": ax_trusted,
            },
            "input": {
                "cgevent": {
                    "ok": ax_trusted,
                    "detail": if ax_trusted {
                        "Quartz CGEvent HID tap ready"
                    } else {
                        "Requires Accessibility permission to post CGEvent input"
                    },
                }
            },
            "screenshot": {
                "screen_recording_permission": screen_ok,
                "screencapture_cli": screencapture_ok,
                "ok": screen_ok && screencapture_ok,
            },
            "capabilities": {
                "observe": if ax_trusted { json!(["axuielement"]) } else { json!([]) },
                "input": if ax_trusted { json!(["cgevent"]) } else { json!([]) },
                "screenshot": if screen_ok && screencapture_ok { json!(["screencapturekit", "screencapture"]) } else { json!([]) },
                "clipboard": ["pbcopy", "pbpaste"],
            },
            "readiness": {
                "ready": ax_trusted && screen_ok && screencapture_ok,
                "can_observe": ax_trusted,
                "can_send_input": ax_trusted,
                "can_screenshot": screen_ok && screencapture_ok,
                "blockers": blockers,
            }
        }))
    }

    async fn setup_accessibility(&self) -> Result<Value, String> {
        let (ax_ok, screen_ok) = tokio::task::spawn_blocking(|| unsafe {
            let key = cf_string("AXTrustedCheckOptionPrompt");
            let keys = [key.as_ptr()];
            let values = [kCFBooleanTrue];
            let dict = CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                1,
                &kCFTypeDictionaryKeyCallBacks as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const c_void,
            );
            let ax = if !dict.is_null() {
                let res = AXIsProcessTrustedWithOptions(dict);
                CFRelease(dict);
                res
            } else {
                AXIsProcessTrusted()
            };
            let screen = if CGPreflightScreenCaptureAccess() {
                true
            } else {
                CGRequestScreenCaptureAccess()
            };
            (ax, screen)
        })
        .await
        .map_err(|e| format!("setupAccessibility failed: {e}"))?;

        Ok(json!({
            "ok": ax_ok && screen_ok,
            "accessibility": ax_ok,
            "screenRecording": screen_ok,
            "hint": "If either permission is false, approve it in macOS System Settings -> Privacy & Security (Accessibility and Screen & System Audio Recording) for the host terminal/sshd/worker process."
        }))
    }

    async fn displays(&self) -> Value {
        tokio::task::spawn_blocking(read_displays_native)
            .await
            .unwrap_or_else(|_| json!([]))
    }

    async fn windows(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let records = tokio::task::spawn_blocking(list_windows_native)
            .await
            .map_err(|e| format!("list windows failed: {e}"))?;
        let focused_wid = tokio::task::spawn_blocking(|| {
            focused_application_element()
                .and_then(|app| ax_copy_attr(app.as_ptr(), "AXFocusedWindow"))
                .and_then(|w| ax_window_id(w.as_ptr()))
        })
        .await
        .ok()
        .flatten();

        let windows: Vec<Value> = records
            .into_iter()
            .map(|w| {
                json!({
                    "id": w.id.to_string(),
                    "window_id": w.id.to_string(),
                    "app_id": w.app,
                    "app": w.app,
                    "title": w.title,
                    "pid": w.pid,
                    "focused": focused_wid == Some(w.id),
                    "bounds": {
                        "x": w.x.round() as i64,
                        "y": w.y.round() as i64,
                        "width": w.width.round() as i64,
                        "height": w.height.round() as i64,
                    }
                })
            })
            .collect();
        Ok(filter_windows(json!({ "windows": windows }), obj))
    }

    async fn focus(&self, window_id: &str) -> Result<Value, String> {
        let target_wid = window_id
            .parse::<u32>()
            .map_err(|_| format!("invalid macOS windowId: {window_id}"))?;
        let (pid, app_name) =
            tokio::task::spawn_blocking(move || -> Result<(i32, String), String> {
                let rec = list_windows_native()
                    .into_iter()
                    .find(|w| w.id == target_wid)
                    .ok_or_else(|| format!("window {target_wid} not found"))?;
                if unsafe { AXIsProcessTrusted() } {
                    if let Some(app_elem) =
                        unsafe { CfRef::from_owned(AXUIElementCreateApplication(rec.pid)) }
                    {
                        let front_attr = cf_string("AXFrontmost");
                        unsafe {
                            AXUIElementSetAttributeValue(
                                app_elem.as_ptr(),
                                front_attr.as_ptr(),
                                kCFBooleanTrue,
                            );
                        }
                        if let Some(win_arr) = ax_copy_attr(app_elem.as_ptr(), "AXWindows") {
                            unsafe {
                                if CFGetTypeID(win_arr.as_ptr()) == CFArrayGetTypeID() {
                                    let count = CFArrayGetCount(win_arr.as_ptr());
                                    let raise_act = cf_string("AXRaise");
                                    for i in 0..count {
                                        let wptr = CFArrayGetValueAtIndex(win_arr.as_ptr(), i);
                                        if ax_window_id(wptr) == Some(target_wid) {
                                            AXUIElementPerformAction(wptr, raise_act.as_ptr());
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                Ok((rec.pid, rec.app))
            })
            .await
            .map_err(|e| format!("focus task failed: {e}"))??;

        // Reinforce app activation via System Events when AXFrontmost alone doesn't switch Space.
        let mut cmd = Command::new("/usr/bin/osascript");
        cmd.args([
            "-e",
            &format!(
                "tell application \"System Events\" to set frontmost of first process whose unix id is {pid} to true"
            ),
        ])
        .kill_on_drop(true);
        let _ = tokio::time::timeout(Duration::from_secs(3), cmd.output()).await;

        Ok(json!({
            "ok": true,
            "windowId": target_wid.to_string(),
            "app": app_name,
            "pid": pid,
        }))
    }

    async fn observe(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let wid_filter = extract_window_id(obj);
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

        let (result_json, cached) = tokio::task::spawn_blocking(move || {
            let (root, wid, app, title) = find_ax_window(wid_filter.as_deref())?;
            let (elements, cached) = walk_ax_tree(&root, max_depth, max_nodes);
            let snapshot = json!({
                "backend": "macos-axuielement",
                "window": {
                    "id": wid.map(|v| v.to_string()),
                    "app": app,
                    "title": title,
                },
                "elementCount": elements.len(),
                "elements": elements,
            });
            Ok::<_, String>((snapshot, cached))
        })
        .await
        .map_err(|e| format!("observe task failed: {e}"))??;

        if let Ok(mut guard) = self.cached_elements.lock() {
            *guard = cached;
        }
        Ok(result_json)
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
        let value = obj.get("value").and_then(Value::as_str).map(String::from);

        let entry = self
            .resolve_cached_element(raw_ref)
            .ok_or_else(|| format!("element ref '{raw_ref}' not found; call observe() first"))?;

        let action_owned = action.to_string();
        tokio::task::spawn_blocking(move || {
            if action_owned == "setValue" || action_owned == "set_value" {
                let text = value.ok_or_else(|| "act setValue requires value".to_string())?;
                let attr = cf_string("AXValue");
                let cf_val = cf_string(&text);
                let err = unsafe {
                    AXUIElementSetAttributeValue(
                        entry.element.as_ptr(),
                        attr.as_ptr(),
                        cf_val.as_ptr(),
                    )
                };
                if err == K_AX_ERROR_SUCCESS {
                    return Ok(json!({ "ok": true, "ref": format!("e{}", entry.index), "action": "setValue" }));
                }
                return Err(format!("AXUIElementSetAttributeValue(AXValue) failed with AXError {err}"));
            }

            let ax_action = match action_owned.to_lowercase().as_str() {
                "press" | "click" => "AXPress",
                "confirm" => "AXConfirm",
                "cancel" => "AXCancel",
                "raise" | "focus" => "AXRaise",
                "showmenu" | "show_menu" => "AXShowMenu",
                "increment" => "AXIncrement",
                "decrement" => "AXDecrement",
                _ => action_owned.as_str(),
            };
            let cf_act = cf_string(ax_action);
            let err = unsafe { AXUIElementPerformAction(entry.element.as_ptr(), cf_act.as_ptr()) };
            if err == K_AX_ERROR_SUCCESS {
                return Ok(json!({
                    "ok": true,
                    "ref": format!("e{}", entry.index),
                    "action": ax_action,
                    "role": entry.role,
                    "name": entry.name,
                }));
            }
            // Fallback to coordinate click if AXPress is unsupported on a custom widget.
            if ax_action == "AXPress" {
                if let Some((x, y, w, h)) = entry.bounds {
                    send_click_native(x + w / 2.0, y + h / 2.0, "left", 1)?;
                    return Ok(json!({
                        "ok": true,
                        "ref": format!("e{}", entry.index),
                        "action": "click_fallback",
                        "x": (x + w / 2.0).round() as i64,
                        "y": (y + h / 2.0).round() as i64,
                    }));
                }
            }
            Err(format!("AXUIElementPerformAction({ax_action}) failed with AXError {err}"))
        })
        .await
        .map_err(|e| format!("act task failed: {e}"))?
    }

    async fn click(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let button = obj
            .get("button")
            .and_then(Value::as_str)
            .unwrap_or("left")
            .to_string();
        let count = obj.get("count").and_then(Value::as_u64).unwrap_or(1);

        let (x, y) = if let Some(raw_ref) = obj.get("ref").and_then(Value::as_str) {
            let entry = self.resolve_cached_element(raw_ref).ok_or_else(|| {
                format!("element ref '{raw_ref}' not found; call observe() first")
            })?;
            let (ex, ey, ew, eh) = entry
                .bounds
                .ok_or_else(|| format!("element ref '{raw_ref}' has no bounds"))?;
            (ex + ew / 2.0, ey + eh / 2.0)
        } else {
            let x = coord_i32(obj.get("x"))
                .ok_or_else(|| "click requires ref or x/y coordinates".to_string())?
                as f64;
            let y = coord_i32(obj.get("y"))
                .ok_or_else(|| "click requires ref or x/y coordinates".to_string())?
                as f64;
            (x, y)
        };

        tokio::task::spawn_blocking(move || send_click_native(x, y, &button, count))
            .await
            .map_err(|e| format!("click task failed: {e}"))??;

        Ok(json!({ "ok": true, "x": x.round() as i64, "y": y.round() as i64 }))
    }

    async fn drag(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let from = obj
            .get("from")
            .and_then(Value::as_object)
            .ok_or_else(|| "drag requires from".to_string())?;
        let to = obj
            .get("to")
            .and_then(Value::as_object)
            .ok_or_else(|| "drag requires to".to_string())?;
        let sx = coord_i32(from.get("x")).unwrap_or(0) as f64;
        let sy = coord_i32(from.get("y")).unwrap_or(0) as f64;
        let ex = coord_i32(to.get("x")).unwrap_or(0) as f64;
        let ey = coord_i32(to.get("y")).unwrap_or(0) as f64;
        let button = obj
            .get("button")
            .and_then(Value::as_str)
            .unwrap_or("left")
            .to_string();

        tokio::task::spawn_blocking(move || send_drag_native(sx, sy, ex, ey, &button))
            .await
            .map_err(|e| format!("drag task failed: {e}"))??;

        Ok(json!({ "ok": true }))
    }

    async fn scroll(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let dy = obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
        let dx = obj.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
        let x = coord_i32(obj.get("x")).map(|v| v as f64);
        let y = coord_i32(obj.get("y")).map(|v| v as f64);

        tokio::task::spawn_blocking(move || send_scroll_native(x, y, dx, dy))
            .await
            .map_err(|e| format!("scroll task failed: {e}"))??;

        Ok(json!({ "ok": true }))
    }

    async fn type_text(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let text = obj
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| "type requires text".to_string())?
            .to_string();
        let submit = obj.get("submit").and_then(Value::as_bool) == Some(true);

        if let Some(raw_ref) = obj.get("ref").and_then(Value::as_str) {
            if let Some(entry) = self.resolve_cached_element(raw_ref) {
                if let Some((x, y, w, h)) = entry.bounds {
                    let _ = tokio::task::spawn_blocking(move || {
                        send_click_native(x + w / 2.0, y + h / 2.0, "left", 1)
                    })
                    .await;
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
            }
        }

        tokio::task::spawn_blocking(move || {
            send_unicode_text_native(&text)?;
            if submit {
                std::thread::sleep(Duration::from_millis(15));
                send_key_combo_native("Return")?;
            }
            Ok::<_, String>(())
        })
        .await
        .map_err(|e| format!("type task failed: {e}"))??;

        Ok(json!({ "ok": true, "backend": "macos-cgevent" }))
    }

    async fn press_key(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let combo = obj
            .get("combo")
            .and_then(Value::as_str)
            .ok_or_else(|| "key requires combo".to_string())?
            .to_string();
        let combo_copy = combo.clone();
        tokio::task::spawn_blocking(move || send_key_combo_native(&combo_copy))
            .await
            .map_err(|e| format!("key task failed: {e}"))??;
        Ok(json!({ "ok": true, "key": combo }))
    }

    async fn capture_screenshot(&self, obj: &Map<String, Value>) -> Result<RawScreenshot, String> {
        let region = extract_region(obj)?;
        let screen_ok = tokio::task::spawn_blocking(|| unsafe { CGPreflightScreenCaptureAccess() })
            .await
            .unwrap_or(false);
        if !screen_ok {
            return Err(
                "macOS Screen Recording permission is not granted. Enable it in System Settings -> Privacy & Security -> Screen & System Audio Recording."
                    .to_string(),
            );
        }

        let tmp_guard = TempFileGuard(self.temp_capture_path("png"));
        let tmp_path = &tmp_guard.0;
        let mut cmd = Command::new("/usr/sbin/screencapture");
        cmd.arg("-x").arg("-t").arg("png");
        if let Some(wid) = extract_window_id(obj) {
            cmd.arg("-l").arg(wid);
        } else if let Some(display_id) = obj
            .get("display")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            // Map CGDirectDisplayID or 1-based index to screencapture -D <1..N>
            let displays = self.displays().await;
            let display_idx = displays
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .position(|d| {
                            d.get("id").and_then(Value::as_str) == Some(display_id.trim())
                        })
                        .map(|i| i + 1)
                })
                .or_else(|| display_id.trim().parse::<usize>().ok().filter(|&n| n >= 1));
            if let Some(idx) = display_idx {
                cmd.arg("-D").arg(idx.to_string());
            }
        }
        cmd.arg(tmp_path).kill_on_drop(true);

        let output = tokio::time::timeout(Duration::from_secs(10), cmd.output())
            .await
            .map_err(|_| "screencapture timed out".to_string())?
            .map_err(|e| format!("screencapture failed to spawn: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "screencapture exited non-zero".to_string()
            } else {
                format!("screencapture failed: {stderr}")
            });
        }

        let bytes = tokio::fs::read(tmp_path)
            .await
            .map_err(|e| format!("failed to read captured screenshot: {e}"))?;
        drop(tmp_guard);

        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("failed to decode captured screenshot dimensions: {e}"))?;

        let shot = RawScreenshot {
            width: img.width(),
            height: img.height(),
            bytes,
            mime_type: "image/png".to_string(),
            source: "screencapture".to_string(),
        };
        if let Some(rect) = region {
            let scale = self.primary_display_scale().await;
            return crop_screenshot_region(shot, rect, scale);
        }
        Ok(shot)
    }

    async fn capture_cast_jpeg(&self) -> Option<(u32, u32, Vec<u8>)> {
        let (w, h, _scale, bytes) = self.capture_cast_frame().await?;
        Some((w, h, bytes))
    }

    async fn on_cast_start(&self, fps: u64) {
        let already_running = self.sck_stream.lock().map(|g| g.is_some()).unwrap_or(false);
        if already_running {
            return;
        }
        let screen_ok = tokio::task::spawn_blocking(|| unsafe { CGPreflightScreenCaptureAccess() })
            .await
            .unwrap_or(false);
        if !screen_ok {
            return;
        }
        let ctx_ptr = Arc::into_raw(Arc::clone(&self.sck_slot)) as usize;
        let target_fps = fps.clamp(1, 30) as u32;
        let handle_res = tokio::task::spawn_blocking(move || unsafe {
            devshell_sck_start(target_fps, on_sck_frame, ctx_ptr as *mut c_void) as usize
        })
        .await
        .unwrap_or(0);

        if handle_res != 0 {
            if let Ok(mut guard) = self.sck_stream.lock() {
                *guard = Some(SckActiveStream {
                    handle: handle_res,
                    ctx_ptr,
                });
            } else {
                unsafe {
                    devshell_sck_stop(handle_res as *mut c_void);
                    let _ = Arc::from_raw(ctx_ptr as *const SckFrameSlot);
                }
            }
        } else {
            unsafe {
                let _ = Arc::from_raw(ctx_ptr as *const SckFrameSlot);
            }
        }
    }

    async fn on_cast_stop(&self) {
        let active = self.sck_stream.lock().ok().and_then(|mut g| g.take());
        if let Some(stream) = active {
            let _ = tokio::task::spawn_blocking(move || unsafe {
                devshell_sck_stop(stream.handle as *mut c_void);
                let _ = Arc::from_raw(stream.ctx_ptr as *const SckFrameSlot);
            })
            .await;
        }
        if let Ok(mut latest) = self.sck_slot.latest.lock() {
            *latest = None;
        }
    }

    async fn capture_cast_frame(&self) -> Option<(u32, u32, f32, Vec<u8>)> {
        let sck_active = self.sck_stream.lock().map(|g| g.is_some()).unwrap_or(false);
        if sck_active {
            if let Some(frame) = self.sck_slot.latest.lock().ok().and_then(|mut g| g.take()) {
                return Some(frame);
            }
            let _ =
                tokio::time::timeout(Duration::from_millis(250), self.sck_slot.notify.notified())
                    .await;
            return self.sck_slot.latest.lock().ok().and_then(|mut g| g.take());
        }

        let screen_ok = tokio::task::spawn_blocking(|| unsafe { CGPreflightScreenCaptureAccess() })
            .await
            .unwrap_or(false);
        if !screen_ok {
            return None;
        }
        let tmp_guard = TempFileGuard(self.temp_capture_path("jpg"));
        let tmp_path = &tmp_guard.0;
        let mut cmd = Command::new("/usr/sbin/screencapture");
        cmd.args(["-x", "-t", "jpg", "-C"])
            .arg(tmp_path)
            .kill_on_drop(true);
        let output = tokio::time::timeout(Duration::from_secs(5), cmd.output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let scale = self.primary_display_scale().await;
        let raw_bytes = tokio::fs::read(tmp_path).await.ok()?;
        let (raw_w, raw_h) = parse_jpeg_dimensions(&raw_bytes)?;

        // On Retina displays (scale > 1.0), downscale cast frames to logical resolution
        // via Apple's hardware-accelerated sips/vImage, cutting bandwidth ~4x while keeping
        // FrameView logical coordinate mapping 1:1 (scale = 1.0).
        if std::path::Path::new("/usr/bin/sips").exists()
            && (scale > 1.05 || raw_w.max(raw_h) > 1280)
        {
            let logical_max = ((raw_w.max(raw_h) as f64) / scale).round();
            let target_max = logical_max.min(1280.0).max(640.0) as u32;
            let scaled_guard = TempFileGuard(self.temp_capture_path("jpg"));
            let scaled_path = &scaled_guard.0;
            let mut sips = Command::new("/usr/bin/sips");
            sips.args(["-Z", &target_max.to_string(), "-s", "formatOptions", "45"])
                .arg(tmp_path)
                .arg("--out")
                .arg(scaled_path)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true);
            if let Ok(Ok(status)) =
                tokio::time::timeout(Duration::from_secs(3), sips.status()).await
            {
                if status.success() {
                    if let Ok(scaled_bytes) = tokio::fs::read(scaled_path).await {
                        if let Some((sw, sh)) = parse_jpeg_dimensions(&scaled_bytes) {
                            let logical_w = (raw_w as f64) / scale;
                            let eff_scale = if logical_w > 0.0 {
                                ((sw as f64) / logical_w) as f32
                            } else {
                                1.0
                            };
                            return Some((sw, sh, eff_scale, scaled_bytes));
                        }
                    }
                }
            }
        }

        Some((raw_w, raw_h, scale as f32, raw_bytes))
    }

    async fn clipboard(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let op = args
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| "clipboard requires op: 'get' | 'set'".to_string())?;
        match op {
            "get" => {
                let mut cmd = Command::new("/usr/bin/pbpaste");
                cmd.env("LANG", "en_US.UTF-8").kill_on_drop(true);
                let output = tokio::time::timeout(Duration::from_secs(5), cmd.output())
                    .await
                    .map_err(|_| "pbpaste timed out".to_string())?
                    .map_err(|e| format!("pbpaste failed: {e}"))?;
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
                let mut child = Command::new("/usr/bin/pbcopy")
                    .env("LANG", "en_US.UTF-8")
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| format!("pbcopy failed: {e}"))?;
                if let Some(mut stdin) = child.stdin.take() {
                    use tokio::io::AsyncWriteExt;
                    tokio::time::timeout(Duration::from_secs(5), stdin.write_all(text.as_bytes()))
                        .await
                        .map_err(|_| "pbcopy write timed out".to_string())?
                        .map_err(|e| format!("pbcopy write failed: {e}"))?;
                }
                let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
                    .await
                    .map_err(|_| "pbcopy timed out".to_string())?
                    .map_err(|e| format!("pbcopy wait failed: {e}"))?;
                if !status.success() {
                    return Err("pbcopy exited non-zero".to_string());
                }
                Ok(json!({ "ok": true }))
            }
            other => Err(format!("unknown clipboard op: {other}")),
        }
    }

    async fn viewer_input(&self, args: &Value) -> Result<Value, String> {
        let obj = as_obj(args);
        let kind = obj
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "input requires type".to_string())?;
        match kind {
            "move" => {
                let x = coord_i32(obj.get("x")).unwrap_or(0) as f64;
                let y = coord_i32(obj.get("y")).unwrap_or(0) as f64;
                let (held_btn, flags) = {
                    let mut guard = self
                        .viewer_input
                        .lock()
                        .map_err(|_| "viewer input lock poisoned".to_string())?;
                    guard.last_pos = (x, y);
                    (guard.held_buttons.iter().next().cloned(), guard.held_flags)
                };
                tokio::task::spawn_blocking(move || {
                    if let Some(btn) = held_btn {
                        let (cg_btn, _, _, drag_ty) = button_spec(&btn);
                        post_mouse_event_with_flags(drag_ty, cg_btn, x, y, 0, flags)
                    } else {
                        post_mouse_event_with_flags(
                            K_CG_EVENT_MOUSE_MOVED,
                            K_CG_MOUSE_BUTTON_LEFT,
                            x,
                            y,
                            0,
                            flags,
                        )
                    }
                })
                .await
                .map_err(|e| format!("viewer move failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "down" => {
                let x = coord_i32(obj.get("x")).unwrap_or(0) as f64;
                let y = coord_i32(obj.get("y")).unwrap_or(0) as f64;
                let button = obj
                    .get("button")
                    .and_then(Value::as_str)
                    .unwrap_or("left")
                    .to_string();
                let flags = {
                    let mut guard = self
                        .viewer_input
                        .lock()
                        .map_err(|_| "viewer input lock poisoned".to_string())?;
                    guard.last_pos = (x, y);
                    guard.held_buttons.insert(button.clone());
                    guard.held_flags
                };
                tokio::task::spawn_blocking(move || {
                    let (cg_btn, down_ty, _, _) = button_spec(&button);
                    post_mouse_event_with_flags(down_ty, cg_btn, x, y, 1, flags)
                })
                .await
                .map_err(|e| format!("viewer down failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "up" => {
                let x = coord_i32(obj.get("x")).unwrap_or(0) as f64;
                let y = coord_i32(obj.get("y")).unwrap_or(0) as f64;
                let button = obj
                    .get("button")
                    .and_then(Value::as_str)
                    .unwrap_or("left")
                    .to_string();
                let flags = {
                    let mut guard = self
                        .viewer_input
                        .lock()
                        .map_err(|_| "viewer input lock poisoned".to_string())?;
                    guard.last_pos = (x, y);
                    guard.held_buttons.remove(&button);
                    guard.held_flags
                };
                tokio::task::spawn_blocking(move || {
                    let (cg_btn, _, up_ty, _) = button_spec(&button);
                    post_mouse_event_with_flags(up_ty, cg_btn, x, y, 1, flags)
                })
                .await
                .map_err(|e| format!("viewer up failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "wheel" => {
                let x = coord_i32(obj.get("x")).map(|v| v as f64);
                let y = coord_i32(obj.get("y")).map(|v| v as f64);
                let dx = obj.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
                let dy = obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
                tokio::task::spawn_blocking(move || send_scroll_native(x, y, dx, dy))
                    .await
                    .map_err(|e| format!("viewer wheel failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "keyDown" | "keyUp" => {
                let key_name = obj
                    .get("code")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("key").and_then(Value::as_str))
                    .ok_or_else(|| format!("{kind} requires code or key"))?;
                let keycode = map_macos_keycode(key_name)
                    .or_else(|| {
                        obj.get("key")
                            .and_then(Value::as_str)
                            .and_then(map_macos_keycode)
                    })
                    .ok_or_else(|| format!("unsupported macOS viewer key: {key_name}"))?;
                let is_down = kind == "keyDown";
                let flags = {
                    let mut guard = self
                        .viewer_input
                        .lock()
                        .map_err(|_| "viewer input lock poisoned".to_string())?;
                    if is_down {
                        guard.held_keycodes.insert(keycode);
                    } else {
                        guard.held_keycodes.remove(&keycode);
                    }
                    guard.update_modifier(keycode, is_down);
                    guard.held_flags
                };
                tokio::task::spawn_blocking(move || post_key_event(keycode, flags, is_down))
                    .await
                    .map_err(|e| format!("viewer {kind} failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "combo" => {
                let combo = obj
                    .get("combo")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "combo input requires combo".to_string())?
                    .to_string();
                tokio::task::spawn_blocking(move || send_key_combo_native(&combo))
                    .await
                    .map_err(|e| format!("viewer combo failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "releaseAll" => {
                self.release_viewer_input().await?;
                Ok(json!({ "ok": true }))
            }
            other => Err(format!("unsupported viewer input type: {other}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_ax_roles() {
        assert_eq!(normalize_ax_role("AXButton"), "button");
        assert_eq!(normalize_ax_role("AXTextField"), "text_field");
        assert_eq!(normalize_ax_role("AXPopUpButton"), "pop_up_button");
    }

    #[test]
    fn maps_macos_keycodes_and_combos() {
        assert_eq!(map_macos_keycode("KeyA"), Some(0x00));
        assert_eq!(map_macos_keycode("Return"), Some(0x24));
        assert_eq!(map_macos_keycode("ArrowUp"), Some(0x7E));
        let (code, flags) = parse_key_combo("Cmd+Shift+p").unwrap();
        assert_eq!(code, 0x23);
        assert_eq!(
            flags,
            K_CG_EVENT_FLAG_MASK_COMMAND | K_CG_EVENT_FLAG_MASK_SHIFT
        );
        let (super_code, super_flags) = parse_key_combo("Super").unwrap();
        assert_eq!(super_code, 0x37);
        assert_eq!(super_flags, 0);
    }

    #[test]
    fn splits_type_text_control_characters() {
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
    }

    #[test]
    fn tracks_viewer_modifier_flags() {
        let mut input = MacViewerInput::default();
        input.held_keycodes.insert(0x37); // Left Cmd
        input.update_modifier(0x37, true);
        assert_eq!(input.held_flags, K_CG_EVENT_FLAG_MASK_COMMAND);
        input.held_keycodes.insert(0x38); // Left Shift
        input.update_modifier(0x38, true);
        assert_eq!(
            input.held_flags,
            K_CG_EVENT_FLAG_MASK_COMMAND | K_CG_EVENT_FLAG_MASK_SHIFT
        );
        input.held_keycodes.remove(&0x37);
        input.update_modifier(0x37, false);
        assert_eq!(input.held_flags, K_CG_EVENT_FLAG_MASK_SHIFT);
    }
}
