//! Stateful, physical desktop input for the DevShell human viewer.
//! Keep the delivery route of each held input until release; never replay an
//! ambiguous press through a different backend.
use super::*;
use serde_json::{json, Value};

#[derive(Clone)]
enum PointerDelivery {
    X11,
    Absolute,
    Portal(PortalPointerSession),
}

#[derive(Clone)]
enum KeyDelivery {
    X11,
    Portal(PortalKeyboardSession),
    Ydotool,
    Uinput(Arc<Mutex<evdev::uinput::VirtualDevice>>),
}

#[derive(Default)]
pub struct ViewerInput {
    buttons: BTreeMap<String, PointerDelivery>,
    keys: BTreeMap<u16, KeyDelivery>,
    keyboard: Option<KeyDelivery>,
}

impl ViewerInput {
    pub fn has_held_input(&self) -> bool {
        !self.buttons.is_empty() || !self.keys.is_empty()
    }

    pub(crate) async fn dispatch(
        &mut self,
        backend: &ComputerUseLinux,
        args: &Value,
    ) -> std::result::Result<Value, String> {
        let kind = args
            .get("type")
            .and_then(Value::as_str)
            .ok_or("input requires type")?;
        let _guard = Arc::clone(&backend.input_operation_lock).lock_owned().await;
        match kind {
            "move" | "down" | "up" => {
                let point = Some((coordinate(args, "x")?, coordinate(args, "y")?));
                if kind == "move" {
                    let route = self.pointer_route(backend).await?;
                    pointer_event(backend, &route, point, None).await?;
                } else {
                    let button = args.get("button").and_then(Value::as_str).unwrap_or("left");
                    if !matches!(button, "left" | "middle" | "right") {
                        return Err("unsupported viewer mouse button".into());
                    }
                    if kind == "down" {
                        if self.buttons.contains_key(button) {
                            return Ok(json!({"ok": true}));
                        }
                        let route = self.pointer_route(backend).await?;
                        pointer_event(backend, &route, point, None).await?;
                        // Record before pressing: a failed press can still have
                        // reached the desktop and needs a matching release.
                        self.buttons.insert(button.to_string(), route.clone());
                        pointer_event(backend, &route, None, Some((button, true))).await?;
                    } else if let Some(route) = self.buttons.get(button).cloned() {
                        // A failed move must not suppress the release.
                        let moved = pointer_event(backend, &route, point, None).await;
                        pointer_event(backend, &route, None, Some((button, false))).await?;
                        self.buttons.remove(button);
                        moved?;
                    }
                }
            }
            "keyDown" | "keyUp" => {
                let code = viewer_keycode(args).ok_or("unsupported viewer keyboard key")?;
                if kind == "keyDown" {
                    if self.keys.contains_key(&code) {
                        return Ok(json!({"ok": true}));
                    }
                    let route = match self.keys.values().next() {
                        Some(route) => route.clone(),
                        None => {
                            let route = match &self.keyboard {
                                Some(KeyDelivery::Portal(session)) if !session.is_valid() => {
                                    keyboard_route(backend).await?
                                }
                                Some(route) => route.clone(),
                                None => keyboard_route(backend).await?,
                            };
                            self.keyboard = Some(route.clone());
                            route
                        }
                    };
                    self.keys.insert(code, route.clone());
                    key_event(&route, code, true).await?;
                } else if let Some(route) = self.keys.get(&code).cloned() {
                    key_event(&route, code, false).await?;
                    self.keys.remove(&code);
                }
            }
            "releaseAll" => {
                let mut failures = Vec::new();
                for (button, route) in self.buttons.clone() {
                    match pointer_event(backend, &route, None, Some((&button, false))).await {
                        Ok(()) => {
                            self.buttons.remove(&button);
                        }
                        Err(error) => failures.push(error),
                    }
                }
                for (code, route) in self.keys.clone() {
                    match key_event(&route, code, false).await {
                        Ok(()) => {
                            self.keys.remove(&code);
                        }
                        Err(error) => failures.push(error),
                    }
                }
                if !failures.is_empty() {
                    return Err(format!(
                        "Viewer input release failed: {}",
                        failures.join("; ")
                    ));
                }
            }
            _ => return Err(format!("unsupported raw viewer input: {kind}")),
        }
        Ok(json!({"ok": true}))
    }

    async fn pointer_route(
        &self,
        backend: &ComputerUseLinux,
    ) -> std::result::Result<PointerDelivery, String> {
        if let Some(route) = self.buttons.values().next() {
            return Ok(route.clone());
        }
        if backend.should_prefer_xdotool_pointer() {
            return Ok(PointerDelivery::X11);
        }
        match backend.ensure_abs_pointer().await {
            Ok(true) => return Ok(PointerDelivery::Absolute),
            Ok(false) => {}
            Err(error) => return Err(error.detail),
        }
        if let Some(session) = backend
            .ensure_portal_pointer_session()
            .await
            .map_err(|e| e.to_string())?
        {
            return Ok(PointerDelivery::Portal(session));
        }
        Err("Raw pointer input requires native X11, an absolute pointer device, or a remote-desktop portal.".into())
    }
}

