use std::collections::HashSet;
use std::io::Cursor;
use std::mem::size_of;
use std::sync::Mutex as StdMutex;
use std::time::Duration;

use image::{ImageBuffer, Rgba};
use serde_json::{json, Map, Value};
use windows::core::{BSTR, PWSTR};
use windows::Win32::Foundation::{BOOL, HANDLE, HGLOBAL, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject,
    EnumDisplayMonitors, GetDC, GetDIBits, GetMonitorInfoW, ReleaseDC, SelectObject, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HDC, HMONITOR, MONITORINFOEXW, SRCCOPY,
};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalFree, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken,
    QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationExpandCollapsePattern,
    IUIAutomationInvokePattern, IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId,
    UIA_ComboBoxControlTypeId, UIA_DataGridControlTypeId, UIA_DataItemControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_ExpandCollapsePatternId,
    UIA_GroupControlTypeId, UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId,
    UIA_InvokePatternId, UIA_ListControlTypeId, UIA_ListItemControlTypeId,
    UIA_MenuBarControlTypeId, UIA_MenuControlTypeId, UIA_MenuItemControlTypeId,
    UIA_PaneControlTypeId, UIA_RadioButtonControlTypeId, UIA_ScrollBarControlTypeId,
    UIA_SelectionItemPatternId, UIA_SliderControlTypeId, UIA_TabControlTypeId,
    UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_TogglePatternId, UIA_ToolBarControlTypeId,
    UIA_TreeControlTypeId, UIA_TreeItemControlTypeId, UIA_ValuePatternId, UIA_WindowControlTypeId,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForMonitor, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    MDT_EFFECTIVE_DPI,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetSystemMetrics, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow,
    ShowWindow, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    SW_RESTORE,
};

use crate::backend::{
    as_obj, coord_i32, extract_region, extract_window_id, filter_windows, parse_ref_index,
    DesktopBackend, RawScreenshot,
};

const CF_UNICODETEXT_FMT: u32 = 13;

// ---------------------------------------------------------------------------
// COM Guard
// ---------------------------------------------------------------------------

struct ComGuard(bool);

impl ComGuard {
    fn init() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self(hr.is_ok())
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

// ---------------------------------------------------------------------------
// Cached UIA Element & Viewer Input State
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct CachedUiaElement {
    index: u64,
    hwnd: isize,
    role: String,
    name: String,
    automation_id: String,
    bounds: Option<(f64, f64, f64, f64)>,
}

#[derive(Default)]
struct WinViewerInput {
    held_buttons: HashSet<String>,
    held_vks: HashSet<u16>,
    last_pos: (i32, i32),
}

impl WinViewerInput {
    fn has_held_input(&self) -> bool {
        !self.held_buttons.is_empty() || !self.held_vks.is_empty()
    }
}

pub struct WindowsDesktopBackend {
    cached_elements: StdMutex<Vec<CachedUiaElement>>,
    viewer_input: StdMutex<WinViewerInput>,
}

// ---------------------------------------------------------------------------
// Displays & Diagnostics
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct DisplayRecord {
    id: String,
    name: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    scale: f64,
    primary: bool,
}

unsafe extern "system" fn enum_monitors_proc(
    hmon: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<DisplayRecord>);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _ as *mut _).as_bool() {
        let rc = info.monitorInfo.rcMonitor;
        let width = (rc.right - rc.left).max(0);
        let height = (rc.bottom - rc.top).max(0);
        let primary = (info.monitorInfo.dwFlags & 1) != 0; // MONITORINFOF_PRIMARY
        let mut dpi_x: u32 = 96;
        let mut dpi_y: u32 = 96;
        let scale = if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
            && dpi_x > 0
        {
            ((dpi_x as f64 / 96.0) * 100.0).round() / 100.0
        } else {
            1.0
        };
        let end = info
            .szDevice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info.szDevice.len());
        let name = String::from_utf16_lossy(&info.szDevice[..end]);
        let idx = list.len() + 1;
        list.push(DisplayRecord {
            id: format!("display-{idx}"),
            name: if name.is_empty() {
                format!("Display {idx}")
            } else {
                name
            },
            x: rc.left,
            y: rc.top,
            width,
            height,
            scale,
            primary,
        });
    }
    BOOL(1)
}

fn read_displays_native() -> Vec<DisplayRecord> {
    let mut list: Vec<DisplayRecord> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            HDC::default(),
            None,
            Some(enum_monitors_proc),
            LPARAM((&mut list as *mut Vec<DisplayRecord>) as isize),
        );
    }
    list
}

fn displays_to_json(displays: &[DisplayRecord]) -> Value {
    Value::Array(
        displays
            .iter()
            .map(|d| {
                // Under Per-Monitor-V2 DPI awareness, Win32 coordinates (GetMonitorInfoW,
                // GetWindowRect, UIA bounds, BitBlt, and SendInput) all operate in physical
                // virtual-screen pixels, so coordinate scale is 1.0 while dpiScale carries
                // the monitor's effective DPI factor.
                json!({
                    "id": d.id,
                    "name": d.name,
                    "x": d.x,
                    "y": d.y,
                    "width": d.width,
                    "height": d.height,
                    "scale": 1.0,
                    "dpiScale": d.scale,
                    "primary": d.primary,
                })
            })
            .collect(),
    )
}

fn current_session_id() -> Option<u32> {
    let mut sid: u32 = 0;
    unsafe {
        if ProcessIdToSessionId(GetCurrentProcessId(), &mut sid).is_ok() {
            Some(sid)
        } else {
            None
        }
    }
}

fn is_process_elevated() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elev = TOKEN_ELEVATION::default();
        let mut ret_len: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elev as *mut _ as *mut _),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = windows::Win32::Foundation::CloseHandle(token);
        ok && elev.TokenIsElevated != 0
    }
}

// ---------------------------------------------------------------------------
// Window Enumeration & Focus
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct WinWindowRecord {
    hwnd: isize,
    pid: u32,
    app: String,
    title: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    focused: bool,
}

fn process_image_basename(pid: u32) -> String {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = vec![0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if !ok || len == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        std::path::Path::new(&full)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&full)
            .to_string()
    }
}

