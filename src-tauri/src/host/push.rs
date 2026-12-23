//! Web Push to paired browsers, so a phone hears that a session needs it while the app is closed. Each message is
//! encrypted for the browser (RFC 8291, `aes128gcm`) and signed with a VAPID key (RFC 8292) that the browser made for
//! itself and handed every host it pairs with: a browser holds one push subscription bound to one key, and every host
//! must be able to reach it.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use ring::error::Unspecified;
use ring::rand::{SecureRandom, SystemRandom};
use ring::{aead, agreement, hkdf, signature};
use serde_json::json;

use super::Host;
use crate::protocol::NotifyKind;
use crate::store::db::{PushSubscription, now_ms};

/// A subscription as a browser sends it, decoded and checked so nothing malformed reaches the table; or which part is
/// wrong.
pub fn parse_subscription(endpoint: &str, p256dh: &str, auth: &str, vapid_private: &str, vapid_public: &str) -> Result<PushSubscription, String> {
    let Some(url) = https(endpoint) else {
        return Err("endpoint is not an https URL".into());
    };
    // Push services are public names (fcm.googleapis.com, web.push.apple.com, …): an address or a local name would make
    // this host post to something on its own network every time a session needs someone.
    let name = url.domain().unwrap_or_default().trim_end_matches('.').to_ascii_lowercase();
    if !url.username().is_empty() || url.password().is_some() || !name.contains('.') || name.ends_with(".local") || name.ends_with(".localhost") || name.ends_with(".ts.net") {
        return Err("endpoint is not a push service".into());
    }
    let decode = |name: &str, value: &str, len: usize| -> Result<Vec<u8>, String> {
        match B64.decode(value.trim_end_matches('=')) {
            Ok(bytes) if bytes.len() == len => Ok(bytes),
            _ => Err(format!("{name} is not a {len}-byte base64url value")),
        }
    };
    let subscription = PushSubscription {
        endpoint: endpoint.to_string(),
        p256dh: decode("p256dh", p256dh, 65)?,
        auth: decode("auth", auth, 16)?,
        vapid_private: decode("vapidPrivate", vapid_private, 32)?,
        vapid_public: decode("vapidPublic", vapid_public, 65)?,
    };
    if signing_key(&subscription.vapid_private, &subscription.vapid_public).is_err() {
        return Err("vapidPrivate and vapidPublic are not one P-256 key pair".into());
    }
    if encrypt(b"", &subscription.p256dh, &subscription.auth).is_err() {
        return Err("p256dh is not a P-256 public key".into());
    }
    Ok(subscription)
}

/// The most of a notice's text a push carries: push services take about 4 KB, and a failed turn's reason can be a whole
/// error log. The session holds the rest.
const MAX_BODY_BYTES: usize = 2_000;

