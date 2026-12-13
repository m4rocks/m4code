//! What a harness can be configured with: its models and the switches the settings page offers. `export_all` writes
//! them to `src/protocol/`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::harness::Harness;
use crate::protocol::ModelInfo;

/// Everything Settings → Harnesses shows for one harness, in one answer (`harness.config`).
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HarnessConfig {
    pub harness: Harness,
    /// On for new sessions (`enabled_harnesses`).
    pub enabled: bool,
    /// Why it cannot run here, in words: a missing CLI, no sign-in, an old Node.
    pub problem: Option<String>,
    /// What the adapter offers, whether or not each one is ticked.
    pub models: Vec<ModelInfo>,
    /// The ticked model ids, or `null` when every model is on (which is how a harness nobody configured is stored).
    pub picked: Option<Vec<String>>,
    pub delegation: HarnessDelegation,
    /// Claude Code's own settings; every other adapter is configured only by models and delegation.
    pub claude: Option<ClaudeHarnessConfig>,
    /// Every action the adapter declares, available or not (`capabilities.rs`).
    pub features: Vec<AdapterFeature>,
    /// Installation and authentication status for this harness on the host.
    pub setup: HarnessSetup,
}

/// Installation and authentication status for one harness, shown in Setup and Settings → Harnesses.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSetup {
    /// Whether the harness's CLI is installed and discoverable on this machine.
    pub installed: bool,
    /// Where the CLI was found, when installed.
    pub executable: Option<String>,
    /// Whether the user is signed in (`Some(true)` / `Some(false)`), or `None` when the CLI does not report it.
    pub authenticated: Option<bool>,
    /// Short human-readable account label when signed in (e.g. an email or "ChatGPT").
    pub account: Option<String>,
    /// The shell command m4code runs to install this CLI globally, shown to the user before or during install.
    pub install_command: Option<String>,
    /// Whether this harness supports signing out / switching accounts from m4code.
    pub can_sign_out: bool,
}

/// Result of `harness.install` or `harness.signIn`: a PTY terminal streaming the install or sign-in flow.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HarnessActionTerminal {
    pub terminal_id: String,
    pub command: String,
}

/// The one "Allow cross-harness subagents" switch: receiving delegated work and delegating out are the same choice.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HarnessDelegation {
    /// Can be delegated to (`access.on`).
    pub on: bool,
    /// Can be delegated to by another harness, and may call one itself (`access.cross_harness`).
    pub cross_harness: bool,
    /// Why the adapter cannot be a subagent at all; the switch is then shown disabled with this as its description.
    pub refusal: Option<String>,
}

/// Claude Code's own settings on the harness page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeHarnessConfig {
    /// New sessions start with Claude in Chrome (`chrome_default`).
    pub chrome: bool,
    /// The hidden-skills field: skill names separated by commas or spaces (`limits.skills_off`).
    pub hidden_skills: String,
    /// The `claude` CLI Settings pins (`claude_path`); `null` uses the one on the PATH.
    pub executable: Option<String>,
    /// The `claude` CLI discovery finds right now: the field's placeholder, so an empty setting still says what runs.
    pub found: Option<String>,
    /// Environment settings in m4code's or Claude Code's own settings that raise what a session costs.
    pub costly: Vec<CostlySetting>,
}

/// One setting that makes Claude Code cost more, and where it was found.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CostlySetting {
    pub name: String,
    /// "m4code's environment" or "Claude Code's settings.json".
    pub source: String,
    pub effect: String,
}

/// One row of the adapter checklist: what the adapter declares and, when it refuses, why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AdapterFeature {
    pub label: String,
    pub available: bool,
    /// The trailing word the page prints: `Supported`, `Restricted by terms`, `Unverified terms`, or `Unavailable`.
    pub status: String,
    /// The adapter's refusal, in a whole sentence.
    pub reason: Option<String>,
    /// Link to the vendor terms page when the capability is refused or unverified on terms grounds.
    pub terms_url: Option<String>,
}

/// One row of the models picker (`harness.models`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HarnessModelRow {
    pub id: String,
    pub name: String,
    pub picked: bool,
    /// The adapter still lists it. A ticked model it stopped listing stays in the picker, marked, so it can be unticked.
    pub offered: bool,
}

/// Writes this module's types to `src/protocol/` (`just protocol`).
pub fn export_all() -> Result<(), ts_rs::ExportError> {
    HarnessConfig::export_all()?;
    HarnessSetup::export_all()?;
    HarnessActionTerminal::export_all()?;
    HarnessDelegation::export_all()?;
    ClaudeHarnessConfig::export_all()?;
    CostlySetting::export_all()?;
    AdapterFeature::export_all()?;
    HarnessModelRow::export_all()
}