struct EnumWindowsCtx {
    fg_hwnd: isize,
    windows: Vec<WinWindowRecord>,
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumWindowsCtx);
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }
    let mut cloaked: u32 = 0;
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        &mut cloaked as *mut u32 as *mut _,
        size_of::<u32>() as u32,
    )
    .is_ok()
        && cloaked != 0
    {
        return BOOL(1);
    }
    let title_len = GetWindowTextLengthW(hwnd);
    if title_len <= 0 {
        return BOOL(1);
    }
    let mut buf = vec![0u16; (title_len + 1) as usize];
    let copied = GetWindowTextW(hwnd, &mut buf);
    let title = String::from_utf16_lossy(&buf[..copied as usize]);
    if title.trim().is_empty() {
        return BOOL(1);
    }
    let mut rc = RECT::default();
    if GetWindowRect(hwnd, &mut rc).is_err() {
        return BOOL(1);
    }
    let width = rc.right - rc.left;
    let height = rc.bottom - rc.top;
    if width < 10 || height < 10 {
        return BOOL(1);
    }
    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    let app = process_image_basename(pid);
    ctx.windows.push(WinWindowRecord {
        hwnd: hwnd.0 as isize,
        pid,
        app,
        title,
        x: rc.left,
        y: rc.top,
        width,
        height,
        focused: hwnd.0 as isize == ctx.fg_hwnd,
    });
    BOOL(1)
}

fn list_windows_native() -> Vec<WinWindowRecord> {
    let fg_hwnd = unsafe { GetForegroundWindow().0 as isize };
    let mut ctx = EnumWindowsCtx {
        fg_hwnd,
        windows: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_proc),
            LPARAM((&mut ctx as *mut EnumWindowsCtx) as isize),
        );
    }
    ctx.windows
}

fn parse_hwnd(raw: &str) -> Result<HWND, String> {
    let trimmed = raw.trim();
    let val = if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        isize::from_str_radix(hex, 16).map_err(|_| format!("invalid Windows windowId: {raw}"))?
    } else {
        trimmed
            .parse::<isize>()
            .map_err(|_| format!("invalid Windows windowId: {raw}"))?
    };
    if val == 0 {
        return Err(format!("invalid Windows windowId: {raw}"));
    }
    Ok(HWND(val as *mut std::ffi::c_void))
}

// ---------------------------------------------------------------------------
// UI Automation (Observe & Act)
// ---------------------------------------------------------------------------

fn normalize_uia_control_type(ct: i32) -> &'static str {
    match ct {
        x if x == UIA_ButtonControlTypeId.0 => "button",
        x if x == UIA_CheckBoxControlTypeId.0 => "check_box",
        x if x == UIA_ComboBoxControlTypeId.0 => "combo_box",
        x if x == UIA_DataGridControlTypeId.0 => "table",
        x if x == UIA_DataItemControlTypeId.0 => "row",
        x if x == UIA_DocumentControlTypeId.0 => "document",
        x if x == UIA_EditControlTypeId.0 => "text_field",
        x if x == UIA_GroupControlTypeId.0 => "group",
        x if x == UIA_HyperlinkControlTypeId.0 => "link",
        x if x == UIA_ImageControlTypeId.0 => "image",
        x if x == UIA_ListControlTypeId.0 => "list",
        x if x == UIA_ListItemControlTypeId.0 => "list_item",
        x if x == UIA_MenuBarControlTypeId.0 => "menu_bar",
        x if x == UIA_MenuControlTypeId.0 => "menu",
        x if x == UIA_MenuItemControlTypeId.0 => "menu_item",
        x if x == UIA_PaneControlTypeId.0 => "pane",
        x if x == UIA_RadioButtonControlTypeId.0 => "radio_button",
        x if x == UIA_ScrollBarControlTypeId.0 => "scroll_bar",
        x if x == UIA_SliderControlTypeId.0 => "slider",
        x if x == UIA_TabControlTypeId.0 => "tab_group",
        x if x == UIA_TabItemControlTypeId.0 => "tab",
        x if x == UIA_TextControlTypeId.0 => "static_text",
        x if x == UIA_ToolBarControlTypeId.0 => "toolbar",
        x if x == UIA_TreeControlTypeId.0 => "tree",
        x if x == UIA_TreeItemControlTypeId.0 => "tree_item",
        x if x == UIA_WindowControlTypeId.0 => "window",
        _ => "unknown",
    }
}

fn create_uia() -> Result<IUIAutomation, String> {
    unsafe {
        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("failed to initialize UI Automation COM: {e}"))
    }
}

fn inspect_uia_element_actions_and_value(elem: &IUIAutomationElement) -> (Vec<String>, Value) {
    let mut actions = Vec::new();
    let mut value = Value::Null;
    unsafe {
        if elem
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .is_ok()
        {
            actions.push("invoke".to_string());
        }
        if let Ok(vp) = elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            actions.push("setValue".to_string());
            if let Ok(v) = vp.CurrentValue() {
                let s = v.to_string();
                if !s.is_empty() {
                    value = Value::String(s);
                }
            }
        }
        if let Ok(tp) = elem.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        {
            actions.push("toggle".to_string());
            if value.is_null() {
                if let Ok(ts) = tp.CurrentToggleState() {
                    value = json!(ts.0);
                }
            }
        }
        if elem
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .is_ok()
        {
            actions.push("select".to_string());
        }
        if elem
            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
            .is_ok()
        {
            actions.push("expand".to_string());
            actions.push("collapse".to_string());
        }
    }
    (actions, value)
}

