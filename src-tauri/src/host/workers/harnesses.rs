//! `harness.*` beyond `harness.doctor`: the models a harness offers and the switches its settings page writes
//! (CONTRACT.md). Every rule the old Settings → Harnesses page held lives here, so a client only draws it.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;

use crate::harness::capabilities::Group;
use crate::harness::claude::trim::Limits;
use crate::harness::subagents::{Agent, AgentModel};
use crate::harness::{Harness, Installer, SubagentAccess};
use crate::host::Host;
use crate::protocol::harness_config::{
    AdapterFeature, ClaudeHarnessConfig, CostlySetting, HarnessActionTerminal, HarnessConfig, HarnessDelegation,
    HarnessModelRow, HarnessSetup,
};
use crate::protocol::{ErrorCode, ModelInfo, RpcError};
use crate::store::Settings;

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        // Reading the page touches disk (the discovery that says whether a CLI exists), so it waits off the runtime.
        "harness.checkUpdate" => {
            let HarnessParam { harness } = parse(params)?;
            let settings = host.settings();
            tokio::task::spawn_blocking(move || check_update(&settings, harness)).await
                .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        }
        "harness.config" => {
            let host = host.clone();
            tokio::task::spawn_blocking(move || config(&host, params)).await.map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        }
        "harness.set" => {
            let path = params["path"].as_str().map(str::to_string);
            let finds_models = matches!(path.as_deref(), Some("enabled_harnesses" | "claude_path"));
            let syncs_skills = matches!(path.as_deref(), Some("enabled_harnesses" | "custom_subagents"));
            let is_shared = path.as_deref().is_some_and(super::super::peers::is_shared_setting);
            let done = set(host, params)?;
            if is_shared {
                super::super::peers::schedule_push(host.clone());
            }
            // A harness switched on, or Claude Code found somewhere else, has models nobody has asked it for yet.
            if finds_models {
                host.refresh_models();
            }
            if syncs_skills {
                super::sync_skills(host.clone(), None);
            }
            Ok(done)
        }
        "harness.models" => models(host, params),
        "harness.setModels" => set_models(host, params),
        "harness.install" => install(host, params).await,
        "harness.signIn" => sign_in(host, params).await,
        "harness.signOut" => sign_out(host, params).await,
        other => Err(super::unsupported(other)),
    }
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn invalid(message: String) -> RpcError {
    RpcError::new(ErrorCode::BadRequest, message)
}

#[derive(Deserialize)]
struct HarnessParam {
    harness: Harness,
}

// ---- harness.config ------------------------------------------------------------------------------------------------

fn config(host: &Host, params: Value) -> Result<Value, RpcError> {
    let HarnessParam { harness } = parse(params)?;
    let settings = host.settings();
    let problem = host.harnesses().into_iter().find(|info| info.harness == harness).and_then(|info| info.problem);
    Ok(serde_json::to_value(config_of(&settings, harness, problem))?)
}

/// Everything the page shows for `harness`, read from the settings and the adapter's own declarations.
fn config_of(settings: &Settings, harness: Harness, problem: Option<String>) -> HarnessConfig {
    let access = settings.subagent_access(harness);
    let picked = settings.picked_models(harness);
    HarnessConfig {
        harness,
        enabled: settings.harness_enabled(harness),
        models: catalog(settings, harness, problem.as_deref()).into_iter().map(|model| ModelInfo { id: model.id, name: model.name, efforts: model.efforts }).collect(),
        problem,
        // No stored list is the old app's "every model is on", which the page shows as nothing ticked in particular.
        picked: (!picked.is_empty()).then(|| picked.to_vec()),
        delegation: HarnessDelegation {
            on: access.on,
            cross_harness: access.cross_harness,
            refusal: harness.adapter().capabilities.subagent().refusal().map(str::to_string),
        },
        claude: (harness == Harness::Claude).then(|| ClaudeHarnessConfig {
            chrome: settings.chrome_default,
            hidden_skills: settings.limits.text(),
            executable: settings.executable_path(harness).map(|path| path.to_string_lossy().into_owned()),
            found: (harness.adapter().discover)(settings.executable_path(harness)).map(|path| path.to_string_lossy().into_owned()),
            costly: costly(),
        }),
        features: features(harness),
        setup: setup_of(settings, harness),
    }
}

/// The models a harness offers: only those its adapter reported when it has no problem. Uninitialized or errored
/// adapters offer no models.
fn catalog(settings: &Settings, harness: Harness, problem: Option<&str>) -> Vec<AgentModel> {
    if problem.is_some() {
        return Vec::new();
    }
    settings.harness_models(harness).to_vec()
}

fn costly() -> Vec<CostlySetting> {
    crate::harness::claude::costly::scan()
        .into_iter()
        .map(|found| CostlySetting { name: found.name.to_string(), source: found.source.to_string(), effect: found.effect.to_string() })
        .collect()
}

/// The adapter checklist: one row per capability group, derived from the adapter's capability table.
fn features(harness: Harness) -> Vec<AdapterFeature> {
    let caps = &harness.adapter().capabilities;
    Group::ALL
        .into_iter()
        .map(|group| {
            let fact = caps.fact(group);
            let declared = fact.declared();
            AdapterFeature {
                label: group.label().to_string(),
                available: declared.allowed(),
                status: fact.status().to_string(),
                reason: declared.refusal().map(str::to_string),
                terms_url: fact.terms_url().map(str::to_string),
            }
        })
        .collect()
}