fn coordinate(args: &Value, name: &str) -> std::result::Result<i32, String> {
    args.get(name)
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .map(|v| v.round() as i32)
        .ok_or_else(|| format!("input requires {name}"))
}

async fn pointer_event(
    backend: &ComputerUseLinux,
    route: &PointerDelivery,
    point: Option<(i32, i32)>,
    button: Option<(&str, bool)>,
) -> std::result::Result<(), String> {
    match route {
        PointerDelivery::X11 => {
            if let Some((x, y)) = point {
                xdotool_pointer_output(
                    Path::new("xdotool"),
                    &[
                        "mousemove".into(),
                        "--".into(),
                        x.to_string(),
                        y.to_string(),
                    ],
                )
                .await?;
            }
            if let Some((button, pressed)) = button {
                let code = xdotool_pointer_button_code(Some(button)).ok_or("unsupported button")?;
                xdotool_pointer_output(
                    Path::new("xdotool"),
                    &[
                        if pressed { "mousedown" } else { "mouseup" }.into(),
                        code.into(),
                    ],
                )
                .await?;
            }
        }
        PointerDelivery::Absolute => {
            let button = button.map(|(button, pressed)| {
                (
                    crate::abs_pointer::PointerButton::from_name(Some(button))
                        .expect("validated button"),
                    pressed,
                )
            });
            run_abs_pointer(Arc::clone(&backend.abs_pointer), move |device| {
                if let Some((x, y)) = point {
                    let _landing = device.move_to(x, y)?;
                }
                if let Some((button, pressed)) = button {
                    device.button_event(button, pressed)?;
                }
                Ok(())
            })
            .await?;
        }
        PointerDelivery::Portal(session) => {
            let point = if let Some((x, y)) = point {
                Some(
                    backend
                        .logical_portal_point(session, x, y)
                        .ok_or("point is outside the shared desktop")?,
                )
            } else {
                None
            };
            crate::remote_desktop::viewer_pointer_event(
                session,
                point,
                button.map(|(button, pressed)| (PointerButton::from_name(Some(button)), pressed)),
            )
            .await
            .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

async fn keyboard_route(backend: &ComputerUseLinux) -> std::result::Result<KeyDelivery, String> {
    if backend.should_prefer_xdotool_keyboard() {
        return Ok(KeyDelivery::X11);
    }
    if backend.should_prefer_portal_keyboard_for_chords().await {
        // Do not fall through after a rejected consent request. Only skip a
        // portal known to be absent, as on some wlroots/niri installations.
        if env_flag_enabled("COMPUTER_USE_LINUX_FORCE_PORTAL_KEYBOARD")
            || backend.cached_portal_keyboard_session().is_some()
            || !crate::remote_desktop::remote_desktop_portal_missing().await
        {
            if let Some(session) = backend
                .ensure_portal_keyboard_session()
                .await
                .map_err(|e| e.to_string())?
            {
                return Ok(KeyDelivery::Portal(session));
            }
        }
    }
    if ydotool_backend_available().await {
        return Ok(KeyDelivery::Ydotool);
    }
    if backend.is_wayland_session()
        && !env_flag_enabled("COMPUTER_USE_LINUX_FORCE_YDOTOOL_KEYBOARD")
        && !env_flag_enabled("COMPUTER_USE_LINUX_FORCE_PORTAL_KEYBOARD")
    {
        // Use the same uinput capability as the absolute pointer, without
        // requiring a separate ydotool daemon. The Helper owns this device.
        return create_viewer_keyboard().await;
    }
    Err(
        "Raw keyboard input requires native X11, a remote-desktop keyboard portal, or ydotool."
            .into(),
    )
}

async fn create_viewer_keyboard() -> std::result::Result<KeyDelivery, String> {
    tokio::task::spawn_blocking(|| {
        if cfg!(test) {
            return Err("unit tests do not create uinput devices".into());
        }
        let mut keys = evdev::AttributeSet::<evdev::KeyCode>::new();
        for code in 1..=127 {
            keys.insert(evdev::KeyCode::new(code));
        }
        let device = evdev::uinput::VirtualDevice::builder()
            .and_then(|builder| builder.name("DevShell viewer keyboard").with_keys(&keys))
            .and_then(|builder| builder.build())
            .map_err(|error| {
                format!("Cannot create viewer keyboard (uinput unavailable): {error}")
            })?;
        std::thread::sleep(Duration::from_millis(500));
        Ok(KeyDelivery::Uinput(Arc::new(Mutex::new(device))))
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn key_event(
    route: &KeyDelivery,
    code: u16,
    pressed: bool,
) -> std::result::Result<(), String> {
    match route {
        KeyDelivery::X11 => {
            // Xorg's evdev keycodes are Linux input codes plus eight.
            let keycode = u8::try_from(code + 8).map_err(|_| "keycode outside X11 range")?;
            crate::x11_display::with_x11_display(
                crate::x11_display::X11_QUERY_TIMEOUT,
                move |display| -> anyhow::Result<()> {
                    use x11rb::protocol::xtest::ConnectionExt as _;
                    use x11rb::protocol::xproto::{KEY_PRESS_EVENT, KEY_RELEASE_EVENT};
                    display.conn().xtest_fake_input(
                        if pressed { KEY_PRESS_EVENT } else { KEY_RELEASE_EVENT },
                        keycode, x11rb::CURRENT_TIME, display.root(), 0, 0, 0,
                    )?.check()?;
                    Ok(())
                },
            )
            .await
            .and_then(|result| result)
            .map_err(|error| error.to_string())?;
        }
        KeyDelivery::Portal(session) => {
            crate::remote_desktop::viewer_key_event(session, i32::from(code), pressed)
                .await
                .map_err(|error| error.to_string())?;
        }
        KeyDelivery::Ydotool => {
            run_ydotool(&["key".into(), format!("{code}:{}", u8::from(pressed))]).await?;
        }
        KeyDelivery::Uinput(device) => {
            let device = Arc::clone(device);
            tokio::task::spawn_blocking(move || {
                device
                    .lock()
                    .map_err(|_| "viewer keyboard lock poisoned".to_string())?
                    .emit(&[evdev::InputEvent::new_now(
                        evdev::EventType::KEY.0,
                        code,
                        i32::from(pressed),
                    )])
                    .map_err(|error| error.to_string())
            })
            .await
            .map_err(|error| error.to_string())??;
        }
    }
    Ok(())
}

// Browser KeyboardEvent.code names physical keys independently of the
// browser's own layout and modifier state. The target desktop resolves text.
fn viewer_keycode(args: &Value) -> Option<u16> {
    if let Some(code) = args
        .get("code")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        if let Some(letter) = code.strip_prefix("Key").filter(|s| s.len() == 1) {
            return keycode_for_ascii(letter.as_bytes()[0].to_ascii_lowercase() as char);
        }
        if let Some(digit) = code.strip_prefix("Digit").filter(|s| s.len() == 1) {
            return keycode_for_ascii(digit.as_bytes()[0] as char);
        }
        return Some(match code {
            "Escape" => 1,
            "Minus" => 12,
            "Equal" => 13,
            "Backspace" => 14,
            "Tab" => 15,
            "BracketLeft" => 26,
            "BracketRight" => 27,
            "Enter" => 28,
            "ControlLeft" => 29,
            "Semicolon" => 39,
            "Quote" => 40,
            "Backquote" => 41,
            "ShiftLeft" => 42,
            "Backslash" => 43,
            "Comma" => 51,
            "Period" => 52,
            "Slash" => 53,
            "ShiftRight" => 54,
            "NumpadMultiply" => 55,
            "AltLeft" => 56,
            "Space" => 57,
            "CapsLock" => 58,
            "NumLock" => 69,
            "ScrollLock" => 70,
            "Numpad7" => 71,
            "Numpad8" => 72,
            "Numpad9" => 73,
            "NumpadSubtract" => 74,
            "Numpad4" => 75,
            "Numpad5" => 76,
            "Numpad6" => 77,
            "NumpadAdd" => 78,
            "Numpad1" => 79,
            "Numpad2" => 80,
            "Numpad3" => 81,
            "Numpad0" => 82,
            "NumpadDecimal" => 83,
            "IntlBackslash" => 86,
            "NumpadEnter" => 96,
            "ControlRight" => 97,
            "NumpadDivide" => 98,
            "PrintScreen" => 99,
            "AltRight" => 100,
            "Home" => 102,
            "ArrowUp" => 103,
            "PageUp" => 104,
            "ArrowLeft" => 105,
            "ArrowRight" => 106,
            "End" => 107,
            "ArrowDown" => 108,
            "PageDown" => 109,
            "Insert" => 110,
            "Delete" => 111,
            "Pause" => 119,
            "MetaLeft" => 125,
            "MetaRight" => 126,
            "ContextMenu" => 127,
            _ => return keycode(code),
        });
    }
    let key = args.get("key").and_then(Value::as_str)?;
    if key == " " {
        return Some(57);
    }
    let (modifiers, code) = key_chord(key)?;
    modifiers.is_empty().then_some(code)
}