fn observe_uia_native(
    window_id_filter: Option<&str>,
    max_depth: usize,
    max_nodes: usize,
) -> Result<(Value, Vec<CachedUiaElement>), String> {
    let _com = ComGuard::init();
    let uia = create_uia()?;

    let target_hwnd = if let Some(raw_wid) = window_id_filter {
        parse_hwnd(raw_wid)?
    } else {
        let fg = unsafe { GetForegroundWindow() };
        if !fg.0.is_null() {
            fg
        } else if let Some(first) = list_windows_native().into_iter().next() {
            HWND(first.hwnd as *mut std::ffi::c_void)
        } else {
            return Err("no focused or visible Windows window found".to_string());
        }
    };

    let root = unsafe {
        uia.ElementFromHandle(target_hwnd)
            .map_err(|e| format!("UIA ElementFromHandle failed: {e}"))?
    };
    let walker = unsafe {
        uia.ControlViewWalker()
            .map_err(|e| format!("UIA ControlViewWalker failed: {e}"))?
    };

    let mut pid: u32 = 0;
    unsafe { GetWindowThreadProcessId(target_hwnd, Some(&mut pid)) };
    let app = process_image_basename(pid);
    let win_title = unsafe {
        root.CurrentName()
            .map(|b| b.to_string())
            .unwrap_or_default()
    };

    let mut json_nodes = Vec::new();
    let mut cached = Vec::new();
    let mut stack: Vec<(IUIAutomationElement, usize)> = vec![(root, 0)];
    let mut next_index: u64 = 1;

    while let Some((elem, depth)) = stack.pop() {
        if json_nodes.len() >= max_nodes {
            break;
        }
        let ct = unsafe { elem.CurrentControlType().map(|c| c.0).unwrap_or(0) };
        let role = normalize_uia_control_type(ct).to_string();
        let name = unsafe {
            elem.CurrentName()
                .map(|b| b.to_string())
                .unwrap_or_default()
        };
        let automation_id = unsafe {
            elem.CurrentAutomationId()
                .map(|b| b.to_string())
                .unwrap_or_default()
        };
        let enabled = unsafe { elem.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true) };
        let focused = unsafe {
            elem.CurrentHasKeyboardFocus()
                .map(|b| b.as_bool())
                .unwrap_or(false)
        };
        let bounds = unsafe {
            elem.CurrentBoundingRectangle().ok().and_then(|r| {
                let w = r.right - r.left;
                let h = r.bottom - r.top;
                if w > 0 && h > 0 {
                    Some((r.left as f64, r.top as f64, w as f64, h as f64))
                } else {
                    None
                }
            })
        };
        let (actions, value) = inspect_uia_element_actions_and_value(&elem);
        let has_value = !value.is_null();

        let interesting = depth == 0
            || !name.is_empty()
            || !automation_id.is_empty()
            || has_value
            || !actions.is_empty()
            || matches!(
                role.as_str(),
                "button"
                    | "text_field"
                    | "check_box"
                    | "radio_button"
                    | "combo_box"
                    | "menu_item"
                    | "link"
                    | "slider"
                    | "tab"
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
            let mut obj = json!({
                "index": idx,
                "ref": format!("e{idx}"),
                "role": role,
                "name": name,
                "value": value,
                "bounds": bounds_json,
                "enabled": enabled,
                "focused": focused,
                "actions": actions,
                "depth": depth,
            });
            if !automation_id.is_empty() {
                if let Some(m) = obj.as_object_mut() {
                    m.insert(
                        "automationId".to_string(),
                        Value::String(automation_id.clone()),
                    );
                }
            }
            json_nodes.push(obj);
            cached.push(CachedUiaElement {
                index: idx,
                hwnd: target_hwnd.0 as isize,
                role,
                name,
                automation_id,
                bounds,
            });
        }

        if depth < max_depth {
            let mut children = Vec::new();
            let mut cur = unsafe { walker.GetFirstChildElement(&elem).ok() };
            while let Some(child) = cur {
                let next = unsafe { walker.GetNextSiblingElement(&child).ok() };
                children.push(child);
                cur = next;
            }
            for child in children.into_iter().rev() {
                stack.push((child, depth + 1));
            }
        }
    }

    let snapshot = json!({
        "backend": "windows-uia",
        "window": {
            "id": (target_hwnd.0 as isize).to_string(),
            "app": app,
            "title": win_title,
        },
        "elementCount": json_nodes.len(),
        "elements": json_nodes,
    });
    Ok((snapshot, cached))
}