// ---- harness.models ------------------------------------------------------------------------------------------------

fn models(host: &Host, params: Value) -> Result<Value, RpcError> {
    let HarnessParam { harness } = parse(params)?;
    let problem = host.harnesses().into_iter().find(|info| info.harness == harness).and_then(|info| info.problem);
    Ok(serde_json::to_value(model_rows(&host.settings(), harness, problem.as_deref()))?)
}

/// The picker's rows: what the adapter offers, then any ticked model it no longer offers so it can be unticked.
/// Searching is the picker's own: it filters the rows it has, so the host has one fewer rule to keep in step.
fn model_rows(settings: &Settings, harness: Harness, problem: Option<&str>) -> Vec<HarnessModelRow> {
    let catalog = catalog(settings, harness, problem);
    if catalog.is_empty() {
        return Vec::new();
    }
    let picked = settings.picked_models(harness);
    let mut rows: Vec<HarnessModelRow> = catalog
        .iter()
        .map(|model| HarnessModelRow {
            id: model.id.clone(),
            name: model.name.clone(),
            picked: is_ticked(picked, &model.id),
            offered: true,
        })
        .collect();
    rows.extend(picked.iter().filter(|id| !catalog.iter().any(|model| &model.id == *id)).map(|id| HarnessModelRow {
        id: id.clone(),
        name: id.clone(),
        picked: true,
        offered: false,
    }));
    rows
}

/// Whether `id` is ticked. A harness nobody configured has every model ticked, which is stored as no list at all.
fn is_ticked(picked: &[String], id: &str) -> bool {
    picked.is_empty() || picked.iter().any(|ticked| ticked == id)
}

// ---- harness.set ---------------------------------------------------------------------------------------------------

fn set(host: &Host, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        harness: Harness,
        path: String,
        value: Value,
    }
    let P { harness, path, value } = parse(params)?;
    let before = host.settings();
    let mut after = before.clone();
    apply(&mut after, harness, &path, value).map_err(invalid)?;
    save(host, &before, &after)?;
    Ok(Value::Null)
}

/// Write what `apply` made of the settings; `Host::save_settings` writes the changed keys and refreshes the harness
/// list for the keys it is built from.
fn save(host: &Host, before: &Settings, after: &Settings) -> Result<(), RpcError> {
    host.save_settings(before, after).map_err(invalid)
}

/// Apply one write of the page to `settings`, refusing what the page refuses. `harness` is the harness whose page made
/// it: a path that belongs to another harness is a mistake, not a write.
fn apply(settings: &mut Settings, harness: Harness, path: &str, value: Value) -> Result<(), String> {
    match path {
        "enabled_harnesses" => {
            let asked: Vec<Harness> = serde_json::from_value(value).map_err(|e| format!("enabled_harnesses: {e}"))?;
            let enabled: Vec<Harness> = Harness::registered().filter(|candidate| asked.contains(candidate)).collect();
            if enabled.is_empty() {
                return Err("At least one harness stays on: m4code needs somewhere to start a session.".into());
            }
            settings.enabled_harnesses = Some(enabled);
        }
        "claude_path" => {
            only_claude(harness)?;
            settings.claude_path = match serde_json::from_value::<Option<String>>(value).map_err(|e| format!("claude_path: {e}"))? {
                Some(text) if !text.trim().is_empty() => Some(executable(&text)?),
                _ => None,
            };
        }
        "chrome_default" => {
            only_claude(harness)?;
            settings.chrome_default = serde_json::from_value(value).map_err(|e| format!("chrome_default: {e}"))?;
        }
        "limits" => {
            only_claude(harness)?;
            let text = value.as_str().ok_or("limits: the hidden-skills field takes text.")?;
            settings.limits = Limits::parse(text)?;
        }
        "claude_models" => {
            only_claude(harness)?;
            let models: Vec<AgentModel> = serde_json::from_value(value).map_err(|e| format!("claude_models: {e}"))?;
            settings.set_harness_models(Harness::Claude, models);
        }
        "claude_picked" => {
            only_claude(harness)?;
            settings.claude_picked = serde_json::from_value(value).map_err(|e| format!("claude_picked: {e}"))?;
        }
        "custom_subagents" => {
            // The whole object writes every agent at once, so only a page that owns none of them may replace it: the
            // old app's own page, whose harness is not an agent harness.
            if harness.agent().is_some() {
                return Err(format!("{}'s subagent settings belong to its own page, not this one.", harness.name()));
            }
            settings.custom_subagents = serde_json::from_value(value).map_err(|e| format!("custom_subagents: {e}"))?;
        }
        "claude_subagents" => {
            only_claude(harness)?;
            let asked: SubagentAccess = serde_json::from_value(value).map_err(|e| format!("claude_subagents: {e}"))?;
            let both = asked.on && asked.cross_harness;
            settings.claude_subagents = SubagentAccess { on: both, cross_harness: both, edits: asked.edits };
        }
        "claude_subagents.on" | "claude_subagents.cross_harness" => {
            only_claude(harness)?;
            let on = serde_json::from_value::<bool>(value).map_err(|e| format!("{path}: {e}"))?;
            settings.claude_subagents = SubagentAccess { on, cross_harness: on, edits: settings.claude_subagents.edits };
        }
        "claude_subagents.edits" => {
            only_claude(harness)?;
            settings.claude_subagents.edits = serde_json::from_value(value).map_err(|e| format!("{path}: {e}"))?;
        }
        other if other.starts_with("custom_subagents.") => {
            let rest = &other["custom_subagents.".len()..];
            let agent = agent_of(rest).or_else(|| Agent::ALL.into_iter().find(|agent| rest.starts_with(agent.key())))
                .ok_or_else(|| format!("{rest} is not one of m4code's subagents."))?;
            let field = &rest[agent.key().len()..];
            if harness.agent() != Some(agent) {
                return Err(format!("{}'s subagent settings belong to its own page, not this one.", agent.name()));
            }
            if field == "_catalog" {
                let models: Vec<AgentModel> = serde_json::from_value(value).map_err(|e| format!("subagents_catalog: {e}"))?;
                settings.set_harness_models(harness, models);
            } else {
                apply_agent(settings.custom_subagents.get_mut(agent), field, value)?;
            }
        }
        other => return Err(format!("{other} is not a setting this page writes.")),
    }
    Ok(())
}

