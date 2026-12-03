//! Serializable presentation and explicit user intents for the mobile companion.
use super::*;
use crate::remote::protocol::{Command, Reply, preview};

impl ThreadView {
    pub(crate) fn remote_generation(&self) -> String { format!("{}:{}", self.remote_instance, self.session_id.as_deref().unwrap_or_default()) }
    pub(crate) fn remote_revision(&self) -> String {
        format!("{:?}:{:?}:{:?}:{}:{}", self.thread.mode, self.thread.config, self.pending_options, self.workspace_switching, self.permission_changing)
    }
    pub(crate) fn remote_controls(&self) -> Value {
        let idle = self.can_move_workspace() && !self.workspace_switching;
        let choices = self.thread.option("thought_level").map(|o| o.choices.clone()).unwrap_or_default();
        let question = self.active_question().map(|q| json!({
            "id":q.id, "title":preview(&q.title, 16_384), "multi_select":q.multi_select, "takes_text":q.takes_own_answer,
            "options":q.options.iter().take(100).map(|o| json!({"id":o.id, "name":preview(&o.name, 2048), "description":o.description.as_ref().map(|s|preview(s,4096)), "kind":o.kind})).collect::<Vec<_>>()
        }));
        json!({
            "generation": self.remote_generation(), "revision":self.remote_revision(),
            "inline_visuals":self.inline_visuals,
            "working":self.is_working(), "waiting":self.is_waiting(), "loading":self.is_loading(), "error":self.start_error(),
            "idle": idle, "turn":self.turn_seq(), "background_work":self.has_background_work(),
            "question":question, "permission":self.permission(), "permissions":self.permissions(),
            "permission_pending":self.permission_changing || self.read_only_unconfirmed,
            "options_pending":!self.pending_options.is_empty(),
            "model":self.current_model().map(|m|format!("{}:{}",m.harness.key(),m.id)),
            "models":self.unified_models().iter().take(300).map(|m|json!({"id":format!("{}:{}",m.harness.key(),m.id),"name":m.name,"provider":m.harness.name(), "refusal":self.handoff_refusal(m.harness)})).collect::<Vec<_>>(),
            "effort":self.thread.option("thought_level").map(|o|o.current.clone()), "efforts":choices,
            "context":self.thread.context, "cache":self.thread.cache_usage.summary(),
            "compaction":self.compaction_status(self.thread.context.is_some()), "compact_supported":self.harness.adapter().compact_command.is_some(),
            "queue_held":self.queue_held, "queued":self.queue.iter().filter(|q|q.by_user).take(100).map(|q|preview(&q.text,2048)).collect::<Vec<_>>(),
            "continue_refusal":self.harness.adapter().capabilities.continue_fresh.refusal(),
            "plan":self.thread.plan.iter().take(100).map(|p| json!({"text":p.text,"status":p.status})).collect::<Vec<_>>(),
        })
    }
    pub(crate) fn remote_entries(&self, before: Option<usize>) -> Value {
        let end = before.unwrap_or(self.thread.entries.len()).min(self.thread.entries.len());
        let start = end.saturating_sub(40);
        let rows = self.thread.entries[start..end].iter().enumerate().map(|(i,e)| remote_entry(start+i,e,8192)).collect::<Vec<_>>();
        json!({"entries":rows,"before":start,"total":self.thread.entries.len()})
    }
    pub(crate) fn remote_entry(&self, index: usize) -> Reply {
        self.thread.entries.get(index).map(|e|remote_entry(index,e,256*1024)).ok_or_else(||"Message no longer exists. Refresh the session.".into())
    }
    pub(crate) fn remote_command(&mut self, command: &Command, cx: &mut Context<Self>) -> Reply {
        match command {
            Command::Send { text, follow_up } => {
                if text.trim().is_empty() || text.len()>64*1024 { return Err("Send between 1 and 65536 bytes of text.".into()); }
                if self.phase != Phase::Ready || self.workspace_switching || self.read_only_unconfirmed || self.permission_changing || self.authentication_required {
                    return Err("Wait for the session to be ready and its permission change to complete.".into());
                }
                self.enqueue_user_message(text.trim().to_string(), *follow_up, cx);
            }
            Command::Interrupt => {
                if !self.can_interrupt() { return Err("There is no work to interrupt.".into()); }
                self.interrupt(cx);
            }
            Command::ResumeQueue => { if self.workspace_switching || self.read_only_unconfirmed { return Err("Wait for the session change to finish.".into()); } self.resume_queue(cx); }
            Command::Answer { question_id, options, text, decline } => {
                let q = self.active_question().filter(|q|q.id==*question_id).ok_or("This question was already answered or replaced. Refresh the session.")?;
                if *decline { self.decline(cx); }
                else {
                    if options.len()>100 || text.as_ref().is_some_and(|s|s.len()>64*1024) { return Err("Answer is too large.".into()); }
                    let selected: BTreeSet<_> = options.iter().map(|id|q.options.iter().position(|o|&o.id==id).ok_or("Invalid answer option.")).collect::<Result<_,_>>()?;
                    if !q.multi_select && selected.len()>1 { return Err("Choose one option.".into()); }
                    let extra=text.as_deref().map(str::trim).filter(|s|!s.is_empty());
                    if extra.is_some() && !q.takes_own_answer { return Err("This approval requires one of the offered options.".into()); }
                    if selected.is_empty() && extra.is_none() { return Err("Choose an option or enter an answer.".into()); }
                    if q.multi_select {
                        self.active_question_mut().unwrap().selected=selected;
                        self.submit_selected(extra,cx);
                    } else if let Some(extra)=extra { self.answer_in_own_words(extra,cx); }
                    else { self.answer(selected.first().copied(),cx); }
                }
            }
            Command::Permission { permission } => {
                if !self.can_move_workspace() || self.workspace_switching || self.subagent_edits.is_some() { return Err("Wait for current work and session changes to finish before changing permissions.".into()); }
                if !self.permissions().contains(permission) { return Err("This permission mode is unavailable for this session.".into()); }
                self.set_permission(*permission,cx);
            }
            Command::Model { model, effort } => {
                self.remote_model_allowed()?;
                let wanted=self.unified_models().into_iter().find(|m|format!("{}:{}",m.harness.key(),m.id)==*model).ok_or("Model is no longer available.")?;
                if let Some(effort)=effort {
                    let choices=self.thread.option("thought_level").ok_or("Effort cannot be changed in this session.")?;
                    if !choices.choices.iter().any(|(v,_)|v==effort) { return Err("Effort is not available for this model.".into()); }
                }
                if wanted.harness==self.harness { self.switch_model(Some(&wanted),effort.as_deref(),cx)?; }
                else { return Err("This action is handled by the workspace.".into()); }
            }
            _ => return Err("This action is handled by the workspace.".into()),
        }
        Ok(json!({"state":"completed"}))
    }
}