fn find_uia_element_for_cached(
    uia: &IUIAutomation,
    entry: &CachedUiaElement,
) -> Option<IUIAutomationElement> {
    if let Some((x, y, w, h)) = entry.bounds {
        let pt = POINT {
            x: (x + w / 2.0).round() as i32,
            y: (y + h / 2.0).round() as i32,
        };
        if let Ok(elem) = unsafe { uia.ElementFromPoint(pt) } {
            let name = unsafe {
                elem.CurrentName()
                    .map(|b| b.to_string())
                    .unwrap_or_default()
            };
            let aid = unsafe {
                elem.CurrentAutomationId()
                    .map(|b| b.to_string())
                    .unwrap_or_default()
            };
            if (!entry.automation_id.is_empty() && aid == entry.automation_id)
                || (!entry.name.is_empty() && name == entry.name)
                || (entry.name.is_empty() && entry.automation_id.is_empty())
            {
                return Some(elem);
            }
        }
    }
    // Fallback: walk target window for matching automationId or name+role
    let hwnd = HWND(entry.hwnd as *mut std::ffi::c_void);
    let root = unsafe { uia.ElementFromHandle(hwnd).ok()? };
    let walker = unsafe { uia.ControlViewWalker().ok()? };
    let mut stack = vec![root];
    let mut visited = 0usize;
    while let Some(elem) = stack.pop() {
        visited += 1;
        if visited > 500 {
            break;
        }
        let aid = unsafe {
            elem.CurrentAutomationId()
                .map(|b| b.to_string())
                .unwrap_or_default()
        };
        let name = unsafe {
            elem.CurrentName()
                .map(|b| b.to_string())
                .unwrap_or_default()
        };
        let ct = unsafe { elem.CurrentControlType().map(|c| c.0).unwrap_or(0) };
        let role = normalize_uia_control_type(ct);
        if (!entry.automation_id.is_empty() && aid == entry.automation_id)
            || (!entry.name.is_empty() && name == entry.name && role == entry.role)
        {
            return Some(elem);
        }
        let mut cur = unsafe { walker.GetFirstChildElement(&elem).ok() };
        while let Some(child) = cur {
            let next = unsafe { walker.GetNextSiblingElement(&child).ok() };
            stack.push(child);
            cur = next;
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Win32 SendInput Mouse & Keyboard
// ---------------------------------------------------------------------------

fn to_virtual_desktop_coords(x: i32, y: i32) -> (i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
        let nx = (((x - vx) as f64) * 65535.0 / ((vw - 1).max(1) as f64)).round() as i32;
        let ny = (((y - vy) as f64) * 65535.0 / ((vh - 1).max(1) as f64)).round() as i32;
        (nx.clamp(0, 65535), ny.clamp(0, 65535))
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent == 0 {
        return Err(
            "Win32 SendInput returned 0 (blocked by UIPI elevation boundary or Session 0 isolation)"
                .to_string(),
        );
    }
    Ok(())
}

fn mouse_input(dx: i32, dy: i32, data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn button_flags(button: &str) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    match button.to_lowercase().as_str() {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    }
}

fn send_mouse_move(x: i32, y: i32) -> Result<(), String> {
    let (nx, ny) = to_virtual_desktop_coords(x, y);
    send_inputs(&[mouse_input(
        nx,
        ny,
        0,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )])
}

fn send_click_native(x: i32, y: i32, button: &str, count: u64) -> Result<(), String> {
    let (nx, ny) = to_virtual_desktop_coords(x, y);
    let (down_f, up_f) = button_flags(button);
    let clicks = count.clamp(1, 3);
    send_mouse_move(x, y)?;
    for c in 0..clicks {
        send_inputs(&[mouse_input(
            nx,
            ny,
            0,
            down_f | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        )])?;
        std::thread::sleep(Duration::from_millis(12));
        send_inputs(&[mouse_input(
            nx,
            ny,
            0,
            up_f | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        )])?;
        if c + 1 < clicks {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    Ok(())
}

fn send_drag_native(sx: i32, sy: i32, ex: i32, ey: i32, button: &str) -> Result<(), String> {
    let (down_f, up_f) = button_flags(button);
    let (nsx, nsy) = to_virtual_desktop_coords(sx, sy);
    let (nex, ney) = to_virtual_desktop_coords(ex, ey);
    send_mouse_move(sx, sy)?;
    std::thread::sleep(Duration::from_millis(10));
    send_inputs(&[mouse_input(
        nsx,
        nsy,
        0,
        down_f | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )])?;
    let steps = 12;
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let cx = (sx as f64 + (ex - sx) as f64 * t).round() as i32;
        let cy = (sy as f64 + (ey - sy) as f64 * t).round() as i32;
        std::thread::sleep(Duration::from_millis(10));
        send_mouse_move(cx, cy)?;
    }
    std::thread::sleep(Duration::from_millis(10));
    send_inputs(&[mouse_input(
        nex,
        ney,
        0,
        up_f | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )])?;
    Ok(())
}

fn send_scroll_native(x: Option<i32>, y: Option<i32>, dx: f64, dy: f64) -> Result<(), String> {
    if let (Some(px), Some(py)) = (x, y) {
        send_mouse_move(px, py)?;
    }
    let mut inputs = Vec::new();
    if dy.abs() > 0.0 {
        // Win32 WHEEL_DELTA = 120; positive scrolls UP, negative scrolls DOWN.
        let notches = ((dy.abs() / 120.0).ceil() as i32).clamp(1, 20);
        let delta = if dy > 0.0 {
            -120 * notches
        } else {
            120 * notches
        };
        inputs.push(mouse_input(0, 0, delta as u32, MOUSEEVENTF_WHEEL));
    }
    if dx.abs() > 0.0 {
        let notches = ((dx.abs() / 120.0).ceil() as i32).clamp(1, 20);
        let delta = if dx > 0.0 {
            120 * notches
        } else {
            -120 * notches
        };
        inputs.push(mouse_input(0, 0, delta as u32, MOUSEEVENTF_HWHEEL));
    }
    send_inputs(&inputs)
}

fn vk_input(vk: u16, is_up: bool) -> INPUT {
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if is_up {
        flags |= KEYEVENTF_KEYUP;
    }
    if matches!(vk, 0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0xA3 | 0xA5) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn send_unicode_text_native(text: &str) -> Result<(), String> {
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                send_inputs(&[vk_input(0x0D, false), vk_input(0x0D, true)])?;
            }
            '\n' => {
                send_inputs(&[vk_input(0x0D, false), vk_input(0x0D, true)])?;
            }
            '\t' => {
                send_inputs(&[vk_input(0x09, false), vk_input(0x09, true)])?;
            }
            other => {
                let mut buf = [0u16; 2];
                let units = other.encode_utf16(&mut buf);
                let mut inputs = Vec::with_capacity(units.len() * 2);
                for &u in units.iter() {
                    inputs.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: VIRTUAL_KEY(0),
                                wScan: u,
                                dwFlags: KEYEVENTF_UNICODE,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                    inputs.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: VIRTUAL_KEY(0),
                                wScan: u,
                                dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                }
                send_inputs(&inputs)?;
            }
        }
    }
    Ok(())
}

pub(crate) fn map_windows_vk(name: &str) -> Option<u16> {
    let key = name.trim();
    if let Some(ch) = key.strip_prefix("Key") {
        if ch.len() == 1 {
            return map_windows_vk(ch);
        }
    }
    if let Some(d) = key.strip_prefix("Digit") {
        if d.len() == 1 {
            return map_windows_vk(d);
        }
    }
    if key.len() == 1 {
        let b = key.as_bytes()[0].to_ascii_uppercase();
        if b.is_ascii_uppercase() || b.is_ascii_digit() {
            return Some(b as u16);
        }
    }
    match key.to_lowercase().as_str() {
        "backspace" | "bspace" => Some(0x08),
        "tab" => Some(0x09),
        "return" | "enter" => Some(0x0D),
        "shift" | "shiftleft" | "shift_l" => Some(0xA0),
        "shiftright" | "shift_r" => Some(0xA1),
        "ctrl" | "control" | "controlleft" | "control_l" => Some(0xA2),
        "controlright" | "control_r" => Some(0xA3),
        "alt" | "altleft" | "option" | "alt_l" => Some(0xA4),
        "altright" | "alt_r" => Some(0xA5),
        "capslock" => Some(0x14),
        "escape" | "esc" => Some(0x1B),
        " " | "space" => Some(0x20),
        "pageup" | "page_up" | "prior" => Some(0x21),
        "pagedown" | "page_down" | "next" => Some(0x22),
        "end" => Some(0x23),
        "home" => Some(0x24),
        "left" | "arrowleft" => Some(0x25),
        "up" | "arrowup" => Some(0x26),
        "right" | "arrowright" => Some(0x27),
        "down" | "arrowdown" => Some(0x28),
        "insert" => Some(0x2D),
        "delete" | "forwarddelete" => Some(0x2E),
        "super" | "super_l" | "meta" | "metaleft" | "win" | "cmd" | "command" => Some(0x5B),
        "metaright" | "super_r" => Some(0x5C),
        "f1" => Some(0x70),
        "f2" => Some(0x71),
        "f3" => Some(0x72),
        "f4" => Some(0x73),
        "f5" => Some(0x74),
        "f6" => Some(0x75),
        "f7" => Some(0x76),
        "f8" => Some(0x77),
        "f9" => Some(0x78),
        "f10" => Some(0x79),
        "f11" => Some(0x7A),
        "f12" => Some(0x7B),
        ";" | "semicolon" => Some(0xBA),
        "=" | "equal" => Some(0xBB),
        "," | "comma" => Some(0xBC),
        "-" | "minus" => Some(0xBD),
        "." | "period" => Some(0xBE),
        "/" | "slash" => Some(0xBF),
        "`" | "backquote" => Some(0xC0),
        "[" | "bracketleft" => Some(0xDB),
        "\\" | "backslash" => Some(0xDC),
        "]" | "bracketright" => Some(0xDD),
        "'" | "quote" => Some(0xDE),
        _ => None,
    }
}

pub(crate) fn parse_windows_combo(combo: &str) -> Result<Vec<u16>, String> {
    let mut vks = Vec::new();
    for raw_part in combo.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        let vk = map_windows_vk(part)
            .ok_or_else(|| format!("unsupported Windows key in combo '{combo}': {part}"))?;
        vks.push(vk);
    }
    if vks.is_empty() {
        return Err(format!("key combo '{combo}' is empty"));
    }
    Ok(vks)
}

fn send_key_combo_native(combo: &str) -> Result<(), String> {
    let vks = parse_windows_combo(combo)?;
    let mut inputs = Vec::with_capacity(vks.len() * 2);
    for &vk in &vks {
        inputs.push(vk_input(vk, false));
    }
    for &vk in vks.iter().rev() {
        inputs.push(vk_input(vk, true));
    }
    send_inputs(&inputs)
}

// ---------------------------------------------------------------------------
// GDI BitBlt Screenshot & Cast
// ---------------------------------------------------------------------------

fn capture_region_rgba(
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<ImageBuffer<Rgba<u8>, Vec<u8>>, String> {
    if width <= 0 || height <= 0 {
        return Err("capture region has non-positive dimensions".to_string());
    }
    unsafe {
        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            return Err("GetDC(NULL) failed".to_string());
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            let _ = ReleaseDC(HWND::default(), screen_dc);
            return Err("CreateCompatibleDC failed".to_string());
        }
        let bmp = CreateCompatibleBitmap(screen_dc, width, height);
        if bmp.is_invalid() {
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(HWND::default(), screen_dc);
            return Err("CreateCompatibleBitmap failed".to_string());
        }
        let old = SelectObject(mem_dc, bmp);
        let blt_ok = BitBlt(
            mem_dc,
            0,
            0,
            width,
            height,
            screen_dc,
            x,
            y,
            SRCCOPY | CAPTUREBLT,
        )
        .is_ok();

        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height, // top-down DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let mut buf = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = if blt_ok {
            GetDIBits(
                mem_dc,
                bmp,
                0,
                height as u32,
                Some(buf.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        let _ = SelectObject(mem_dc, old);
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(HWND::default(), screen_dc);

        if !blt_ok || lines == 0 {
            return Err("GDI BitBlt/GetDIBits failed (Session 0 or locked desktop)".to_string());
        }

        // Convert BGRA -> RGBA in place
        for px in buf.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        ImageBuffer::<Rgba<u8>, Vec<u8>>::from_raw(width as u32, height as u32, buf)
            .ok_or_else(|| "failed to construct RGBA image buffer".to_string())
    }
}

// ---------------------------------------------------------------------------
// Native Win32 Clipboard
// ---------------------------------------------------------------------------

fn clipboard_get_native() -> Result<String, String> {
    unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return Err("OpenClipboard failed".to_string());
        }
        let res = (|| -> Result<String, String> {
            let Ok(handle) = GetClipboardData(CF_UNICODETEXT_FMT) else {
                return Ok(String::new());
            };
            let hglobal = HGLOBAL(handle.0);
            let ptr = GlobalLock(hglobal) as *const u16;
            if ptr.is_null() {
                return Ok(String::new());
            }
            let mut len = 0usize;
            while *ptr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(ptr, len);
            let text = String::from_utf16_lossy(slice);
            let _ = GlobalUnlock(hglobal);
            Ok(text)
        })();
        let _ = CloseClipboard();
        res
    }
}

fn clipboard_set_native(text: &str) -> Result<(), String> {
    let mut utf16: Vec<u16> = text.encode_utf16().collect();
    utf16.push(0);
    let byte_len = utf16.len() * 2;
    unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return Err("OpenClipboard failed".to_string());
        }
        let res = (|| -> Result<(), String> {
            let _ = EmptyClipboard();
            let hglobal = GlobalAlloc(GMEM_MOVEABLE, byte_len)
                .map_err(|e| format!("GlobalAlloc failed: {e}"))?;
            let dst = GlobalLock(hglobal) as *mut u16;
            if dst.is_null() {
                let _ = GlobalFree(hglobal);
                return Err("GlobalLock failed".to_string());
            }
            std::ptr::copy_nonoverlapping(utf16.as_ptr(), dst, utf16.len());
            let _ = GlobalUnlock(hglobal);
            if let Err(e) = SetClipboardData(CF_UNICODETEXT_FMT, HANDLE(hglobal.0)) {
                let _ = GlobalFree(hglobal);
                return Err(format!("SetClipboardData failed: {e}"));
            }
            Ok(())
        })();
        let _ = CloseClipboard();
        res
    }
}