/// One flat key of a custom subagent's settings. The single delegation switch writes the legacy `on` and
/// `cross_harness` together, so the two can never disagree.
fn apply_agent(choice: &mut crate::harness::subagents::AgentChoice, field: &str, value: Value) -> Result<(), String> {
    match field {
        "" | "_cross_harness" => {
            let on = serde_json::from_value::<bool>(value).map_err(|e| format!("subagents{field}: {e}"))?;
            choice.on = on;
            choice.cross_harness = on;
        }
        "_edits" => choice.edits = serde_json::from_value(value).map_err(|e| format!("subagents_edits: {e}"))?,
        "_models" => choice.models = serde_json::from_value(value).map_err(|e| format!("subagents_models: {e}"))?,
        other => return Err(format!("subagents{other} is not a setting this page writes.")),
    }
    Ok(())
}

fn agent_of(key: &str) -> Option<Agent> {
    Agent::ALL.into_iter().find(|agent| agent.key() == key)
}

fn only_claude(harness: Harness) -> Result<(), String> {
    if harness == Harness::Claude {
        Ok(())
    } else {
        Err(format!("{} has no Claude Code settings.", harness.name()))
    }
}

/// The `claude` CLI Settings pins: an existing file, or the absolute path of a program on the PATH. A bare name is
/// resolved before it is stored, because discovery only honours a path that is a file.
fn executable(text: &str) -> Result<PathBuf, String> {
    let path = Path::new(text.trim());
    if path.is_file() {
        return Ok(path.to_path_buf());
    }
    crate::harness::find(text.trim()).ok_or_else(|| format!("Claude path: “{text}” is not a file or a program on PATH."))
}

// ---- harness.setModels ---------------------------------------------------------------------------------------------

fn set_models(host: &Host, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        harness: Harness,
        picked: Vec<String>,
    }
    let P { harness, picked } = parse(params)?;
    let before = host.settings();
    let mut after = before.clone();
    store_picked(&mut after, harness, picked);
    save(host, &before, &after)?;
    Ok(Value::Null)
}

/// The tick list as the page stores it. No list at all means every model is on; the page can never untick the last
/// one, so an empty list only ever arrives as "all of them".
fn store_picked(settings: &mut Settings, harness: Harness, picked: Vec<String>) {
    match harness.agent() {
        None => settings.claude_picked = picked,
        Some(agent) => settings.custom_subagents.get_mut(agent).models = picked,
    }
}

// ---- install & authentication --------------------------------------------------------------------------------------

const AUTH_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const AUTH_CACHE_TTL: Duration = Duration::from_secs(60);

type AuthReading = (Option<bool>, Option<String>);
type AuthCacheEntry = (Option<PathBuf>, Instant, AuthReading);

