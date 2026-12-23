//! Who may talk to the host (issue §5, auth). The window gets a bootstrap token minted at start and held only in
//! memory; other devices pair with a six-digit code and get a revocable token whose hash is stored. Codes come from
//! the OS CSPRNG, allow five attempts, expire after five minutes, and compare in constant time.
//!
//! Several codes can be open at once: a peer's client asking for an invite must not void the code the user is reading
//! off the screen. Every wrong guess spends an attempt from every open code, so more codes give no more guesses, though
//! each guess can hit any of them; few may be open, to keep that small.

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
    manual: bool,
    /// The linked desktop that asked for it.
    peer: Option<String>,
}

/// How many codes may be open at once; the oldest goes first.
const MAX_OPEN_CODES: usize = 4;

pub struct Auth {
    bootstrap: String,
    pairing: Mutex<Vec<PairingCode>>,
}

impl Default for Auth {
    fn default() -> Self {
        Self { bootstrap: random_token(), pairing: Mutex::new(Vec::new()) }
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
        let now = now_ms();
        self.pairing.lock().unwrap().iter().any(|p| p.expires_at > now && p.attempts_left > 0)
    }

    /// Open pairing with a fresh user-initiated code, beside any still open.
    pub fn open_pairing(&self) -> (String, i64) {
        self.open_code(true, None).expect("manual pairing always evicts to make room")
    }

    /// Open a peer-brokered invite code. Never evicts a user-initiated code that is still on screen, and returns
    /// `None` when every slot is already held by user-initiated codes so the open-code cap is never exceeded.
    /// `peer` is the linked desktop that asked for it, if one did.
    pub fn open_invite(&self, peer: Option<String>) -> Option<(String, i64)> {
        self.open_code(false, peer)
    }

    fn open_code(&self, manual: bool, peer: Option<String>) -> Option<(String, i64)> {
        let code = format!("{:06}", rand::rng().random_range(0..1_000_000));
        let now = now_ms();
        let expires_at = now + 5 * 60 * 1000;
        let mut open = self.pairing.lock().unwrap();
        open.retain(|p| p.expires_at > now && p.attempts_left > 0 && p.code != code);
        if open.len() >= MAX_OPEN_CODES {
            if let Some(pos) = open.iter().position(|p| !p.manual) {
                open.remove(pos);
            } else if manual {
                open.remove(0);
            } else {
                return None;
            }
        }
        open.push(PairingCode { code: code.clone(), expires_at, attempts_left: 5, manual, peer });
        Some((code, expires_at))
    }

    /// Trades a pairing code for a new device: its id and its bearer token. A code redeems once. `replaces` is a token
    /// the caller held on this host before; the device it names is revoked, so pairing again leaves no orphan behind.
    pub fn redeem(&self, db: &Db, code: &str, name: &str, replaces: Option<&str>) -> Result<(String, String), String> {
        let mut open = self.pairing.lock().unwrap();
        let now = now_ms();
        open.retain(|p| p.expires_at > now && p.attempts_left > 0);
        if open.is_empty() {
            return Err("Pairing is not open on this host, or its code expired. Open pairing on the host again.".into());
        }
        let code = code.trim();
        // Compare against every code, so the time taken says nothing about which one was close.
        let hit = open.iter().fold(None, |hit, p| if constant_time_eq(code, &p.code) { Some((p.code.clone(), p.peer.clone())) } else { hit });
        let Some((hit, peer)) = hit else {
            for p in open.iter_mut() {
                p.attempts_left -= 1;
            }
            let left = open.iter().map(|p| p.attempts_left).max().unwrap_or(0);
            open.retain(|p| p.attempts_left > 0);
            return Err(if left == 0 { "Wrong code. Open pairing on the host again.".into() } else { format!("Wrong code. {left} attempts left.") });
        };
        open.retain(|p| p.code != hit);
        drop(open);
        if let Some(Identity { device: Some(old), .. }) = replaces.and_then(|token| self.check(db, token)) {
            db.revoke_device(&old);
        }
        Ok(self.add_device(db, name, peer.as_deref()))
    }

