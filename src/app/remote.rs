//! GPUI side of the mobile API. Every target comes from a session ID, never the selected tab.
use super::*;
use crate::remote::protocol::{Command, Mutation, Query, Reply, Request};
use serde_json::{Value,json};
use std::time::Instant;

pub struct Operation {
    device: String,
    mutation: Mutation,
    pub result: Value,
    created: Instant,
    wait: Wait,
}
enum Wait {
    Done,
    Permission(Permission),
    Model(String,Option<String>),
    Worktree { target: PathBuf, source: PathBuf },
    Fresh(usize),
}

impl Workspace {
    pub(crate) fn start_remote(&mut self, window: &Window, cx: &mut Context<Self>) {
        if self.remote.config.enabled { self.enable_remote(cx); }
        self.connect_paired_hosts(cx);
        cx.spawn_in(window,async move |this,cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(100)).await;
                if this.update_in(cx,|ws,window,cx| {
                    for _ in 0..8 {
                        let job=ws.remote.jobs.as_mut().and_then(|q|q.try_recv().ok());
                        let Some(job)=job else {break};
                        if job.reply.is_closed() {continue;}
                        if let Request::Read(Query::Worktrees {id})=&job.request {
                            let cwd=ws.store.session(id).map(|r|r.cwd.clone());
                            cx.background_executor().spawn(async move {
                                let result=cwd.ok_or_else(||"Session is no longer open.".to_string()).and_then(|cwd| {
                                    let git=crate::git::detect(&cwd).ok_or("This session is not in a Git repository.")?;
                                    Ok(json!({"worktrees":crate::git::worktree::folders(&git).iter().map(|p|json!({"target":p.display().to_string(),"name":crate::git::worktree::label(&git,p),"branch":git.branch_in(p),"current":crate::platform::path_key(p)==crate::platform::path_key(&cwd)})).collect::<Vec<_>>()}))
                                });
                                let _=job.reply.send(result);
                            }).detach();
                            continue;
                        }
                        let result=ws.remote_request(job.request,window,cx);
                        let _=job.reply.send(result);
                    }
                    for _ in 0..16 {
                        let job = ws.remote.rpc_jobs.as_mut().and_then(|q| q.try_recv().ok());
                        let Some(job) = job else { break };
                        if job.reply.is_closed() { continue; }
                        ws.handle_rpc_job(job, window, cx);
                    }
                    ws.poll_remote_operations(cx);
                    ws.broadcast_remote_changes(cx);
                    let (changed, resync) = ws.remote_hosts.drain_events();
                    for key in resync {
                        ws.refresh_remote_session(key, cx);
                    }
                    if changed {
                        cx.notify();
                    }
                    let (rev, has_qr) = {
                        let auth = ws.remote.auth.lock().unwrap();
                        (auth.revision, auth.active_pair_code().is_some())
                    };
                    if rev != ws.remote.last_auth_revision || has_qr != ws.remote.had_active_qr {
                        ws.remote.last_auth_revision = rev;
                        ws.remote.had_active_qr = has_qr;
                        cx.notify();
                    }
                }).is_err() {break;}
            }
        }).detach();
    }
    /// Find this computer's tailnet address, point Tailscale Serve at the local server, then start it.
    /// `M4CODE_REMOTE_ORIGIN` skips Tailscale for local development, e.g. `http://localhost:5173`.
    pub(crate) fn enable_remote(&mut self, cx: &mut Context<Self>) {
        if self.remote.setting_up {return;}
        self.remote.setting_up=true;
        self.remote.error=None;
        cx.notify();
        cx.spawn(async move |this,cx| {
            let found=cx.background_executor().spawn(async {
                match std::env::var("M4CODE_REMOTE_ORIGIN") {
                    Ok(origin)=>crate::remote::auth::validated_origin(&origin).map(|o| (o, None, None)),
                    Err(_)=> {
                        let origin = crate::remote::tailscale::setup()?;
                        let disc = crate::remote::tailscale::discover()?;
                        if disc.login.is_none() {
                            return Err("Tailscale did not report a user login for this computer.".into());
                        }
                        Ok((origin, disc.login, disc.machine))
                    }
                }
            }).await;
            let _=this.update(cx,|ws,cx| {
                ws.remote.setting_up=false;
                let started=found.and_then(|(origin, login, machine)| {
                    ws.remote.tailscale_login = login;
                    if let Some(m) = machine { ws.remote.machine = m; }
                    ws.remote.start(origin.clone(),crate::panels::theme::mobile_css()).map(|()|origin)
                });
                match started {
                    Ok(origin)=> { ws.remote.config.origin=origin; ws.remote.config.enabled=true; ws.remote_operations.clear(); }
                    // `enabled` stays as it was, so a computer that starts before Tailscale connects tries again next launch.
                    Err(why)=>ws.remote.error=Some(why),
                }
                if let Err(why)=ws.remote.save() {ws.remote.error=Some(why);}
                cx.notify();
            });
        }).detach();
    }
    pub(crate) fn disable_remote(&mut self, cx: &mut Context<Self>) {
        self.remote.shutdown();
        self.remote.config.enabled=false;
        self.remote.error=None;
        self.remote_operations.clear();
        if let Err(why)=self.remote.save() {self.remote.error=Some(why);}
        if std::env::var_os("M4CODE_REMOTE_ORIGIN").is_none() { cx.background_executor().spawn(async {crate::remote::tailscale::teardown()}).detach(); }
        cx.notify();
    }
    pub(super) fn remote_request(&mut self, request:Request,window:&mut Window,cx:&mut Context<Self>)->Reply {
        match request {
            Request::Read(Query::Sessions)=>Ok(json!({"epoch":self.remote.epoch,"sessions":self.remote_sessions(cx)})),
            Request::Read(Query::Session {id,before})=>self.remote_session(&id,before,cx),
            Request::Read(Query::Entry {id,index,generation})=> {
                let thread=self.live_view(&id).and_then(SessionView::thread).ok_or("Session is no longer open.")?.read(cx);
                if thread.remote_generation()!=generation {return Err("Session changed. Refresh the conversation.".into());}
                thread.remote_entry(index)
            }
            Request::Read(Query::Worktrees {..})=>unreachable!(),
            Request::Operation {device,id}=>self.remote_operations.get(&id).filter(|o|o.device==device).map(|o|o.result.clone()).ok_or_else(||"Operation is unknown after a restart. Refresh state before retrying.".into()),
            Request::Mutate {device,mutation}=> {
                if !self.remote.auth.lock().unwrap().credentials.devices.iter().any(|d|d.id==device) {return Err("Device was revoked.".into());}
                if mutation.id.is_empty() || mutation.id.len()>100 {return Err("Invalid request ID.".into());}
                let key=format!("{device}:{}",mutation.id);
                if let Some(op)=self.remote_operations.get(&key) {
                    if serde_json::to_value(&op.mutation).ok()!=serde_json::to_value(&mutation).ok() {return Err("Request ID was reused for a different action.".into());}
                    return Ok(op.result.clone());
                }
                if mutation.epoch!=self.remote.epoch {return Err("Host restarted. Refresh before taking an action.".into());}
                let view=self.live_view(&mutation.session_id).and_then(SessionView::thread).cloned().ok_or("Session is no longer open.")?;
                if view.read(cx).remote_generation()!=mutation.generation {return Err("Session restarted or moved. Refresh before taking an action.".into());}
                if let Command::Confirm {operation,accept}=&mutation.command {
                    let result=self.confirm_remote_operation(&device,operation,*accept,window,cx)?;
                    // Remember the answer, so a retry of a lost response returns it instead of "already resolved".
                    self.remote_operations.insert(key,Operation {device,mutation:mutation.clone(),result:result.clone(),created:Instant::now(),wait:Wait::Done});
                    return Ok(result);
                }
                if self.remote_operations.len()>=1024 {return Err("Operation history is full. Disable and re-enable remote access before sending more commands.".into());}
                let wait=match &mutation.command {
                    Command::Permission {permission}=>Wait::Permission(*permission),
                    Command::Model {model,effort}=>Wait::Model(model.clone(),effort.clone()),
                    Command::Worktree {target,create}=> {
                        if !view.read(cx).can_move_workspace() || self.switching_worktree.contains_key(&mutation.session_id) || self.pending_handoffs.contains_key(&mutation.session_id) {return Err("Wait for current work and workspace changes to finish.".into());}
                        let record=self.store.session(&mutation.session_id).ok_or("Session disappeared.")?;
                        let git=record.project_id.as_ref().and_then(|id|self.store.project(id)).and_then(|p|p.git.as_ref()).ok_or("No Git repository for this session.")?;
                        let folder=if *create {
                            crate::git::worktree::check_name(target)?;
                            crate::git::worktree::check_unused(git.main_checkout(),target)?;
                            crate::git::worktree::folder(git.main_checkout(),target)
                        } else {
                            crate::git::worktree::folders(git).into_iter().find(|p|crate::platform::path_key(p)==crate::platform::path_key(std::path::Path::new(target))).ok_or("Worktree is not registered in this project.")?.to_path_buf()
                        };
                        if crate::platform::path_key(&folder)==crate::platform::path_key(&record.cwd) {return Err("Session is already in this worktree.".into());}
                        if self.remote_operations.values().any(|o|o.mutation.session_id==mutation.session_id && matches!(o.wait,Wait::Worktree {..}) && matches!(o.result["state"].as_str(),Some("running"|"needs_confirmation"))) {return Err("A worktree operation is already pending for this session.".into());}
                        Wait::Worktree {target:folder,source:record.cwd.clone()}
                    }
                    Command::ContinueFresh=> {
                        if !view.read(cx).can_move_workspace() || self.continuing_fresh.contains_key(&mutation.session_id) {return Err("Wait for the current session operation to finish.".into());}
                        if let Some(why)=view.read(cx).harness.adapter().capabilities.continue_fresh.refusal() {return Err(why.into());}
                        Wait::Fresh(self.links_of(&mutation.session_id).len())
                    }
                    _=>Wait::Done,
                };
                let result=json!({"id":key,"state":if matches!(wait,Wait::Done) {"completed"} else {"running"},"message":null});
                self.remote_operations.insert(key.clone(),Operation {device,mutation:mutation.clone(),result,created:Instant::now(),wait});
                let dispatched=self.dispatch_remote_command(&key,&mutation,window,cx);
                if let Err(why)=dispatched {self.remote_finish(&key,Err(why));}
                Ok(self.remote_operations[&key].result.clone())
            }
        }
    }
    fn dispatch_remote_command(&mut self,key:&str,m:&Mutation,window:&mut Window,cx:&mut Context<Self>)->Result<(),String> {
        let id=&m.session_id;
        let view=self.live_view(id).and_then(SessionView::thread).cloned().ok_or("Session is no longer open.")?;
        match &m.command {
            Command::Worktree {..}=> {
                let Wait::Worktree {target,..}=&self.remote_operations[key].wait else {unreachable!()};
                self.switch_session(id.clone(),target.clone(),Base::Main,false,window,cx);
            }
            Command::AutoCompact {enabled}=> {
                if view.read(cx).harness.adapter().compact_command.is_none() {return Err("This agent does not offer compaction controls.".into());}
                self.act(Act::SetAutoCompact(id.clone(),*enabled),window,cx);
            }
            Command::PrecomputeCompact {enabled}=> {
                if self.store.session(id).and_then(|r|r.agent.as_ref()).and_then(|m|m.precompute_compact).is_none() {return Err("Background compaction is unavailable.".into());}
                self.act(Act::SetPrecomputeCompact(id.clone(),*enabled),window,cx);
            }
            Command::ContinueFresh=>self.continue_fresh_with_focus(id,false,window,cx),
            Command::CommitPush|Command::Pull=> {
                if self.git_busy.is_some() {return Err("Another Git operation is running.".into());}
                let cwd=self.store.session(id).ok_or("Session disappeared.")?.cwd.clone();
                if self.store.session(id).and_then(|r|r.project_id.as_ref()).and_then(|p|self.store.project(p)).and_then(|p|p.git.as_ref()).is_none() {return Err("Session is not in a Git repository.".into());}
                let pull=matches!(m.command,Command::Pull);
                let generator=self.text_generator(cx);
                self.git_busy=Some(if pull {GitOp::Pull}else{GitOp::CommitPush});
                self.remote_operations.get_mut(key).unwrap().result["state"]="running".into();
                let op=key.to_string();
                cx.spawn(async move |this,cx| {
                    let affected=cwd.clone();
                    let result=cx.background_executor().spawn(async move {
                        if pull {crate::git::commit::pull(&cwd)} else {
                            let complete=|system:&str,prompt:&str|match &generator {
                                Ok(Some(generate))=>generate(system,prompt),Ok(None)=>Ok(super::act::summarize_commit_diff(prompt)),Err(why)=>Err(why.clone())
                            };
                            crate::git::commit::commit_and_push(&complete,&cwd)
                        }
                    }).await;
                    let _=this.update(cx,|ws,cx| {
                        ws.git_busy=None;
                        ws.remote_finish(&op,result.map_err(|e|e.to_string()));
                        ws.refresh_git_at(Some(&affected),cx);
                        cx.notify();
                    });
                }).detach();
            }
            Command::Model {model,effort} if model.split_once(':').is_some_and(|(key,_)|key!=view.read(cx).harness.key()) => {
                let thread=view.read(cx);
                thread.remote_model_allowed()?;
                if !thread.can_move_workspace() {return Err("Wait for current work to finish before changing coding agents.".into());}
                // With no conversation there is nothing to hand over, and the new agent would get an empty prompt.
                if thread.thread.entries.is_empty() {return Err("Send a first message before changing coding agents.".into());}
                let wanted=thread.unified_models().into_iter().find(|m|format!("{}:{}",m.harness.key(),m.id)==*model).ok_or("Model is no longer available.")?;
                if let Some(why)=crate::harness::capabilities::handoff(thread.harness,wanted.harness,crate::harness::capabilities::Initiator::User).refusal() {return Err(why.into());}
                self.handoff_with_focus(id,wanted.harness,Some(wanted.id),String::new(),false,effort.clone(),true,window,cx);
            }
            _=> {view.update(cx,|t,cx|t.remote_command(&m.command,cx))?;}
        }
        self.store.save_if_dirty();
        cx.notify();
        Ok(())
    }
    fn remote_finish(&mut self,key:&str,result:Result<String,String>) {
        if let Some(op)=self.remote_operations.get_mut(key) {
            op.result["state"]=if result.is_ok() {"completed"} else {"failed"}.into();
            op.result["message"]=result.unwrap_or_else(|e|e).into();
        }
    }
    pub(super) fn remote_switch_question(&mut self,id:&str,message:String)->bool {
        if let Some(op)=self.remote_operations.values_mut().find(|o|o.mutation.session_id==id && matches!(o.wait,Wait::Worktree {..}) && o.result["state"]=="running") {
            op.result["state"]="needs_confirmation".into();op.result["message"]=message.into();return true;
        }
        false
    }
    fn confirm_remote_operation(&mut self,device:&str,key:&str,accept:bool,window:&mut Window,cx:&mut Context<Self>)->Reply {
        let op=self.remote_operations.get(key).filter(|o|o.device==device).ok_or("Unknown confirmation.")?;
        if op.result["state"]!="needs_confirmation" {return Err("This confirmation was already resolved.".into());}
        if op.created.elapsed()>Duration::from_secs(300) {self.remote_finish(key,Err("Confirmation expired. Start the operation again.".into()));return Ok(self.remote_operations[key].result.clone());}
        let Wait::Worktree {target,source}=&op.wait else {return Err("Operation cannot be confirmed.".into())};
        let id=op.mutation.session_id.clone();let target=target.clone();
        if !accept {self.remote_finish(key,Err("Cancelled.".into()));}
        else {
            if self.store.session(&id).is_none_or(|r|&r.cwd!=source) {return Err("Source checkout changed. Start the operation again.".into());}
            let thread=self.live_view(&id).and_then(SessionView::thread).ok_or("Session is no longer open.")?;
            if !thread.read(cx).can_move_workspace() || self.switching_worktree.contains_key(&id) {return Err("Wait for current work to finish.".into());}
            let op = self.remote_operations.get_mut(key).unwrap();
            op.result["state"] = "running".into();
            op.created = Instant::now();
            self.switch_session(id,target,Base::Main,true,window,cx);
        }
        Ok(self.remote_operations[key].result.clone())
    }
    fn poll_remote_operations(&mut self,cx:&mut Context<Self>) {
        let mut finished=vec![];
        for (key,op) in &self.remote_operations {
            // A recorded confirmation copies its operation's state; the operation itself is the one that settles.
            if matches!(op.wait,Wait::Done) {continue;}
            if op.result["state"]=="needs_confirmation" && op.created.elapsed()>Duration::from_secs(300) {finished.push((key.clone(),Err("Confirmation expired. Start the operation again.".into())));continue;}
            if op.result["state"]!="running" || op.created.elapsed()<Duration::from_millis(300) {continue;}
            if op.created.elapsed()>Duration::from_secs(300) {finished.push((key.clone(),Err("Operation did not settle. Refresh the session to check its current state.".into())));continue;}
            let Some(view)=self.live_view(&op.mutation.session_id).and_then(SessionView::thread) else {finished.push((key.clone(),Err("Session closed.".into())));continue;};
            let thread=view.read(cx);
            let controls=thread.remote_controls();
            let result=match &op.wait {
                Wait::Permission(wanted) if !controls["permission_pending"].as_bool().unwrap_or(true) && !thread.is_loading()=>Some(if thread.permission()==Some(*wanted) {Ok("Permission applied.".into())} else {Err("Permission change failed. Check the session notice.".into())}),
                Wait::Model(wanted,effort) if !controls["options_pending"].as_bool().unwrap_or(true) && !thread.is_loading() && !self.pending_handoffs.contains_key(&op.mutation.session_id)=>Some(if controls["model"].as_str()==Some(wanted.as_str()) && effort.as_ref().is_none_or(|e|controls["effort"].as_str()==Some(e.as_str())) {Ok("Model options applied.".into())} else {Err("Model change failed. Check the session notice.".into())}),
                Wait::Worktree {target,..} if !self.switching_worktree.contains_key(&op.mutation.session_id)=>Some(if self.store.session(&op.mutation.session_id).is_some_and(|r|&r.cwd==target) {Ok("Worktree switched.".into())} else {Err("Could not switch worktree. The session remains in its original checkout.".into())}),
                Wait::Fresh(before) if !self.continuing_fresh.contains_key(&op.mutation.session_id)=>Some(if self.links_of(&op.mutation.session_id).len()>*before {Ok("Created a fresh linked session.".into())} else {Err("Could not create a fresh session. Check the source session notice.".into())}),
                _=>None,
            };
            if let Some(result)=result {finished.push((key.clone(),result));}
        }
        for (key,result) in finished {self.remote_finish(&key,result);}
        self.remote_operations.retain(|_,o|o.created.elapsed()<Duration::from_secs(3600)||(!matches!(o.wait,Wait::Done) && matches!(o.result["state"].as_str(),Some("running"|"needs_confirmation"))));
    }
    fn remote_sessions(&self,cx:&App)->Vec<Value> {
        self.live.iter().filter_map(|l| {
            let record=self.store.session(&l.id)?;let thread=l.view.thread()?.read(cx);
            Some(json!({"id":record.id,"title":record.display_title(),"project":record.project_id.as_ref().and_then(|p|self.store.project(p)).map(|p|p.name.clone()),"provider":thread.harness.name(),"harness":thread.harness.key(),"status":if thread.start_error().is_some(){"failed"}else if thread.is_loading(){"reconnecting"}else if thread.is_waiting(){"waiting"}else if thread.is_working(){"working"}else{"idle"},"parent":record.agent.as_ref().and_then(|m|m.parent_session.clone())}))
        }).take(256).collect()
    }
    fn remote_session(&self,id:&str,before:Option<usize>,cx:&App)->Reply {
        let record=self.store.session(id).ok_or("Session is no longer open.")?;
        let thread=self.live_view(id).and_then(SessionView::thread).ok_or("This session has no chat view.")?.read(cx);
        let meta=record.agent.as_ref();
        Ok(json!({"epoch":self.remote.epoch,"id":id,"title":record.display_title(),"cwd":record.cwd.display().to_string(),
            "branch":thread.git.as_ref().map(|g|g.primary.clone()),"controls":thread.remote_controls(),"page":thread.remote_entries(before),
            "auto_compact":meta.and_then(|m|m.auto_compact_override),"auto_compact_effective":thread.compaction.enabled,
            "precompute_compact":meta.and_then(|m|m.precompute_compact),"git_available":record.project_id.as_ref().and_then(|p|self.store.project(p)).is_some_and(|p|p.git.is_some()),"git_busy":self.git_busy.is_some(),
            "links":self.links_of(id).iter().take(100).map(|(id,title)|json!({"id":id,"title":title})).collect::<Vec<_>>(),
            "children":self.remote_sessions(cx).into_iter().filter(|s|s["parent"]==id).collect::<Vec<_>>(),
            "outline":thread.turn_outline().iter().rev().take(200).map(|o|json!({"row":o.row,"preview":o.preview,"turn":o.turn})).collect::<Vec<_>>() }))
    }

    pub(crate) fn workspace_snapshot(&self, cx: &App) -> m4code_protocol::workspace::WorkspaceSnapshot {
        use m4code_protocol::path::{HostId, HostPath};
        use m4code_protocol::session::Phase;
        use m4code_protocol::workspace::{ProjectSummary, SessionStatus, SessionSummary, WorkspaceSnapshot};

        let projects = self
            .store
            .data
            .projects
            .iter()
            .map(|p| ProjectSummary {
                id: p.id.clone(),
                name: p.name.clone(),
                path: HostPath::from(p.path.display().to_string()),
                branch: p.git.as_ref().and_then(|g| g.branch.clone()),
                remote: p.git.as_ref().and_then(|g| g.remote.clone()),
            })
            .collect();

        let mut sessions = Vec::new();
        for live in &self.live {
            let Some(record) = self.store.session(&live.id) else { continue };
            let Some(thread) = live.view.thread().map(|v| v.read(cx)) else { continue };
            let status = if thread.start_error().is_some() {
                SessionStatus::Failed
            } else if thread.is_loading() {
                SessionStatus::Reconnecting
            } else if thread.is_waiting() {
                SessionStatus::Waiting
            } else if thread.is_working() {
                SessionStatus::Working
            } else {
                SessionStatus::Idle
            };
            let phase = if thread.is_loading() {
                Phase::Starting
            } else if thread.start_error().is_some() {
                Phase::Ended
            } else {
                Phase::Ready
            };
            sessions.push(SessionSummary {
                id: record.id.clone(),
                title: record.display_title().to_string(),
                project_id: record.project_id.clone(),
                project_name: record.project_id.as_ref().and_then(|pid| self.store.project(pid)).map(|p| p.name.clone()),
                cwd: HostPath::from(record.cwd.display().to_string()),
                provider: thread.harness.name().to_string(),
                harness: thread.harness.key().to_string(),
                phase,
                status,
                working: thread.is_working(),
                parent: record.agent.as_ref().and_then(|m| m.parent_session.clone()),
                open: true,
                updated_at: record.created_at,
            });
        }

        WorkspaceSnapshot {
            seq: self.remote.workspace_seq,
            host: HostId::from(self.remote.host_id()),
            machine: self.remote.machine.clone(),
            projects,
            sessions,
        }
    }

    pub(crate) fn session_snapshot(&self, id: &str, cx: &App) -> Result<m4code_protocol::session::Snapshot, m4code_protocol::rpc::Error> {
        use m4code_protocol::rpc::Error;
        use m4code_protocol::session::Snapshot;
        use m4code_protocol::thread::{Entry, ToolContent};

        let record = self.store.session(id).ok_or_else(|| Error::not_found("Session is no longer open."))?;
        let thread = self
            .live_view(id)
            .and_then(SessionView::thread)
            .ok_or_else(|| Error::not_found("This session has no chat view."))?
            .read(cx);

        const MAX_TOOL_BYTES: usize = 64 * 1024;
        let mut cloned = thread.thread.clone();
        let mut truncated_entries = Vec::new();
        for (idx, entry) in cloned.entries.iter_mut().enumerate() {
            if let Entry::Tool(tool) = entry {
                let mut total = 0usize;
                let mut cut = false;
                for content in &mut tool.content {
                    match content {
                        ToolContent::Text(t) => {
                            if total + t.len() > MAX_TOOL_BYTES {
                                let keep = MAX_TOOL_BYTES.saturating_sub(total);
                                let mut end = keep.min(t.len());
                                while end > 0 && !t.is_char_boundary(end) { end -= 1; }
                                t.truncate(end);
                                t.push_str("\n… (truncated)");
                                cut = true;
                            }
                            total = total.saturating_add(t.len());
                        }
                        ToolContent::Diff { old, new, .. } => {
                            let old_len = old.as_deref().map_or(0, str::len);
                            if total + old_len + new.len() > MAX_TOOL_BYTES {
                                *old = None;
                                let keep = MAX_TOOL_BYTES.saturating_sub(total);
                                let mut end = keep.min(new.len());
                                while end > 0 && !new.is_char_boundary(end) { end -= 1; }
                                new.truncate(end);
                                cut = true;
                            }
                            total = total.saturating_add(old.as_deref().map_or(0, str::len) + new.len());
                        }
                        ToolContent::Image { .. } => {}
                    }
                }
                if cut {
                    truncated_entries.push(idx);
                }
            }
        }

        let git_available = record
            .project_id
            .as_ref()
            .and_then(|p| self.store.project(p))
            .is_some_and(|p| p.git.is_some());
        let (state, requests) = thread.protocol_state_and_requests(record, git_available, self.git_busy.is_some());
        let seq = self.remote.session_seqs.get(id).map_or(0, |(s, _)| *s);
        Ok(Snapshot { seq, thread: cloned, state, requests, truncated_entries })
    }

    fn handle_rpc_job(&mut self, job: crate::remote::rpc::RpcJob, window: &mut Window, cx: &mut Context<Self>) {
        use m4code_protocol::rpc::{Call, Error, ErrorKind, Reply};
        use m4code_protocol::session::{Command as SCommand, FollowUpMode};

        match job.call {
            Call::WorkspaceSubscribe => {
                let snap = self.workspace_snapshot(cx);
                let _ = job.reply.send(Ok(Reply::Workspace(snap)));
            }
            Call::WorkspaceUnsubscribe | Call::SessionUnsubscribe { .. } => {
                let _ = job.reply.send(Ok(Reply::Ok));
            }
            Call::HostsList => {
                cx.background_executor()
                    .spawn(async move {
                        let peers = crate::remote::tailscale::discover()
                            .map(|d| {
                                d.peers
                                    .into_iter()
                                    .map(|p| m4code_protocol::workspace::PeerHost {
                                        host: m4code_protocol::path::HostId::from(p.dns_name),
                                        machine: p.host_name,
                                        origin: p.origin,
                                        version: String::new(),
                                        protocol: m4code_protocol::host::PROTOCOL,
                                        online: p.online,
                                        paired: false,
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let _ = job.reply.send(Ok(Reply::Hosts(peers)));
                    })
                    .detach();
            }
            Call::SessionSubscribe { session } => {
                let _ = job.reply.send(self.session_snapshot(&session, cx).map(|s| Reply::Session(Box::new(s))));
            }
            Call::SessionCommand(SCommand::Entry { session, index }) => {
                let result = self
                    .live_view(&session)
                    .and_then(SessionView::thread)
                    .ok_or_else(|| Error::not_found("Session is no longer open."))
                    .and_then(|v| {
                        v.read(cx)
                            .thread
                            .entries
                            .get(index)
                            .cloned()
                            .map(|e| Reply::Entry(Box::new(e)))
                            .ok_or_else(|| Error::not_found("Entry not found."))
                    });
                let _ = job.reply.send(result);
            }
            Call::SessionCommand(cmd) => {
                let session_id = cmd.session().to_string();
                let mapped: Result<Command, Error> = match cmd {
                    SCommand::Prompt { text, follow_up, .. } => Ok(Command::Send {
                        text,
                        follow_up: match follow_up {
                            FollowUpMode::Queue => crate::store::FollowUp::Queue,
                            FollowUpMode::Steer => crate::store::FollowUp::Steer,
                        },
                    }),
                    SCommand::Steer { text, .. } => Ok(Command::Send { text, follow_up: crate::store::FollowUp::Steer }),
                    SCommand::Cancel { .. } => Ok(Command::Interrupt),
                    SCommand::ResumeQueue { .. } => Ok(Command::ResumeQueue),
                    SCommand::Answer { request, options, text, decline, .. } => {
                        match uuid::Uuid::parse_str(&request) {
                            Ok(question_id) => Ok(Command::Answer { question_id, options, text, decline }),
                            Err(_) => Err(Error::new(ErrorKind::Conflict, "Invalid question id.")),
                        }
                    }
                    SCommand::SetPermission { permission, .. } => {
                        serde_json::from_value(json!(permission))
                            .map(|permission| Command::Permission { permission })
                            .map_err(|_| Error::failed("Unknown permission mode."))
                    }
                    SCommand::SetModel { model, effort, .. } => Ok(Command::Model { model, effort }),
                    SCommand::Worktree { target, create, .. } => Ok(Command::Worktree { target: target.0, create }),
                    SCommand::AutoCompact { enabled, .. } => Ok(Command::AutoCompact { enabled }),
                    SCommand::PrecomputeCompact { enabled, .. } => Ok(Command::PrecomputeCompact { enabled }),
                    SCommand::ContinueFresh { .. } => Ok(Command::ContinueFresh),
                    SCommand::CommitPush { .. } => Ok(Command::CommitPush),
                    SCommand::Pull { .. } => Ok(Command::Pull),
                    SCommand::SetMode { .. } | SCommand::SetConfig { .. } | SCommand::Entry { .. } => {
                        Err(Error::new(ErrorKind::Unsupported, "Command not yet wired."))
                    }
                };
                let reply = mapped.and_then(|command| {
                    let generation = self
                        .live_view(&session_id)
                        .and_then(SessionView::thread)
                        .map(|v| v.read(cx).remote_generation())
                        .ok_or_else(|| Error::not_found("Session is no longer open."))?;
                    let mutation = Mutation {
                        id: uuid::Uuid::new_v4().to_string(),
                        epoch: self.remote.epoch.clone(),
                        session_id,
                        generation,
                        command,
                    };
                    self.remote_request(Request::Mutate { device: job.device_id, mutation }, window, cx)
                        .map(Reply::Json)
                        .map_err(Error::failed)
                });
                let _ = job.reply.send(reply);
            }
            Call::SessionNew { project_id, cwd, harness, model, effort } => {
                let chosen_harness = harness
                    .as_deref()
                    .and_then(|k| crate::harness::Harness::ALL.into_iter().find(|h| h.key() == k))
                    .unwrap_or(crate::harness::Harness::Claude);
                let Some(target_cwd) = cwd
                    .map(|p| PathBuf::from(p.0))
                    .or_else(|| project_id.as_deref().and_then(|pid| self.store.project(pid)).map(|p| p.path.clone()))
                else {
                    let _ = job.reply.send(Err(Error::failed("Specify a project_id or cwd.")));
                    return;
                };
                let parsed_effort = effort.as_deref().and_then(|e| serde_json::from_value(json!(e)).ok());
                let started = self.new_session_from_home(chosen_harness, model, target_cwd, None, parsed_effort, None, window, cx);
                if started && let Some(id) = self.active_id().cloned() {
                    let _ = job.reply.send(Ok(Reply::SessionCreated { id }));
                } else {
                    let _ = job.reply.send(Err(Error::failed("Could not start session.")));
                }
            }
            Call::SessionRename { session, title } => {
                if let Some(record) = self.store.data.sessions.iter_mut().find(|s| s.id == session) {
                    record.custom_title = Some(title);
                    self.store.mark_dirty();
                    self.store.save_if_dirty();
                    cx.notify();
                }
                let _ = job.reply.send(Ok(Reply::Ok));
            }
            Call::SessionDelete { session } => {
                self.close_live(&session, window, cx);
                let _ = job.reply.send(Ok(Reply::Ok));
            }
            Call::FilesRead { path, .. } => {
                let p = PathBuf::from(path.0);
                cx.background_executor()
                    .spawn(async move {
                        const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
                        let res = std::fs::metadata(&p)
                            .map_err(|e| Error::failed(e.to_string()))
                            .and_then(|meta| {
                                if meta.len() > MAX_READ_BYTES {
                                    Err(Error::failed("File exceeds 4 MB remote read limit."))
                                } else {
                                    std::fs::read_to_string(&p)
                                        .map(|text| Reply::FileText { text })
                                        .map_err(|e| Error::failed(e.to_string()))
                                }
                            });
                        let _ = job.reply.send(res);
                    })
                    .detach();
            }
            Call::FilesList { path } => {
                let p = PathBuf::from(path.0);
                cx.background_executor()
                    .spawn(async move {
                        let res = std::fs::read_dir(&p)
                            .map(|rd| {
                                let entries: Vec<Value> = rd
                                    .flatten()
                                    .map(|e| json!({
                                        "name": e.file_name().to_string_lossy(),
                                        "path": e.path().display().to_string(),
                                        "dir": e.file_type().map(|t| t.is_dir()).unwrap_or(false),
                                    }))
                                    .collect();
                                Reply::Json(json!({ "entries": entries }))
                            })
                            .map_err(|e| Error::failed(e.to_string()));
                        let _ = job.reply.send(res);
                    })
                    .detach();
            }
            Call::Git { action, cwd, .. } => {
                let p = PathBuf::from(cwd.0);
                cx.background_executor()
                    .spawn(async move {
                        let res = match action.as_str() {
                            "info" => Ok(Reply::Json(serde_json::to_value(crate::git::detect(&p)).unwrap_or(Value::Null))),
                            _ => Err(Error::new(ErrorKind::Unsupported, format!("Unsupported git action: {action}"))),
                        };
                        let _ = job.reply.send(res);
                    })
                    .detach();
            }
            _ => {
                let _ = job.reply.send(Err(Error::new(ErrorKind::Unsupported, "Method not yet implemented on this host.")));
            }
        }
    }

    fn broadcast_remote_changes(&mut self, cx: &App) {
        if self.remote.notifications.as_ref().is_none_or(|tx| tx.receiver_count() == 0) {
            return;
        }
        let mut snap = self.workspace_snapshot(cx);
        let digest = serde_json::to_string(&snap).unwrap_or_default();
        if digest != self.remote.last_workspace_digest {
            self.remote.workspace_seq += 1;
            snap.seq = self.remote.workspace_seq;
            self.remote.last_workspace_digest = serde_json::to_string(&snap).unwrap_or_default();
            self.remote.emit(m4code_protocol::rpc::HostNotification::WorkspaceChanged(snap));
        }

        let live_ids: Vec<String> = self.live.iter().map(|l| l.id.clone()).collect();
        for id in live_ids {
            let Some(record) = self.store.session(&id) else { continue };
            let Some(thread) = self.live_view(&id).and_then(SessionView::thread).map(|v| v.read(cx)) else { continue };
            let git_available = record
                .project_id
                .as_ref()
                .and_then(|p| self.store.project(p))
                .is_some_and(|p| p.git.is_some());
            let (state, requests) = thread.protocol_state_and_requests(record, git_available, self.git_busy.is_some());
            let entry_len = thread.thread.entries.len();
            let last_entry_bytes = thread.thread.entries.last().map_or(0, |e| match e {
                m4code_protocol::thread::Entry::User(s)
                | m4code_protocol::thread::Entry::Agent(s)
                | m4code_protocol::thread::Entry::Thought(s) => s.len(),
                m4code_protocol::thread::Entry::Tool(t) => t.content.len() + t.title.len(),
                m4code_protocol::thread::Entry::Notice { text, .. } => text.len(),
                m4code_protocol::thread::Entry::WorkspaceBoundary(p) => p.as_os_str().len(),
            });
            let entries_sig = format!("{entry_len}:{last_entry_bytes}:{}", requests.len());
            let state_sig = serde_json::to_string(&state).unwrap_or_default();
            let combined = format!("{entries_sig}|{state_sig}");
            let entry = self.remote.session_seqs.entry(id.clone()).or_insert_with(|| (0, String::new()));
            if entry.1 != combined {
                let prev_entries_sig = entry.1.split_once('|').map(|(a, _)| a).unwrap_or("");
                let entries_changed = prev_entries_sig != entries_sig;
                entry.0 += 1;
                let seq = entry.0;
                entry.1 = combined;
                let notif = if entries_changed {
                    m4code_protocol::session::Notification::Resync { session: id, seq }
                } else {
                    m4code_protocol::session::Notification::State { session: id, seq, state }
                };
                self.remote.emit(m4code_protocol::rpc::HostNotification::Session(Box::new(notif)));
            }
        }
    }

    fn refresh_remote_session(&mut self, key: m4code_protocol::path::SessionKey, cx: &mut Context<Self>) {
        let Some(client) = self.remote_hosts.hosts.get(key.host.as_str()).and_then(|h| h.client.clone()) else {
            return;
        };
        let session_id = key.id.clone();
        cx.spawn(async move |this, cx| {
            let (tx, rx) = futures::channel::oneshot::channel();
            crate::remote::runtime().spawn(async move {
                let res = client
                    .call(m4code_protocol::rpc::Call::SessionSubscribe { session: session_id })
                    .await;
                let _ = tx.send(res);
            });
            if let Ok(Ok(m4code_protocol::rpc::Reply::Session(snap))) = rx.await {
                let _ = this.update(cx, |ws, cx| {
                    ws.remote_hosts.mirrors.insert(key, m4code_protocol::session::Mirror::new(*snap));
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Connect to all saved paired remote desktop hosts in the background.
    pub(crate) fn connect_paired_hosts(&mut self, cx: &mut Context<Self>) {
        let paired: Vec<_> = self.remote_hosts.file.hosts.clone();
        for host in paired {
            self.connect_one_host(host, cx);
        }
    }

    pub(crate) fn connect_one_host(&mut self, host: crate::remote::client::PairedHost, cx: &mut Context<Self>) {
        let events_tx = self.remote_hosts.events_tx.clone();
        let host_id = host.host_id.clone();
        let origin = host.origin.clone();
        let token = host.token.clone();
        cx.spawn(async move |this, cx| {
            let (tx, rx) = futures::channel::oneshot::channel();
            crate::remote::runtime().spawn(async move {
                let res = async move {
                    let client = crate::remote::client::RemoteClient::connect(&origin, &token, events_tx).await?;
                    let snap = client.subscribe_workspace().await.map_err(|e| e.message)?;
                    Ok::<_, String>((client, snap))
                }
                .await;
                let _ = tx.send(res);
            });
            let Ok(result) = rx.await else { return };
            let _ = this.update(cx, |ws, cx| {
                match result {
                    Ok((client, snap)) => ws.remote_hosts.mark_connected(&host_id, client, snap),
                    Err(why) => ws.remote_hosts.mark_offline(&host_id, Some(why)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Pair with another m4code desktop host by origin + single-use code, then connect immediately.
    #[allow(dead_code)]
    pub(crate) fn pair_remote_host(&mut self, origin: String, code: String, cx: &mut Context<Self>) {
        let name = self.remote.machine.clone();
        cx.spawn(async move |this, cx| {
            let (tx, rx) = futures::channel::oneshot::channel();
            crate::remote::runtime().spawn(async move {
                let _ = tx.send(crate::remote::client::pair_with_host(&origin, &code, &name).await);
            });
            let Ok(result) = rx.await else { return };
            let _ = this.update(cx, |ws, cx| match result {
                Ok(paired) => {
                    let _ = ws.remote_hosts.add_paired(paired.clone());
                    ws.connect_one_host(paired, cx);
                    cx.notify();
                }
                Err(why) => {
                    ws.remote.error = Some(why);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Remove a paired remote host.
    #[allow(dead_code)]
    pub(crate) fn remove_remote_host(&mut self, host_id: &str, cx: &mut Context<Self>) {
        let _ = self.remote_hosts.remove_paired(host_id);
        cx.notify();
    }

    /// Open and subscribe to a session running on a connected remote host.
    pub(crate) fn open_remote_session(&mut self, host_id: String, session_id: String, cx: &mut Context<Self>) {
        let key = m4code_protocol::path::SessionKey::new(host_id.clone(), session_id.clone());
        self.remote_hosts.active_remote = Some(key.clone());
        self.main = Main::Terminals;
        self.refresh_remote_session(key, cx);
        cx.notify();
    }

    /// Send a session command (prompt, cancel, answer, etc.) to a remote host and refresh its snapshot.
    pub(crate) fn send_remote_command(
        &mut self,
        key: m4code_protocol::path::SessionKey,
        cmd: m4code_protocol::session::Command,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.remote_hosts.hosts.get(key.host.as_str()).and_then(|h| h.client.clone()) else {
            return;
        };
        let session_id = key.id.clone();
        cx.spawn(async move |this, cx| {
            let (tx, rx) = futures::channel::oneshot::channel();
            crate::remote::runtime().spawn(async move {
                let _ = client.call(m4code_protocol::rpc::Call::SessionCommand(cmd)).await;
                let res = client
                    .call(m4code_protocol::rpc::Call::SessionSubscribe { session: session_id })
                    .await;
                let _ = tx.send(res);
            });
            if let Ok(Ok(m4code_protocol::rpc::Reply::Session(snap))) = rx.await {
                let _ = this.update(cx, |ws, cx| {
                    ws.remote_hosts.mirrors.insert(key, m4code_protocol::session::Mirror::new(*snap));
                    cx.notify();
                });
            }
        })
        .detach();
    }
}
