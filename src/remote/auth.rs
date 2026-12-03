use std::{path::PathBuf, time::{Duration, Instant}};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Config {
    pub enabled: bool,
    pub origin: String,
}
/// Checks a development override of the origin. Tailscale detection always gives a valid one.
pub fn validated_origin(origin: &str) -> Result<String, String> {
    let url = url::Url::parse(origin.trim()).map_err(|_| "Use a full origin such as https://computer.tailnet.ts.net.".to_string())?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if !(url.scheme() == "https" || local && url.scheme() == "http") || url.host_str().is_none()
        || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() || url.path() != "/"
    { return Err("Use an HTTPS origin without a path. HTTP is allowed only on localhost for development.".into()); }
    Ok(url.origin().ascii_serialization())
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub created: i64,
    token_hash: String,
    pub subscription: Option<web_push::SubscriptionInfo>,
}
impl Device {
    #[cfg(feature = "screenshots")]
    pub fn fixture(id: &str, name: &str, subscription: Option<web_push::SubscriptionInfo>) -> Self {
        Self { id: id.into(), name: name.into(), created: 0, token_hash: String::new(), subscription }
    }
}
#[derive(Default, Deserialize, Serialize)]
pub struct Credentials {
    pub devices: Vec<Device>,
    pub vapid_private: String,
}

pub struct Auth {
    path: PathBuf,
    pub credentials: Credentials,
    /// The current code, when it expires, and how many wrong codes were tried against it.
    pairing: Option<(String, Instant, u8)>,
}

pub fn secret() -> String { format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()) }
fn hash(text: &str) -> String { format!("{:x}", Sha256::digest(text.as_bytes())) }

/// Credentials never share the ordinary settings file or permissive filesystem mode.
pub fn write_private(path: &std::path::Path, value: &impl Serialize) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() { std::fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let staged = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(&staged).map_err(|e| e.to_string())?;
        file.write_all(&serde_json::to_vec(value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        #[cfg(windows)] if path.exists() { std::fs::remove_file(path).map_err(|e| e.to_string())?; }
        std::fs::rename(&staged, path).map_err(|e| e.to_string())
    })();
    if result.is_err() { let _ = std::fs::remove_file(staged); }
    result
}

impl Auth {
    pub fn load(path: PathBuf) -> Self {
        let credentials = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { path, credentials, pairing: None }
    }
    pub fn save(&self) -> Result<(), String> { write_private(&self.path, &self.credentials) }
    pub fn pair_code(&mut self) -> String {
        // Six digits stay easy to type. The code burns after five wrong tries, so a guess has a 1 in 200,000 chance.
        let code = format!("{:06}", uuid::Uuid::new_v4().as_u128() % 1_000_000);
        self.pairing = Some((code.clone(), Instant::now() + Duration::from_secs(300), 0));
        code
    }
    pub fn active_pair_code(&self) -> Option<String> {
        self.pairing.as_ref().filter(|(_, until, _)| *until > Instant::now()).map(|(code, _, _)| code.clone())
    }
    pub fn clear_pair_code(&mut self) { self.pairing = None; }
    #[cfg(feature = "screenshots")]
    pub fn set_fixture_pair_code(&mut self, code: &str) {
        self.pairing = Some((code.into(), Instant::now() + Duration::from_secs(300), 0));
    }
    pub fn pair(&mut self, code: &str, name: &str) -> Result<String, String> {
        let typed: String = code.chars().filter(char::is_ascii_digit).collect();
        let Some((expected, _, wrong)) = self.pairing.as_mut().filter(|(_, until, _)| *until > Instant::now()) else {
            return Err("The pairing code expired. Generate a new one in desktop Settings.".into());
        };
        if typed != *expected {
            *wrong += 1;
            if *wrong >= 5 { self.pairing = None; return Err("Too many wrong codes. Generate a new one in desktop Settings.".into()); }
            return Err("That code is not right. Check it and try again.".into());
        }
        if self.credentials.devices.len() >= 16 { return Err("Revoke an old device before pairing another.".into()); }
        let token = secret();
        self.credentials.devices.push(Device { id: uuid::Uuid::new_v4().to_string(), name: name.chars().take(60).collect(), created: crate::store::now(), token_hash: hash(&token), subscription: None });
        if let Err(e) = self.save() { self.credentials.devices.pop(); return Err(e); }
        self.pairing = None;
        Ok(token)
    }
    pub fn authenticate(&self, cookie: &str) -> Option<String> {
        let token = cookie.split(';').find_map(|s| s.trim().strip_prefix("m4code_device="))?;
        if token.len() != 64 { return None; }
        let digest = hash(token);
        self.credentials.devices.iter().find(|d| d.token_hash == digest).map(|d| d.id.clone())
    }
    pub fn revoke(&mut self, id: &str) -> Result<(), String> {
        let before = self.credentials.devices.clone();
        self.credentials.devices.retain(|d| d.id != id);
        if let Err(e) = self.save() { self.credentials.devices = before; return Err(e); }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pairing_is_single_use_and_revocation_invalidates_the_cookie() {
        let tmp = tempfile::tempdir().unwrap();
        let mut auth = Auth::load(tmp.path().join("auth.json"));
        let code = auth.pair_code();
        assert!(auth.pair("bad", "phone").is_err());
        let token = auth.pair(&code, "phone").unwrap();
        assert!(auth.pair(&code, "again").is_err());
        let code = auth.pair_code();
        assert_eq!(code.len(), 6);
        let wrong = if code == "000000" { "111111" } else { "000000" };
        for _ in 0..5 { assert!(auth.pair(wrong, "guess").is_err()); }
        assert!(auth.pair(&code, "phone").is_err(), "five wrong codes burn the right one");
        let cookie = format!("other=1; m4code_device={token}");
        let id = auth.authenticate(&cookie).unwrap();
        assert!(!std::fs::read_to_string(&auth.path).unwrap().contains(&token));
        let mut loaded = Auth::load(auth.path.clone());
        assert_eq!(loaded.authenticate(&cookie), Some(id.clone()));
        loaded.revoke(&id).unwrap();
        assert!(loaded.authenticate(&cookie).is_none());
    }
    #[test]
    fn origins_are_exact_and_secure() {
        for origin in ["https://host.tail.ts.net/path", "http://192.168.1.1", "https://user@host", "https://host/?x", "https://host/#x"] {
            assert!(validated_origin(origin).is_err(), "{origin}");
        }
        assert_eq!(validated_origin("https://host.tail.ts.net/").unwrap(), "https://host.tail.ts.net");
    }
}