// ---------------------------------------------------------------------------
// DesktopBackend Implementation for Windows
// ---------------------------------------------------------------------------

impl WindowsDesktopBackend {
    fn resolve_cached_element(&self, raw_ref: &str) -> Option<CachedUiaElement> {
        let idx = parse_ref_index(raw_ref)?;
        let guard = self.cached_elements.lock().ok()?;
        guard.iter().find(|e| e.index == idx).cloned()
    }
}

impl DesktopBackend for WindowsDesktopBackend {
    fn new() -> Self {
        Self {
            cached_elements: StdMutex::new(Vec::new()),
            viewer_input: StdMutex::new(WinViewerInput::default()),
        }
    }

    fn hydrate_env(&self) {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
    }

    fn probe(&self) -> Value {
        json!({
            "backend": "windows",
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
        let (buttons, vks, pos) = {
            let mut guard = self
                .viewer_input
                .lock()
                .map_err(|_| "viewer input lock poisoned".to_string())?;
            let buttons: Vec<String> = guard.held_buttons.drain().collect();
            let vks: Vec<u16> = guard.held_vks.drain().collect();
            let pos = guard.last_pos;
            (buttons, vks, pos)
        };
        tokio::task::spawn_blocking(move || {
            let (nx, ny) = to_virtual_desktop_coords(pos.0, pos.1);
            for b in buttons {
                let (_, up_f) = button_flags(&b);
                let _ = send_inputs(&[mouse_input(
                    nx,
                    ny,
                    0,
                    up_f | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                )]);
            }
            for vk in vks {
                let _ = send_inputs(&[vk_input(vk, true)]);
            }
        })
        .await
        .map_err(|e| format!("release viewer input task failed: {e}"))?;
        Ok(())
    }

    async fn doctor(&self) -> Result<Value, String> {
        let (session_id, elevated, displays, uia_ok) = tokio::task::spawn_blocking(|| {
            let sid = current_session_id();
            let elev = is_process_elevated();
            let displays = read_displays_native();
            let _com = ComGuard::init();
            let uia_ok = create_uia().is_ok();
            (sid, elev, displays, uia_ok)
        })
        .await
        .map_err(|e| format!("doctor probe failed: {e}"))?;

        let interactive = session_id.unwrap_or(1) != 0;
        let mut blockers = Vec::new();
        if !interactive {
            blockers.push(
                "Process is running in Windows Session 0 (non-interactive service); run devshell-worker in an interactive desktop session."
                    .to_string(),
            );
        }
        if !uia_ok {
            blockers.push("Windows UI Automation COM initialization failed.".to_string());
        }

        Ok(json!({
            "platform": {
                "os": "windows",
                "arch": std::env::consts::ARCH,
                "sessionId": session_id,
                "elevated": elevated,
                "dpiAware": "PerMonitorV2",
                "displays": displays_to_json(&displays),
            },
            "accessibility": {
                "backend": "UIAutomation",
                "ok": uia_ok,
                "detail": if uia_ok {
                    "IUIAutomation COM ready"
                } else {
                    "Failed to instantiate CUIAutomation"
                },
            },
            "windowing": {
                "backend": "Win32+DWM",
                "can_list_windows": interactive,
                "can_focus_windows": interactive,
            },
            "input": {
                "sendinput": {
                    "ok": interactive,
                    "elevated": elevated,
                    "detail": if elevated {
                        "Win32 SendInput ready (elevated)"
                    } else {
                        "Win32 SendInput ready (non-elevated; UIPI blocks sending input to Administrator windows)"
                    },
                }
            },
            "screenshot": {
                "backend": "GDI-BitBlt",
                "ok": interactive && !displays.is_empty(),
            },
            "capabilities": {
                "observe": if uia_ok { json!(["uiautomation"]) } else { json!([]) },
                "input": if interactive { json!(["sendinput"]) } else { json!([]) },
                "screenshot": if interactive { json!(["gdi-bitblt"]) } else { json!([]) },
                "clipboard": ["win32-clipboard"],
            },
            "readiness": {
                "ready": interactive && uia_ok && !displays.is_empty(),
                "can_observe": interactive && uia_ok,
                "can_send_input": interactive,
                "can_screenshot": interactive && !displays.is_empty(),
                "blockers": blockers,
            }
        }))
    }

    async fn setup_accessibility(&self) -> Result<Value, String> {
        let doc = self.doctor().await?;
        let ready = doc
            .get("readiness")
            .and_then(|r| r.get("ready"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Ok(json!({
            "ok": ready,
            "hint": "Windows UI Automation does not require a separate privacy toggle. Ensure devshell-worker runs in an interactive user session (not Session 0), and run elevated only if you need to control Administrator windows."
        }))
    }

    async fn displays(&self) -> Value {
        tokio::task::spawn_blocking(|| displays_to_json(&read_displays_native()))
            .await
            .unwrap_or_else(|_| json!([]))
    }

    async fn primary_display_scale(&self) -> f64 {
        // Under Per-Monitor-V2 DPI awareness, screenshot pixels and SendInput/UIA
        // coordinates are 1:1 physical virtual-screen pixels.
        1.0
    }

    async fn windows(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let records = tokio::task::spawn_blocking(list_windows_native)
            .await
            .map_err(|e| format!("list windows failed: {e}"))?;
        let windows: Vec<Value> = records
            .into_iter()
            .map(|w| {
                json!({
                    "id": w.hwnd.to_string(),
                    "window_id": w.hwnd.to_string(),
                    "app_id": w.app,
                    "app": w.app,
                    "title": w.title,
                    "pid": w.pid,
                    "focused": w.focused,
                    "bounds": {
                        "x": w.x,
                        "y": w.y,
                        "width": w.width,
                        "height": w.height,
                    }
                })
            })
            .collect();
        Ok(filter_windows(json!({ "windows": windows }), obj))
    }

    async fn focus(&self, window_id: &str) -> Result<Value, String> {
        let hwnd = parse_hwnd(window_id)?;
        let hwnd_raw = hwnd.0 as isize;
        let focused = tokio::task::spawn_blocking(move || unsafe {
            let h = HWND(hwnd_raw as *mut std::ffi::c_void);
            if IsIconic(h).as_bool() {
                let _ = ShowWindow(h, SW_RESTORE);
            }
            SetForegroundWindow(h).as_bool()
        })
        .await
        .map_err(|e| format!("focus task failed: {e}"))?;
        if !focused {
            return Err(format!(
                "SetForegroundWindow failed for window {window_id} (focus lock or UIPI restriction)"
            ));
        }
        Ok(json!({ "ok": true, "windowId": window_id }))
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

        let (snapshot, cached) = tokio::task::spawn_blocking(move || {
            observe_uia_native(wid_filter.as_deref(), max_depth, max_nodes)
        })
        .await
        .map_err(|e| format!("observe task failed: {e}"))??;

        if let Ok(mut guard) = self.cached_elements.lock() {
            *guard = cached;
        }
        Ok(snapshot)
    }

    async fn act(&self, obj: &Map<String, Value>) -> Result<Value, String> {
        let raw_ref = obj
            .get("ref")
            .and_then(Value::as_str)
            .ok_or_else(|| "act requires ref".to_string())?;
        let action = obj
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| "act requires action".to_string())?
            .to_string();
        let value = obj.get("value").and_then(Value::as_str).map(String::from);

        let entry = self
            .resolve_cached_element(raw_ref)
            .ok_or_else(|| format!("element ref '{raw_ref}' not found; call observe() first"))?;

        tokio::task::spawn_blocking(move || {
            let _com = ComGuard::init();
            let uia = create_uia()?;
            let elem = find_uia_element_for_cached(&uia, &entry);
            let act_lc = action.to_lowercase();

            if let Some(el) = elem {
                unsafe {
                    if act_lc == "setvalue" || act_lc == "set_value" {
                        let text = value.ok_or_else(|| "act setValue requires value".to_string())?;
                        let vp = el
                            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                            .map_err(|e| format!("element does not support ValuePattern: {e}"))?;
                        vp.SetValue(&BSTR::from(text))
                            .map_err(|e| format!("ValuePattern::SetValue failed: {e}"))?;
                        return Ok(json!({ "ok": true, "ref": format!("e{}", entry.index), "action": "setValue" }));
                    }
                    if act_lc == "toggle" {
                        if let Ok(tp) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                            tp.Toggle().map_err(|e| format!("TogglePattern::Toggle failed: {e}"))?;
                            return Ok(json!({ "ok": true, "ref": format!("e{}", entry.index), "action": "toggle" }));
                        }
                    }
                    if act_lc == "select" {
                        if let Ok(sp) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                            sp.Select().map_err(|e| format!("SelectionItemPattern::Select failed: {e}"))?;
                            return Ok(json!({ "ok": true, "ref": format!("e{}", entry.index), "action": "select" }));
                        }
                    }
                    if act_lc == "expand" || act_lc == "collapse" {
                        if let Ok(ep) = el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId) {
                            if act_lc == "expand" {
                                ep.Expand().map_err(|e| format!("Expand failed: {e}"))?;
                            } else {
                                ep.Collapse().map_err(|e| format!("Collapse failed: {e}"))?;
                            }
                            return Ok(json!({ "ok": true, "ref": format!("e{}", entry.index), "action": act_lc }));
                        }
                    }
                    if matches!(act_lc.as_str(), "press" | "click" | "invoke") {
                        if let Ok(ip) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                            if ip.Invoke().is_ok() {
                                return Ok(json!({
                                    "ok": true,
                                    "ref": format!("e{}", entry.index),
                                    "action": "invoke",
                                    "role": entry.role,
                                    "name": entry.name,
                                }));
                            }
                        }
                        if let Ok(tp) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                            if tp.Toggle().is_ok() {
                                return Ok(json!({ "ok": true, "ref": format!("e{}", entry.index), "action": "toggle" }));
                            }
                        }
                    }
                }
            }

            if matches!(act_lc.as_str(), "press" | "click" | "invoke") {
                if let Some((x, y, w, h)) = entry.bounds {
                    let cx = (x + w / 2.0).round() as i32;
                    let cy = (y + h / 2.0).round() as i32;
                    send_click_native(cx, cy, "left", 1)?;
                    return Ok(json!({
                        "ok": true,
                        "ref": format!("e{}", entry.index),
                        "action": "click_fallback",
                        "x": cx,
                        "y": cy,
                    }));
                }
            }

            Err(format!("UIA action '{action}' unsupported or element unavailable"))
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
            (
                (ex + ew / 2.0).round() as i32,
                (ey + eh / 2.0).round() as i32,
            )
        } else {
            let x = coord_i32(obj.get("x"))
                .ok_or_else(|| "click requires ref or x/y coordinates".to_string())?;
            let y = coord_i32(obj.get("y"))
                .ok_or_else(|| "click requires ref or x/y coordinates".to_string())?;
            (x, y)
        };

