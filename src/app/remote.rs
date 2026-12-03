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
                    ws.poll_remote_operations(cx);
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
                    Ok(origin)=>crate::remote::auth::validated_origin(&origin),
                    Err(_)=>crate::remote::tailscale::setup(),
                }
            }).await;
            let _=this.update(cx,|ws,cx| {
                ws.remote.setting_up=false;
                let started=found.and_then(|origin| ws.remote.start(origin.clone(),crate::panels::theme::mobile_css()).map(|()|origin));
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
}
