//! Who may talk to the host (issue §5, auth). The window gets a bootstrap token minted at start and held only in
//! memory; other devices pair with a six-digit code and get a revocable token whose hash is stored. Codes come from
//! the OS CSPRNG, allow five attempts, expire after five minutes, and compare in constant time.

use std::sync::Mutex;

use rand::Rng;
use sha2::{Digest, Sha256};

use crate::store::db::{Db, now_ms};

pub const ALL_SCOPES: &[&str] = &["read", "write", "terminal", "orchestrate", "session"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    /// `None` for the window's bootstrap token.
    pub device: Option<String>,
    pub scopes: Vec<String>,
}

impl Identity {
    pub fn allows(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope)
    }
}

struct PairingCode {
    code: String,
    expires_at: i64,
    attempts_left: u8,
}

pub struct Auth {
    bootstrap: String,
    pairing: Mutex<Option<PairingCode>>,
}

impl Default for Auth {
    fn default() -> Self {
        Self { bootstrap: random_token(), pairing: Mutex::new(None) }
    }
}

pub fn random_token() -> String {
    let bytes: [u8; 32] = rand::rng().random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn hash(token: &str) -> String {
    Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Auth {
    pub fn bootstrap(&self) -> &str {
        &self.bootstrap
    }

    pub fn check(&self, db: &Db, token: &str) -> Option<Identity> {
        if constant_time_eq(token, &self.bootstrap) {
            return Some(Identity { device: None, scopes: ALL_SCOPES.iter().map(|s| s.to_string()).collect() });
        }
        db.device_for(&hash(token)).map(|(device, scopes)| Identity { device: Some(device), scopes })
    }

    pub fn pairing_open(&self) -> bool {
        self.pairing.lock().unwrap().as_ref().is_some_and(|p| p.expires_at > now_ms() && p.attempts_left > 0)
    }

    /// Open pairing with a fresh code, replacing any earlier one.
    pub fn open_pairing(&self) -> (String, i64) {
        let code = format!("{:06}", rand::rng().random_range(0..1_000_000));
        let expires_at = now_ms() + 5 * 60 * 1000;
        *self.pairing.lock().unwrap() = Some(PairingCode { code: code.clone(), expires_at, attempts_left: 5 });
        (code, expires_at)
    }

    /// Trade a code for a device token. One redemption closes pairing.
    /// Trades a pairing code for a new device: its id and its bearer token.
    pub fn redeem(&self, db: &Db, code: &str, name: &str) -> Result<(String, String), String> {
        let mut pairing = self.pairing.lock().unwrap();
        let Some(open) = pairing.as_mut() else { return Err("Pairing is not open on this host.".into()) };
        if open.expires_at <= now_ms() || open.attempts_left == 0 {
            *pairing = None;
            return Err("That code expired. Open pairing on the host again.".into());
        }
        if !constant_time_eq(code.trim(), &open.code) {
            open.attempts_left -= 1;
            return Err(format!("Wrong code. {} attempts left.", open.attempts_left));
        }
        *pairing = None;
        Ok(self.mint_device(db, name))
    }

    /// Issue a revocable device token directly (used when linking a remote peer host bi-directionally).
    pub fn mint_device(&self, db: &Db, name: &str) -> (String, String) {
        let token = random_token();
        let id = uuid::Uuid::now_v7().to_string();
        let name = if name.trim().is_empty() { "Unnamed device" } else { name.trim() };
        let scopes: Vec<String> = ["read", "write", "terminal", "orchestrate"].iter().map(|s| s.to_string()).collect();
        db.add_device(&id, name, &hash(&token), &scopes);
        (id, token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bootstrap_token_has_every_scope() {
        let auth = Auth::default();
        let db = Db::in_memory();
        let identity = auth.check(&db, auth.bootstrap()).unwrap();
        assert!(identity.device.is_none());
        assert!(ALL_SCOPES.iter().all(|s| identity.allows(s)));
        assert!(auth.check(&db, "nope").is_none());
    }

    #[test]
    fn a_code_pairs_once_and_wrong_codes_run_out() {
        let auth = Auth::default();
        let db = Db::in_memory();
        let (code, _) = auth.open_pairing();
        let wrong = if code == "000000" { "000001" } else { "000000" };
        for left in (1..5).rev() {
            assert_eq!(auth.redeem(&db, wrong, "phone").unwrap_err(), format!("Wrong code. {left} attempts left."));
        }
        assert!(auth.redeem(&db, wrong, "phone").is_err());
        assert!(auth.redeem(&db, &code, "phone").is_err(), "five misses close pairing");

        let (code, _) = auth.open_pairing();
        let (_, token) = auth.redeem(&db, &code, "phone").unwrap();
        let identity = auth.check(&db, &token).unwrap();
        assert!(identity.device.is_some());
        assert!(!identity.allows("session"));
        assert!(auth.redeem(&db, &code, "again").is_err(), "a code redeems once");
        db.revoke_device(identity.device.as_deref().unwrap());
        assert!(auth.check(&db, &token).is_none());
    }
}
