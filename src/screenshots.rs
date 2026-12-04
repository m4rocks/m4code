use anyhow::{Result, ensure};
#[cfg(not(target_os = "macos"))]
use anyhow::Context as _;
use gpui::{HeadlessAppContext, Keystroke, PlatformHeadlessRenderer};
use gpui_wgpu::CosmicTextSystem;
use std::{path::Path, sync::Arc};

// Record loader geometry only in screenshot builds, so each fixture can prove its own controls animate.
thread_local! {
    static SPINNERS: std::cell::RefCell<std::collections::HashMap<String, gpui::Bounds<gpui::Pixels>>> = Default::default();
}

pub(crate) fn record_spinner(key: String, bounds: gpui::Bounds<gpui::Pixels>) {
    SPINNERS.with_borrow_mut(|spinners| { spinners.insert(key, bounds); });
}

#[cfg(target_os = "macos")]
fn renderer() -> Result<Option<Box<dyn PlatformHeadlessRenderer>>> {
    Ok(Some(Box::new(
        gpui_macos::metal_renderer::MetalHeadlessRenderer::new(),
    )))
}

#[cfg(not(target_os = "macos"))]
fn renderer() -> Result<Option<Box<dyn PlatformHeadlessRenderer>>> {
    let renderer = gpui_wgpu::WgpuHeadlessRenderer::new()
        .context("initialize GPUI's offscreen renderer with a Vulkan or OpenGL adapter")?;
    Ok(Some(Box::new(renderer)))
}