fn auth_cache() -> &'static Mutex<HashMap<Harness, AuthCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<Harness, AuthCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn in_flight() -> &'static Mutex<HashSet<Harness>> {
    static SET: OnceLock<Mutex<HashSet<Harness>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Drops cached auth readings so the next `harness.config` probes fresh (called on Recheck, install, sign-in, sign-out).
pub(super) fn invalidate_auth_cache(harness: Option<Harness>) {
    let mut cache = auth_cache().lock().unwrap();
    match harness {
        Some(h) => {
            cache.remove(&h);
        }
        None => cache.clear(),
    }
}

struct Maintenance(Harness);

impl Drop for Maintenance {
    fn drop(&mut self) {
        in_flight().lock().unwrap().remove(&self.0);
    }
}

fn claim_in_flight(harness: Harness) -> Result<Maintenance, RpcError> {
    if !in_flight().lock().unwrap().insert(harness) {
        return Err(RpcError::new(
            ErrorCode::Conflict,
            format!("Another setup action for {} is running. Wait for it to finish and try again.", harness.name()),
        ));
    }
    Ok(Maintenance(harness))
}

fn setup_of(settings: &Settings, harness: Harness) -> HarnessSetup {
    let adapter = harness.adapter();
    let configured = settings.executable_path(harness);
    let sign_in_exe = (adapter.sign_in.locate)(configured);
    let discovered = sign_in_exe.clone().or_else(|| (adapter.discover)(configured));
    let (authenticated, account) = match sign_in_exe.as_deref() {
        Some(_) if std::env::var("M4CODE_ACP_SERVER").is_ok_and(|s| !s.is_empty()) => (None, None),
        Some(exe) => cached_probe_auth(harness, exe),
        None => (None, None),
    };
    HarnessSetup {
        installed: discovered.is_some(),
        executable: discovered.map(|path| path.to_string_lossy().into_owned()),
        authenticated,
        account,
        install_command: Some(install_display(harness)),
        can_sign_out: !adapter.sign_in.logout_args.is_empty(),
    }
}

fn cached_probe_auth(harness: Harness, executable: &Path) -> AuthReading {
    {
        let cache = auth_cache().lock().unwrap();
        if let Some((path, at, reading)) = cache.get(&harness)
            && path.as_deref() == Some(executable)
            && at.elapsed() < AUTH_CACHE_TTL
        {
            return reading.clone();
        }
    }
    let reading = {
        let _probe = crate::harness::runner::probe_lock(harness).lock().unwrap_or_else(|e| e.into_inner());
        probe_auth(harness, executable)
    };
    auth_cache()
        .lock()
        .unwrap()
        .insert(harness, (Some(executable.to_path_buf()), Instant::now(), reading.clone()));
    reading
}

/// Antigravity's installer cannot upgrade an existing CLI: both install scripts stop at a notice because agy
/// self-updates in the background during regular runs. m4code therefore never offers it as an update command.
fn self_updates(harness: Harness) -> bool {
    matches!(harness.adapter().installer, Installer::Antigravity)
}

// An installer must target the CLI we found, not add a second copy earlier or later on PATH.
fn installer_matches(harness: Harness, exe: &Path) -> bool {
    let Some(dir) = exe.parent() else { return false };
    match harness.adapter().installer {
        Installer::Uv(package) => {
            let Some(uv) = find_installer("uv") else { return false };
            let Some((true, bin, _)) = run_quiet(&uv, &["tool", "dir", "--bin"]) else { return false };
            let Some((true, root, _)) = run_quiet(&uv, &["tool", "dir"]) else { return false };
            dir == Path::new(bin.trim()) && Path::new(root.trim()).join(package).join("uv-receipt.toml").is_file()
        }
        Installer::Antigravity if cfg!(windows) => std::env::var_os("LOCALAPPDATA")
            .is_some_and(|local| dir == Path::new(&local).join("agy/bin")),
        Installer::Claude | Installer::Antigravity => dir == home_cwd().join(".local/bin"),
        Installer::Npm(package) => {
            let Some(npm) = find_npm() else { return false };
            let Some((true, root, _)) = run_quiet(&npm, &["root", "-g"]) else { return false };
            let root = Path::new(root.trim());
            let package = root.join(package);
            if cfg!(windows) {
                root.parent() == Some(dir) && package.join("package.json").is_file()
            } else {
                exe.canonicalize().is_ok_and(|path| path.starts_with(package))
            }
        }
    }
}

fn check_update(settings: &Settings, harness: Harness) -> Result<Value, RpcError> {
    let configured = settings.executable_path(harness);
    let Some(exe) = (harness.adapter().sign_in.locate)(configured) else {
        return Ok(Value::Null);
    };
    let Some((true, stdout, _)) = run_quiet(&exe, &["--version"]) else {
        return Err(RpcError::new(ErrorCode::Failed, "Could not read the installed version."));
    };
    let current = stdout.split_whitespace().map(|word| word.trim_start_matches('v')).find(|word| word.starts_with(|c: char| c.is_ascii_digit()));
    let (url, version) = match harness.adapter().installer {
        Installer::Claude => ("https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest".into(), "/version"),
        Installer::Npm(package) => (format!("https://registry.npmjs.org/{}/latest", package.replace('/', "%2f")), "/version"),
        Installer::Uv(package) => (format!("https://pypi.org/pypi/{package}/json"), "/info/version"),
        Installer::Antigravity => {
            let os = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" };
            let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" };
            (format!("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{arch}.json"), "/version")
        }
    };
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(15))).build().into();
    let latest = agent.get(url).call().and_then(|mut response| response.body_mut().read_to_string())
        .ok().and_then(|body| serde_json::from_str::<Value>(&body).ok())
        .and_then(|json| json.pointer(version)?.as_str().map(str::to_owned));
    let self_updating = self_updates(harness);
    Ok(serde_json::json!({
        "current": current, "latest": latest, "selfUpdates": self_updating,
        "command": (configured.is_none() && !self_updating && installer_matches(harness, &exe)).then(|| install_display(harness))
    }))
}

fn install_display(harness: Harness) -> String {
    match harness.adapter().installer {
        Installer::Claude if cfg!(windows) => "irm https://claude.ai/install.ps1 | iex".into(),
        Installer::Claude => "curl -fsSL https://claude.ai/install.sh | bash".into(),
        Installer::Antigravity if cfg!(windows) => "irm https://antigravity.google/cli/install.ps1 | iex".into(),
        Installer::Antigravity => "curl -fsSL https://antigravity.google/cli/install.sh | bash".into(),
        Installer::Npm(package) => format!("npm install -g {package}"),
        Installer::Uv(package) => format!("uv tool install --upgrade {package}"),
    }
}

fn find_npm() -> Option<PathBuf> {
    let candidate = if cfg!(windows) { "npm.cmd" } else { "npm" };
    find_installer(candidate)
}

fn find_installer(candidate: &str) -> Option<PathBuf> {
    crate::platform::find_executable(candidate).or_else(|| {
        crate::platform::reload_path();
        crate::platform::find_executable(candidate)
    })
}

