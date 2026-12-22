//! What waits for one socket. A device on a slow link takes messages slower than a working session makes them, and a
//! queue of everything would show it each step long after it happened. So what waits is kept as what is still worth
//! saying: a newer copy of something waiting takes its place, and the text is written out only when the socket has room.

use std::collections::VecDeque;

use crate::protocol::Event;

/// Messages that may wait for one socket. Past this the client is told to resync rather than the queue growing: a
/// client that stops reading must cost the host nothing.
const LIMIT: usize = 1024;

#[derive(Debug)]
pub enum Outgoing {
    /// `appends`: the client takes growing text as what was added to it.
    Event { event: Box<Event>, appends: bool },
    /// An answer holding a snapshot. It keeps its place among the events, so none from before it lands on top of it.
    Snapshot(String),
    /// Events were dropped: the client has to load everything again.
    Resync,
}

impl Outgoing {
    fn event(&self) -> Option<&Event> {
        match self {
            Self::Event { event, .. } => Some(event),
            _ => None,
        }
    }
}

/// What a waiting message means for a newer event.
enum Place {
    /// The newer event says all it did.
    Same,
    /// The newer event builds on it and must stay behind it.
    Before,
    Unrelated,
}

#[derive(Default)]
pub struct Outbox {
    waiting: VecDeque<Outgoing>,
    behind: bool,
}

impl Outbox {
    pub fn is_empty(&self) -> bool {
        self.waiting.is_empty() && !self.behind
    }

    pub fn event(&mut self, mut event: Event, appends: bool) {
        // Owed a resync, which covers what comes until it goes out.
        if self.behind {
            return;
        }
        if let Event::Truncate { thread_id, len } = &event {
            self.waiting.retain(|waiting| {
                !matches!(waiting.event(), Some(Event::Entry { thread_id: thread, index, .. }) if thread == thread_id && index >= len)
            });
        }
        for waiting in self.waiting.iter_mut().rev() {
            let Outgoing::Event { event: held, appends: takes_appends } = waiting else { break };
            match place(held, &event) {
                Place::Unrelated => {}
                Place::Before => break,
                Place::Same => {
                    // Only a new message says how it came; an update of it leaves that out.
                    if let (Event::Entry { origin: had, .. }, Event::Entry { origin, .. }) = (&mut **held, &mut event)
                        && origin.is_none()
                    {
                        *origin = had.take();
                    }
                    **held = event;
                    *takes_appends = appends;
                    return;
                }
            }
        }
        if self.waiting.len() >= LIMIT {
            self.behind = true;
            return;
        }
        self.waiting.push_back(Outgoing::Event { event: Box::new(event), appends });
    }

    /// Past the limit an answer is dropped like the events: a client that asks and never reads must not fill memory.
    pub fn snapshot(&mut self, reply: String) {
        if self.waiting.len() >= LIMIT {
            self.behind = true;
            return;
        }
        self.waiting.push_back(Outgoing::Snapshot(reply));
    }

    /// The client left this conversation. What still waits would otherwise land on the one it loads when it comes back.
    pub fn forget(&mut self, thread: &str) {
        self.waiting.retain(|waiting| {
            !matches!(
                waiting.event(),
                Some(Event::Entry { thread_id, .. } | Event::Truncate { thread_id, .. } | Event::State { thread_id, .. })
                    if thread_id == thread
            )
        });
    }

    /// Events were lost before they got here.
    pub fn missed(&mut self) {
        self.behind = true;
    }

    pub fn next(&mut self) -> Option<Outgoing> {
        self.waiting.pop_front().or_else(|| std::mem::take(&mut self.behind).then_some(Outgoing::Resync))
    }
}

