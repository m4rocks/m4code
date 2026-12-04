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
        let onerror = Closure::<dyn FnMut(web_sys::ErrorEvent)>::new(move |e: web_sys::ErrorEvent| {
            inbox_err.lock().unwrap().push(WebWsEvent::Error(e.message()));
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