fn install_plan(harness: Harness) -> Result<(String, Vec<String>, String), RpcError> {
    let display = install_display(harness);
    match harness.adapter().installer {
        Installer::Claude | Installer::Antigravity => {
            #[cfg(windows)]
            {
                let ps = crate::platform::find_executable("powershell.exe")
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "powershell.exe".into());
                Ok((
                    ps,
                    vec!["-NoProfile".into(), "-ExecutionPolicy".into(), "Bypass".into(), "-Command".into(), display.clone()],
                    display,
                ))
            }
            #[cfg(not(windows))]
            {
                Ok(("/bin/bash".into(), vec!["-o".into(), "pipefail".into(), "-c".into(), display.clone()], display))
            }
        }
        Installer::Uv(package) => {
            let uv = find_installer("uv").ok_or_else(|| {
                RpcError::new(ErrorCode::Unsupported, "Install uv from https://docs.astral.sh/uv/ first to install Vibe.")
            })?;
            let args = vec!["tool".into(), "install".into(), "--upgrade".into(), package.into()];
            Ok((uv.to_string_lossy().into_owned(), args, display))
        }
        Installer::Npm(package) => {
            let npm = find_npm().ok_or_else(|| {
                RpcError::new(ErrorCode::Unsupported, format!("Install Node.js and npm first to install {}.", harness.name()))
            })?;
            Ok((npm.to_string_lossy().into_owned(), vec!["install".into(), "-g".into(), package.into()], display))
        }
    }
}

fn run_quiet(program: &Path, args: &[&str]) -> Option<(bool, String, String)> {
    let mut cmd = Command::new(program);
    cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true").env("DISABLE_AUTOUPDATER", "1").env("OPENCODE_DISABLE_AUTOUPDATE", "true");
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::platform::with_login_path(&mut cmd);
    crate::platform::no_window(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take()?;
    let mut stderr_pipe = child.stderr.take()?;
    let out_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buf);
        buf
    });
    let err_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + AUTH_PROBE_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                crate::harness::runner::kill_process_tree(&mut child);
                break None;
            }
        }
    };
    let status = status?;
    let stdout = String::from_utf8_lossy(&out_reader.join().unwrap_or_default()).trim().to_string();
    let stderr = String::from_utf8_lossy(&err_reader.join().unwrap_or_default()).trim().to_string();
    Some((status.success(), stdout, stderr))
}

fn probe_auth(harness: Harness, executable: &Path) -> (Option<bool>, Option<String>) {
    match harness {
        // Vibe has no non-interactive auth status command.
        Harness::Vibe => (None, None),
        Harness::Claude => {
            let Some((_, stdout, _)) = run_quiet(executable, &["auth", "status"]) else {
                return (None, None);
            };
            parse_claude_auth(&stdout)
        }
        Harness::Codex => {
            let Some((ok, stdout, stderr)) = run_quiet(executable, &["login", "status"]) else {
                return (None, None);
            };
            parse_codex_auth(ok, &stdout, &stderr)
        }
        Harness::Antigravity => {
            let Some((ok, stdout, stderr)) = run_quiet(executable, &["login", "--status"]) else {
                return (None, None);
            };
            parse_antigravity_auth(ok, &stdout, &stderr)
        }
        Harness::OpenCode => {
            let Some((ok, stdout, _)) = run_quiet(executable, &["auth", "list"]) else {
                return (None, None);
            };
            parse_opencode_auth(ok, &stdout)
        }
    }
}