fn place(held: &Event, new: &Event) -> Place {
    let same = |same: bool| if same { Place::Same } else { Place::Before };
    match (held, new) {
        (Event::Entry { thread_id: a, index: i, .. }, Event::Entry { thread_id: b, index: j, .. }) if a == b && i == j => Place::Same,
        (Event::Truncate { thread_id: a, .. }, Event::Entry { thread_id: b, .. }) if a == b => Place::Before,
        // A turn that started, ended or asks something is news of its own, and stays behind the words before it. So is a
        // message leaving the queue: ahead of its own entry, it would be nowhere for a moment.
        (Event::State { thread_id: a, state: held }, Event::State { thread_id: b, state }) if a == b => {
            same(held.turn_started_at == state.turn_started_at && held.pending == state.pending && held.queued == state.queued)
        }
        (Event::Thread { thread: held, .. }, Event::Thread { thread, .. }) if held.id == thread.id => {
            same(held.status == thread.status && held.status_reason == thread.status_reason)
        }
        (Event::ThreadRemoved { id, .. }, Event::Thread { thread, .. }) if *id == thread.id => Place::Before,
        _ => Place::Unrelated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Entry, EntryOrigin, ThreadState, ThreadStatus, ThreadSummary};

    fn entry(thread: &str, index: u32, text: &str) -> Event {
        Event::Entry { thread_id: thread.into(), index, entry: Entry::Agent(text.into()), origin: None }
    }

    fn cut(len: u32) -> Event {
        Event::Truncate { thread_id: "t".into(), len }
    }

    fn state(started: Option<i64>) -> Event {
        Event::State { thread_id: "t".into(), state: ThreadState { turn_started_at: started, ..Default::default() } }
    }

    fn row(seq: u64, status: ThreadStatus) -> Event {
        Event::Thread { seq, thread: ThreadSummary { id: "t".into(), status, ..Default::default() } }
    }

    fn removed() -> Event {
        Event::ThreadRemoved { seq: 0, id: "t".into() }
    }

    /// What goes out, one short word each.
    fn sent(outbox: &mut Outbox) -> Vec<String> {
        std::iter::from_fn(|| outbox.next())
            .map(|next| match &next {
                Outgoing::Snapshot(text) => text.clone(),
                Outgoing::Resync => "resync".into(),
                Outgoing::Event { event, .. } => match &**event {
                    Event::Entry { thread_id, index, entry: Entry::Agent(text), .. } => format!("{thread_id}{index}={text}"),
                    Event::Truncate { len, .. } => format!("cut {len}"),
                    Event::State { state, .. } => format!("turn {:?}", state.turn_started_at),
                    Event::Thread { seq, thread } => format!("row {seq} {:?}", thread.status),
                    Event::ThreadRemoved { .. } => "removed".into(),
                    Event::Terminal { data, .. } => data.clone(),
                    other => panic!("{other:?}"),
                },
            })
            .collect()
    }

    fn outbox(events: Vec<Event>) -> Outbox {
        let mut outbox = Outbox::default();
        for event in events {
            outbox.event(event, true);
        }
        outbox
    }

    #[test]
    fn a_newer_copy_takes_the_place_of_the_one_waiting() {
        let mut out = outbox(vec![entry("t", 0, "a"), entry("t", 1, "b"), entry("u", 0, "x"), entry("t", 0, "a2"), entry("t", 1, "b2")]);
        assert_eq!(sent(&mut out), ["t0=a2", "t1=b2", "u0=x"]);
        assert!(out.is_empty());
    }

    #[test]
    fn terminal_output_all_goes_out() {
        let piece = |data: &str| Event::Terminal { id: "1".into(), data: data.into() };
        assert_eq!(sent(&mut outbox(vec![piece("a"), piece("b"), piece("b")])), ["a", "b", "b"]);
    }

    #[test]
    fn an_entry_keeps_how_it_came() {
        let steered = Event::Entry { thread_id: "t".into(), index: 0, entry: Entry::Agent("a".into()), origin: Some(EntryOrigin::Steer) };
        let mut out = outbox(vec![steered, entry("t", 0, "a2")]);
        assert!(matches!(out.next().unwrap().event(), Some(Event::Entry { origin: Some(EntryOrigin::Steer), .. })));
    }

    #[test]
    fn a_cut_drops_the_rows_it_takes_and_stays_ahead_of_the_new_ones() {
        let mut out = outbox(vec![entry("t", 0, "a"), entry("t", 1, "old"), entry("t", 2, "old"), cut(1), entry("t", 0, "a2"), entry("t", 1, "new")]);
        assert_eq!(sent(&mut out), ["t0=a", "cut 1", "t0=a2", "t1=new"]);
    }

    #[test]
    fn a_turn_ends_after_its_last_words() {
        let mut out = outbox(vec![
            state(Some(1)), row(1, ThreadStatus::Working), state(Some(1)), row(2, ThreadStatus::Working),
            entry("t", 0, "last words"), state(None), row(3, ThreadStatus::Idle),
        ]);
        assert_eq!(sent(&mut out), ["turn Some(1)", "row 2 Working", "t0=last words", "turn None", "row 3 Idle"]);
    }

    #[test]
    fn a_question_comes_after_the_words_before_it() {
        let asked = crate::protocol::PendingRequest::Permission { id: "p".into(), title: "Run".into(), tool: None, options: vec![] };
        let asks = Event::State { thread_id: "t".into(), state: ThreadState { turn_started_at: Some(1), pending: vec![asked], ..Default::default() } };
        assert_eq!(sent(&mut outbox(vec![state(Some(1)), entry("t", 0, "may I?"), asks])), ["turn Some(1)", "t0=may I?", "turn Some(1)"]);
    }

    #[test]
    fn a_message_is_in_the_conversation_before_it_leaves_the_queue() {
        let queued = crate::protocol::QueuedMessage { id: "q".into(), text: "go".into(), attachments: vec![], created_at: 1, origin: None };
        let waits = Event::State { thread_id: "t".into(), state: ThreadState { turn_started_at: Some(1), queued: vec![queued], ..Default::default() } };
        assert_eq!(sent(&mut outbox(vec![waits, entry("t", 0, "go"), state(Some(1))])), ["turn Some(1)", "t0=go", "turn Some(1)"]);
    }

    #[test]
    fn a_session_removed_and_added_again_stays() {
        let mut out = outbox(vec![row(1, ThreadStatus::Idle), removed(), row(2, ThreadStatus::Idle)]);
        assert_eq!(sent(&mut out), ["row 1 Idle", "removed", "row 2 Idle"]);
    }

    #[test]
    fn a_snapshot_keeps_its_place() {
        let mut out = outbox(vec![entry("t", 0, "a")]);
        out.snapshot("snapshot".into());
        out.event(entry("t", 0, "a2"), true);
        assert_eq!(sent(&mut out), ["t0=a", "snapshot", "t0=a2"]);
    }

    #[test]
    fn leaving_a_conversation_drops_what_waits_for_it_but_not_its_row() {
        let mut out = outbox(vec![entry("t", 0, "a"), cut(0), state(None), row(1, ThreadStatus::Idle), entry("u", 0, "x")]);
        out.forget("t");
        assert_eq!(sent(&mut out), ["row 1 Idle", "u0=x"]);
    }

    #[test]
    fn past_the_limit_the_rest_is_a_resync() {
        let mut out = outbox((0..LIMIT as u32 + 5).map(|index| entry("t", index, "")).collect());
        let all = sent(&mut out);
        assert_eq!(all.len(), LIMIT + 1);
        assert_eq!(all.last().unwrap(), "resync");
        out.event(entry("t", 0, "after"), true);
        assert_eq!(sent(&mut out), ["t0=after"]);
        for _ in 0..LIMIT + 5 {
            out.snapshot("s".into());
        }
        assert_eq!(sent(&mut out).len(), LIMIT + 1);
    }
}
