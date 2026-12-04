//! Serializable host settings snapshot and partial update patch sent over the remote protocol.

use serde::{Deserialize, Serialize};

/// Summary of a paired client device on a host (never includes its secret token).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairedDeviceInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub has_push: bool,
}

/// Host-side settings exposed to remote clients via `settings/get` and `settings/changed`.
/// Client-local preferences (UI scale, window layout, browser Web Push switch) are intentionally excluded.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostSettings {
    pub default_harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    pub effort: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_generation_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_handoff_model: Option<String>,
    pub follow_up: String,
    pub auto_compact: bool,
    pub auto_compact_threshold: u64,
    pub usage_display: String,
    pub notify_model_on_limit: bool,
    pub auto_handoff_on_limit: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
    pub chrome_default: bool,
    #[serde(default)]
    pub enabled_harnesses: Vec<String>,
    #[serde(default)]
    pub m4code_tools_off: Vec<String>,
    #[serde(default)]
    pub paired_devices: Vec<PairedDeviceInfo>,
}

/// Deserializes a present JSON field (`null` -> `Some(None)`, value -> `Some(Some(v))`) while an absent field
/// stays `None` via `#[serde(default)]`.
fn deserialize_patch_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Partial update sent via `settings/update`. Only `Some(...)` fields are applied on the host.
/// Fields that can be cleared use `Option<Option<T>>` (`None` = leave unchanged, `Some(None)` = clear).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostSettingsPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_patch_option")]
    pub default_model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_patch_option")]
    pub permission: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_patch_option")]
    pub text_generation_model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_patch_option")]
    pub auto_handoff_model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_up: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_threshold: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_model_on_limit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_handoff_on_limit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_patch_option")]
    pub shell: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chrome_default: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_harnesses: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub m4code_tools_off: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoke_device: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_patch_round_trips_clear_and_unchanged_fields() {
        let patch = HostSettingsPatch {
            auto_compact: Some(false),
            shell: Some(None),
            ..Default::default()
        };
        let encoded = serde_json::to_string(&patch).unwrap();
        let decoded: HostSettingsPatch = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, patch);
        assert_eq!(decoded.shell, Some(None));
        assert_eq!(decoded.default_harness, None);
    }
}