fn parse_claude_auth(stdout: &str) -> (Option<bool>, Option<String>) {
    let Ok(parsed) = serde_json::from_str::<Value>(stdout) else {
        return (None, None);
    };
    let Some(logged_in) = parsed["loggedIn"].as_bool() else {
        return (None, None);
    };
    if !logged_in {
        return (Some(false), None);
    }
    let account = parsed["email"]
        .as_str()
        .or_else(|| parsed["subscriptionType"].as_str())
        .or_else(|| parsed["authMethod"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"))
        .map(String::from);
    (Some(true), account)
}

fn parse_codex_auth(ok: bool, stdout: &str, stderr: &str) -> AuthReading {
    for line in stdout.lines().chain(stderr.lines()).map(str::trim) {
        if line.starts_with("Not logged in") {
            return (Some(false), None);
        }
        if ok && let Some(account) = line.strip_prefix("Logged in using ").or_else(|| line.strip_prefix("Logged in as ")) {
            return (Some(true), Some(account.trim().to_owned()));
        }
    }
    (None, None)
}

fn parse_antigravity_auth(ok: bool, stdout: &str, stderr: &str) -> AuthReading {
    for line in stdout.lines().chain(stderr.lines()).map(str::trim) {
        if line.starts_with("Not signed in") {
            return (Some(false), None);
        }
        if ok && let Some(rest) = line.strip_prefix("Signed in as ") {
            let cleaned = rest.split(" (").next().unwrap_or(rest).trim().trim_end_matches('.');
            return (Some(true), (!cleaned.is_empty()).then(|| cleaned.to_string()));
        }
    }
    (None, None)
}

fn parse_opencode_auth(ok: bool, stdout: &str) -> (Option<bool>, Option<String>) {
    if !ok {
        return (None, None);
    }
    let lower = stdout.to_ascii_lowercase();
    if lower.contains("0 credentials") || lower.contains("no credentials") {
        return (Some(false), None);
    }
    // `opencode auth list` prints a credentials tree with bullet/provider lines when configured.
    let providers: Vec<&str> = stdout
        .lines()
        .map(|l| l.trim().trim_start_matches(['│', '├', '└', '●', '◆', '◇', '•', '-', ' ']))
        .filter(|l| {
            !l.is_empty()
                && !l.to_ascii_lowercase().starts_with("credentials")
                && !l.contains("auth.json")
                && !l.to_ascii_lowercase().ends_with("credentials")
                && !l.to_ascii_lowercase().ends_with("credential")
        })
        .collect();
    if providers.is_empty() {
        (Some(false), None)
    } else {
        (Some(true), Some(providers[0].to_string()))
    }
}

fn home_cwd() -> PathBuf {
    crate::platform::home_dir().unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

/// Why the installer must not run for the CLI as found. A configured path or a CLI outside the installer's
/// reach needs the original installer; an existing Antigravity CLI needs nothing, because agy self-updates.
fn install_refusal(harness: Harness, configured: Option<&Path>, existing: Option<&Path>) -> Option<RpcError> {
    if configured.is_some() || existing.is_some_and(|exe| !installer_matches(harness, exe)) {
        return Some(RpcError::new(ErrorCode::Conflict, format!(
            "Use the original installer to update {} or check its configured path.", harness.name()
        )));
    }
    if existing.is_some() && self_updates(harness) {
        return Some(RpcError::new(ErrorCode::Unsupported, format!(
            "{} updates itself in the background during regular runs. Delete the existing binary and install again for a fresh installation.",
            harness.name()
        )));
    }
    None
}

async fn install(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        harness: Harness,
        #[serde(default)]
        cols: Option<u16>,
        #[serde(default)]
        rows: Option<u16>,
    }
    let P { harness, cols, rows } = parse(params)?;
    let guard = claim_in_flight(harness)?;
    let configured = host.settings().executable_path(harness).map(Path::to_path_buf);
    let (program, args, command, fresh) = tokio::task::spawn_blocking(move || {
        let existing = (harness.adapter().sign_in.locate)(configured.as_deref());
        if let Some(refusal) = install_refusal(harness, configured.as_deref(), existing.as_deref()) {
            return Err(refusal);
        }
        // Whether this run installs a CLI that was not here before, as opposed to updating one that was.
        install_plan(harness).map(|(program, args, command)| (program, args, command, existing.is_none()))
    })
    .await
    .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))??;
    let host_for_exit = host.clone();
    let on_exit: Box<dyn FnOnce(Option<i32>) + Send> = Box::new(move |code| {
        drop(guard);
        invalidate_auth_cache(Some(harness));
        crate::platform::reload_path();
        if code == Some(0) {
            enable_installed_harness(&host_for_exit, harness, fresh);
        }
        host_for_exit.refresh_harnesses();
        host_for_exit.refresh_models();
    });
    let terminal_id = crate::host::terminals::open_command(
        host,
        home_cwd(),
        program,
        args,
        cols.unwrap_or(100),
        rows.unwrap_or(28),
        Some(on_exit),
    )
    .await?;
    Ok(serde_json::to_value(HarnessActionTerminal { terminal_id, command })?)
}

async fn sign_in(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct P {
        harness: Harness,
        #[serde(default)]
        switch_account: bool,
        #[serde(default)]
        cols: Option<u16>,
        #[serde(default)]
        rows: Option<u16>,
    }
    let P { harness, switch_account, cols, rows } = parse(params)?;
    let adapter = harness.adapter();
    let (guard, executable) = prepare_auth(host, harness, switch_account && !adapter.sign_in.logout_args.is_empty()).await?;

    let args: Vec<String> = adapter.sign_in.args.iter().map(|s| (*s).to_string()).collect();
    let command = if args.is_empty() {
        adapter.sign_in.program.to_string()
    } else {
        format!("{} {}", adapter.sign_in.program, args.join(" "))
    };
    let host_for_exit = host.clone();
    let on_exit: Box<dyn FnOnce(Option<i32>) + Send> = Box::new(move |_code| {
        drop(guard);
        invalidate_auth_cache(Some(harness));
        host_for_exit.refresh_harnesses();
        host_for_exit.refresh_models();
    });
    let terminal_id = crate::host::terminals::open_command(
        host,
        home_cwd(),
        executable.to_string_lossy().into_owned(),
        args,
        cols.unwrap_or(100),
        rows.unwrap_or(28),
        Some(on_exit),
    )
    .await?;
    Ok(serde_json::to_value(HarnessActionTerminal { terminal_id, command })?)
}

async fn sign_out(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    let HarnessParam { harness } = parse(params)?;
    let adapter = harness.adapter();
    if adapter.sign_in.logout_args.is_empty() {
        return Err(RpcError::new(
            ErrorCode::Unsupported,
            format!("{} does not support signing out from m4code.", adapter.name),
        ));
    }
    let (_guard, _) = prepare_auth(host, harness, true).await?;
    host.refresh_harnesses();
    host.refresh_models();
    Ok(Value::Null)
}

async fn prepare_auth(host: &Host, harness: Harness, logout: bool) -> Result<(Maintenance, PathBuf), RpcError> {
    let guard = claim_in_flight(harness)?;
    let configured = host.settings().executable_path(harness).map(Path::to_path_buf);
    tokio::task::spawn_blocking(move || {
        let adapter = harness.adapter();
        let locate = || (adapter.sign_in.locate)(configured.as_deref());
        let exe = locate().or_else(|| {
            crate::platform::reload_path();
            locate()
        }).ok_or_else(|| RpcError::new(ErrorCode::Unsupported, format!("Install {} first.", adapter.name)))?;
        if logout {
            let result = run_quiet(&exe, adapter.sign_in.logout_args);
            invalidate_auth_cache(Some(harness));
            match result {
                Some((true, _, _)) => {}
                Some((false, stdout, stderr)) => {
                    let detail = if stderr.is_empty() { stdout } else { stderr };
                    return Err(RpcError::new(ErrorCode::Failed, format!("Could not sign out of {}. {detail}", adapter.name)));
                }
                None => return Err(RpcError::new(ErrorCode::Failed, format!("Could not run {} logout. Recheck your account.", adapter.name))),
            }
        }
        Ok((guard, exe))
    })
    .await
    .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
}

