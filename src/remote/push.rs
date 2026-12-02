use std::sync::{Arc, Mutex};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use super::auth::Auth;

pub struct Notice { pub session: String, pub body: String }

pub fn public_key(auth: &mut Auth) -> Result<String, String> {
    if auth.credentials.vapid_private.is_empty() {
        let key = p256::SecretKey::random(&mut rand_core::OsRng);
        auth.credentials.vapid_private = URL_SAFE_NO_PAD.encode(key.to_bytes());
        auth.save()?;
    }
    let bytes = URL_SAFE_NO_PAD.decode(&auth.credentials.vapid_private).map_err(|e| e.to_string())?;
    let key = p256::SecretKey::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(key.public_key().to_encoded_point(false).as_bytes()))
}

/// Restrict subscription URLs to browser-vendor push services. Never follow a redirect from one.
pub fn validate(info: &web_push::SubscriptionInfo) -> Result<url::Url, String> {
    let url = url::Url::parse(&info.endpoint).map_err(|_| "Invalid push endpoint.")?;
    let host = url.host_str().unwrap_or_default();
    if url.scheme() != "https" || url.port_or_known_default() != Some(443) || !url.username().is_empty() || url.password().is_some()
        || url.fragment().is_some() || info.endpoint.len() > 4096
        || !(host == "fcm.googleapis.com" || host == "updates.push.services.mozilla.com" || host.ends_with(".push.apple.com") || host == "web.push.apple.com" || host.ends_with(".notify.windows.com"))
    { return Err("Unsupported browser push endpoint.".into()); }
    let point = URL_SAFE_NO_PAD.decode(&info.keys.p256dh).map_err(|_| "Invalid push public key.")?;
    p256::PublicKey::from_sec1_bytes(&point).map_err(|_| "Invalid push public key.")?;
    if URL_SAFE_NO_PAD.decode(&info.keys.auth).map_err(|_| "Invalid push secret.")?.len() != 16 { return Err("Invalid push secret.".into()); }
    Ok(url)
}
fn public_address(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => !ip.is_private() && !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() && !ip.is_multicast()
            && ip.octets()[0] != 0 && !(ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])) && ip.octets()[0] < 240,
        std::net::IpAddr::V6(ip) => ip.to_ipv4_mapped().map(|ip| public_address(ip.into())).unwrap_or(!ip.is_loopback() && !ip.is_unspecified() && !ip.is_multicast() && (ip.segments()[0] & 0xfe00 != 0xfc00) && (ip.segments()[0] & 0xffc0 != 0xfe80)),
    }
}
async fn send(info: &web_push::SubscriptionInfo, private: &str, origin: &str, notice: &Notice) -> Result<u16, String> {
    let url = validate(info)?;
    let host = url.host_str().ok_or("Missing push host.")?;
    let addresses: Vec<_> = tokio::net::lookup_host((host, 443)).await.map_err(|e| e.to_string())?.collect();
    if addresses.is_empty() || addresses.iter().any(|a| !public_address(a.ip())) { return Err("Push endpoint resolved to a private address.".into()); }
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10)).resolve_to_addrs(host, &addresses).build().map_err(|e| e.to_string())?;
    let payload = serde_json::to_vec(&serde_json::json!({"title":"m4code", "body":notice.body, "url":format!("/#/session/{}", notice.session), "tag":format!("session:{}", notice.session)})).map_err(|e| e.to_string())?;
    let mut signature = web_push::VapidSignatureBuilder::from_base64(private, info).map_err(|e| e.to_string())?;
    signature.add_claim("sub", origin);
    let mut builder = web_push::WebPushMessageBuilder::new(info);
    builder.set_ttl(300);
    builder.set_payload(web_push::ContentEncoding::Aes128Gcm, &payload);
    builder.set_vapid_signature(signature.build().map_err(|e| e.to_string())?);
    let request = web_push::request_builder::build_request::<Vec<u8>>(builder.build().map_err(|e| e.to_string())?);
    let mut outgoing = client.post(info.endpoint.clone());
    for (name, value) in request.headers() { outgoing = outgoing.header(name.as_str(), value.as_bytes()); }
    let response = outgoing.body(request.into_body()).send().await.map_err(|e| e.to_string())?;
    Ok(response.status().as_u16())
}

pub async fn worker(auth: Arc<Mutex<Auth>>, origin: String, mut notices: tokio::sync::mpsc::Receiver<Notice>) {
    while let Some(notice) = notices.recv().await {
        let ids = auth.lock().unwrap().credentials.devices.iter().filter(|d| d.subscription.is_some()).map(|d| d.id.clone()).collect::<Vec<_>>();
        for id in ids {
            for attempt in 0..3 {
                let current = {
                    let a = auth.lock().unwrap();
                    a.credentials.devices.iter().find(|d| d.id == id).and_then(|d| d.subscription.clone()).map(|s| (s, a.credentials.vapid_private.clone()))
                };
                let Some((info, private)) = current else { break };
                match send(&info, &private, &origin, &notice).await {
                    Ok(404 | 410) => {
                        let mut a = auth.lock().unwrap();
                        if let Some(d) = a.credentials.devices.iter_mut().find(|d| d.id == id && d.subscription.as_ref() == Some(&info)) { d.subscription = None; let _ = a.save(); }
                        break;
                    }
                    Ok(status) if status < 500 && status != 429 => break,
                    _ if attempt < 2 => tokio::time::sleep(std::time::Duration::from_secs(2_u64.pow(attempt + 1))).await,
                    _ => break,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_and_tailnet_destinations_are_rejected() {
        for ip in ["127.0.0.1", "192.168.1.1", "100.100.100.100", "169.254.1.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"] {
            assert!(!public_address(ip.parse().unwrap()), "{ip}");
        }
        assert!(public_address("8.8.8.8".parse().unwrap()));
        assert!(validate(&web_push::SubscriptionInfo::new("https://fcm.googleapis.com.evil.test/x", "x", "x")).is_err());
    }
}