#[test]
#[ignore = "requires an offscreen GPU renderer; run with just screenshot"]
fn capture() -> Result<()> {
    let scenario = std::env::var("M4CODE_SCREENSHOT_SCENARIO").unwrap_or_else(|_| "home".into());
    let session_scenario = matches!(scenario.as_str(), "session-loading" | "session" | "session-find" | "palette" | "session-short" | "session-done" | "session-auth" | "session-no-compact" | "session-scrolled" | "session-quotes" | "session-quotes-menu" | "session-thinking" | "session-events" | "toast" | "review" | "review-hover" | "review-long" | "session-long" | "session-long-answer");
    let shortcut = match scenario.as_str() {
        "home" | "dashboards-disabled" | "picker" | "context-menu" | "github" | "github-wide" | "github-issues" | "github-loading" | "github-refreshing" | "github-popup-loading" | "editor" | "session-loading" | "session" | "session-find" | "palette" | "session-short" | "session-done" | "session-auth" | "session-no-compact" | "session-scrolled" | "session-quotes" | "session-quotes-menu" | "session-thinking" | "session-events" | "toast" | "harnesses" | "harness-dialog" | "review" | "review-hover" | "review-long" | "session-long" | "session-long-answer" => None,
        "usage" => None,
        "settings" => Some(Keystroke::parse("secondary-,").expect("Settings shortcut")),
        name if name.starts_with("settings-") => None,
        _ => anyhow::bail!("unknown screenshot scenario {scenario:?}; use home, dashboards-disabled, settings, picker, context-menu, github, github-wide, editor, session, session-short, session-done, session-no-compact, session-scrolled, toast, harnesses, harness-dialog, review or review-hover"),
    };

    let fixture = tempfile::tempdir()?;
    // The recipe selects only this test. Set paths before initializing GPUI or starting app tasks.
    unsafe {
        std::env::set_var("M4CODE_DATA_DIR", fixture.path().join("m4code"));
        std::env::set_var("CLAUDE_CONFIG_DIR", fixture.path().join("claude"));
        std::env::set_var("CODEX_HOME", fixture.path().join("codex"));
    }
    let path = crate::store::Store::default_path();
    let mut store = crate::store::Store::load(path.clone());
    let settings = &mut store.data.settings;
    // Keep the fixture offline and independent of installed CLIs, usage counters, and live model catalogs.
    settings.update_url = Some(String::new());
    settings.enabled_harnesses = Some(Vec::new());
    if matches!(scenario.as_str(), "dashboards-disabled" | "session-auth") {
        settings.enabled_harnesses = Some(vec![crate::harness::Harness::Claude]);
    }
    settings.auto_compact_threshold = 75;
    settings.auto_compact = scenario != "session-no-compact";
    settings.custom_subagents = crate::harness::subagents::CustomSubagents(Default::default());
    if scenario == "usage" {
        use crate::{harness::{Harness, limits::Pool}, store::{RateLimit, UsageLimits}};
        settings.enabled_harnesses = Some(vec![Harness::Antigravity]);
        let now = crate::store::now();
        store.data.subagent_limits.insert("antigravity".into(), ["Gemini Models", "Gemini 4 Argon", "Claude and GPT models"].into_iter().map(|name| Pool {
            name: name.into(),
            usage: UsageLimits {
                five_hour: Some(RateLimit { utilization: Some(0.0), resets_at: Some(now + 5 * 3600), seen_at: now }),
                seven_day: Some(RateLimit { utilization: Some(0.4), resets_at: Some(now + 4 * 86400), seen_at: now }),
            },
        }).collect());
    }
    if matches!(scenario.as_str(), "github" | "github-wide" | "github-issues" | "github-loading" | "github-refreshing" | "github-popup-loading") {
        // Request a wide pane; github-wide also widens the window to leave it enough room.
        store.data.layout.right_gh_w = Some(900.0);
    }
    if matches!(scenario.as_str(), "github-wide" | "github-refreshing" | "github-popup-loading") {
        store.data.layout.window = Some(crate::store::WindowGeom { x: 20.0, y: 20.0, w: 1920.0, h: 1080.0, maximized: false });
    }
    crate::datadir::write_atomic(&path, &serde_json::to_string(&store.data)?)?;

    let font = if cfg!(windows) {
        "Segoe UI"
    } else if cfg!(target_os = "macos") {
        "Helvetica"
    } else {
        "sans-serif"
    };
    let mut cx = HeadlessAppContext::with_platform(
        Arc::new(CosmicTextSystem::new(font)),
        Arc::new(crate::shell::Assets),
        renderer,
    );
    let project = fixture.path().join("demo");
    if scenario == "editor" || session_scenario {
        sample_project(&project)?;
        if scenario == "session-loading" {
            git2::Repository::init(&project)?;
        }
    }
    let projects = if scenario == "editor" || session_scenario { vec![dunce::canonicalize(&project)?] } else { Vec::new() };
    let (window, workspace) = cx.update(|app| {
        crate::shell::init_ui(app);
        crate::shell::open_main_window(projects.clone(), app)
    });
    workspace.update(&mut cx, |ws, _| {
        ws.model_lookups.list = |harness, _, _| Ok(crate::harness::HarnessCatalog {
            models: (harness.adapter().default_models)().into_iter().map(|m| crate::harness::subagents::AgentModel { id: m.id, name: m.name }).collect(),
            modes: crate::harness::permission::Permission::ALL.into_iter().filter_map(|p| p.native(harness).map(|id| (id.into(), p.label().into()))).collect(),
        });
    });
    cx.run_until_parked();
    if let Some(shortcut) = shortcut {
        let handled = cx.update_window(window, |_, window, app| {
            window.dispatch_keystroke(shortcut, app)
        })?;
        ensure!(handled, "the Settings shortcut was not handled");
        cx.run_until_parked();
    }
    if matches!(scenario.as_str(), "picker" | "context-menu") {
        cx.update_window(window, |_, window, app| {
            workspace.update(app, |ws, cx| {
                let position = gpui::point(gpui::px(380.0), gpui::px(260.0));
                if scenario == "picker" {
                    ws.open_home_permission_picker(crate::panels::widgets::Dropdown::at(position), window, cx);
                    ws.picker_nav.reset_to(1);
                } else {
                    ws.open_menu(position, vec![
                        crate::app::MenuItem::new("Settings", crate::app::Act::OpenSettings),
                        crate::app::MenuItem::new("Dismiss", crate::app::Act::Dismiss),
                    ], window, cx);
                }
            });
        })?;
        cx.run_until_parked();
    }
    if matches!(scenario.as_str(), "github" | "github-wide" | "github-issues" | "github-loading" | "github-refreshing" | "github-popup-loading") {
        let root = fixture.path().to_path_buf();
        cx.update_window(window, |_, window, app| workspace.update(app, |ws, cx| ws.open_github(root, window, cx)))?;
        cx.run_until_parked();
        cx.update_window(window, |_, _, app| {
            let view = workspace.read(app).right_gh.as_ref().and_then(|id| workspace.read(app).gh_pane(id)).map(|p| p.view.clone());
            let view = view.expect("GitHub screenshot pane must be open");
            {
                view.update(app, |v, cx| {
                    github_sample(v);
                    if scenario == "github-issues" {
                        v.kind = crate::github::model::Kind::Issue;
                        v.lists[0].items = v.lists[1].items.clone();
                        for item in &mut v.lists[0].items { item.kind = crate::github::model::Kind::Issue; }
                        if let Some(detail) = &mut v.detail {
                            detail.kind = crate::github::model::Kind::Issue;
                            if let Some(data) = &mut detail.data { data.item.kind = crate::github::model::Kind::Issue; data.pr = None; }
                        }
                    }
                    cx.notify();
                });
            }
        })?;
        cx.run_until_parked();
    }
    if session_scenario {
        cx.update_window(window, |_, window, app| workspace.update(app, |ws, cx| {
            ws.start_screenshot_session(projects[0].clone(), window, cx);
        }))?;
        let until = web_time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            cx.run_until_parked();
            let ready = cx.update_window(window, |_, _, app| {
                let ws = workspace.read(app);
                ws.active_id().and_then(|id| ws.live_view(id)).and_then(|v| v.thread()).is_some_and(|v| !v.read(app).is_loading())
            })?;
            if ready { break; }
            ensure!(web_time::Instant::now() < until, "offline screenshot session did not open");
            std::thread::yield_now();
        }
        cx.update_window(window, |_, window, app| workspace.update(app, |ws, cx| {
            if let Some(view) = ws.active_id().and_then(|id| ws.live_view(id)).and_then(|v| v.thread()).cloned() {
                view.update(cx, |v, cx| v.screenshot_activity(scenario != "session-no-compact", scenario == "session-scrolled", scenario == "session-done", cx));
                if matches!(scenario.as_str(), "session-quotes" | "session-quotes-menu") {
                    view.update(cx, |v, cx| v.screenshot_quoted_context(scenario == "session-quotes-menu", cx));
                }
                if scenario == "session-thinking" {
                    view.update(cx, |v, cx| v.screenshot_thinking(cx));
                }
                if scenario == "session-events" {
                    let now = crate::store::now();
                    ws.store.data.claude_usage.seven_day = Some(crate::store::RateLimit { utilization: Some(1.0), resets_at: Some(now + 300), seen_at: now });
                    ws.store.data.settings.enabled_harnesses = Some(vec![crate::harness::Harness::Codex]);
                    ws.store.data.settings.set_harness_models(crate::harness::Harness::Codex, vec![crate::harness::subagents::AgentModel { id: "gpt".into(), name: "Codex".into() }]);
                    ws.store.data.settings.auto_handoff_on_limit = false;
                    ws.store.data.settings.notify_model_on_limit = false;
                    view.update(cx, |v, cx| v.screenshot_events(cx));
                }
                if scenario == "session-auth" {
                    view.update(cx, |v, cx| v.screenshot_login_failure(cx));
                    let state = ws.limits_state.get_mut(crate::harness::Harness::Claude);
                    state.authentication_required = true;
                    state.error = Some("Usage is stale. Sign in to refresh it.".into());
                    cx.notify();
                }
                if matches!(scenario.as_str(), "review" | "review-hover" | "review-long") {
                    view.update(cx, |v, cx| {
                        if scenario == "review-long" { v.fixture_review(100_000, cx); } else { v.screenshot_review(cx); }
                    });
                }
                if scenario == "session-find" {
                    view.update(cx, |v, cx| v.screenshot_find("workspace", window, cx));
                }
                if scenario == "palette" {
                    ws.open_palette(window, cx);
                }
                if scenario == "session-long" {
                    view.update(cx, |v, cx| v.fixture_tools(5000, cx));
                }
                if scenario == "session-long-answer" {
                    view.update(cx, |v, cx| v.fixture_answer(1000, cx));
                }
            }
            if scenario == "toast" {
                if let Some(project) = ws.store.data.projects.first().map(|project| project.id.clone()) {
                    ws.act(crate::app::Act::RemoveProject(project), window, cx);
                }
                ws.toast("Workspace settings saved", cx);
                ws.error_toast("Could not load GitHub: example error".into(), cx);
            }
        }))?;
        cx.run_until_parked();
    }
    if scenario == "harnesses" || scenario == "harness-dialog" {
        cx.update_window(window, |_, window, app| workspace.update(app, |ws, cx| {
            ws.act(crate::app::Act::OpenSettings, window, cx);
            ws.settings_page = crate::app::SettingsPage::Harnesses;
            // Antigravity’s inline detail page and capability checklist.
            if scenario == "harness-dialog" {
                ws.open_harness_dialog(crate::harness::Harness::Antigravity, window, cx);
            }
        }))?;
        cx.run_until_parked();
    }
    if let Some(detail) = scenario.strip_prefix("settings-") {
        cx.update_window(window, |_, window, app| workspace.update(app, |ws, cx| {
            use crate::app::{Act, SettingsPage};
            use crate::harness::Harness;
            ws.act(Act::OpenSettings, window, cx);
            let page = match detail {
                "general" | "loading" => SettingsPage::General,
                "skills" | "skills-browse" | "skills-installing" | "skills-updating" => SettingsPage::Skills,
                "tools" => SettingsPage::M4codeTools,
                "projects" => SettingsPage::Projects,
                "keyboard" => SettingsPage::Keyboard,
                "remote" | "remote-error" | "remote-running" => SettingsPage::Remote,
                _ => SettingsPage::Harnesses,
            };
            ws.set_settings_page(page, cx);
            if detail == "remote-error" { ws.remote.error = Some("Tailscale needs permission to set up Serve. Run `sudo tailscale set --operator=$USER` once in a terminal, then try again.".into()); }
            if detail == "remote-running" {
                ws.remote.fixture_running("https://workstation.tail-scale.ts.net:8734", "0123456789abcdef0123456789abcdef", &[("iPhone 16 Pro", true), ("iPad Mini", false)]);
            }
            if detail == "skills-browse" { ws.skills_page.tab = crate::app::SkillsTab::Browse; }
            let harness = match detail {
                "harness-claude" => Some(Harness::Claude),
                "harness-codex" => Some(Harness::Codex),
                "harness-opencode" => Some(Harness::OpenCode),
                "harness-antigravity" | "harness-models" | "harness-features" => Some(Harness::Antigravity),
                _ => None,
            };
            if let Some(harness) = harness {
                ws.open_harness_dialog(harness, window, cx);
                if detail == "harness-models" {
                    let at = crate::panels::widgets::Dropdown::at(gpui::point(gpui::px(1120.0), gpui::px(560.0)));
                    ws.open_harness_models_picker(harness, at, window, cx);
                }
            }
        }))?;
        cx.run_until_parked();
        if detail == "harness-features" {
            cx.update_window(window, |_, _, app| workspace.update(app, |ws, _| {
                ws.settings_scroll.scroll_to(gpui::point(gpui::px(0.0), gpui::px(-10000.0)));
            }))?;
            cx.run_until_parked();
        }
    }
    if scenario == "editor" {
        let file = dunce::canonicalize(&project)?.join("src").join("main.rs");
        cx.update_window(window, |_, window, app| {
            workspace.update(app, |ws, cx| {
                if let Some(id) = ws.store.data.projects.first().map(|p| p.id.clone()) {
                    ws.act(crate::app::Act::HomeSelectProject(id), window, cx);
                }
                ws.toggle_editor(window, cx);
                if let Some(id) = ws.shown_pane(cx).map(|(id, _)| id) {
                    ws.open_file(&id, file.clone(), None, window, cx);
                }
            })
        })?;
        let until = web_time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            cx.run_until_parked();
            let open = cx.update_window(window, |_, _, app| {
                let ws = workspace.read(app);
                ws.editor_owner().and_then(|id| ws.panes.get(&id)).is_some_and(|pane| pane.shown().is_some_and(|tab| !tab.loading))
            })?;
            if open {
                break;
            }
            ensure!(web_time::Instant::now() < until, "the sample file never opened");
            std::thread::yield_now();
        }
    }
    if scenario == "session-short" {
        // Too short for the right sidebar's cards, so it scrolls.
        cx.update_window(window, |_, window, app| {
            window.resize(gpui::size(gpui::px(1200.0), gpui::px(420.0)));
            window.bounds_changed(app);
        })?;
        cx.run_until_parked();
    }
    if scenario == "session-events" {
        cx.update_window(window, |_, window, app| {
            window.resize(gpui::size(gpui::px(1440.0), gpui::px(2600.0)));
            window.bounds_changed(app);
        })?;
        cx.run_until_parked();
    }
    // Set busy states only after startup tasks have settled; these fixtures never start an operation.
    cx.update_window(window, |_, window, app| workspace.update(app, |ws, cx| {
        use crate::harness::Harness;
        if scenario == "session-loading" {
            let id = ws.active_id().expect("session fixture").clone();
            ws.continuing_fresh.insert(id, uuid::Uuid::new_v4());
            ws.git_busy = Some(crate::app::GitOp::Pull);
            ws.limits_state.get_mut(Harness::Claude).loading = true;
            ws.store.data.settings.enabled_harnesses = Some(vec![Harness::Claude]);
        }
        if scenario == "settings-loading" {
            ws.update.status = crate::updater::Status::Checking;
        }
        if matches!(scenario.as_str(), "settings-skills-installing" | "settings-skills-updating") {
            use crate::skills::{InstalledSkill, registry::CatalogEntry};
            let entry = CatalogEntry { source: "m4rocks/demo".into(), skill_id: "review".into(), name: "review".into(), installs: 42, is_official: false };
            ws.skills_page.loading = false;
            if scenario == "settings-skills-installing" {
                ws.skills_page.tab = crate::app::SkillsTab::Browse;
                ws.skills_page.search_query = Some(entry.source.clone());
                ws.skills_page.results = Some(vec![entry]);
                ws.skills_page.installing.insert("repo:m4rocks/demo".into());
            } else {
                ws.store.data.settings.skills.upsert(InstalledSkill { name: entry.name, source: entry.source, skill_id: entry.skill_id, description: "Review changes before merging".into(), installed_at: 0 });
                ws.skills_page.installing.insert(crate::app::Workspace::update_key("review"));
            }
        }
        if matches!(scenario.as_str(), "github-loading" | "github-refreshing" | "github-popup-loading") {
            let view = ws.right_gh.as_ref().and_then(|id| ws.gh_pane(id)).expect("GitHub fixture").view.clone();
            view.update(cx, |v, cx| {
                if scenario == "github-loading" {
                    v.phase = crate::github::view::Phase::Loading;
                    for list in &mut v.lists { list.loaded = false; }
                } else if scenario == "github-refreshing" {
                    let list = &mut v.lists[1];
                    list.loading = true;
                    list.next = Some("next-page".into());
                    if let Some(detail) = &mut v.detail {
                        detail.loading = true;
                        detail.more_loading = true;
                        detail.data.as_mut().unwrap().next = Some("next-page".into());
                    }
                } else {
                    v.options.labels = Some(Vec::new());
                    v.act(crate::github::view::GhAct::Popup(crate::github::view::PopKind::FilterLabel, gpui::point(gpui::px(1000.0), gpui::px(200.0))), window, cx);
                    v.options.labels = None;
                }
                cx.notify();
            });
        }
        cx.notify();
    }))?;
    cx.run_until_parked();
    cx.update_window(window, |_, window, app| window.draw(app).clear(app))?;
    if scenario == "review-hover" {
        cx.update_window(window, |_, window, app| {
            let view = workspace.read(app).active_id().and_then(|id| workspace.read(app).live_view(id)).and_then(|v| v.thread()).expect("session fixture").clone();
            let before = view.read(app).screenshot_review_line();
            // List item bounds exclude the review list's 12px top padding.
            window.dispatch_event(gpui::PlatformInput::MouseMove(gpui::MouseMoveEvent {
                position: before.center() + gpui::point(gpui::px(0.0), gpui::px(12.0)), pressed_button: None, modifiers: Default::default(),
            }), app);
            window.draw(app).clear(app);
            assert_eq!(before, view.read(app).screenshot_review_line(), "hover must not shift the diff line");
        })?;
    }
    // Pane swaps fade out before revealing and fading in the new view. Pump both stages.
    for _ in 0..4 {
        std::thread::sleep(std::time::Duration::from_millis(150));
        cx.run_until_parked();
        cx.update_window(window, |_, window, app| window.draw(app).clear(app))?;
    }
    if scenario == "settings-loading" {
        workspace.update(&mut cx, |ws, cx| {
            ws.settings_scroll.scroll_to(gpui::point(gpui::px(0.0), gpui::px(-10000.0)));
            cx.notify();
        });
        cx.run_until_parked();
        cx.update_window(window, |_, window, app| window.draw(app).clear(app))?;
    }
    if scenario == "github-wide" {
        let width = cx.update_window(window, |_, _, app| {
            let ws = workspace.read(app);
            ws.right_gh.as_ref().and_then(|id| ws.gh_pane(id)).map(|p| p.view.read(app).width)
        })?;
        ensure!(width.is_some_and(|w| w >= 860.0), "GitHub fixture did not reach the side-by-side breakpoint: {width:?}");
    }
    SPINNERS.with_borrow_mut(|spinners| spinners.clear());
    cx.update_window(window, |_, window, app| { window.refresh(); window.draw(app).clear(app); })?;
    let before_bounds = SPINNERS.with_borrow(Clone::clone);
    let frame = cx.capture_screenshot(window)?;
    ensure!(
        frame.pixels().any(|pixel| pixel != frame.get_pixel(0, 0)),
        "GPUI rendered a blank frame"
    );

    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/screenshots");
    std::fs::create_dir_all(&directory)?;
    let output = directory.join(format!("{scenario}.png"));
    let mut png = tempfile::NamedTempFile::new_in(&directory)?;
    frame.write_to(&mut png, image::ImageFormat::Png)?;
    png.persist(&output)?;
    if scenario.contains("loading") || scenario == "github-refreshing" || scenario.contains("-installing") || scenario.contains("-updating") {
        std::thread::sleep(std::time::Duration::from_millis(170));
        cx.run_until_parked();
        SPINNERS.with_borrow_mut(|spinners| spinners.clear());
        cx.update_window(window, |_, window, app| { window.refresh(); window.draw(app).clear(app); })?;
        let after_bounds = SPINNERS.with_borrow(Clone::clone);
        let later = cx.capture_screenshot(window)?;
        let expected: &[&str] = match scenario.as_str() {
            "session-loading" => &["limits-refresh-spin", "continue-fresh-session-spin", "pull-spin"],
            "github-loading" => &["gh-connecting-spin"],
            "github-refreshing" => &["gh-refresh-spin", "gh-more-spin", "gh-refreshing", "gh-more-timeline-spin"],
            "github-popup-loading" => &["gh-popup-loading"],
            "settings-loading" => &["settings-check-updates-spin"],
            "settings-skills-installing" => &["skills-install-repo-spin", "skill-install-m4rocks/demo/review-spin"],
            "settings-skills-updating" => &["skills-update-all-spin", "skills-update-repo-m4rocks/demo-spin", "skill-update-review-spin"],
            _ => &[],
        };
        for id in expected {
            let key = format!("{:?}", gpui::ElementId::from(*id));
            let bounds = before_bounds.get(&key).ok_or_else(|| anyhow::anyhow!("{id} was not rendered in the first frame"))?;
            ensure!(after_bounds.get(&key) == Some(bounds), "{id} disappeared or moved between frames");
            ensure!(f32::from(bounds.origin.x) >= 0.0 && f32::from(bounds.origin.y) >= 0.0, "{id} is outside the viewport");
            // GPUI geometry uses logical pixels; the screenshot uses the test platform's scale factor.
            let scale = cx.update_window(window, |_, window, _| window.scale_factor())?;
            let x = (f32::from(bounds.origin.x) * scale).round() as u32;
            let y = (f32::from(bounds.origin.y) * scale).round() as u32;
            let w = (f32::from(bounds.size.width) * scale).round() as u32;
            let h = (f32::from(bounds.size.height) * scale).round() as u32;
            ensure!(w > 0 && h > 0 && x + w <= frame.width() && y + h <= frame.height(), "{id} is outside the viewport");
            let before = image::imageops::crop_imm(&frame, x, y, w, h).to_image();
            let after = image::imageops::crop_imm(&later, x, y, w, h).to_image();
            ensure!(before != after, "{id} did not animate in its visible region");
        }
        later.save(directory.join(format!("{scenario}-later.png")))?;
    }
    println!(
        "{} ({}×{})",
        output.display(),
        frame.width(),
        frame.height()
    );
    Ok(())
}

