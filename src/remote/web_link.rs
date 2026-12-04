//! Browser WebSocket link (`web_sys::WebSocket`) for the real m4code UI running in wasm.

use std::sync::{Arc, Mutex};

use m4code_protocol::host::{ClientCapability, ClientKind, Hello, PROTOCOL};
use m4code_protocol::rpc::{Call, ClientFrame, HostFrame};

#[derive(Debug)]
pub enum WebWsEvent {
    Open,
    Frame(HostFrame),
    Closed(String),
    Error(String),
}

pub fn default_origin() -> String {
    web_sys::window()
        .and_then(|w| w.location().origin().ok())
        .filter(|o| o.starts_with("http://") || o.starts_with("https://"))
        .unwrap_or_else(|| "http://127.0.0.1:8734".into())
}

pub fn load_saved_host() -> (String, String) {
    let storage = web_sys::window().and_then(|w| w.local_storage().ok().flatten());
    let origin = storage
        .as_ref()
        .and_then(|s| s.get_item("m4code_host_origin").ok().flatten())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(default_origin);
    let token = storage
        .as_ref()
        .and_then(|s| s.get_item("m4code_host_token").ok().flatten())
        .unwrap_or_default();
    (origin, token)
}

pub fn load_paired_hosts() -> Vec<super::hosts::PairedHost> {
    let storage = web_sys::window().and_then(|w| w.local_storage().ok().flatten());
    let mut list: Vec<super::hosts::PairedHost> = storage
        .as_ref()
        .and_then(|s| s.get_item("m4code_paired_hosts").ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    let (origin, token) = load_saved_host();
    if !list.iter().any(|h| h.origin == origin) {
        list.insert(
            0,
            super::hosts::PairedHost {
                host_id: String::new(),
                machine: origin.clone(),
                origin,
                token,
            },
        );
    }
    list
}

pub fn save_paired_hosts(hosts: &[super::hosts::PairedHost]) {
    if let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten())
        && let Ok(text) = serde_json::to_string(hosts)
    {
        let _ = storage.set_item("m4code_paired_hosts", &text);
    }
}

pub fn save_active_host_origin(origin: &str) {
    if let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten()) {
        let _ = storage.set_item("m4code_host_origin", origin);
    }
}

pub fn reconnect_seq() -> u64 {
    let Some(window) = web_sys::window() else { return 0 };
    js_sys::Reflect::get(&window, &"__m4codeReconnectSeq".into())
        .ok()
        .and_then(|v| v.as_f64())
        .map(|n| n as u64)
        .unwrap_or(0)
}

pub fn pair_host(origin: String, code: String) -> impl Future<Output = Result<super::hosts::PairedHost, String>> {
    use wasm_bindgen::JsCast;
    let started: Result<js_sys::Promise, String> = (|| {
        let window = web_sys::window().ok_or("No browser window.")?;
        let helper: js_sys::Function = js_sys::Reflect::get(&window, &"m4codePairHost".into())
            .ok()
            .and_then(|f| f.dyn_into().ok())
            .ok_or("Pairing helper is unavailable on this page.")?;
        let value = helper.call2(&window, &origin.into(), &code.into()).map_err(js_error)?;
        Ok(js_sys::Promise::resolve(&value))
    })();
    async move {
        let value = wasm_bindgen_futures::JsFuture::from(started?).await.map_err(js_error)?;
        let raw = value.as_string().ok_or("Invalid pairing response.")?;
        serde_json::from_str(&raw).map_err(|e| format!("Invalid pairing payload: {e}"))
    }
}

pub fn ws_url(origin: &str) -> Result<String, String> {
    let base = origin.trim().trim_end_matches('/');
    if let Some(rest) = base.strip_prefix("https://") {
        Ok(format!("wss://{rest}/m4code"))
    } else if let Some(rest) = base.strip_prefix("http://") {
        Ok(format!("ws://{rest}/m4code"))
    } else {
        Err("Use an https:// or http:// host address.".into())
    }
}

/// The session a tapped notification names (`#session=<id>`), taken off the URL so it opens once.
pub fn take_session_link() -> Option<String> {
    let window = web_sys::window()?;
    let hash = window.location().hash().ok()?;
    let id = hash.strip_prefix("#session=").filter(|id| !id.is_empty())?.to_string();
    let path = window.location().pathname().ok()?;
    let _ = window.history().ok()?.replace_state_with_url(&wasm_bindgen::JsValue::NULL, "", Some(&path));
    Some(id)
}

/// Calls a `window.m4code*` push helper from `web/main.js`, which returns a promise.
fn call_push_helper(name: &str, arg: Option<bool>) -> Result<js_sys::Promise, String> {
    use wasm_bindgen::JsCast;
    let window = web_sys::window().ok_or("No browser window.")?;
    let helper: js_sys::Function = js_sys::Reflect::get(&window, &name.into())
        .ok()
        .and_then(|f| f.dyn_into().ok())
        .ok_or("Notifications are unavailable on this page.")?;
    let value = match arg {
        Some(arg) => helper.call1(&window, &arg.into()),
        None => helper.call0(&window),
    }
    .map_err(js_error)?;
    Ok(js_sys::Promise::resolve(&value))
}

