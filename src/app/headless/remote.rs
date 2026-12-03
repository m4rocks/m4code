use super::*;
use std::time::Instant;
use crate::remote::protocol::{Command, Mutation, Request};

#[test]
#[ignore]
fn remote_message_targets_background_session_and_deduplicates_without_consuming_desktop_state() {
    let _data = crate::datadir::use_throwaway_folders();
    let work = tempfile::tempdir().unwrap();
    let mut cx = TestAppContext::single();
    cx.update(|app| { gpui_kit::init(app); crate::panels::theme::install(app); });
    let (window, ws) = cx.update(|app| gpui_kit::open_window(Default::default(), app, |window, app| app.new(|cx| Workspace::new(window, vec![], cx)))).unwrap();
    let step = |cx: &mut TestAppContext, f: &dyn Fn(&mut Workspace, &mut Window, &mut Context<Workspace>)| {
        cx.update_window(window, |_, window, app| ws.update(app, |ws, cx| f(ws, window, cx))).unwrap();
        cx.run_until_parked();
    };
    step(&mut cx, &|ws, window, cx| {
        ws.acp_server = Some(fake_agent(work.path()));
        *ws.executables.get_mut(Harness::Claude) = Some("fake-agent".into());
        assert!(ws.new_session_from_home(Harness::Claude, None, work.path().into(), Some("first".into()), None, None, window, cx));
    });
    let target = ws.read_with(&cx, |ws, _| ws.active_id().unwrap().clone());
    step(&mut cx, &|ws, window, cx| { assert!(ws.new_session_from_home(Harness::Claude, None, work.path().into(), Some("second".into()), None, None, window, cx)); });
    let selected = ws.read_with(&cx, |ws, _| ws.active_id().unwrap().clone());
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        cx.run_until_parked();
        if ws.read_with(&cx, |ws, cx| ws.live.iter().all(|l| !l.view.is_loading(cx) && !l.view.is_working(cx))) { break; }
        assert!(Instant::now() < until, "stand-in sessions did not become ready");
        std::thread::sleep(Duration::from_millis(10));
    }
    step(&mut cx, &|ws, window, cx| {
        let target_view = ws.live_view(&target).unwrap().thread().unwrap().clone();
        target_view.update(cx, |t, cx| {
            t.composer.update(cx, |c, cx| c.set_value("desktop draft B", window, cx));
            t.pick_model(crate::harness::CatalogModel { harness: Harness::Codex, id: "staged-model".into(), name: "Staged desktop model".into() }, cx);
        });
        let selected_view = ws.live_view(&selected).unwrap().thread().unwrap().clone();
        selected_view.update(cx, |t, cx| t.composer.update(cx, |c, cx| c.set_value("desktop draft A", window, cx)));
        let code = ws.remote.auth.lock().unwrap().pair_code();
        ws.remote.auth.lock().unwrap().pair(&code, "test phone").unwrap();
        let device = ws.remote.auth.lock().unwrap().credentials.devices.last().unwrap().id.clone();
        let mutation = Mutation { id: "once".into(), epoch: ws.remote.epoch.clone(), session_id: target.clone(), generation: target_view.read(cx).remote_generation(), command: Command::Send { text: "message from phone".into(), follow_up: crate::store::FollowUp::Queue } };
        let first = ws.remote_request(Request::Mutate { device: device.clone(), mutation: mutation.clone() }, window, cx).unwrap();
        let duplicate = ws.remote_request(Request::Mutate { device: device.clone(), mutation: mutation.clone() }, window, cx).unwrap();
        assert_eq!(first, duplicate);
        let mut wrong = mutation.clone();
        wrong.command = Command::Interrupt;
        assert!(ws.remote_request(Request::Mutate { device: device.clone(), mutation: wrong }, window, cx).is_err());
        let mut handoff = mutation.clone();
        handoff.id = "handoff".into();
        handoff.command = Command::Model { model: "codex:any".into(), effort: None };
        assert!(ws.remote_request(Request::Mutate { device: device.clone(), mutation: handoff }, window, cx).unwrap()["state"] == "failed", "a phone agent switch must not discard the staged desktop model");
        let mut stale = mutation;
        stale.id = "stale".into();
        stale.generation = "old session".into();
        assert!(ws.remote_request(Request::Mutate { device, mutation: stale }, window, cx).is_err());
        assert_eq!(ws.active_id(), Some(&selected));
        assert_eq!(target_view.read(cx).draft(cx), "desktop draft B");
        assert_eq!(selected_view.read(cx).draft(cx), "desktop draft A");
        assert_eq!(target_view.read(cx).harness, Harness::Claude, "phone send must not consume the staged desktop handoff");
    });
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        cx.run_until_parked();
        if ws.read_with(&cx, |ws, cx| !ws.live_view(&target).unwrap().is_working(cx)) { break; }
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(ws.read_with(&cx, |ws, cx| {
        let t = ws.live_view(&target).unwrap().thread().unwrap().read(cx);
        t.thread.entries.iter().filter(|e| matches!(e, crate::harness::thread::Entry::User(s) if s == "message from phone")).count() == 1
    }));
    step(&mut cx, &|ws, window, cx| { for id in [target.clone(), selected.clone()] { ws.close_live(&id, window, cx); } });
}