fn enable_installed_harness(host: &Host, harness: Harness, fresh_install: bool) {
    let before = host.settings();
    if let Some(after) = installed_settings(&before, harness, fresh_install)
        && let Err(why) = host.save_settings(&before, &after)
    {
        tracing::warn!(harness = harness.key(), %why, "installed harness could not be enabled automatically");
    }
}

/// The settings after an installer exits successfully. Only a CLI the run actually introduced is switched on:
/// updating an installed CLI keeps the switch exactly as the user left it.
fn installed_settings(settings: &Settings, harness: Harness, fresh_install: bool) -> Option<Settings> {
    if !fresh_install {
        return None;
    }
    with_harness_enabled(settings, harness)
}

fn with_harness_enabled(settings: &Settings, harness: Harness) -> Option<Settings> {
    if settings.harness_enabled(harness) {
        return None;
    }
    let mut enabled = settings.enabled_harnesses_list();
    enabled.push(harness);
    let ordered: Vec<Harness> = Harness::registered().filter(|candidate| enabled.contains(candidate)).collect();
    let mut after = settings.clone();
    after.enabled_harnesses = Some(ordered);
    Some(after)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_declared_feature_is_listed_available_or_not() {
        for harness in Harness::registered() {
            let features = features(harness);
            assert_eq!(features.len(), Group::ALL.len());
            for feature in &features {
                assert_eq!(feature.available, feature.reason.is_none());
            }
        }
    }

    #[test]
    fn the_last_enabled_harness_cannot_be_switched_off() {
        let mut settings = Settings { enabled_harnesses: Some(vec![Harness::Claude]), ..Settings::default() };
        let err = apply(&mut settings, Harness::Claude, "enabled_harnesses", json!([])).unwrap_err();
        assert!(err.contains("At least one harness"), "{err}");
        apply(&mut settings, Harness::Claude, "enabled_harnesses", json!(["codex", "antigravity"])).unwrap();
        assert_eq!(settings.enabled_harnesses_list(), vec![Harness::Codex, Harness::Antigravity]);
    }

    #[test]
    fn vibe_settings_round_trip_through_the_harness_page() {
        let mut settings = Settings::default();
        apply(&mut settings, Harness::Vibe, "enabled_harnesses", json!(["vibe"])).unwrap();
        apply(&mut settings, Harness::Vibe, "custom_subagents.vibe_catalog", json!([{"id":"devstral","name":"Devstral"}])).unwrap();
        apply(&mut settings, Harness::Vibe, "custom_subagents.vibe_models", json!(["devstral"])).unwrap();
        apply(&mut settings, Harness::Vibe, "custom_subagents.vibe", json!(false)).unwrap();
        let saved: Settings = serde_json::from_value(serde_json::to_value(settings).unwrap()).unwrap();
        assert_eq!(saved.enabled_harnesses_list(), [Harness::Vibe]);
        assert_eq!(saved.picked_models(Harness::Vibe), ["devstral"]);
        assert_eq!(saved.default_model().id, "devstral");
        assert!(!saved.custom_subagents.get(Agent::Vibe).cross_harness);
        assert!(apply(&mut Settings::default(), Harness::Codex, "custom_subagents.vibe", json!(true)).is_err());
    }

    #[test]
    fn a_page_only_writes_its_own_harness_settings() {
        let mut settings = Settings::default();
        assert!(apply(&mut settings, Harness::Codex, "claude_path", json!("/bin/claude")).is_err());
        assert!(apply(&mut settings, Harness::Codex, "chrome_default", json!(true)).is_err());
        assert!(apply(&mut settings, Harness::Claude, "custom_subagents.codex_cross_harness", json!(true)).is_err());
        assert!(apply(&mut settings, Harness::Claude, "shell", json!("/bin/fish")).is_err());
        assert!(apply(&mut settings, Harness::Claude, "claude_path", json!("/definitely/not/here")).is_err());
    }

    #[test]
    fn hidden_skills_are_parsed_by_the_pages_own_rule() {
        let mut settings = Settings::default();
        apply(&mut settings, Harness::Claude, "limits", json!("dataviz, claude-api")).unwrap();
        assert_eq!(settings.limits.text(), "dataviz, claude-api");
        let err = apply(&mut settings, Harness::Claude, "limits", json!("not a skill!")).unwrap_err();
        assert!(err.contains("is not a skill name"), "{err}");
        assert_eq!(settings.limits.text(), "dataviz, claude-api");
    }

    #[test]
    fn parses_auth_status_outputs_for_every_harness() {
        assert_eq!(
            parse_claude_auth(r#"{"loggedIn":true,"email":"dev@example.com","authMethod":"claudeai"}"#),
            (Some(true), Some("dev@example.com".into()))
        );
        assert_eq!(
            parse_claude_auth(r#"{"loggedIn":false,"authMethod":"none"}"#),
            (Some(false), None)
        );
        assert_eq!(parse_claude_auth("not json"), (None, None));

        assert_eq!(
            parse_codex_auth(true, "Logged in using ChatGPT\n", ""),
            (Some(true), Some("ChatGPT".into()))
        );
        assert_eq!(parse_codex_auth(false, "", "Not logged in"), (Some(false), None));
        assert_eq!(parse_codex_auth(false, "", "Permission denied"), (None, None));
        assert_eq!(parse_codex_auth(true, "Warning: config", "Logged in using ChatGPT"), (Some(true), Some("ChatGPT".into())));
        assert_eq!(parse_antigravity_auth(true, "Not signed in", ""), (Some(false), None));

        assert_eq!(
            parse_antigravity_auth(true, "Signed in as dev@example.com (Google OAuth).\n", ""),
            (Some(true), Some("dev@example.com".into()))
        );
        assert_eq!(parse_antigravity_auth(false, "Not signed in", ""), (Some(false), None));

        assert_eq!(
            parse_opencode_auth(true, "Credentials ~/.local/share/opencode/auth.json\n● Anthropic\n1 credential\n"),
            (Some(true), Some("Anthropic".into()))
        );
        assert_eq!(
            parse_opencode_auth(true, "Credentials ~/.local/share/opencode/auth.json\n0 credentials\n"),
            (Some(false), None)
        );
    }

    #[test]
    fn maintenance_is_exclusive_until_the_action_ends() {
        let action = claim_in_flight(Harness::Codex).unwrap();
        assert!(claim_in_flight(Harness::Codex).is_err());
        drop(action);
        assert!(claim_in_flight(Harness::Codex).is_ok());
    }

    #[test]
    fn enabling_an_installed_harness_preserves_registered_order() {
        let settings = Settings { enabled_harnesses: Some(vec![Harness::Claude]), ..Settings::default() };
        assert!(with_harness_enabled(&settings, Harness::Claude).is_none());
        let after = with_harness_enabled(&settings, Harness::Codex).unwrap();
        assert_eq!(after.enabled_harnesses_list(), vec![Harness::Claude, Harness::Codex]);
    }

    #[test]
    fn an_update_keeps_a_disabled_harness_disabled() {
        let settings = Settings { enabled_harnesses: Some(vec![Harness::Claude]), ..Settings::default() };
        // Codex is installed but switched off: updating it changes nothing.
        assert!(installed_settings(&settings, Harness::Codex, false).is_none());
        // A fresh install still switches it on, in registered order.
        let after = installed_settings(&settings, Harness::Codex, true).unwrap();
        assert_eq!(after.enabled_harnesses_list(), vec![Harness::Claude, Harness::Codex]);
        // An already enabled harness needs no write either way.
        let enabled = Settings { enabled_harnesses: Some(vec![Harness::Claude, Harness::Codex]), ..Settings::default() };
        assert!(installed_settings(&enabled, Harness::Codex, true).is_none());
        assert!(installed_settings(&enabled, Harness::Codex, false).is_none());
    }

    #[test]
    fn every_harness_declares_an_install_command() {
        for harness in Harness::registered() {
            assert!(!install_display(harness).is_empty());
        }
    }

    #[test]
    fn only_antigravity_self_updates() {
        assert!(self_updates(Harness::Antigravity));
        for harness in Harness::registered() {
            if harness != Harness::Antigravity {
                assert!(!self_updates(harness), "{}", harness.key());
            }
        }
    }

    #[test]
    fn the_installer_refuses_an_existing_antigravity_cli() {
        let home = home_cwd();
        let agy = if cfg!(windows) {
            std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.clone())
                .join("agy").join("bin").join("agy.exe")
        } else {
            home.join(".local").join("bin").join("agy")
        };
        // Nothing installed yet: the installer runs.
        assert!(install_refusal(Harness::Antigravity, None, None).is_none());
        // An existing agy where the installer puts it: the script would only print its self-update notice.
        let refusal = install_refusal(Harness::Antigravity, None, Some(&agy)).unwrap();
        assert_eq!(refusal.code, ErrorCode::Unsupported);
        assert!(refusal.message.contains("updates itself in the background"), "{}", refusal.message);
        // A configured path still defers to the original installer first.
        let refusal = install_refusal(Harness::Antigravity, Some(&agy), Some(&agy)).unwrap();
        assert_eq!(refusal.code, ErrorCode::Conflict);
        // Other harnesses keep their installer as the update path.
        let claude = home.join(".local").join("bin").join("claude");
        assert!(install_refusal(Harness::Claude, None, Some(&claude)).is_none());
    }

    #[test]
    fn uninitialized_or_errored_harnesses_expose_no_models() {
        for harness in Harness::registered() {
            let empty = Settings::default();
            assert!(config_of(&empty, harness, None).models.is_empty());
            assert!(model_rows(&empty, harness, None).is_empty());

            let mut cached = Settings::default();
            cached.set_harness_models(harness, vec![AgentModel { id: "m1".into(), name: "Model 1".into(), efforts: None }]);
            store_picked(&mut cached, harness, vec!["m1".into()]);
            assert_eq!(config_of(&cached, harness, None).models.len(), 1);
            assert_eq!(model_rows(&cached, harness, None).len(), 1);
            assert!(config_of(&cached, harness, Some("Sign in first.".into())).models.is_empty());
            assert!(model_rows(&cached, harness, Some("Sign in first.")).is_empty());
        }
    }
}