    /// Issue a revocable device token directly (used when linking a remote peer host bi-directionally).
    pub fn mint_device(&self, db: &Db, name: &str) -> (String, String) {
        self.add_device(db, name, None)
    }

    fn add_device(&self, db: &Db, name: &str, peer: Option<&str>) -> (String, String) {
        let token = random_token();
        let id = uuid::Uuid::now_v7().to_string();
        let name = if name.trim().is_empty() { "Unnamed device" } else { name.trim() };
        let scopes: Vec<String> = ["read", "write", "terminal", "orchestrate"].iter().map(|s| s.to_string()).collect();
        db.add_device(&id, name, &hash(&token), &scopes, peer);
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
            assert_eq!(auth.redeem(&db, wrong, "phone", None).unwrap_err(), format!("Wrong code. {left} attempts left."));
        }
        assert!(auth.redeem(&db, wrong, "phone", None).is_err());
        assert!(auth.redeem(&db, &code, "phone", None).is_err(), "five misses close pairing");

        let (code, _) = auth.open_pairing();
        let (_, token) = auth.redeem(&db, &code, "phone", None).unwrap();
        let identity = auth.check(&db, &token).unwrap();
        assert!(identity.device.is_some());
        assert!(!identity.allows("session"));
        assert!(auth.redeem(&db, &code, "again", None).is_err(), "a code redeems once");
        db.revoke_device(identity.device.as_deref().unwrap());
        assert!(auth.check(&db, &token).is_none());
    }

    #[test]
    fn a_second_code_leaves_the_first_open_and_shares_its_attempts() {
        let auth = Auth::default();
        let db = Db::in_memory();
        let (first, _) = auth.open_pairing();
        let (second, _) = auth.open_pairing();
        let wrong = (0..).map(|n| format!("{n:06}")).find(|c| *c != first && *c != second).unwrap();
        assert_eq!(auth.redeem(&db, &wrong, "phone", None).unwrap_err(), "Wrong code. 4 attempts left.");
        assert!(auth.redeem(&db, &second, "peer", None).is_ok());
        assert!(auth.redeem(&db, &first, "phone", None).is_ok(), "a peer's invite did not void the user's code");
        assert!(!auth.pairing_open());
    }

    #[test]
    fn pairing_again_with_the_old_token_revokes_the_old_device() {
        let auth = Auth::default();
        let db = Db::in_memory();
        let (_, old) = auth.redeem(&db, &auth.open_pairing().0, "phone", None).unwrap();
        let (_, new) = auth.redeem(&db, &auth.open_pairing().0, "phone", Some(&old)).unwrap();
        assert!(auth.check(&db, &old).is_none());
        assert!(auth.check(&db, &new).is_some());
        assert_eq!(db.devices().len(), 1, "the phone is listed once");
        // The bootstrap token names no device, so passing it revokes nothing.
        auth.redeem(&db, &auth.open_pairing().0, "tablet", Some(auth.bootstrap())).unwrap();
        assert_eq!(db.devices().len(), 2);
    }

    #[test]
    fn peer_invites_never_evict_a_manual_pairing_code() {
        let auth = Auth::default();
        let db = Db::in_memory();
        let (manual, _) = auth.open_pairing();
        for _ in 0..8 {
            let _ = auth.open_invite(None);
        }
        assert!(auth.redeem(&db, &manual, "phone", None).is_ok(), "background invites must not evict the on-screen code");
    }

    #[test]
    fn open_codes_never_exceed_the_cap() {
        let auth = Auth::default();
        for _ in 0..MAX_OPEN_CODES {
            auth.open_pairing();
        }
        assert!(auth.open_invite(None).is_none(), "invites refuse rather than exceeding MAX_OPEN_CODES");
        assert_eq!(auth.pairing.lock().unwrap().len(), MAX_OPEN_CODES);
        // Alternating manual and invite opens must never ratchet the open-code count past MAX_OPEN_CODES.
        for _ in 0..6 {
            auth.open_pairing();
            let _ = auth.open_invite(None);
            assert!(auth.pairing.lock().unwrap().len() <= MAX_OPEN_CODES);
        }
    }
}