impl ThreadView {
    /// A phone model change must not run over a session change or a staged desktop action.
    pub(crate) fn remote_model_allowed(&self) -> Result<(), String> {
        if self.phase != Phase::Ready || self.workspace_switching || self.permission_changing { return Err("Wait for the session change to finish.".into()); }
        if self.pending_rewind.is_some() || self.pending_model.is_some() { return Err("Finish or cancel the staged desktop composer action before changing models remotely.".into()); }
        Ok(())
    }

    /// Build the protocol `session::State` and normalized active `Request`s from this live `ThreadView`.
    pub(crate) fn protocol_state_and_requests(
        &self,
        record: &crate::store::SessionRecord,
        git_available: bool,
        git_busy: bool,
    ) -> (m4code_protocol::session::State, Vec<m4code_protocol::session::Request>) {
        use m4code_protocol::path::HostPath;
        use m4code_protocol::session::{
            ModelInfo, Phase as ProtoPhase, Question as ProtoQuestion, QuestionOption, QueuedPrompt,
            Request as ProtoRequest, RequestKind, State,
        };

        let phase = if self.is_loading() {
            ProtoPhase::Starting
        } else if self.start_error().is_some() {
            ProtoPhase::Ended
        } else {
            ProtoPhase::Ready
        };
        let meta = record.agent.as_ref();
        let queue = self
            .queue
            .iter()
            .enumerate()
            .filter(|(_, q)| q.by_user)
            .map(|(i, q)| QueuedPrompt { id: format!("q-{i}"), text: q.text.clone() })
            .collect();
        let models = self
            .unified_models()
            .into_iter()
            .take(300)
            .map(|m| ModelInfo {
                id: format!("{}:{}", m.harness.key(), m.id),
                name: m.name,
                provider: m.harness.name().to_string(),
                refusal: self.handoff_refusal(m.harness).map(str::to_string),
            })
            .collect();
        let efforts = self.thread.option("thought_level").map(|o| o.choices.clone()).unwrap_or_default();
        let state = State {
            phase,
            working: self.is_working(),
            queue,
            waiting: self.is_waiting(),
            loading: self.is_loading(),
            error: self.start_error(),
            idle: self.can_move_workspace() && !self.workspace_switching,
            turn: self.turn_seq(),
            background_work: self.has_background_work(),
            queue_held: self.queue_held,
            permission: self.permission().and_then(|p| serde_json::to_value(p).ok()?.as_str().map(str::to_string)),
            permissions: self
                .permissions()
                .into_iter()
                .filter_map(|p| serde_json::to_value(p).ok()?.as_str().map(str::to_string))
                .collect(),
            permission_pending: self.permission_changing || self.read_only_unconfirmed,
            options_pending: !self.pending_options.is_empty(),
            model: self.current_model().map(|m| format!("{}:{}", m.harness.key(), m.id)),
            models,
            effort: self.thread.option("thought_level").map(|o| o.current.clone()),
            efforts,
            elapsed_ms: None,
            compact_supported: self.harness.adapter().compact_command.is_some(),
            auto_compact: meta.and_then(|m| m.auto_compact_override),
            auto_compact_effective: self.compaction.enabled,
            precompute_compact: meta.and_then(|m| m.precompute_compact),
            continue_refusal: self.harness.adapter().capabilities.continue_fresh.refusal().map(str::to_string),
            git_available,
            git_busy,
            branch: self.git.as_ref().map(|g| g.primary.clone()),
            cwd: Some(HostPath::from(record.cwd.display().to_string())),
        };
        let requests = self
            .active_question()
            .map(|q| {
                vec![ProtoRequest {
                    id: q.id.to_string(),
                    kind: if q.takes_own_answer { RequestKind::Question } else { RequestKind::Permission },
                    question: ProtoQuestion {
                        id: q.id.to_string(),
                        title: q.title.clone(),
                        options: q
                            .options
                            .iter()
                            .map(|o| QuestionOption {
                                id: o.id.clone(),
                                name: o.name.clone(),
                                description: o.description.clone(),
                                kind: (!o.kind.is_empty()).then(|| o.kind.clone()),
                            })
                            .collect(),
                        multi_select: q.multi_select,
                        takes_own_answer: q.takes_own_answer,
                    },
                }]
            })
            .unwrap_or_default();
        (state, requests)
    }
}