        tokio::task::spawn_blocking(move || send_click_native(x, y, &button, count))
            .await
            .map_err(|e| format!("click task failed: {e}"))??;
        Ok(json!({ "ok": true, "x": x, "y": y }))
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
        let sx = coord_i32(from.get("x")).unwrap_or(0);
        let sy = coord_i32(from.get("y")).unwrap_or(0);
        let ex = coord_i32(to.get("x")).unwrap_or(0);
        let ey = coord_i32(to.get("y")).unwrap_or(0);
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
        let x = coord_i32(obj.get("x"));
        let y = coord_i32(obj.get("y"));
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
                    let cx = (x + w / 2.0).round() as i32;
                    let cy = (y + h / 2.0).round() as i32;
                    let _ =
                        tokio::task::spawn_blocking(move || send_click_native(cx, cy, "left", 1))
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
        Ok(json!({ "ok": true, "backend": "windows-sendinput" }))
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
        let wid = extract_window_id(obj);
        let display_id = obj
            .get("display")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string());

        tokio::task::spawn_blocking(move || {
            let (base_x, base_y, base_w, base_h) = if let Some(ref raw_wid) = wid {
                let hwnd = parse_hwnd(raw_wid)?;
                let mut rc = RECT::default();
                unsafe {
                    GetWindowRect(hwnd, &mut rc)
                        .map_err(|e| format!("GetWindowRect failed: {e}"))?;
                }
                (rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top)
            } else {
                let displays = read_displays_native();
                let target = display_id
                    .as_deref()
                    .and_then(|id| displays.iter().find(|d| d.id == id || d.name == id))
                    .or_else(|| displays.iter().find(|d| d.primary))
                    .or_else(|| displays.first())
                    .ok_or_else(|| "no active Windows display found".to_string())?;
                (target.x, target.y, target.width, target.height)
            };

            let (x, y, w, h) = if let Some(reg) = region {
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
                (cx, cy, cw, ch)
            } else {
                (base_x, base_y, base_w, base_h)
            };

            let rgba = capture_region_rgba(x, y, w, h)?;
            let width = rgba.width();
            let height = rgba.height();
            let mut png_bytes = Cursor::new(Vec::new());
            image::DynamicImage::ImageRgba8(rgba)
                .write_to(&mut png_bytes, image::ImageFormat::Png)
                .map_err(|e| format!("failed to encode PNG: {e}"))?;
            Ok(RawScreenshot {
                bytes: png_bytes.into_inner(),
                width,
                height,
                mime_type: "image/png".to_string(),
                source: "gdi-bitblt".to_string(),
            })
        })
        .await
        .map_err(|e| format!("screenshot task failed: {e}"))?
    }

    async fn capture_cast_jpeg(&self) -> Option<(u32, u32, Vec<u8>)> {
        let (w, h, _scale, bytes) = self.capture_cast_frame().await?;
        Some((w, h, bytes))
    }

    async fn capture_cast_frame(&self) -> Option<(u32, u32, f32, Vec<u8>)> {
        tokio::task::spawn_blocking(|| {
            let displays = read_displays_native();
            let primary = displays
                .iter()
                .find(|d| d.primary)
                .or_else(|| displays.first())?;
            let rgba =
                capture_region_rgba(primary.x, primary.y, primary.width, primary.height).ok()?;
            let phys_w = rgba.width();
            let phys_h = rgba.height();
            let max_edge = phys_w.max(phys_h);
            let dyn_img = image::DynamicImage::ImageRgba8(rgba);
            let final_img = if max_edge > 1280 {
                let ratio = 1280.0 / (max_edge as f64);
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
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 55);
            enc.encode_image(&rgb).ok()?;
            // SendInput uses physical screen pixels under PerMonitorV2, so FrameView logical
            // dimensions should match physical pixel dimensions -> scale = out_w / phys_w.
            let eff_scale = if phys_w > 0 {
                (out_w as f32) / (phys_w as f32)
            } else {
                1.0
            };
            Some((out_w, out_h, eff_scale, out.into_inner()))
        })
        .await
        .ok()
        .flatten()
    }

    async fn clipboard(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let op = args
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| "clipboard requires op: 'get' | 'set'".to_string())?;
        match op {
            "get" => {
                let text = tokio::task::spawn_blocking(clipboard_get_native)
                    .await
                    .map_err(|e| format!("clipboard get task failed: {e}"))??;
                Ok(json!({ "text": text }))
            }
            "set" => {
                let text = args
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "clipboard set requires text".to_string())?
                    .to_string();
                tokio::task::spawn_blocking(move || clipboard_set_native(&text))
                    .await
                    .map_err(|e| format!("clipboard set task failed: {e}"))??;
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
                let x = coord_i32(obj.get("x")).unwrap_or(0);
                let y = coord_i32(obj.get("y")).unwrap_or(0);
                if let Ok(mut guard) = self.viewer_input.lock() {
                    guard.last_pos = (x, y);
                }
                tokio::task::spawn_blocking(move || send_mouse_move(x, y))
                    .await
                    .map_err(|e| format!("viewer move failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "down" => {
                let x = coord_i32(obj.get("x")).unwrap_or(0);
                let y = coord_i32(obj.get("y")).unwrap_or(0);
                let button = obj
                    .get("button")
                    .and_then(Value::as_str)
                    .unwrap_or("left")
                    .to_string();
                if let Ok(mut guard) = self.viewer_input.lock() {
                    guard.last_pos = (x, y);
                    guard.held_buttons.insert(button.clone());
                }
                tokio::task::spawn_blocking(move || {
                    let (nx, ny) = to_virtual_desktop_coords(x, y);
                    let (down_f, _) = button_flags(&button);
                    send_inputs(&[mouse_input(
                        nx,
                        ny,
                        0,
                        down_f | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    )])
                })
                .await
                .map_err(|e| format!("viewer down failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "up" => {
                let x = coord_i32(obj.get("x")).unwrap_or(0);
                let y = coord_i32(obj.get("y")).unwrap_or(0);
                let button = obj
                    .get("button")
                    .and_then(Value::as_str)
                    .unwrap_or("left")
                    .to_string();
                if let Ok(mut guard) = self.viewer_input.lock() {
                    guard.last_pos = (x, y);
                    guard.held_buttons.remove(&button);
                }
                tokio::task::spawn_blocking(move || {
                    let (nx, ny) = to_virtual_desktop_coords(x, y);
                    let (_, up_f) = button_flags(&button);
                    send_inputs(&[mouse_input(
                        nx,
                        ny,
                        0,
                        up_f | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    )])
                })
                .await
                .map_err(|e| format!("viewer up failed: {e}"))??;
                Ok(json!({ "ok": true }))
            }
            "wheel" => {
                let x = coord_i32(obj.get("x"));
                let y = coord_i32(obj.get("y"));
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
                let vk = map_windows_vk(key_name)
                    .or_else(|| {
                        obj.get("key")
                            .and_then(Value::as_str)
                            .and_then(map_windows_vk)
                    })
                    .ok_or_else(|| format!("unsupported Windows viewer key: {key_name}"))?;
                let is_up = kind == "keyUp";
                if let Ok(mut guard) = self.viewer_input.lock() {
                    if is_up {
                        guard.held_vks.remove(&vk);
                    } else {
                        guard.held_vks.insert(vk);
                    }
                }
                tokio::task::spawn_blocking(move || send_inputs(&[vk_input(vk, is_up)]))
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
    fn maps_windows_vk_and_combos() {
        assert_eq!(map_windows_vk("KeyA"), Some(b'A' as u16));
        assert_eq!(map_windows_vk("Digit5"), Some(b'5' as u16));
        assert_eq!(map_windows_vk("Return"), Some(0x0D));
        assert_eq!(map_windows_vk("ArrowUp"), Some(0x26));
        assert_eq!(
            parse_windows_combo("Ctrl+Shift+c").unwrap(),
            vec![0xA2, 0xA0, b'C' as u16]
        );
        assert_eq!(parse_windows_combo("Super").unwrap(), vec![0x5B]);
    }
}