fn clip(text: &str) -> &str {
    if text.len() <= MAX_BODY_BYTES {
        return text;
    }
    let mut end = MAX_BODY_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Sends a notice to every subscribed browser, off the caller's thread. A subscription the push service no longer
/// knows (the browser unsubscribed, or the app was removed) is dropped.
pub fn deliver(host: &Arc<Host>, thread_id: Option<&str>, title: &str, body: &str, kind: NotifyKind) {
    let subscriptions = host.db.push_subscriptions();
    if subscriptions.is_empty() {
        return;
    }
    let payload = json!({ "title": clip(title), "body": clip(body), "threadId": thread_id, "kind": kind, "hostId": host.environment_id }).to_string();
    let host = Arc::clone(host);
    std::thread::spawn(move || {
        for subscription in subscriptions {
            match send(&subscription, payload.as_bytes()) {
                Ok(Sent::Delivered) => {}
                Ok(Sent::Gone) => host.db.remove_push_subscription(&subscription.endpoint),
                Err(why) => eprintln!("push to {} failed: {why}", origin(&subscription.endpoint).as_deref().unwrap_or("?")),
            }
        }
    });
}

enum Sent {
    Delivered,
    Gone,
}

fn send(subscription: &PushSubscription, payload: &[u8]) -> Result<Sent, String> {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    let agent = AGENT.get_or_init(|| {
        ureq::Agent::config_builder().http_status_as_error(false).timeout_global(Some(Duration::from_secs(15))).build().into()
    });
    let body = encrypt(payload, &subscription.p256dh, &subscription.auth).map_err(|_| "cannot encrypt".to_string())?;
    let authorization = vapid(&subscription.endpoint, &subscription.vapid_private, &subscription.vapid_public, now_ms() / 1000)?;
    let request = ureq::http::Request::builder()
        .method("POST")
        .uri(&subscription.endpoint)
        .header("Authorization", authorization)
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        // A day: a notice older than that is no longer news.
        .header("TTL", "86400")
        .header("Urgency", "high")
        .body(body)
        .map_err(|e| e.to_string())?;
    let response = agent.run(request).map_err(|e| e.to_string())?;
    match response.status().as_u16() {
        200..=299 => Ok(Sent::Delivered),
        404 | 410 => Ok(Sent::Gone),
        status => Err(format!("the push service answered {status}")),
    }
}

/// `scheme://host[:port]` of a URL, which is what a VAPID token's audience must be.
fn origin(url: &str) -> Option<String> {
    https(url).map(|url| url.origin().ascii_serialization())
}

fn https(url: &str) -> Option<url::Url> {
    url::Url::parse(url).ok().filter(|url| url.scheme() == "https")
}

fn signing_key(private: &[u8], public: &[u8]) -> Result<signature::EcdsaKeyPair, Unspecified> {
    signature::EcdsaKeyPair::from_private_key_and_public_key(
        &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
        private,
        public,
        &SystemRandom::new(),
    )
    .map_err(|_| Unspecified)
}

/// The `Authorization` header: a 12-hour ES256 token for the push service's origin, and the key that verifies it.
fn vapid(endpoint: &str, private: &[u8], public: &[u8], now_secs: i64) -> Result<String, String> {
    let audience = origin(endpoint).ok_or("the endpoint is not an https URL")?;
    let header = B64.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    // Apple's push service refuses a token without a contact; the app's address is the one it has.
    let claims = B64.encode(json!({ "aud": audience, "exp": now_secs + 12 * 3600, "sub": "https://code.m4.rocks" }).to_string());
    let input = format!("{header}.{claims}");
    let key = signing_key(private, public).map_err(|_| "the VAPID key is not usable")?;
    let signature = key.sign(&SystemRandom::new(), input.as_bytes()).map_err(|_| "cannot sign the VAPID token")?;
    Ok(format!("vapid t={input}.{}, k={}", B64.encode(signature.as_ref()), B64.encode(public)))
}

/// HKDF output of a given length, which ring takes as a key type.
struct Len(usize);

impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

fn expand(prk: &hkdf::Prk, info: &[&[u8]], len: usize) -> Result<Vec<u8>, Unspecified> {
    let mut out = vec![0; len];
    prk.expand(info, Len(len))?.fill(&mut out)?;
    Ok(out)
}

/// The body of one push message: `payload` in a single `aes128gcm` record, keyed by a fresh ECDH key agreed with the
/// browser's `p256dh` key and mixed with its `auth` secret.
fn encrypt(payload: &[u8], ua_public: &[u8], auth: &[u8]) -> Result<Vec<u8>, Unspecified> {
    let rng = SystemRandom::new();
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)?;
    let as_public = private.compute_public_key()?;
    let as_public = as_public.as_ref();
    let mut salt = [0u8; 16];
    rng.fill(&mut salt)?;

    // RFC 8291 §3.4: the input key comes from the shared secret, salted with the auth secret, over both public keys.
    let ikm = agreement::agree_ephemeral(private, &agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, ua_public), |shared| {
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(shared);
        expand(&prk, &[b"WebPush: info\0", ua_public, as_public], 32)
    })??;
    // RFC 8188 §2.2: the content key and nonce, from the input key and this message's salt.
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(&ikm);
    let cek = expand(&prk, &[b"Content-Encoding: aes128gcm\0"], 16)?;
    let nonce = expand(&prk, &[b"Content-Encoding: nonce\0"], 12)?;

    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &cek)?);
    let mut record = payload.to_vec();
    // The padding delimiter of the last (and only) record.
    record.push(2);
    key.seal_in_place_append_tag(aead::Nonce::try_assume_unique_for_key(&nonce)?, aead::Aad::empty(), &mut record)?;

    let mut body = Vec::with_capacity(16 + 4 + 1 + as_public.len() + record.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&4096u32.to_be_bytes());
    body.push(as_public.len() as u8);
    body.extend_from_slice(as_public);
    body.extend_from_slice(&record);
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_endpoint_cannot_hide_a_local_host() {
        let check = |endpoint: &str| parse_subscription(endpoint, "", "", "", "").unwrap_err();
        for endpoint in ["https://desk.tail1.ts.net.:8734/x", "https://127.0.0.1?a=.x", "https://a.b@127.0.0.1:8443/x", "https://[::1]/x", "https://a.localhost:8734/x", "https://a:b@push.example.com/x"] {
            assert_eq!(check(endpoint), "endpoint is not a push service", "{endpoint}");
        }
        assert_ne!(check("https://fcm.googleapis.com/fcm/send/x"), "endpoint is not a push service");
    }


    /// The browser's side of RFC 8291, written from the RFC rather than from `encrypt`: what a push service hands the
    /// browser, opened with its own private key.
    fn decrypt(body: &[u8], ua_private: agreement::EphemeralPrivateKey, ua_public: &[u8], auth: &[u8]) -> Vec<u8> {
        let salt = &body[..16];
        assert_eq!(u32::from_be_bytes(body[16..20].try_into().unwrap()), 4096);
        let id_len = body[20] as usize;
        let as_public = &body[21..21 + id_len];
        let ciphertext = &body[21 + id_len..];

        let ecdh = agreement::agree_ephemeral(ua_private, &agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, as_public), |s| {
            s.to_vec()
        })
        .unwrap();
        let mut key_info = b"WebPush: info".to_vec();
        key_info.push(0);
        key_info.extend_from_slice(ua_public);
        key_info.extend_from_slice(as_public);
        let ikm = expand(&hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(&ecdh), &[&key_info], 32).unwrap();
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&ikm);
        let mut cek_info = b"Content-Encoding: aes128gcm".to_vec();
        cek_info.push(0);
        let mut nonce_info = b"Content-Encoding: nonce".to_vec();
        nonce_info.push(0);
        let cek = expand(&prk, &[&cek_info], 16).unwrap();
        let nonce = expand(&prk, &[&nonce_info], 12).unwrap();

        let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &cek).unwrap());
        let mut buffer = ciphertext.to_vec();
        let plain = key
            .open_in_place(aead::Nonce::try_assume_unique_for_key(&nonce).unwrap(), aead::Aad::empty(), &mut buffer)
            .unwrap();
        assert_eq!(plain.last(), Some(&2), "the last record ends in the delimiter 2");
        plain[..plain.len() - 1].to_vec()
    }

    #[test]
    fn a_browser_opens_what_it_is_sent() {
        let rng = SystemRandom::new();
        let ua_private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
        let ua_public = ua_private.compute_public_key().unwrap().as_ref().to_vec();
        let auth = [7u8; 16];

        let body = encrypt(br#"{"title":"Needs you"}"#, &ua_public, &auth).unwrap();
        assert_eq!(decrypt(&body, ua_private, &ua_public, &auth), br#"{"title":"Needs you"}"#);
    }

    #[test]
    fn the_vapid_token_names_the_push_origin_and_verifies_with_its_key() {
        let rng = SystemRandom::new();
        let pkcs8 = signature::EcdsaKeyPair::generate_pkcs8(&signature::ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let pair = signature::EcdsaKeyPair::from_pkcs8(&signature::ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        use signature::KeyPair;
        let public = pair.public_key().as_ref().to_vec();
        // The private scalar sits in the last 32 bytes before the public key in ring's PKCS#8 layout; the browser sends
        // it bare (JWK `d`), so the test recovers it the same way.
        let der = pkcs8.as_ref();
        let at = der.windows(2).position(|w| w == [0x04, 0x20]).unwrap() + 2;
        let private = &der[at..at + 32];

        let header = vapid("https://web.push.apple.com/QGt1:abc", private, &public, 1_000).unwrap();
        let (token, k) = header.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
        assert_eq!(B64.decode(k).unwrap(), public);
        let (input, sig) = token.rsplit_once('.').unwrap();
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, &public)
            .verify(input.as_bytes(), &B64.decode(sig).unwrap())
            .unwrap();
        let claims: serde_json::Value = serde_json::from_slice(&B64.decode(input.split_once('.').unwrap().1).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://web.push.apple.com");
        assert_eq!(claims["exp"], 1_000 + 12 * 3600);
    }

    #[test]
    fn a_long_notice_is_cut_at_a_character() {
        let text = "é".repeat(MAX_BODY_BYTES);
        let cut = clip(&text);
        assert!(cut.len() <= MAX_BODY_BYTES && cut.chars().all(|c| c == 'é'));
        assert_eq!(clip("short"), "short");
    }

    #[test]
    fn keys_are_checked_before_they_are_kept() {
        let ok = B64.encode([4u8; 65]);
        let endpoint = "https://fcm.googleapis.com/fcm/send/abc";
        assert!(parse_subscription("http://x/1", &ok, &B64.encode([1u8; 16]), &B64.encode([1u8; 32]), &ok).unwrap_err().contains("https"));
        for local in ["https://10.0.0.1/x", "https://[fd7a:115c::1]:443/x", "https://router/x", "https://nas.local/x", "https://desk.tail1.ts.net/x"] {
            assert!(parse_subscription(local, &ok, &B64.encode([1u8; 16]), &B64.encode([1u8; 32]), &ok).unwrap_err().contains("push service"), "{local}");
        }
        assert!(parse_subscription(endpoint, &ok, &B64.encode([1u8; 15]), &B64.encode([1u8; 32]), &ok).unwrap_err().contains("auth"));
        // Right lengths, but the private half does not match the public one.
        assert!(parse_subscription(endpoint, &ok, &B64.encode([1u8; 16]), &B64.encode([1u8; 32]), &ok).unwrap_err().contains("key pair"));
    }
}