fn js_error(error: wasm_bindgen::JsValue) -> String {
    use wasm_bindgen::JsCast;
    error
        .dyn_ref::<js_sys::Error>()
        .map(|e| String::from(e.message()))
        .or_else(|| error.as_string())
        .unwrap_or_else(|| "Notifications failed.".into())
}

pub async fn push_enabled() -> bool {
    let Ok(promise) = call_push_helper("m4codePushEnabled", None) else { return false };
    wasm_bindgen_futures::JsFuture::from(promise).await.ok().and_then(|v| v.as_bool()).unwrap_or(false)
}

/// Turns alerts on or off and resolves to a status message. The browser call starts right away, inside the click
/// that asked for it, so the permission prompt counts as user-initiated.
pub fn set_push(enable: bool) -> impl Future<Output = Result<String, String>> {
    let started = call_push_helper("m4codeSetPush", Some(enable));
    async move {
        let value = wasm_bindgen_futures::JsFuture::from(started?).await.map_err(js_error)?;
        Ok(value.as_string().unwrap_or_default())
    }
}

pub struct WebLink {
    inbox: Arc<Mutex<Vec<WebWsEvent>>>,
    next_id: u64,
    socket: Option<web_sys::WebSocket>,
}

impl Default for WebLink {
    fn default() -> Self {
        Self { inbox: Arc::default(), next_id: 1, socket: None }
    }
}

impl WebLink {
    pub fn drain(&self) -> Vec<WebWsEvent> {
        std::mem::take(&mut *self.inbox.lock().unwrap())
    }

    pub fn connect(&mut self, origin: &str, token: String) -> Result<(), String> {
        use wasm_bindgen::JsCast;
        use wasm_bindgen::closure::Closure;

        if let Some(old) = self.socket.take() {
            let _ = old.close();
        }
        let url = ws_url(origin)?;
        let ws = web_sys::WebSocket::new(&url).map_err(|e| format!("WebSocket open failed: {e:?}"))?;

        let inbox_open = self.inbox.clone();
        let ws_open = ws.clone();
        let onopen = Closure::<dyn FnMut()>::new(move || {
            let hello = ClientFrame {
                id: 1,
                call: Call::HostHello(Hello {
                    protocol: PROTOCOL,
                    client: ClientKind::Web,
                    capabilities: vec![ClientCapability::Highlight],
                    token: (!token.trim().is_empty()).then(|| token.trim().to_string()),
                    device_name: None,
                    peer_host_id: None,
                }),
            };
            if let Ok(text) = serde_json::to_string(&hello) {
                let _ = ws_open.send_with_str(&text);
            }
            inbox_open.lock().unwrap().push(WebWsEvent::Open);
        });
        ws.set_onopen(Some(onopen.as_ref().unchecked_ref()));
        onopen.forget();

        let inbox_msg = self.inbox.clone();
        let onmessage = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |e: web_sys::MessageEvent| {
            if let Some(text) = e.data().as_string()
                && let Ok(frame) = serde_json::from_str::<HostFrame>(&text)
            {
                inbox_msg.lock().unwrap().push(WebWsEvent::Frame(frame));
            }
        });
        ws.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));
        onmessage.forget();

        let inbox_err = self.inbox.clone();
        let url_err = url.clone();
        // A WebSocket `error` is a plain `Event` with no message; reading `ErrorEvent::message` on it throws.
        let onerror = Closure::<dyn FnMut(web_sys::Event)>::new(move |_: web_sys::Event| {
            inbox_err.lock().unwrap().push(WebWsEvent::Error(format!("Could not reach {url_err}")));
        });
        ws.set_onerror(Some(onerror.as_ref().unchecked_ref()));
        onerror.forget();

        let inbox_close = self.inbox.clone();
        let onclose = Closure::<dyn FnMut(web_sys::CloseEvent)>::new(move |e: web_sys::CloseEvent| {
            inbox_close.lock().unwrap().push(WebWsEvent::Closed(format!("Closed ({})", e.code())));
        });
        ws.set_onclose(Some(onclose.as_ref().unchecked_ref()));
        onclose.forget();

        self.next_id = 2;
        self.socket = Some(ws);
        Ok(())
    }

    pub fn send(&mut self, call: Call) -> Option<u64> {
        let id = self.next_id;
        self.next_id += 1;
        let ws = self.socket.as_ref()?;
        let frame = ClientFrame { id, call };
        let text = serde_json::to_string(&frame).ok()?;
        ws.send_with_str(&text).ok()?;
        Some(id)
    }
}