fn remote_entry(index: usize, entry: &Entry, limit: usize) -> Value {
    let tool_kind=match entry { Entry::Tool(tool)=>Some(tool.kind.clone()), _=>None };
    let (kind,text,title,status)=match entry {
        Entry::User(t)=>("user",preview(t,limit),None,None),
        Entry::Agent(t)=>("agent",preview(t,limit),None,None),
        Entry::Thought(t)=>("thought",preview(t,limit),None,None),
        Entry::Notice {text,error,..}=>(if *error {"error"} else {"notice"},preview(text,limit),None,None),
        Entry::WorkspaceBoundary(path)=>("workspace",path.display().to_string(),None,None),
        Entry::Tool(tool)=> {
            let mut text=String::new();
            for content in &tool.content {
                if text.len()>=limit { break; }
                let remaining=limit-text.len();
                match content {
                    crate::harness::thread::ToolContent::Text(t)=>text.push_str(&preview(t,remaining)),
                    crate::harness::thread::ToolContent::Diff {path,new,..}=> { text.push_str(&preview(&format!("{}\n{}",path.display(),new),remaining)); }
                    crate::harness::thread::ToolContent::Image {..}=>text.push_str("[Image output]\n"),
                }
            }
            ("tool",text,Some(preview(&tool.title,2048)),Some(format!("{:?}",tool.status).to_lowercase()))
        }
    };
    json!({"index":index,"kind":kind,"tool_kind":tool_kind,"text":text,"title":title,"status":status,"has_more":text.len()>=limit})
}