/// A small Rust project for the editor scenario.
fn sample_project(root: &Path) -> Result<()> {
    std::fs::create_dir_all(root.join("src"))?;
    std::fs::write(root.join("Cargo.toml"), "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n")?;
    std::fs::write(root.join("README.md"), "# demo\n\nA tiny greeter.\n")?;
    std::fs::write(root.join("src").join("lib.rs"), "pub fn greet(name: &str) -> String {\n    format!(\"Hello, {name}!\")\n}\n")?;
    std::fs::write(
        root.join("src").join("main.rs"),
        "//! Prints a greeting for each name on the command line.\n\nuse demo::greet;\n\nfn main() {\n    let names: Vec<String> = std::env::args().skip(1).collect();\n    if names.is_empty() {\n        println!(\"{}\", greet(\"world\"));\n        return;\n    }\n    for name in &names {\n        println!(\"{}\", greet(name));\n    }\n}\n",
    )?;
    Ok(())
}

/// The GitHub pane with a repository, a list of pull requests and one of them open, all made up.
fn github_sample(v: &mut crate::github::view::GithubView) {
    use crate::github::model::*;
    use crate::github::view::{DetailState, DetailTab, Phase};
    let now = crate::store::now();
    // Label colors are GitHub data, given as GitHub sends them.
    let label = |name: &str, color: &str| Label { id: name.into(), name: name.into(), color: u32::from_str_radix(color, 16).unwrap_or_default() };
    let user = |login: &str| User { id: login.into(), login: login.into() };
    #[allow(clippy::too_many_arguments)]
    let item = |number: u32, title: &str, state: State, draft: bool, author: &str, ago_h: i64, labels: Vec<Label>, checks: Option<&str>, review: Option<&str>, comments: u32| Item {
        kind: Kind::Pull,
        id: format!("PR_{number}"),
        number,
        title: title.into(),
        state,
        not_planned: false,
        draft,
        url: format!("https://github.com/m4rocks/demo/pull/{number}"),
        author: author.into(),
        created: now - ago_h * 3600,
        updated: now - ago_h * 1800,
        comments,
        labels,
        assignees: vec![user(author)],
        milestone: None,
        review: review.map(Into::into),
        checks: checks.map(Into::into),
        head: format!("feature-{number}"),
        base: "main".into(),
    };
    let items = vec![
        item(482, "Keep long issue and pull request titles within the panel while the editor, conversation and repository controls remain accessible", State::Open, false, "ana", 3, vec![label("ui", "1d76db"), label("editor", "5319e7")], Some("SUCCESS"), Some("APPROVED"), 4),
        item(479, "Fix the flip-flop between working and done", State::Open, false, "codex-bot", 9, vec![label("bug", "d73a4a")], Some("FAILURE"), Some("CHANGES_REQUESTED"), 7),
        item(476, "Theme tokens for every color", State::Open, true, "mario", 26, vec![label("theme", "0e8a16")], Some("PENDING"), None, 1),
        item(471, "Kit buttons in Settings", State::Merged, false, "ana", 50, vec![], Some("SUCCESS"), Some("APPROVED"), 2),
        item(468, "Drop the legacy color aliases", State::Closed, false, "mario", 80, vec![label("cleanup", "fbca04")], None, None, 0),
    ];
    v.phase = Phase::Ready;
    v.repo = Some(crate::github::cli::RepoRef { owner: "m4rocks".into(), name: "demo".into(), url: "https://github.com/m4rocks/demo".into(), host: None });
    v.info = Some(RepoInfo { viewer: "mario".into(), permission: "ADMIN".into(), issues_enabled: true, allow_merge: true, allow_squash: true, default_branch: "main".into(), ..Default::default() });
    v.kind = Kind::Pull;
    v.queries[1] = "is:open".into();
    let list = &mut v.lists[1];
    (list.total, list.open, list.closed, list.loaded, list.loading) = (items.len(), 3, 2, true, false);
    list.items = items.clone();
    let issues = &mut v.lists[0];
    (issues.total, issues.open, issues.closed, issues.loaded, issues.loading) = (0, 12, 40, true, false);

    let pr = Pr {
        mergeable: "MERGEABLE".into(),
        merge_state: "CLEAN".into(),
        head_repo: "m4rocks/demo".into(),
        additions: 86,
        deletions: 12,
        files: 3,
        commits: 2,
        reviews: vec![("mario".into(), "APPROVED".into())],
        requested: vec!["sol".into()],
        checks: vec![
            Check { name: "lint".into(), result: "SUCCESS".into(), url: String::new() },
            Check { name: "test (windows)".into(), result: "SUCCESS".into(), url: String::new() },
        ],
        ..Default::default()
    };
    let detail = Detail {
        item: items[0].clone(),
        body: "The editor now shows where the open file sits in the project.\n\n- One segment per folder\n- The file name in the foreground\n\nCloses #470.".into(),
        assoc: "MEMBER".into(),
        edited: false,
        locked: false,
        mine: false,
        can_update: true,
        reactions: vec![Reaction { content: "THUMBS_UP".into(), count: 3, mine: true }, Reaction { content: "ROCKET".into(), count: 1, mine: false }],
        timeline: vec![
            Entry::Commit(CommitEntry { short: "a1c4e84".into(), headline: "Add the breadcrumb component".into(), author: "ana".into(), created: now - 3 * 3600 }),
            Entry::Event(Event { actor: "ana".into(), what: "added the label".into(), label: Some(label("ui", "1d76db")), created: now - 3 * 3600 }),
            Entry::Comment(Comment {
                id: "c1".into(),
                author: "mario".into(),
                assoc: "OWNER".into(),
                body: "Looks good. Could the last segment stay bold?".into(),
                created: now - 2 * 3600,
                edited: false,
                can_edit: false,
                can_delete: false,
                reactions: vec![],
            }),
            Entry::Review(Review { author: "mario".into(), state: "APPROVED".into(), body: "Ship it.".into(), created: now - 3600, comments: vec![] }),
        ],
        next: None,
        pr: Some(pr),
    };
    let mut state = DetailState::new(Kind::Pull, 482);
    (state.data, state.loading, state.tab) = (Some(detail), false, DetailTab::Conversation);
    v.detail = Some(state);
}
