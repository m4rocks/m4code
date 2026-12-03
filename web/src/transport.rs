//! Browser WebSocket transport and localStorage persistence for the GPUI web client.

use std::sync::{Arc, Mutex};

use m4code_protocol::host::{ClientCapability, ClientKind, Hello, PROTOCOL};
use m4code_protocol::rpc::{Call, ClientFrame, HostFrame};

/// Incoming events pushed from the browser WebSocket callbacks into GPUI's poll loop.
#[derive(Debug)]
pub enum WsEvent {
    Open,
    Frame(HostFrame),
    Closed(String),
    Error(String),
}

pub struct SavedHost {
    pub origin: String,
    pub token: String,
}

#[cfg(target_family = "wasm")]
pub fn default_origin() -> String {
    web_sys::window()
        .and_then(|w| w.location().origin().ok())
        .filter(|o| o.starts_with("http://") || o.starts_with("https://"))
        .unwrap_or_else(|| "https://desktop.tailnet.ts.net:8734".into())
}

#[cfg(not(target_family = "wasm"))]
pub fn default_origin() -> String {
    "http://127.0.0.1:8734".into()
}

#[cfg(target_family = "wasm")]
pub fn load_saved_host() -> SavedHost {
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
    SavedHost { origin, token }
}

#[cfg(not(target_family = "wasm"))]
pub fn load_saved_host() -> SavedHost {
    SavedHost { origin: default_origin(), token: String::new() }
}

#[cfg(target_family = "wasm")]
pub fn save_host(origin: &str, token: &str) {
    if let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten()) {
        let _ = storage.set_item("m4code_host_origin", origin);
        let _ = storage.set_item("m4code_host_token", token);
    }
}

#[cfg(not(target_family = "wasm"))]
pub fn save_host(_origin: &str, _token: &str) {}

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

/// Active WebSocket handle. On wasm, wraps `web_sys::WebSocket` and pushes frames into `inbox`.
pub struct WebTransport {
    inbox: Arc<Mutex<Vec<WsEvent>>>,
    next_id: u64,
    #[cfg(target_family = "wasm")]
    socket: Option<web_sys::WebSocket>,
}

impl Default for WebTransport {
    fn default() -> Self {
        Self {
            inbox: Arc::default(),
            next_id: 1,
            #[cfg(target_family = "wasm")]
            socket: None,
        }
    }
}

impl WebTransport {
    pub fn drain(&self) -> Vec<WsEvent> {
        std::mem::take(&mut *self.inbox.lock().unwrap())
    }

    pub fn next_call_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    #[cfg(target_family = "wasm")]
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
                }),
            };
            if let Ok(text) = serde_json::to_string(&hello) {
                let _ = ws_open.send_with_str(&text);
            }
            inbox_open.lock().unwrap().push(WsEvent::Open);
        });
        ws.set_onopen(Some(onopen.as_ref().unchecked_ref()));
        onopen.forget();

        let inbox_msg = self.inbox.clone();
        let onmessage = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |e: web_sys::MessageEvent| {
            if let Some(text) = e.data().as_string() {
                if let Ok(frame) = serde_json::from_str::<HostFrame>(&text) {
                    inbox_msg.lock().unwrap().push(WsEvent::Frame(frame));
                }
            }
        });
        ws.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));
        onmessage.forget();

        let inbox_err = self.inbox.clone();
        let onerror = Closure::<dyn FnMut(web_sys::ErrorEvent)>::new(move |e: web_sys::ErrorEvent| {
            inbox_err.lock().unwrap().push(WsEvent::Error(e.message()));
        });
        ws.set_onerror(Some(onerror.as_ref().unchecked_ref()));
        onerror.forget();

        let inbox_close = self.inbox.clone();
        let onclose = Closure::<dyn FnMut(web_sys::CloseEvent)>::new(move |e: web_sys::CloseEvent| {
            inbox_close.lock().unwrap().push(WsEvent::Closed(format!("Closed ({})", e.code())));
        });
        ws.set_onclose(Some(onclose.as_ref().unchecked_ref()));
        onclose.forget();

        self.next_id = 2;
        self.socket = Some(ws);
        Ok(())
    }

    #[cfg(not(target_family = "wasm"))]
    pub fn connect(&mut self, origin: &str, _token: String) -> Result<(), String> {
        let _ = ws_url(origin)?;
        self.inbox
            .lock()
            .unwrap()
            .push(WsEvent::Error("Native preview mode: open the wasm build in a browser to connect via WebSocket.".into()));
        Ok(())
    }

    #[cfg(target_family = "wasm")]
    pub fn send(&mut self, call: Call) -> Option<u64> {
        let id = self.next_call_id();
        let ws = self.socket.as_ref()?;
        let frame = ClientFrame { id, call };
        let text = serde_json::to_string(&frame).ok()?;
        ws.send_with_str(&text).ok()?;
        Some(id)
    }

    #[cfg(not(target_family = "wasm"))]
    pub fn send(&mut self, _call: Call) -> Option<u64> {
        let _ = self.next_call_id();
        None
    }
}
