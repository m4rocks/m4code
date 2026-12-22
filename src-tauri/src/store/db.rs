//! The host's one database (`<data>/state.sqlite`, issue §6). Migrations are append-only and numbered; a database
//! that has applied a migration this build does not know, or whose ledger disagrees, refuses to open.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use crate::protocol::github::{AttachedGithub, GithubState};
use crate::protocol::{Checkpoint, ClientKind, ContextUse, Device, Entry, EntryOrigin, Permission, Project, QueuedMessage, ThreadStatus, ThreadSummary};

/// Each entry runs once, in order, inside the transaction that records it. Never edit or reorder one.
const MIGRATIONS: &[(&str, &str)] = &[
    ("0001_initial", r#"
        CREATE TABLE events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            stream TEXT NOT NULL,
            stream_version INTEGER NOT NULL,
            kind TEXT NOT NULL,
            payload TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX events_stream ON events(stream, stream_version);
        CREATE TABLE command_receipts (
            command_id TEXT PRIMARY KEY,
            thread_id TEXT,
            result_sequence INTEGER NOT NULL,
            result TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE effects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id TEXT,
            kind TEXT NOT NULL,
            payload TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'queued',
            attempts INTEGER NOT NULL DEFAULT 0,
            not_before INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            remote TEXT,
            trusted_at INTEGER,
            added_at INTEGER NOT NULL,
            position INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            project_id TEXT,
            cwd TEXT NOT NULL,
            workspace_id TEXT,
            title TEXT NOT NULL,
            custom_title INTEGER NOT NULL DEFAULT 0,
            harness TEXT NOT NULL,
            model TEXT,
            effort TEXT,
            permission TEXT,
            session_id TEXT,
            status TEXT NOT NULL DEFAULT 'closed',
            status_reason TEXT,
            created_at INTEGER NOT NULL,
            last_activity INTEGER NOT NULL,
            last_visited_at INTEGER,
            settled_override INTEGER,
            settled_at INTEGER,
            unsettled_at INTEGER,
            snoozed_until INTEGER,
            snoozed_at INTEGER,
            pinned_at INTEGER,
            archived_at INTEGER,
            auto_settle_disabled_at INTEGER,
            limit_recovery TEXT,
            limit_policy TEXT,
            parent_id TEXT,
            side INTEGER NOT NULL DEFAULT 0,
            worktree TEXT,
            tokens INTEGER NOT NULL DEFAULT 0,
            cost_usd REAL,
            context_used INTEGER,
            context_size INTEGER,
            meta TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE thread_items (
            thread_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            item TEXT NOT NULL,
            PRIMARY KEY (thread_id, position)
        ) WITHOUT ROWID;
        CREATE TABLE runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            harness TEXT NOT NULL,
            model TEXT,
            mode TEXT,
            effort TEXT,
            status TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            ended_at INTEGER,
            usage_json TEXT,
            error_class TEXT,
            error_message TEXT
        );
        CREATE TABLE checkpoints (
            thread_id TEXT NOT NULL,
            workspace_id TEXT,
            scope TEXT NOT NULL DEFAULT 'turn',
            repo TEXT NOT NULL,
            path TEXT NOT NULL DEFAULT '',
            ordinal INTEGER NOT NULL,
            ref TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'ready',
            entry_index INTEGER NOT NULL,
            prompt TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            PRIMARY KEY (thread_id, repo, ordinal)
        );
        CREATE TABLE scheduled (
            id TEXT PRIMARY KEY,
            thread_id TEXT,
            cwd TEXT NOT NULL,
            prompt TEXT NOT NULL,
            every_mins INTEGER,
            next_at INTEGER NOT NULL,
            fire_key TEXT,
            last_fired_at INTEGER,
            state TEXT NOT NULL DEFAULT 'active'
        );
        CREATE TABLE usage_windows (
            harness TEXT NOT NULL,
            window_id TEXT NOT NULL,
            label TEXT NOT NULL,
            used_pct REAL,
            resets_at INTEGER,
            window_duration_mins INTEGER,
            checked_at INTEGER NOT NULL,
            PRIMARY KEY (harness, window_id)
        );
        CREATE TABLE usage_samples (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id TEXT,
            harness TEXT NOT NULL,
            model TEXT,
            input_tokens INTEGER NOT NULL,
            output_tokens INTEGER NOT NULL,
            cached_tokens INTEGER NOT NULL,
            cost_usd REAL,
            at INTEGER NOT NULL
        );
        CREATE TABLE devices (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            scopes TEXT NOT NULL,
            paired_at INTEGER NOT NULL,
            last_seen_at INTEGER
        );
        CREATE TABLE peers (
            host_id TEXT PRIMARY KEY,
            addresses TEXT NOT NULL,
            descriptor TEXT,
            capabilities TEXT,
            client_build TEXT,
            token TEXT
        );
        CREATE TABLE settings_kv (
            scope TEXT NOT NULL,
            path TEXT NOT NULL,
            value TEXT NOT NULL,
            PRIMARY KEY (scope, path)
        );
        CREATE TABLE attachments (
            id TEXT PRIMARY KEY,
            sha256 TEXT NOT NULL,
            name TEXT NOT NULL,
            mime TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            state TEXT NOT NULL DEFAULT 'pending',
            thread_id TEXT,
            expires_at INTEGER
        );
        CREATE TABLE queued_messages (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            text TEXT NOT NULL,
            attachments TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL,
            state TEXT NOT NULL DEFAULT 'queued'
        );
    "#),
    // Migrations are append-only, so the table the schedules feature created stays in `0001` and goes here.
    ("0002_drop_scheduled", "DROP TABLE IF EXISTS scheduled;"),
    ("0003_thread_position", "ALTER TABLE threads ADD COLUMN position INTEGER;"),
    ("0004_entry_timestamps", "ALTER TABLE thread_items ADD COLUMN created_at INTEGER;"),
    ("0005_entry_origins", "ALTER TABLE thread_items ADD COLUMN origin TEXT; ALTER TABLE queued_messages ADD COLUMN origin TEXT;"),
    ("0006_run_entry_index", "ALTER TABLE runs ADD COLUMN entry_index INTEGER;"),
    (
        "0007_thread_github",
        r#"
        CREATE TABLE thread_github (
            thread_id TEXT NOT NULL,
            repo TEXT NOT NULL DEFAULT '',
            pull INTEGER NOT NULL,
            number INTEGER NOT NULL,
            title TEXT,
            state TEXT,
            position INTEGER NOT NULL,
            PRIMARY KEY (thread_id, repo, pull, number)
        ) WITHOUT ROWID;
        CREATE INDEX thread_github_order ON thread_github(thread_id, position);
        "#,
    ),
    ("0008_thread_native", "ALTER TABLE threads ADD COLUMN native INTEGER NOT NULL DEFAULT 0;"),
    // Where each paired browser hears notices while it is closed (`host::push`). The VAPID key is the browser's own,
    // shared with every host it pairs with, so it lives beside the subscription it signs for.
    (
        "0009_push_subscriptions",
        r#"
        CREATE TABLE push_subscriptions (
            endpoint TEXT PRIMARY KEY,
            device_id TEXT NOT NULL,
            p256dh BLOB NOT NULL,
            auth BLOB NOT NULL,
            vapid_private BLOB NOT NULL,
            vapid_public BLOB NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX push_subscriptions_device ON push_subscriptions(device_id);
        "#,
    ),
    // What a paired client says it is in `host.hello`: its kind, and the id it keeps across every host it pairs with,
    // so a map of the whole network draws it once.
    ("0010_device_client", "ALTER TABLE devices ADD COLUMN client_kind TEXT; ALTER TABLE devices ADD COLUMN client_id TEXT;"),
    (
        "0011_merge_settled_into_archived",
        "UPDATE threads SET archived_at = COALESCE(archived_at, settled_at), settled_at = NULL WHERE settled_at IS NOT NULL;",
    ),
    (
        "0012_thread_links",
        r#"
        CREATE TABLE thread_links (
            thread_a TEXT NOT NULL,
            thread_b TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (thread_a, thread_b)
        ) WITHOUT ROWID;
        CREATE INDEX thread_links_b ON thread_links(thread_b);
        "#,
    ),
    // Do not start a cleanup turn retroactively for sessions already settled before this upgrade.
    ("0013_session_automation", r#"
        ALTER TABLE threads ADD COLUMN limit_reset_at INTEGER;
        ALTER TABLE threads ADD COLUMN github_cleanup TEXT;
        UPDATE threads SET github_cleanup = 'done'
        WHERE EXISTS (SELECT 1 FROM thread_github WHERE thread_id = threads.id)
          AND NOT EXISTS (SELECT 1 FROM thread_github WHERE thread_id = threads.id AND COALESCE(state, '') NOT IN ('closed', 'merged'));
        CREATE TRIGGER github_added AFTER INSERT ON thread_github BEGIN
            UPDATE threads SET github_cleanup = NULL WHERE id = NEW.thread_id;
        END;
        CREATE TRIGGER github_removed AFTER DELETE ON thread_github BEGIN
            UPDATE threads SET github_cleanup = NULL WHERE id = OLD.thread_id;
        END;
        CREATE TRIGGER github_reopened AFTER UPDATE OF state ON thread_github WHEN NEW.state = 'open' BEGIN
            UPDATE threads SET github_cleanup = NULL WHERE id = NEW.thread_id;
        END;
        CREATE TRIGGER github_archived AFTER UPDATE OF archived_at ON threads WHEN NEW.archived_at IS NOT NULL BEGIN
            UPDATE threads SET github_cleanup = 'done' WHERE id = NEW.id;
        END;
    "#),
    // An item that was already closed when attached must not trigger cleanup or automatic archiving on its own.
    ("0014_github_seen_open", r#"
        ALTER TABLE thread_github ADD COLUMN seen_open INTEGER NOT NULL DEFAULT 0;
        UPDATE thread_github SET seen_open = 1 WHERE state = 'open';
    "#),
    ("0015_intelligence", r#"
        CREATE TABLE observations (id TEXT PRIMARY KEY, at INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX observations_time ON observations(at DESC);
    "#),
    ("0016_session_replicas", r#"
        CREATE TABLE session_versions (
            id TEXT PRIMARY KEY, version INTEGER DEFAULT 1, guard INTEGER DEFAULT 1,
            content INTEGER DEFAULT 1, floor INTEGER DEFAULT 1, deleted INTEGER DEFAULT 0, checkpoint TEXT, decision TEXT
        );
        INSERT INTO session_versions(id) SELECT id FROM threads WHERE parent_id IS NULL;
        CREATE TRIGGER session_created AFTER INSERT ON threads WHEN NEW.parent_id IS NULL BEGIN
            INSERT INTO session_versions(id) VALUES(NEW.id);
        END;
        CREATE TRIGGER session_updated AFTER UPDATE OF title,status,status_reason,archived_at,snoozed_until,pinned_at,last_activity,model,effort,harness,cwd,project_id,worktree,permission ON threads BEGIN
            UPDATE session_versions SET version=version+1 WHERE id=NEW.id;
        END;
        CREATE TRIGGER session_guard AFTER UPDATE OF archived_at,snoozed_until,last_activity,status ON threads
        WHEN OLD.archived_at IS NOT NEW.archived_at OR OLD.snoozed_until IS NOT NEW.snoozed_until
            OR OLD.last_activity != NEW.last_activity OR (NEW.status IN ('working','starting') AND NEW.status != OLD.status) BEGIN
            UPDATE session_versions SET guard=guard+1, decision=NULL WHERE id=NEW.id;
        END;
        CREATE TRIGGER session_removed AFTER DELETE ON threads BEGIN
            DELETE FROM continuations WHERE thread=OLD.id;
            UPDATE session_versions SET version=version+1, guard=guard+1, deleted=1, checkpoint=NULL, decision=NULL WHERE id=OLD.id;
        END;
        CREATE TRIGGER item_added AFTER INSERT ON thread_items BEGIN
            UPDATE session_versions SET version=version+1, content=content+1, guard=guard+1, decision=NULL WHERE id=NEW.thread_id;
        END;
        CREATE TRIGGER item_changed AFTER UPDATE ON thread_items WHEN OLD.item IS NOT NEW.item BEGIN
            UPDATE session_versions SET version=version+1, content=content+1, guard=guard+1, decision=NULL WHERE id=NEW.thread_id;
        END;
        CREATE TRIGGER item_removed AFTER DELETE ON thread_items BEGIN
            UPDATE session_versions SET version=version+1, content=content+1, floor=content+1,
                checkpoint=NULL, guard=guard+1, decision=NULL WHERE id=OLD.thread_id;
        END;
        CREATE TABLE session_replicas (
            owner TEXT, id TEXT, version INTEGER, data TEXT NOT NULL, PRIMARY KEY(owner,id)
        );
        CREATE TABLE archive_changes (owner TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(owner,id));
        CREATE TABLE session_blocks (hash TEXT PRIMARY KEY, data TEXT NOT NULL, touched INTEGER);
        CREATE VIEW published_blocks AS
            SELECT value AS hash FROM session_versions,json_each(checkpoint,'$.blocks')
            UNION ALL SELECT value FROM session_replicas,json_each(data,'$.checkpoint.blocks');
        CREATE TRIGGER drop_local_blocks AFTER UPDATE OF checkpoint ON session_versions
        WHEN OLD.checkpoint IS NOT NULL AND NEW.checkpoint IS NOT OLD.checkpoint BEGIN
            DELETE FROM session_blocks WHERE hash IN (SELECT value FROM json_each(OLD.checkpoint,'$.blocks'))
                AND hash NOT IN (SELECT hash FROM published_blocks);
        END;
        CREATE TRIGGER drop_replaced_blocks AFTER UPDATE OF data ON session_replicas
        WHEN json_extract(OLD.data,'$.checkpoint.blocks') IS NOT json_extract(NEW.data,'$.checkpoint.blocks') BEGIN
            DELETE FROM session_blocks WHERE hash IN (SELECT value FROM json_each(OLD.data,'$.checkpoint.blocks'))
                AND hash NOT IN (SELECT hash FROM published_blocks);
        END;
        CREATE TABLE continuations (owner TEXT, source TEXT, revision INTEGER, project TEXT, thread TEXT,
            PRIMARY KEY(owner,source,revision,project));
        CREATE TRIGGER forget_replicas AFTER DELETE ON peers BEGIN
            DELETE FROM session_replicas WHERE owner=OLD.host_id;
            DELETE FROM archive_changes WHERE owner=OLD.host_id;
            DELETE FROM session_blocks WHERE touched=0 AND hash NOT IN (SELECT hash FROM published_blocks);
        END;
    "#),
    ("0017_pending_handoffs", r#"
        CREATE TABLE pending_handoffs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, message TEXT NOT NULL, target TEXT NOT NULL);
    "#),
    ("0018_entry_attachments", r#"
        CREATE TABLE entry_attachments (
            thread_id TEXT NOT NULL, position INTEGER NOT NULL, ordinal INTEGER NOT NULL, attachment_id TEXT NOT NULL,
            PRIMARY KEY (thread_id, position, ordinal)
        );
    "#),
    ("0019_close_sessions", r#"
        DROP TRIGGER github_archived;
        DROP TRIGGER session_updated;
        DROP TRIGGER session_guard;
        DROP TRIGGER forget_replicas;

        ALTER TABLE threads RENAME COLUMN archived_at TO closed_at;
        ALTER TABLE threads ADD COLUMN status_new TEXT NOT NULL DEFAULT 'stopped';
        UPDATE threads SET status_new = CASE status WHEN 'closed' THEN 'stopped' ELSE status END;
        ALTER TABLE threads DROP COLUMN status;
        ALTER TABLE threads RENAME COLUMN status_new TO status;
        ALTER TABLE archive_changes RENAME TO close_changes;

        UPDATE settings_kv
        SET value = json_remove(
            json_set(value, '$.auto_close_github', value -> '$.auto_archive_github'),
            '$.auto_archive_github'
        )
        WHERE scope = 'environment' AND path = 'settings'
          AND json_type(value, '$.auto_archive_github') IS NOT NULL;
        UPDATE OR IGNORE settings_kv SET path = 'auto_close_github' WHERE path = 'auto_archive_github';
        DELETE FROM settings_kv WHERE path = 'auto_archive_github';

        UPDATE close_changes
        SET data = json_remove(
            json_set(data, '$.closedAt', data -> '$.archivedAt'),
            '$.archivedAt'
        )
        WHERE json_type(data, '$.archivedAt') IS NOT NULL;
        UPDATE session_versions
        SET decision = json_remove(
            json_set(decision, '$.closedAt', decision -> '$.archivedAt'),
            '$.archivedAt'
        )
        WHERE json_type(decision, '$.archivedAt') IS NOT NULL;
        UPDATE session_replicas
        SET data = json_remove(
            json_set(data, '$.summary.closedAt', data -> '$.summary.archivedAt'),
            '$.summary.archivedAt'
        )
        WHERE json_type(data, '$.summary.archivedAt') IS NOT NULL;
        UPDATE session_replicas
        SET data = json_remove(
            json_set(data, '$.decision.closedAt', data -> '$.decision.archivedAt'),
            '$.decision.archivedAt'
        )
        WHERE json_type(data, '$.decision.archivedAt') IS NOT NULL;
        UPDATE session_replicas
        SET data = json_set(data, '$.summary.status', 'stopped')
        WHERE json_extract(data, '$.summary.status') = 'closed';

        CREATE TRIGGER github_closed AFTER UPDATE OF closed_at ON threads WHEN NEW.closed_at IS NOT NULL BEGIN
            UPDATE threads SET github_cleanup = 'done' WHERE id = NEW.id;
        END;
        CREATE TRIGGER session_updated AFTER UPDATE OF title,status,status_reason,closed_at,snoozed_until,pinned_at,last_activity,model,effort,harness,cwd,project_id,worktree,permission ON threads BEGIN
            UPDATE session_versions SET version=version+1 WHERE id=NEW.id;
        END;
        CREATE TRIGGER session_guard AFTER UPDATE OF closed_at,snoozed_until,last_activity,status ON threads
        WHEN OLD.closed_at IS NOT NEW.closed_at OR OLD.snoozed_until IS NOT NEW.snoozed_until
            OR OLD.last_activity != NEW.last_activity OR (NEW.status IN ('working','starting') AND NEW.status != OLD.status) BEGIN
            UPDATE session_versions SET guard=guard+1, decision=NULL WHERE id=NEW.id;
        END;
        CREATE TRIGGER forget_replicas AFTER DELETE ON peers BEGIN
            DELETE FROM session_replicas WHERE owner=OLD.host_id;
            DELETE FROM close_changes WHERE owner=OLD.host_id;
            DELETE FROM session_blocks WHERE touched=0 AND hash NOT IN (SELECT hash FROM published_blocks);
        END;
    "#),
];

pub struct Db(Mutex<Connection>);

/// Bumped by every revoke. An open socket trusts the token it checked until this moves (`devices_epoch`).
static DEVICES_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// How many revokes this process has seen: a token checked at one epoch is still good until it changes.
pub fn devices_epoch() -> u64 {
    DEVICES_EPOCH.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// A browser's push subscription, with the keys to encrypt for it and to sign for its push service.
#[derive(Clone, Debug)]
pub struct PushSubscription {
    pub endpoint: String,
    pub device_id: String,
    pub p256dh: Vec<u8>,
    pub auth: Vec<u8>,
    pub vapid_private: Vec<u8>,
    pub vapid_public: Vec<u8>,
}

/// Token counts for one turn's usage sample.
#[derive(Clone, Copy, Debug, Default)]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cached: u64,
}

/// A triage stamp, each its own column so two of them never fight over one row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stamp {
    Pinned,
    Closed,
    Snoozed,
    Visited,
    /// Where the user dragged a session in the list (`ThreadSummary::position`).
    Position,
}

impl Stamp {
    fn column(self) -> &'static str {
        match self {
            Self::Pinned => "pinned_at",
            Self::Closed => "closed_at",
            Self::Snoozed => "snoozed_until",
            Self::Visited => "last_visited_at",
            Self::Position => "position",
        }
    }
}

/// A linked peer host stored in the `peers` table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredPeer {
    pub host_id: String,
    pub host_name: String,
    pub address: String,
    pub token: String,
    pub return_device_id: Option<String>,
    pub last_reached_at: Option<i64>,
    pub last_error: Option<String>,
}

/// A usage window as last read from a harness, with its harness key as stored.
#[derive(Clone, Debug)]
pub struct StoredWindow {
    pub harness: String,
    pub id: String,
    pub label: String,
    pub used_pct: Option<f32>,
    pub resets_at: Option<i64>,
    pub duration_mins: Option<u32>,
    pub checked_at: i64,
}

impl Db {
    pub const FILE_NAME: &str = "state.sqlite";

    pub fn path(data_dir: &Path) -> std::path::PathBuf {
        data_dir.join(Self::FILE_NAME)
    }

    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
        }
        let connection = Connection::open(path).map_err(|e| format!("Could not open {}: {e}", path.display()))?;
        Self::init(connection)
    }

    pub fn in_memory() -> Self {
        Self::init(Connection::open_in_memory().expect("sqlite in memory")).expect("migrations")
    }

    fn init(mut connection: Connection) -> Result<Self, String> {
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;")
            .map_err(|e| e.to_string())?;
        migrate(&mut connection)?;
        Ok(Self(Mutex::new(connection)))
    }

    pub fn lock(&self) -> MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // ---- events and receipts ------------------------------------------------------------------------------------

    /// Append one event and return its sequence. Runs inside the caller's transaction when given one.
    pub fn append_event(tx: &Connection, stream: &str, kind: &str, payload: &Value) -> rusqlite::Result<i64> {
        let version: i64 = tx.query_row("SELECT COALESCE(MAX(stream_version), 0) + 1 FROM events WHERE stream = ?1", [stream], |r| r.get(0))?;
        tx.execute(
            "INSERT INTO events (stream, stream_version, kind, payload, at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![stream, version, kind, payload.to_string(), now_ms()],
        )?;
        Ok(tx.last_insert_rowid())
    }

    /// The result a command id already produced, or `None` while its call is still running (or never ran).
    pub fn receipt(&self, command_id: &str) -> Option<(i64, Value)> {
        self.lock().query_row("SELECT result_sequence, result FROM command_receipts WHERE command_id = ?1 AND result_sequence > 0", [command_id], |r| {
            Ok((r.get::<_, i64>(0)?, serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or(Value::Null)))
        }).optional().ok().flatten()
    }

    /// Take a command id for this call; false when another call already runs it or holds its result.
    pub fn claim_command(&self, command_id: &str, thread_id: Option<&str>) -> bool {
        let connection = self.lock();
        connection.execute(
            "INSERT OR IGNORE INTO command_receipts (command_id, thread_id, result_sequence, result, created_at) VALUES (?1, ?2, 0, 'null', ?3)",
            params![command_id, thread_id, now_ms()],
        ).map(|added| added > 0).unwrap_or(false)
    }

    /// Whether a claim on this id is still open, its call neither finished nor released.
    pub fn command_pending(&self, command_id: &str) -> bool {
        self.lock().query_row("SELECT result_sequence FROM command_receipts WHERE command_id = ?1", [command_id], |r| r.get::<_, i64>(0))
            .optional().ok().flatten().is_some_and(|sequence| sequence == 0)
    }

    /// Drop a claim whose call did not finish, so a retry may run it.
    pub fn release_command(&self, command_id: &str) {
        let _ = self.lock().execute("DELETE FROM command_receipts WHERE command_id = ?1 AND result_sequence = 0", [command_id]);
    }

    /// Drop every open claim, as the host starts: the calls that held them died with the last one.
    pub fn release_all_commands(&self) {
        let _ = self.lock().execute("DELETE FROM command_receipts WHERE result_sequence = 0", []);
    }

    /// Record a command's event and its receipt in one transaction, so a retry of `command_id` returns this result.
    pub fn commit_command(&self, command_id: &str, thread_id: Option<&str>, kind: &str, payload: &Value, result: &Value) -> Result<i64, String> {
        let mut connection = self.lock();
        let tx = connection.transaction().map_err(|e| e.to_string())?;
        let stream = thread_id.map_or_else(|| "workspace".to_string(), |id| format!("thread:{id}"));
        let sequence = Self::append_event(&tx, &stream, kind, payload).map_err(|e| e.to_string())?;
        // The call claimed the id with a pending row first; this fills it in.
        tx.execute(
            "INSERT INTO command_receipts (command_id, thread_id, result_sequence, result, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(command_id) DO UPDATE SET thread_id = COALESCE(excluded.thread_id, command_receipts.thread_id),
             result_sequence = excluded.result_sequence, result = excluded.result, created_at = excluded.created_at",
            params![command_id, thread_id, sequence, result.to_string(), now_ms()],
        ).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(sequence)
    }

    /// Drop the results of commands about no thread once nobody can still be retrying them. A thread's own receipts
    /// stay until it goes.
    pub fn prune_receipts(&self, before: i64) {
        let _ = self.lock().execute(
            "DELETE FROM command_receipts WHERE thread_id IS NULL AND result_sequence > 0 AND created_at < ?1",
            [before],
        );
    }

    // ---- projects -----------------------------------------------------------------------------------------------

    pub fn projects(&self) -> Vec<Project> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT id, name, path, remote, trusted_at, added_at FROM projects ORDER BY position, added_at").unwrap();
        statement.query_map([], |r| Ok(Project {
            id: r.get(0)?,
            name: r.get(1)?,
            path: r.get(2)?,
            branch: None,
            remote: r.get(3)?,
            trusted: r.get::<_, Option<i64>>(4)?.is_some(),
            added_at: r.get(5)?,
        })).unwrap().filter_map(Result::ok).collect()
    }

    pub fn add_project(&self, path: &str, name: &str, trusted: bool) -> Result<String, String> {
        let connection = self.lock();
        if let Some(id) = connection.query_row("SELECT id FROM projects WHERE path = ?1", [path], |r| r.get::<_, String>(0)).optional().map_err(|e| e.to_string())? {
            return Ok(id);
        }
        let id = uuid::Uuid::now_v7().to_string();
        let position: i64 = connection.query_row("SELECT COALESCE(MAX(position), 0) + 1 FROM projects", [], |r| r.get(0)).unwrap_or(0);
        connection.execute(
            "INSERT INTO projects (id, name, path, trusted_at, added_at, position) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, name, path, trusted.then(now_ms), now_ms(), position],
        ).map_err(|e| e.to_string())?;
        Ok(id)
    }

    pub fn remove_project(&self, id: &str) {
        let _ = self.lock().execute("DELETE FROM projects WHERE id = ?1", [id]);
    }

    pub fn set_project(&self, id: &str, name: Option<&str>, trusted: Option<bool>) {
        let connection = self.lock();
        if let Some(name) = name {
            let _ = connection.execute("UPDATE projects SET name = ?2 WHERE id = ?1", params![id, name]);
        }
        if let Some(trusted) = trusted {
            let _ = connection.execute("UPDATE projects SET trusted_at = ?2 WHERE id = ?1", params![id, trusted.then(now_ms)]);
        }
    }

    // ---- threads ------------------------------------------------------------------------------------------------

    pub(crate) const THREAD_COLUMNS: &'static str = "id, project_id, cwd, title, harness, model, effort, permission, status, status_reason, created_at, \
        last_activity, last_visited_at, snoozed_until, pinned_at, closed_at, parent_id, side, worktree, tokens, cost_usd, \
        context_used, context_size, position, native";

    pub(crate) fn thread_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadSummary> {
        let text = |value: Option<String>| value.map(Value::String);
        Ok(ThreadSummary {
            id: r.get(0)?,
            project_id: r.get(1)?,
            cwd: r.get(2)?,
            title: r.get(3)?,
            harness: text(r.get(4)?).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default(),
            model: r.get(5)?,
            effort: r.get(6)?,
            permission: text(r.get(7)?).and_then(|v| serde_json::from_value(v).ok()),
            status: text(r.get(8)?).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default(),
            status_reason: r.get(9)?,
            created_at: r.get(10)?,
            last_activity: r.get(11)?,
            last_visited_at: r.get(12)?,
            snoozed_until: r.get(13)?,
            pinned_at: r.get(14)?,
            closed_at: r.get(15)?,
            parent_id: r.get(16)?,
            side: r.get::<_, i64>(17)? != 0,
            worktree: r.get(18)?,
            tokens: r.get::<_, i64>(19)? as u64,
            cost_usd: r.get(20)?,
            context: match (r.get::<_, Option<i64>>(21)?, r.get::<_, Option<i64>>(22)?) {
                (Some(used), Some(size)) => Some(ContextUse { used: used as u64, size: size as u64 }),
                _ => None,
            },
            position: r.get(23)?,
            current_step: None,
            limit_resets_at: None,
            resumes: false,
            native: r.get::<_, i64>(24)? != 0,
        })
    }

    pub fn threads(&self) -> Vec<ThreadSummary> {
        let connection = self.lock();
        let sql = format!("SELECT {} FROM threads ORDER BY last_activity DESC", Self::THREAD_COLUMNS);
        let mut statement = connection.prepare(&sql).unwrap();
        statement.query_map([], Self::thread_row).unwrap().filter_map(Result::ok).collect()
    }

    /// The most recent top-level sessions (including closed): what a sidebar lists, without the subagents under them.
    pub fn recent_threads(&self, limit: usize) -> Vec<ThreadSummary> {
        let connection = self.lock();
        let sql = format!(
            "SELECT {} FROM threads WHERE parent_id IS NULL ORDER BY last_activity DESC LIMIT ?1",
            Self::THREAD_COLUMNS
        );
        let mut statement = connection.prepare(&sql).unwrap();
        statement.query_map([limit as i64], Self::thread_row).unwrap().filter_map(Result::ok).collect()
    }

    pub fn thread(&self, id: &str) -> Option<ThreadSummary> {
        let connection = self.lock();
        let sql = format!("SELECT {} FROM threads WHERE id = ?1", Self::THREAD_COLUMNS);
        connection.query_row(&sql, [id], Self::thread_row).optional().ok().flatten()
    }

    pub fn insert_thread(&self, thread: &ThreadSummary) -> Result<(), String> {
        Self::insert_thread_in(&self.lock(), thread)
    }

    pub(crate) fn insert_thread_in(connection: &Connection, thread: &ThreadSummary) -> Result<(), String> {
        let enum_text = |value: Value| value.as_str().map(String::from);
        connection.execute(
            "INSERT INTO threads (id, project_id, cwd, title, harness, model, effort, permission, status, created_at, last_activity, parent_id, side, worktree, native)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                thread.id, thread.project_id, thread.cwd, thread.title,
                enum_text(serde_json::to_value(thread.harness).unwrap()),
                thread.model, thread.effort,
                thread.permission.and_then(|p| enum_text(serde_json::to_value(p).unwrap())),
                enum_text(serde_json::to_value(thread.status).unwrap()),
                thread.created_at, thread.last_activity, thread.parent_id, thread.side as i64, thread.worktree, thread.native as i64,
            ],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Write every mutable column of a thread row back. Prefer the targeted writes below: two of these on one row
    /// each undo whatever the other changed in between.
    pub fn update_thread(&self, thread: &ThreadSummary) {
        let connection = self.lock();
        let enum_text = |value: Value| value.as_str().map(String::from);
        let _ = connection.execute(
            "UPDATE threads SET project_id = ?2, cwd = ?3, title = ?4, harness = ?5, model = ?6, effort = ?7, permission = ?8, status = ?9,
             status_reason = ?10, last_activity = ?11, last_visited_at = ?12, snoozed_until = ?13, pinned_at = ?14,
             closed_at = ?15, worktree = ?16, tokens = ?17, cost_usd = ?18, context_used = ?19, context_size = ?20
             WHERE id = ?1",
            params![
                thread.id, thread.project_id, thread.cwd, thread.title,
                enum_text(serde_json::to_value(thread.harness).unwrap()),
                thread.model, thread.effort,
                thread.permission.and_then(|p| enum_text(serde_json::to_value(p).unwrap())),
                enum_text(serde_json::to_value(thread.status).unwrap()),
                thread.status_reason, thread.last_activity, thread.last_visited_at, thread.snoozed_until,
                thread.pinned_at, thread.closed_at, thread.worktree, thread.tokens as i64, thread.cost_usd,
                thread.context.map(|c| c.used as i64), thread.context.map(|c| c.size as i64),
            ],
        );
    }

    /// A thread's status and why, the columns a session owns. `wake` drops a snooze and a closed timestamp too, since a turn
    /// starting is neither.
    pub fn set_status(&self, id: &str, status: ThreadStatus, reason: Option<&str>, wake: bool) -> bool {
        let Some(status) = serde_json::to_value(status).ok().and_then(|value| value.as_str().map(String::from)) else { return false };
        self.lock().execute(
            "UPDATE threads SET status = ?2, status_reason = ?3,
             limit_reset_at = CASE WHEN ?2 = 'limited' THEN limit_reset_at END,
             github_cleanup = CASE WHEN ?4 AND github_cleanup = 'ready' THEN 'done' ELSE github_cleanup END,
             snoozed_until = CASE WHEN ?4 THEN NULL ELSE snoozed_until END,
             closed_at = CASE WHEN ?4 THEN NULL ELSE closed_at END
             WHERE id = ?1",
            params![id, status, reason, wake],
        ).map(|rows| rows > 0).unwrap_or(false)
    }

    pub fn remember_limit_reset(&self, id: &str, at: i64) {
        let _ = self.lock().execute("UPDATE threads SET limit_reset_at = ?2 WHERE id = ?1 AND status = 'limited'", params![id, at]);
    }

    pub fn limit_reset(&self, id: &str) -> Option<i64> {
        self.lock().query_row("SELECT limit_reset_at FROM threads WHERE id = ?1", [id], |r| r.get(0)).ok().flatten()
    }

    pub fn claim_limit_resume(&self, id: &str) -> bool {
        self.lock().execute(
            "UPDATE threads SET status = 'idle', status_reason = NULL, limit_reset_at = NULL
             WHERE id = ?1 AND status = 'limited' AND closed_at IS NULL AND snoozed_until IS NULL", [id],
        ).is_ok_and(|changed| changed == 1)
    }

    /// The thread was touched: bump the stamp the inbox sorts by.
    pub fn touch_activity(&self, id: &str, at: i64) {
        let _ = self.lock().execute("UPDATE threads SET last_activity = ?2 WHERE id = ?1", params![id, at]);
    }

    /// One triage stamp, and nothing else on the row.
    pub fn set_stamp(&self, id: &str, stamp: Stamp, at: Option<i64>) -> bool {
        Self::set_stamp_in(&self.lock(), id, stamp, at).map(|rows| rows > 0).unwrap_or(false)
    }

    pub(crate) fn set_stamp_in(conn: &Connection, id: &str, stamp: Stamp, at: Option<i64>) -> rusqlite::Result<usize> {
        conn.execute(&format!("UPDATE threads SET {} = ?2 WHERE id = ?1", stamp.column()), params![id, at])
    }

    pub fn set_title(&self, id: &str, title: &str) -> bool {
        self.lock().execute("UPDATE threads SET title = ?2 WHERE id = ?1", params![id, title]).map(|rows| rows > 0).unwrap_or(false)
    }

    /// The title, but only while it still reads `expected`: a rename during a turn must not be undone by the name a
    /// side job generates afterwards.
    pub fn set_title_if(&self, id: &str, expected: &str, title: &str) -> bool {
        self.lock()
            .execute("UPDATE threads SET title = ?3 WHERE id = ?1 AND title = ?2", params![id, expected, title])
            .map(|rows| rows > 0)
            .unwrap_or(false)
    }

    /// Add a turn's tokens and cost to the thread's running totals, without reading them first.
    pub fn add_usage(&self, id: &str, tokens: u64, cost_usd: Option<f64>) {
        let _ = self.lock().execute(
            "UPDATE threads SET tokens = tokens + ?2, cost_usd = COALESCE(cost_usd, 0) + COALESCE(?3, 0) WHERE id = ?1",
            params![id, tokens as i64, cost_usd],
        );
    }

    pub fn set_context(&self, id: &str, context: Option<ContextUse>) {
        let _ = self.lock().execute(
            "UPDATE threads SET context_used = ?2, context_size = ?3 WHERE id = ?1",
            params![id, context.map(|c| c.used as i64), context.map(|c| c.size as i64)],
        );
    }

    /// The model, effort and permission a session mirrors from the live agent; `None` leaves a column as it is.
    pub fn set_options(&self, id: &str, model: Option<&str>, effort: Option<&str>, permission: Option<Permission>) {
        let permission = permission.and_then(|p| serde_json::to_value(p).ok()).and_then(|value| value.as_str().map(String::from));
        let _ = self.lock().execute(
            "UPDATE threads SET model = COALESCE(?2, model), effort = COALESCE(?3, effort), permission = COALESCE(?4, permission) WHERE id = ?1",
            params![id, model, effort, permission],
        );
    }

    /// The harness a handoff moved the conversation to, with the model and effort for it: clearing them is the point,
    /// so both are written as given.
    pub fn set_harness(&self, id: &str, harness: crate::harness::Harness, model: Option<&str>, effort: Option<&str>) {
        let harness = serde_json::to_value(harness).ok().and_then(|value| value.as_str().map(String::from));
        let _ = self.lock().execute("UPDATE threads SET harness = ?2, model = ?3, effort = ?4 WHERE id = ?1", params![id, harness, model, effort]);
    }

    pub fn delete_thread(&self, id: &str) {
        let mut connection = self.lock();
        let Ok(tx) = connection.transaction() else { return };
        for sql in [
            "DELETE FROM thread_items WHERE thread_id = ?1",
            "DELETE FROM command_receipts WHERE thread_id = ?1",
            "DELETE FROM effects WHERE thread_id = ?1",
            "DELETE FROM attachments WHERE thread_id = ?1",
            "DELETE FROM entry_attachments WHERE thread_id = ?1",
            "DELETE FROM queued_messages WHERE thread_id = ?1",
            "DELETE FROM pending_handoffs WHERE thread_id = ?1",
            "DELETE FROM runs WHERE thread_id = ?1",
            "DELETE FROM checkpoints WHERE thread_id = ?1",
            "DELETE FROM thread_github WHERE thread_id = ?1",
            "DELETE FROM thread_links WHERE thread_a = ?1 OR thread_b = ?1",
            "DELETE FROM threads WHERE id = ?1",
        ] {
            let _ = tx.execute(sql, [id]);
        }
        let _ = tx.commit();
    }

    /// The harness's own session id, which `session/load` or `session/resume` reopens.
    pub fn session_id(&self, thread_id: &str) -> Option<String> {
        self.lock().query_row("SELECT session_id FROM threads WHERE id = ?1", [thread_id], |r| r.get(0)).optional().ok().flatten().flatten()
    }

    /// The folder a session works in, after it moved to another working tree; `worktree` is null in the main checkout.
    pub fn set_folder(&self, thread_id: &str, cwd: &str, worktree: Option<&str>) -> bool {
        self.lock().execute("UPDATE threads SET cwd = ?2, worktree = ?3 WHERE id = ?1", params![thread_id, cwd, worktree]).is_ok_and(|n| n > 0)
    }

    pub fn set_session_id(&self, thread_id: &str, session_id: Option<&str>) {
        let _ = self.lock().execute("UPDATE threads SET session_id = ?2 WHERE id = ?1", params![thread_id, session_id]);
    }

    pub fn thread_meta(&self, thread_id: &str) -> Value {
        self.lock().query_row("SELECT meta FROM threads WHERE id = ?1", [thread_id], |r| r.get::<_, String>(0)).optional().ok().flatten()
            .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| Value::Object(Default::default()))
    }

    // ---- attached GitHub items ----------------------------------------------------------------------------------

    pub fn github_cleanup(&self, id: &str) -> Option<String> {
        self.lock().query_row("SELECT github_cleanup FROM threads WHERE id = ?1", [id], |r| r.get(0)).ok().flatten()
    }

    /// Claim one cleanup per closed set, and only advance that same cleanup after its own successful turn.
    pub fn advance_cleanup(&self, id: &str, from: Option<&str>, to: &str) -> bool {
        self.lock().execute(
            "UPDATE threads SET github_cleanup = ?3,
             closed_at = CASE WHEN ?3 = 'done' THEN ?4 ELSE closed_at END
             WHERE id = ?1 AND github_cleanup IS ?2
             AND closed_at IS NULL AND snoozed_until IS NULL AND native = 0 AND (parent_id IS NULL OR side = 1)
             AND status IN ('idle','stopped')
             AND NOT EXISTS (SELECT 1 FROM queued_messages WHERE thread_id = ?1 AND state = 'queued')
             AND EXISTS (SELECT 1 FROM thread_github WHERE thread_id = ?1)
             AND NOT EXISTS (SELECT 1 FROM thread_github WHERE thread_id = ?1 AND seen_open = 0)
             AND NOT EXISTS (SELECT 1 FROM thread_github WHERE thread_id = ?1 AND COALESCE(state, '') NOT IN ('closed','merged'))",
            params![id, from, to, now_ms()],
        ).is_ok_and(|changed| changed == 1)
    }

    /// Most GitHub items one session keeps; the oldest go first when exceeded.
    const MAX_ATTACHED_GITHUB: usize = 20;

    fn github_state_to_str(state: GithubState) -> &'static str {
        match state {
            GithubState::Open => "open",
            GithubState::Closed => "closed",
            GithubState::Merged => "merged",
        }
    }

    fn parse_github_state(raw: Option<String>) -> Option<GithubState> {
        match raw.as_deref() {
            Some("open") => Some(GithubState::Open),
            Some("closed") => Some(GithubState::Closed),
            Some("merged") => Some(GithubState::Merged),
            _ => None,
        }
    }

    pub fn attached_github(&self, thread_id: &str) -> Vec<AttachedGithub> {
        let connection = self.lock();
        let mut statement = connection
            .prepare("SELECT repo, pull, number, title, state FROM thread_github WHERE thread_id = ?1 ORDER BY position ASC")
            .unwrap();
        statement
            .query_map([thread_id], |r| {
                let repo: String = r.get(0)?;
                Ok(AttachedGithub {
                    repo: (!repo.is_empty()).then_some(repo),
                    pull: r.get::<_, i64>(1)? != 0,
                    number: r.get::<_, i64>(2)? as u32,
                    title: r.get(3)?,
                    state: Self::parse_github_state(r.get(4)?),
                })
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    /// Attach a GitHub issue or pull request unless already present (case-insensitive on repo). True if changed.
    pub fn attach_github(&self, thread_id: &str, item: &AttachedGithub) -> bool {
        let mut connection = self.lock();
        let Ok(tx) = connection.transaction() else { return false };
        let existing: Vec<(String, bool, u32)> = {
            let mut stmt = tx
                .prepare("SELECT repo, pull, number FROM thread_github WHERE thread_id = ?1 ORDER BY position ASC")
                .unwrap();
            stmt.query_map([thread_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0, r.get::<_, i64>(2)? as u32)))
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        let repo_norm = item.repo.as_deref().unwrap_or("");
        if existing.iter().any(|(r, p, n)| r.eq_ignore_ascii_case(repo_norm) && *p == item.pull && *n == item.number) {
            return false;
        }
        let next_pos: i64 = tx
            .query_row("SELECT COALESCE(MAX(position), 0) + 1 FROM thread_github WHERE thread_id = ?1", [thread_id], |r| r.get(0))
            .unwrap_or(1);
        let state = item.state.map(Self::github_state_to_str);
        let seen_open = item.state == Some(GithubState::Open);
        if tx
            .execute(
                "INSERT INTO thread_github (thread_id, repo, pull, number, title, state, seen_open, position) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![thread_id, repo_norm, item.pull as i64, item.number as i64, item.title, state, seen_open as i64, next_pos],
            )
            .is_err()
        {
            return false;
        }
        let overflow = (existing.len() + 1).saturating_sub(Self::MAX_ATTACHED_GITHUB);
        if overflow > 0 {
            let _ = tx.execute(
                "DELETE FROM thread_github WHERE thread_id = ?1 AND position IN (SELECT position FROM thread_github WHERE thread_id = ?1 ORDER BY position ASC LIMIT ?2)",
                params![thread_id, overflow as i64],
            );
        }
        tx.commit().is_ok()
    }

    /// Detach a GitHub issue or pull request (case-insensitive on repo). True if removed.
    pub fn detach_github(&self, thread_id: &str, repo: Option<&str>, pull: bool, number: u32) -> bool {
        let repo_norm = repo.unwrap_or("");
        self.lock()
            .execute(
                "DELETE FROM thread_github WHERE thread_id = ?1 AND lower(repo) = lower(?2) AND pull = ?3 AND number = ?4",
                params![thread_id, repo_norm, pull as i64, number as i64],
            )
            .map(|rows| rows > 0)
            .unwrap_or(false)
    }

    /// Record what GitHub says about an attached item's title and state. True when either changed.
    pub fn set_github_status(
        &self,
        thread_id: &str,
        repo: Option<&str>,
        pull: bool,
        number: u32,
        title: &str,
        state: GithubState,
    ) -> bool {
        let repo_norm = repo.unwrap_or("");
        let state_str = Self::github_state_to_str(state);
        self.lock()
            .execute(
                "UPDATE thread_github SET title = ?5, state = ?6,
                   seen_open = CASE WHEN ?6 = 'open' THEN 1 ELSE seen_open END
                 WHERE thread_id = ?1 AND lower(repo) = lower(?2) AND pull = ?3 AND number = ?4
                   AND (COALESCE(title, '') != ?5 OR COALESCE(state, '') != ?6 OR (?6 = 'open' AND seen_open = 0))",
                params![thread_id, repo_norm, pull as i64, number as i64, title, state_str],
            )
            .map(|rows| rows > 0)
            .unwrap_or(false)
    }

    /// Every thread that has attached GitHub items, with its folder and items, for background status refreshes.
    pub fn threads_with_attached_github(&self) -> Vec<(String, String, Vec<AttachedGithub>)> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT t.id, t.cwd, g.repo, g.pull, g.number, g.title, g.state
                 FROM thread_github g
                 JOIN threads t ON t.id = g.thread_id
                 ORDER BY t.id ASC, g.position ASC",
            )
            .unwrap();
        let mut grouped: Vec<(String, String, Vec<AttachedGithub>)> = Vec::new();
        let rows = statement
            .query_map([], |r| {
                let repo: String = r.get(2)?;
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    AttachedGithub {
                        repo: (!repo.is_empty()).then_some(repo),
                        pull: r.get::<_, i64>(3)? != 0,
                        number: r.get::<_, i64>(4)? as u32,
                        title: r.get(5)?,
                        state: Self::parse_github_state(r.get(6)?),
                    },
                ))
            })
            .unwrap();
        for (id, cwd, item) in rows.filter_map(Result::ok) {
            if let Some(last) = grouped.last_mut()
                && last.0 == id
            {
                last.2.push(item);
            } else {
                grouped.push((id, cwd, vec![item]));
            }
        }
        grouped
    }

    // ---- linked sessions ----------------------------------------------------------------------------------------

    fn link_pair<'a>(a: &'a str, b: &'a str) -> Option<(&'a str, &'a str)> {
        if a.is_empty() || b.is_empty() || a == b {
            None
        } else if a < b {
            Some((a, b))
        } else {
            Some((b, a))
        }
    }

    /// Other sessions linked to `thread_id`, oldest link first.
    pub fn linked_sessions(&self, thread_id: &str) -> Vec<String> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT CASE WHEN thread_a = ?1 THEN thread_b ELSE thread_a END AS other
                 FROM thread_links
                 WHERE thread_a = ?1 OR thread_b = ?1
                 ORDER BY created_at ASC",
            )
            .unwrap();
        statement
            .query_map([thread_id], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    /// Symmetrically link two sessions. Returns true when a new link was created.
    pub fn link_sessions(&self, a: &str, b: &str) -> bool {
        Self::link_in(&self.lock(), a, b).is_ok_and(|rows| rows > 0)
    }

    pub(crate) fn link_in(db: &Connection, a: &str, b: &str) -> rusqlite::Result<usize> {
        let Some((lo, hi)) = Self::link_pair(a, b) else { return Ok(0) };
        db.execute(
                "INSERT OR IGNORE INTO thread_links (thread_a, thread_b, created_at) VALUES (?1, ?2, ?3)",
                params![lo, hi, now_ms()],
            )
    }

    /// Remove the symmetric link between two sessions. Returns true if a link existed.
    pub fn unlink_sessions(&self, a: &str, b: &str) -> bool {
        let Some((lo, hi)) = Self::link_pair(a, b) else { return false };
        self.lock()
            .execute("DELETE FROM thread_links WHERE thread_a = ?1 AND thread_b = ?2", params![lo, hi])
            .is_ok_and(|rows| rows > 0)
    }

    /// Search stored user and agent messages for top-level sessions containing every lowercase word in `words`.
    /// Returns `(thread_id, snippet)` for threads whose conversation text matches every word.
    pub fn search_thread_snippets(&self, words: &[String]) -> std::collections::HashMap<String, String> {
        let mut out = std::collections::HashMap::new();
        if words.is_empty() {
            return out;
        }
        let candidate_ids: Vec<String> = {
            let connection = self.lock();
            let clauses: Vec<String> = (1..=words.len())
                .map(|i| format!("EXISTS (SELECT 1 FROM thread_items ti WHERE ti.thread_id = t.id AND INSTR(LOWER(ti.item), ?{i}) > 0)"))
                .collect();
            let sql = format!(
                "SELECT t.id FROM threads t WHERE t.parent_id IS NULL AND {} ORDER BY t.last_activity DESC LIMIT 100",
                clauses.join(" AND ")
            );
            let Ok(mut statement) = connection.prepare(&sql) else { return out };
            let params = rusqlite::params_from_iter(words.iter().map(String::as_str));
            statement
                .query_map(params, |r| r.get::<_, String>(0))
                .map(|rows| rows.filter_map(Result::ok).collect())
                .unwrap_or_default()
        };
        for id in candidate_ids {
            let entries = self.entries(&id);
            let mut texts: Vec<String> = Vec::new();
            for entry in entries {
                match entry {
                    Entry::User(text) if !text.trim().is_empty() => texts.push(text),
                    Entry::Agent(text) if !text.trim().is_empty() => texts.push(text),
                    _ => {}
                }
            }
            let lower_texts: Vec<String> = texts.iter().map(|t| t.to_lowercase()).collect();
            if !words.iter().all(|w| lower_texts.iter().any(|t| t.contains(w.as_str()))) {
                continue;
            }
            // Prefer the newest entry containing the most query words for the snippet.
            let best = texts
                .iter()
                .zip(lower_texts.iter())
                .rev()
                .max_by_key(|(_, lower)| words.iter().filter(|w| lower.contains(w.as_str())).count());
            if let Some((text, lower)) = best {
                let first_pos = words.iter().filter_map(|w| lower.find(w.as_str())).min().unwrap_or(0);
                let prefix_chars = lower[..first_pos].split_whitespace().map(|w| w.chars().count() + 1).sum();
                out.insert(id, excerpt_around(text, prefix_chars, 160));
            }
        }
        out
    }

    /// Change a thread's metadata under one lock, so two writers that own different keys never undo each other.
    /// `change` must not use the store: its lock is held.
    pub fn update_thread_meta<R>(&self, thread_id: &str, change: impl FnOnce(&mut Value) -> R) -> R {
        let connection = self.lock();
        let stored = connection.query_row("SELECT meta FROM threads WHERE id = ?1", [thread_id], |r| r.get::<_, String>(0)).optional().ok().flatten()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or_else(|| Value::Object(Default::default()));
        let mut meta = stored.clone();
        let result = change(&mut meta);
        if meta != stored {
            let _ = connection.execute("UPDATE threads SET meta = ?2 WHERE id = ?1", params![thread_id, meta.to_string()]);
        }
        result
    }

    /// Replace a thread's metadata whole. Only for a thread nothing else writes yet; see `update_thread_meta`.
    pub fn set_thread_meta(&self, thread_id: &str, meta: &Value) {
        let _ = self.lock().execute("UPDATE threads SET meta = ?2 WHERE id = ?1", params![thread_id, meta.to_string()]);
    }

    // ---- conversation -------------------------------------------------------------------------------------------

    pub fn entries(&self, thread_id: &str) -> Vec<Entry> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT item FROM thread_items WHERE thread_id = ?1 ORDER BY position").unwrap();
        statement.query_map([thread_id], |r| r.get::<_, String>(0)).unwrap()
            .filter_map(Result::ok).filter_map(|s| serde_json::from_str(&s).ok()).collect()
    }

    pub fn entry_timestamps(&self, thread_id: &str) -> Vec<Option<i64>> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT created_at FROM thread_items WHERE thread_id = ?1 ORDER BY position").unwrap();
        statement.query_map([thread_id], |r| r.get::<_, Option<i64>>(0)).unwrap()
            .filter_map(Result::ok).collect()
    }

    /// How each user message arrived, by position (`EntryOrigin`), `None` for the usual way and for other entries.
    pub fn entry_origins(&self, thread_id: &str) -> Vec<Option<EntryOrigin>> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT origin FROM thread_items WHERE thread_id = ?1 ORDER BY position").unwrap();
        statement.query_map([thread_id], |r| r.get::<_, Option<String>>(0)).unwrap()
            .filter_map(Result::ok).map(|origin| origin.and_then(|text| serde_json::from_str(&text).ok())).collect()
    }

    /// Upsert the given positions and cut anything at or past `len`.
    pub fn save_entries(&self, thread_id: &str, changed: &[(usize, &Entry)], len: usize) {
        self.save_entries_with_origins(thread_id, changed, len, &std::collections::BTreeMap::new());
    }

    /// `save_entries`, naming the positions that arrived some other way than the composer (`EntryOrigin`); a position
    /// it leaves out keeps the origin it has.
    pub fn save_entries_with_origins(&self, thread_id: &str, changed: &[(usize, &Entry)], len: usize, origins: &std::collections::BTreeMap<usize, EntryOrigin>) {
        let mut connection = self.lock();
        let Ok(tx) = connection.transaction() else { return };
        let stamp = now_ms();
        for (position, entry) in changed {
            if let Ok(text) = serde_json::to_string(entry) {
                let _ = tx.execute(
                    "INSERT INTO thread_items (thread_id, position, item, created_at, origin) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(thread_id, position) DO UPDATE SET item = excluded.item, created_at = COALESCE(thread_items.created_at, excluded.created_at),
                     origin = COALESCE(excluded.origin, thread_items.origin)",
                    params![thread_id, *position as i64, text, stamp, origins.get(position).and_then(|origin| serde_json::to_string(origin).ok())],
                );
            }
        }
        let _ = tx.execute("DELETE FROM thread_items WHERE thread_id = ?1 AND position >= ?2", params![thread_id, len as i64]);
        let _ = tx.execute("DELETE FROM entry_attachments WHERE thread_id = ?1 AND position >= ?2", params![thread_id, len as i64]);
        let _ = tx.commit();
    }

    // ---- runs, usage --------------------------------------------------------------------------------------------

    /// A turn starts; `entry_index` is the first entry it adds, which places it in the conversation (`turn_spans`).
    pub fn start_run(&self, thread_id: &str, harness: &str, model: Option<&str>, mode: Option<&str>, effort: Option<&str>, entry_index: Option<usize>) -> i64 {
        let connection = self.lock();
        let ordinal: i64 = connection.query_row("SELECT COALESCE(MAX(ordinal), 0) + 1 FROM runs WHERE thread_id = ?1", [thread_id], |r| r.get(0)).unwrap_or(1);
        let _ = connection.execute(
            "INSERT INTO runs (thread_id, ordinal, harness, model, mode, effort, status, started_at, entry_index) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'running', ?7, ?8)",
            params![thread_id, ordinal, harness, model, mode, effort, now_ms(), entry_index.map(|at| at as i64)],
        );
        connection.last_insert_rowid()
    }

    /// When each turn ran, oldest first. Runs from before the column existed, or cut off by a rewind, have no place in
    /// the conversation and are left out.
    pub fn turn_spans(&self, thread_id: &str) -> Vec<crate::protocol::TurnSpan> {
        let connection = self.lock();
        let mut statement = connection
            .prepare("SELECT entry_index, started_at, ended_at FROM runs WHERE thread_id = ?1 AND entry_index IS NOT NULL ORDER BY id")
            .unwrap();
        statement
            .query_map([thread_id], |r| Ok(crate::protocol::TurnSpan { entry_index: r.get::<_, i64>(0)? as u32, started_at: r.get(1)?, ended_at: r.get(2)? }))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    /// A rewind cut the conversation to `len` entries: the turns that started past the cut no longer have a place in
    /// it. Their runs stay, for usage, without one.
    pub fn unplace_runs_from(&self, thread_id: &str, len: usize) {
        let _ = self.lock().execute("UPDATE runs SET entry_index = NULL WHERE thread_id = ?1 AND entry_index >= ?2", params![thread_id, len as i64]);
    }

    pub fn end_run(&self, run: i64, status: &str, usage: Option<&Value>, error: Option<(&str, &str)>) {
        let _ = self.lock().execute(
            "UPDATE runs SET status = ?2, ended_at = ?3, usage_json = ?4, error_class = ?5, error_message = ?6 WHERE id = ?1",
            params![run, status, now_ms(), usage.map(Value::to_string), error.map(|e| e.0), error.map(|e| e.1)],
        );
    }

    /// Runs left `running` by a host that stopped mid-turn.
    pub fn interrupted_runs(&self) -> Vec<(i64, String)> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT id, thread_id FROM runs WHERE status = 'running'").unwrap();
        statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect()
    }

    pub fn add_usage_sample(&self, thread_id: &str, harness: &str, model: Option<&str>, tokens: Tokens, cost: Option<f64>) {
        let Tokens { input, output, cached } = tokens;
        let _ = self.lock().execute(
            "INSERT INTO usage_samples (thread_id, harness, model, input_tokens, output_tokens, cached_tokens, cost_usd, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![thread_id, harness, model, input as i64, output as i64, cached as i64, cost, now_ms()],
        );
    }

    // ---- checkpoints --------------------------------------------------------------------------------------------

    pub fn add_checkpoint(&self, thread_id: &str, repo: &str, checkpoint: &Checkpoint) {
        let _ = self.lock().execute(
            "INSERT OR REPLACE INTO checkpoints (thread_id, repo, ordinal, ref, entry_index, prompt, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![thread_id, repo, checkpoint.ordinal, checkpoint.git_ref, checkpoint.entry_index, checkpoint.prompt, checkpoint.created_at],
        );
    }

    pub fn checkpoints(&self, thread_id: &str) -> Vec<Checkpoint> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT ordinal, ref, entry_index, created_at, prompt FROM checkpoints WHERE thread_id = ?1 ORDER BY ordinal").unwrap();
        statement.query_map([thread_id], |r| Ok(Checkpoint { ordinal: r.get(0)?, git_ref: r.get(1)?, entry_index: r.get(2)?, created_at: r.get(3)?, prompt: r.get(4)? }))
            .unwrap().filter_map(Result::ok).collect()
    }

    /// The folder a checkpoint was taken in: its snapshot belongs to that checkout and no other.
    pub fn checkpoint_repo(&self, thread_id: &str, ordinal: u32) -> Option<String> {
        self.lock()
            .query_row("SELECT repo FROM checkpoints WHERE thread_id = ?1 AND ordinal = ?2", params![thread_id, ordinal], |r| r.get(0))
            .ok()
    }

    pub fn drop_checkpoints_after(&self, thread_id: &str, ordinal: u32) {
        let _ = self.lock().execute("DELETE FROM checkpoints WHERE thread_id = ?1 AND ordinal > ?2", params![thread_id, ordinal]);
    }

    // ---- queue --------------------------------------------------------------------------------------------------

    /// A message queued to go to another harness once the running turn ends. Kept until it reaches the new session,
    /// so a host that stops in between sends it after it starts again.
    pub fn add_pending_handoff(&self, thread_id: &str, message: &QueuedMessage, target: &crate::protocol::HandoffTarget) {
        let _ = self.lock().execute(
            "INSERT OR REPLACE INTO pending_handoffs (id, thread_id, message, target) VALUES (?1, ?2, ?3, ?4)",
            params![message.id, thread_id, serde_json::to_string(message).unwrap(), serde_json::to_string(target).unwrap()],
        );
    }

    pub fn remove_pending_handoff(&self, id: &str) {
        let _ = self.lock().execute("DELETE FROM pending_handoffs WHERE id = ?1", [id]);
    }

    pub fn pending_handoffs(&self) -> Vec<(String, QueuedMessage, crate::protocol::HandoffTarget)> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT thread_id, message, target FROM pending_handoffs ORDER BY rowid").unwrap();
        statement
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .unwrap()
            .filter_map(Result::ok)
            .filter_map(|(thread, message, target)| Some((thread, serde_json::from_str(&message).ok()?, serde_json::from_str(&target).ok()?)))
            .collect()
    }

    /// Where a queued message stands: `queued`, `sent` or `cancelled`; `None` for one that was never stored.
    pub fn queued_state(&self, id: &str) -> Option<String> {
        self.lock().query_row("SELECT state FROM queued_messages WHERE id = ?1", [id], |r| r.get(0)).optional().ok().flatten()
    }

    pub fn queued(&self, thread_id: &str) -> Vec<QueuedMessage> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT id, text, attachments, created_at, origin FROM queued_messages WHERE thread_id = ?1 AND state = 'queued' ORDER BY created_at, rowid").unwrap();
        let mut queued: Vec<_> = statement.query_map([thread_id], |r| Ok(QueuedMessage {
            id: r.get(0)?,
            text: r.get(1)?,
            attachments: serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_default(),
            created_at: r.get(3)?,
            origin: r.get::<_, Option<String>>(4)?.and_then(|text| serde_json::from_str(&text).ok()),
        })).unwrap().filter_map(Result::ok).collect();
        queued.sort_by_key(|message| !message.is_follow_up());
        queued
    }

    pub fn enqueue(&self, thread_id: &str, message: &QueuedMessage) {
        let _ = self.lock().execute(
            "INSERT INTO queued_messages (id, thread_id, text, attachments, created_at, origin) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET origin = excluded.origin WHERE queued_messages.state = 'queued'",
            params![message.id, thread_id, message.text, serde_json::to_string(&message.attachments).unwrap(), message.created_at,
                message.origin.as_ref().and_then(|origin| serde_json::to_string(origin).ok())],
        );
    }

    /// Moves a waiting message to the front of its thread's queue.
    pub fn promote_queued(&self, thread_id: &str, id: &str) {
        let _ = self.lock().execute(
            "UPDATE queued_messages SET created_at = (SELECT MIN(created_at) - 1 FROM queued_messages WHERE thread_id = ?1 AND state = 'queued')
             WHERE id = ?2 AND thread_id = ?1 AND state = 'queued'",
            params![thread_id, id],
        );
    }

    pub fn set_queued(&self, id: &str, state: &str, text: Option<&str>) {
        let connection = self.lock();
        let _ = connection.execute("UPDATE queued_messages SET state = ?2 WHERE id = ?1", params![id, state]);
        if let Some(text) = text {
            let _ = connection.execute("UPDATE queued_messages SET text = ?2 WHERE id = ?1", params![id, text]);
        }
    }

    // ---- attachments --------------------------------------------------------------------------------------------

    pub fn add_attachment(&self, id: &str, sha: &str, name: &str, mime: &str, bytes: u64) {
        let expires = now_ms() + 24 * 3600 * 1000;
        let _ = self.lock().execute(
            "INSERT INTO attachments (id, sha256, name, mime, bytes, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, sha, name, mime, bytes as i64, expires],
        );
    }

    /// The files the user message at `position` went out with, so a retry or a rewind can bring them back.
    pub fn set_entry_attachments(&self, thread_id: &str, position: usize, ids: &[String]) {
        let mut connection = self.lock();
        let Ok(tx) = connection.transaction() else { return };
        let _ = tx.execute("DELETE FROM entry_attachments WHERE thread_id = ?1 AND position = ?2", params![thread_id, position as i64]);
        for (ordinal, id) in ids.iter().enumerate() {
            let _ = tx.execute(
                "INSERT INTO entry_attachments (thread_id, position, ordinal, attachment_id) VALUES (?1, ?2, ?3, ?4)",
                params![thread_id, position as i64, ordinal as i64, id],
            );
        }
        let _ = tx.commit();
    }

    pub fn entry_attachments(&self, thread_id: &str, position: usize) -> Vec<String> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT attachment_id FROM entry_attachments WHERE thread_id = ?1 AND position = ?2 ORDER BY ordinal").unwrap();
        statement.query_map(params![thread_id, position as i64], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    }

    /// Give a fork its own record of the files the first `len` entries went out with. The rows are copies, since a file
    /// belongs to one session and goes when that session is deleted.
    pub fn copy_entry_attachments(&self, from: &str, to: &str, len: usize) {
        let mut connection = self.lock();
        let Ok(tx) = connection.transaction() else { return };
        let rows: Vec<(i64, i64, String)> = {
            let mut statement = tx.prepare("SELECT position, ordinal, attachment_id FROM entry_attachments WHERE thread_id = ?1 AND position < ?2").unwrap();
            statement.query_map(params![from, len as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().filter_map(Result::ok).collect()
        };
        for (position, ordinal, id) in rows {
            let copy = uuid::Uuid::now_v7().to_string();
            let _ = tx.execute(
                "INSERT INTO attachments (id, sha256, name, mime, bytes, state, thread_id)
                 SELECT ?2, sha256, name, mime, bytes, 'claimed', ?3 FROM attachments WHERE id = ?1",
                params![id, copy, to],
            );
            let _ = tx.execute(
                "INSERT INTO entry_attachments (thread_id, position, ordinal, attachment_id) VALUES (?1, ?2, ?3, ?4)",
                params![to, position, ordinal, copy],
            );
        }
        let _ = tx.commit();
    }

    pub fn attachment_sha(&self, id: &str) -> Option<String> {
        self.lock().query_row("SELECT sha256 FROM attachments WHERE id = ?1", [id], |r| r.get(0)).optional().ok().flatten()
    }

    /// `(sha256, name, mime)` of an attachment, claiming it for the thread so the sweep keeps it.
    pub fn claim_attachment(&self, id: &str, thread_id: &str) -> Option<(String, String, String)> {
        let connection = self.lock();
        let found = connection.query_row("SELECT sha256, name, mime FROM attachments WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten();
        if found.is_some() {
            let _ = connection.execute("UPDATE attachments SET state = 'claimed', thread_id = ?2, expires_at = NULL WHERE id = ?1", params![id, thread_id]);
        }
        found
    }

    /// Pending attachments past their expiry; their blobs go when no other row names the same hash. One that a message
    /// still waiting in a queue, or in a queued handoff, names stays until that message is sent.
    pub fn sweep_attachments(&self) -> Vec<String> {
        let connection = self.lock();
        let _ = connection.execute(
            "DELETE FROM attachments WHERE state = 'pending' AND expires_at < ?1
             AND id NOT IN (SELECT value FROM queued_messages, json_each(queued_messages.attachments) WHERE queued_messages.state = 'queued')
             AND id NOT IN (SELECT value FROM pending_handoffs, json_each(pending_handoffs.message, '$.attachments'))",
            [now_ms()],
        );
        let mut statement = connection.prepare("SELECT DISTINCT sha256 FROM attachments").unwrap();
        statement.query_map([], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    }

    // ---- settings -----------------------------------------------------------------------------------------------

    pub fn setting(&self, scope: &str, path: &str) -> Option<Value> {
        self.lock().query_row("SELECT value FROM settings_kv WHERE scope = ?1 AND path = ?2", [scope, path], |r| r.get::<_, String>(0))
            .optional().ok().flatten().and_then(|s| serde_json::from_str(&s).ok())
    }

    pub fn set_setting(&self, scope: &str, path: &str, value: &Value) {
        let _ = self.lock().execute(
            "INSERT INTO settings_kv (scope, path, value) VALUES (?1, ?2, ?3) ON CONFLICT(scope, path) DO UPDATE SET value = excluded.value",
            params![scope, path, value.to_string()],
        );
    }

    pub fn settings_in_scope(&self, scope: &str) -> Vec<(String, Value)> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT path, value FROM settings_kv WHERE scope = ?1 ORDER BY path").unwrap();
        statement
            .query_map([scope], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .unwrap()
            .filter_map(Result::ok)
            .filter_map(|(path, raw)| serde_json::from_str::<Value>(&raw).ok().map(|v| (path, v)))
            .collect()
    }

    // ---- peers --------------------------------------------------------------------------------------------------

    pub fn peers(&self) -> Vec<StoredPeer> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT host_id, addresses, descriptor, token FROM peers ORDER BY host_id").unwrap();
        statement
            .query_map([], |r| {
                let host_id: String = r.get(0)?;
                let addresses_raw: String = r.get(1)?;
                let descriptor_raw: Option<String> = r.get(2)?;
                let token: Option<String> = r.get(3)?;
                Ok((host_id, addresses_raw, descriptor_raw, token))
            })
            .unwrap()
            .filter_map(Result::ok)
            .filter_map(|(host_id, addresses_raw, descriptor_raw, token)| {
                let token = token.filter(|t| !t.is_empty())?;
                let addresses: Vec<String> = serde_json::from_str(&addresses_raw).unwrap_or_default();
                let address = addresses.into_iter().next()?;
                let meta: Value = descriptor_raw.as_deref().and_then(|s| serde_json::from_str(s).ok()).unwrap_or(Value::Null);
                let host_name = meta.get("hostName").and_then(Value::as_str).unwrap_or(&host_id).to_string();
                let return_device_id = meta.get("returnDeviceId").and_then(Value::as_str).map(String::from);
                let last_reached_at = meta.get("lastReachedAt").and_then(Value::as_i64);
                let last_error = meta.get("lastError").and_then(Value::as_str).map(String::from);
                Some(StoredPeer { host_id, host_name, address, token, return_device_id, last_reached_at, last_error })
            })
            .collect()
    }

    pub fn peer(&self, host_id: &str) -> Option<StoredPeer> {
        self.peers().into_iter().find(|p| p.host_id == host_id)
    }

    pub fn upsert_peer(&self, peer: &StoredPeer) {
        let addresses = serde_json::json!([peer.address]).to_string();
        let descriptor = serde_json::json!({
            "hostName": peer.host_name,
            "returnDeviceId": peer.return_device_id,
            "lastReachedAt": peer.last_reached_at,
            "lastError": peer.last_error,
        })
        .to_string();
        let _ = self.lock().execute(
            "INSERT INTO peers (host_id, addresses, descriptor, token) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(host_id) DO UPDATE SET addresses = excluded.addresses, descriptor = excluded.descriptor, token = excluded.token",
            params![peer.host_id, addresses, descriptor, peer.token],
        );
    }

    /// An in-flight sync must never recreate a removed link or overwrite a replacement.
    pub fn update_peer_status(&self, peer: &StoredPeer, advertised_address: Option<&str>) -> bool {
        matches!(self.lock().execute(
            "UPDATE peers SET addresses = json_array(coalesce(?8, ?6)), descriptor = json_set(descriptor, '$.hostName', ?1, '$.lastReachedAt', ?2, '$.lastError', ?3)
             WHERE host_id = ?4 AND token = ?5 AND json_extract(addresses, '$[0]') = ?6
             AND json_extract(descriptor, '$.returnDeviceId') IS ?7",
            params![peer.host_name, peer.last_reached_at, peer.last_error, peer.host_id, peer.token, peer.address, peer.return_device_id, advertised_address],
        ), Ok(1))
    }

    pub fn move_return_device(&self, old: &str, new: &str) {
        let _ = self.lock().execute(
            "UPDATE peers SET descriptor = json_set(descriptor, '$.returnDeviceId', ?2)
             WHERE json_extract(descriptor, '$.returnDeviceId') = ?1",
            params![old, new],
        );
    }

    pub fn remove_peer(&self, host_id: &str) -> Option<StoredPeer> {
        let existing = self.peer(host_id);
        let _ = self.lock().execute("DELETE FROM peers WHERE host_id = ?1", [host_id]);
        existing
    }

    // ---- devices ------------------------------------------------------------------------------------------------

    pub fn add_device(&self, id: &str, name: &str, token_hash: &str, scopes: &[String]) {
        let _ = self.lock().execute(
            "INSERT INTO devices (id, name, token_hash, scopes, paired_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, name, token_hash, scopes.join(","), now_ms()],
        );
    }

    /// `(device id, scopes)` for a token hash, marking the device seen.
    pub fn device_for(&self, token_hash: &str) -> Option<(String, Vec<String>)> {
        let connection = self.lock();
        let found: Option<(String, String)> = connection.query_row("SELECT id, scopes FROM devices WHERE token_hash = ?1", [token_hash], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten();
        if let Some((id, _)) = &found {
            let _ = connection.execute("UPDATE devices SET last_seen_at = ?2 WHERE id = ?1", params![id, now_ms()]);
        }
        found.map(|(id, scopes)| (id, scopes.split(',').filter(|s| !s.is_empty()).map(String::from).collect()))
    }

    /// Paired devices; `current` is false here, since only the caller knows which device it is.
    pub fn devices(&self) -> Vec<Device> {
        let connection = self.lock();
        let mut statement =
            connection.prepare("SELECT id, name, scopes, paired_at, last_seen_at, client_kind, client_id FROM devices ORDER BY paired_at").unwrap();
        statement.query_map([], |r| Ok(Device {
            id: r.get(0)?,
            name: r.get(1)?,
            scopes: r.get::<_, String>(2)?.split(',').map(String::from).collect(),
            paired_at: r.get(3)?,
            last_seen_at: r.get(4)?,
            current: false,
            online: false,
            client_kind: r.get::<_, Option<String>>(5)?.and_then(|kind| serde_json::from_value(Value::String(kind)).ok()),
            client_id: r.get(6)?,
            peer_link: false,
        }))
            .unwrap().filter_map(Result::ok).collect()
    }

    /// What a device said it is in its last `host.hello`.
    pub fn set_device_client(&self, id: &str, kind: Option<ClientKind>, client_id: Option<&str>) {
        let kind = kind.and_then(|kind| serde_json::to_value(kind).ok()).and_then(|v| v.as_str().map(String::from));
        let _ = self.lock().execute(
            "UPDATE devices SET client_kind = COALESCE(?2, client_kind), client_id = COALESCE(?3, client_id) WHERE id = ?1",
            params![id, kind, client_id],
        );
    }

    pub fn revoke_device(&self, id: &str) {
        let conn = self.lock();
        // A revoked phone hears nothing more, not even while it is closed.
        let _ = conn.execute("DELETE FROM push_subscriptions WHERE device_id = ?1", [id]);
        let removed = conn.execute("DELETE FROM devices WHERE id = ?1", [id]).unwrap_or(0);
        drop(conn);
        // After the row is gone, so a check that sees the new epoch also sees the revoke. Nothing removed, nothing for
        // an open socket to check again.
        if removed > 0 {
            DEVICES_EPOCH.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    // ---- push subscriptions ---------------------------------------------------------------------------------------

    /// Keeps where a device hears notices. A paired browser has one subscription, so a new one replaces the device's last;
    /// and an endpoint already kept for another device stays that device's, so nobody takes over someone else's notices.
    pub fn save_push_subscription(&self, device_id: &str, subscription: &PushSubscription) {
        let PushSubscription { endpoint, device_id: _, p256dh, auth, vapid_private, vapid_public } = subscription;
        let conn = self.lock();
        let _ = conn.execute("DELETE FROM push_subscriptions WHERE device_id = ?1 AND endpoint != ?2", [device_id, endpoint]);
        let _ = conn.execute(
            "INSERT INTO push_subscriptions (endpoint, device_id, p256dh, auth, vapid_private, vapid_public, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
             vapid_private = excluded.vapid_private, vapid_public = excluded.vapid_public
             WHERE push_subscriptions.device_id = excluded.device_id",
            params![endpoint, device_id, p256dh, auth, vapid_private, vapid_public, now_ms()],
        );
    }

    /// Forgets a subscription; with a device, only if it is that device's.
    pub fn remove_push_subscription_of(&self, device_id: &str, endpoint: &str) {
        let _ = self.lock().execute("DELETE FROM push_subscriptions WHERE endpoint = ?1 AND device_id = ?2", [endpoint, device_id]);
    }

    pub fn remove_push_subscription(&self, endpoint: &str) {
        let _ = self.lock().execute("DELETE FROM push_subscriptions WHERE endpoint = ?1", [endpoint]);
    }

    pub fn push_subscriptions(&self) -> Vec<PushSubscription> {
        let conn = self.lock();
        let Ok(mut statement) = conn.prepare("SELECT endpoint, device_id, p256dh, auth, vapid_private, vapid_public FROM push_subscriptions") else {
            return Vec::new();
        };
        statement
            .query_map([], |r| {
                Ok(PushSubscription { endpoint: r.get(0)?, device_id: r.get(1)?, p256dh: r.get(2)?, auth: r.get(3)?, vapid_private: r.get(4)?, vapid_public: r.get(5)? })
            })
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    // ---- usage windows ------------------------------------------------------------------------------------------

    pub fn save_usage_window(&self, harness: &str, id: &str, label: &str, used_pct: Option<f32>, resets_at: Option<i64>, duration: Option<u32>) {
        let _ = self.lock().execute(
            "INSERT INTO usage_windows (harness, window_id, label, used_pct, resets_at, window_duration_mins, checked_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(harness, window_id) DO UPDATE SET label = excluded.label, used_pct = excluded.used_pct, resets_at = excluded.resets_at,
             window_duration_mins = excluded.window_duration_mins, checked_at = excluded.checked_at",
            params![harness, id, label, used_pct, resets_at, duration, now_ms()],
        );
    }

    /// A complete reading replaces the previous model groups together. Keep the last reading on failure.
    pub fn replace_usage_windows(&self, harness: &str, rows: &[StoredWindow]) -> rusqlite::Result<()> {
        let mut connection = self.lock();
        let tx = connection.transaction()?;
        tx.execute("DELETE FROM usage_windows WHERE harness = ?1", [harness])?;
        for row in rows {
            tx.execute(
                "INSERT INTO usage_windows (harness, window_id, label, used_pct, resets_at, window_duration_mins, checked_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![harness, row.id, row.label, row.used_pct, row.resets_at, row.duration_mins, row.checked_at],
            )?;
        }
        tx.commit()
    }

    pub fn usage_windows(&self) -> Vec<StoredWindow> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT harness, window_id, label, used_pct, resets_at, window_duration_mins, checked_at FROM usage_windows").unwrap();
        statement.query_map([], |r| Ok(StoredWindow {
            harness: r.get(0)?,
            id: r.get(1)?,
            label: r.get(2)?,
            used_pct: r.get(3)?,
            resets_at: r.get(4)?,
            duration_mins: r.get(5)?,
            checked_at: r.get(6)?,
        })).unwrap().filter_map(Result::ok).collect()
    }
}

fn excerpt_around(text: &str, approx_char_pos: usize, max_chars: usize) -> String {
    let clean: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let total = clean.chars().count();
    if total <= max_chars {
        return clean;
    }
    let half = max_chars / 2;
    let start = approx_char_pos.saturating_sub(half).min(total.saturating_sub(max_chars));
    let slice: String = clean.chars().skip(start).take(max_chars).collect();
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.push_str(slice.trim());
    if start + max_chars < total {
        out.push('…');
    }
    out
}

fn migrate(connection: &mut Connection) -> Result<(), String> {
    connection.execute_batch("CREATE TABLE IF NOT EXISTS migrations (ordinal INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)")
        .map_err(|e| e.to_string())?;
    let applied: Vec<(i64, String)> = {
        let mut statement = connection.prepare("SELECT ordinal, name FROM migrations ORDER BY ordinal").map_err(|e| e.to_string())?;
        statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?.filter_map(Result::ok).collect()
    };
    for (ordinal, name) in &applied {
        match MIGRATIONS.get(*ordinal as usize - 1) {
            Some((known, _)) if known == name => {}
            Some((known, _)) => return Err(format!("The database's migration {ordinal} is {name}, but this build's is {known}. Refusing to open it.")),
            None => return Err(format!("The database was written by a newer m4code (migration {name}). Update m4code to open it.")),
        }
    }
    for (index, (name, sql)) in MIGRATIONS.iter().enumerate().skip(applied.len()) {
        let tx = connection.transaction().map_err(|e| e.to_string())?;
        tx.execute_batch(sql).map_err(|e| format!("Migration {name} failed: {e}"))?;
        tx.execute("INSERT INTO migrations (ordinal, name, applied_at) VALUES (?1, ?2, ?3)", params![index as i64 + 1, name, now_ms()]).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ThreadStatus;

    #[test]
    fn a_turn_keeps_its_place_until_a_rewind_cuts_it_off() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("state.sqlite")).unwrap();
        let first = db.start_run("t", "claude", None, None, None, Some(0));
        db.end_run(first, "completed", None, None);
        let _old = db.start_run("t", "claude", None, None, None, None);
        let second = db.start_run("t", "claude", None, None, None, Some(4));
        let spans = db.turn_spans("t");
        assert_eq!(spans.iter().map(|span| span.entry_index).collect::<Vec<_>>(), vec![0, 4], "a run with no place was listed");
        assert!(spans[0].ended_at.is_some() && spans[1].ended_at.is_none());
        db.unplace_runs_from("t", 4);
        assert_eq!(db.turn_spans("t").len(), 1, "a turn past the cut kept its place");
        db.end_run(second, "cancelled", None, None);
    }

    #[test]
    fn a_revoked_device_stops_hearing_push_notices() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("state.sqlite")).unwrap();
        let subscription = |endpoint: &str| PushSubscription {
            endpoint: endpoint.into(),
            device_id: String::new(),
            p256dh: vec![4; 65],
            auth: vec![1; 16],
            vapid_private: vec![2; 32],
            vapid_public: vec![4; 65],
        };
        db.add_device("phone", "Phone", "hash-a", &[]);
        db.add_device("tablet", "Tablet", "hash-b", &[]);
        db.save_push_subscription("phone", &subscription("https://push.example/phone"));
        db.save_push_subscription("tablet", &subscription("https://push.example/tablet"));
        // Another device cannot drop a subscription that is not its own, nor claim it.
        db.remove_push_subscription_of("tablet", "https://push.example/phone");
        db.save_push_subscription("tablet", &subscription("https://push.example/phone"));
        assert_eq!(db.push_subscriptions().len(), 1, "the tablet's claim replaced its own subscription");
        db.save_push_subscription("tablet", &subscription("https://push.example/tablet"));
        // A device keeps one subscription: a new one replaces its last.
        db.save_push_subscription("phone", &subscription("https://push.example/phone-2"));
        db.save_push_subscription("phone", &subscription("https://push.example/phone"));
        assert_eq!(db.push_subscriptions().len(), 2);

        db.revoke_device("phone");
        let left: Vec<_> = db.push_subscriptions().into_iter().map(|s| s.endpoint).collect();
        assert_eq!(left, vec!["https://push.example/tablet".to_string()]);
    }

    #[test]
    fn a_reordered_ledger_refuses_to_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        drop(Db::open(&path).unwrap());
        let connection = Connection::open(&path).unwrap();
        connection.execute("UPDATE migrations SET name = 'something_else' WHERE ordinal = 1", []).unwrap();
        drop(connection);
        let error = Db::open(&path).err().unwrap();
        assert!(error.contains("Refusing to open"), "{error}");
    }

    #[test]
    fn a_newer_database_refuses_to_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        drop(Db::open(&path).unwrap());
        Connection::open(&path).unwrap().execute("INSERT INTO migrations VALUES (99, '0099_future', 0)", []).unwrap();
        assert!(Db::open(&path).err().unwrap().contains("newer m4code"));
    }

    #[test]
    fn close_migration_preserves_old_rows_and_rewrites_replicas() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let mut connection = Connection::open(&path).unwrap();
        connection.execute_batch("CREATE TABLE migrations (ordinal INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)").unwrap();
        for (index, (name, sql)) in MIGRATIONS.iter().enumerate().take(18) {
            let tx = connection.transaction().unwrap();
            tx.execute_batch(sql).unwrap();
            tx.execute("INSERT INTO migrations (ordinal, name, applied_at) VALUES (?1, ?2, 0)", params![index as i64 + 1, name]).unwrap();
            tx.commit().unwrap();
        }
        connection.execute_batch(r#"
            INSERT INTO threads (id, cwd, title, harness, status, created_at, last_activity, archived_at)
            VALUES ('t', '/w', 'Old', 'claude', 'closed', 1, 2, 42);
            INSERT INTO settings_kv (scope, path, value) VALUES
                ('environment', 'settings', '{"auto_archive_github":false}'),
                ('sync', 'auto_archive_github', '{"value":false}');
            INSERT INTO archive_changes (owner, id, data) VALUES
                ('peer', 't', '{"hostId":"peer","id":"t","guard":1,"order":1,"op":"old","archivedAt":42,"lastActivity":2}');
            INSERT INTO session_replicas (owner, id, data) VALUES
                ('peer', 't', '{"summary":{"id":"t","status":"closed","archivedAt":42},"decision":{"archivedAt":null}}');
            UPDATE session_versions SET decision = '{"hostId":"peer","id":"t","guard":1,"order":1,"op":"old","archivedAt":42,"lastActivity":2}' WHERE id = 't';
        "#).unwrap();
        drop(connection);

        let db = Db::open(&path).unwrap();
        let thread = db.thread("t").unwrap();
        assert_eq!(thread.closed_at, Some(42));
        assert_eq!(thread.status, ThreadStatus::Stopped);
        let settings = db.setting("environment", "settings").unwrap();
        assert_eq!(settings["auto_close_github"], serde_json::json!(false));
        assert!(settings.get("auto_archive_github").is_none());
        assert!(db.setting("sync", "auto_close_github").is_some());
        assert!(db.setting("sync", "auto_archive_github").is_none());

        let connection = db.lock();
        let change: String = connection.query_row("SELECT data FROM close_changes WHERE owner = 'peer' AND id = 't'", [], |r| r.get(0)).unwrap();
        let change: Value = serde_json::from_str(&change).unwrap();
        assert_eq!(change["closedAt"], serde_json::json!(42));
        assert!(change.get("archivedAt").is_none());
        let decision: String = connection.query_row("SELECT decision FROM session_versions WHERE id = 't'", [], |r| r.get(0)).unwrap();
        let decision: Value = serde_json::from_str(&decision).unwrap();
        assert_eq!(decision["closedAt"], serde_json::json!(42));
        assert!(decision.get("archivedAt").is_none());
        let replica: String = connection.query_row("SELECT data FROM session_replicas WHERE owner = 'peer' AND id = 't'", [], |r| r.get(0)).unwrap();
        let replica: Value = serde_json::from_str(&replica).unwrap();
        assert_eq!(replica["summary"]["closedAt"], serde_json::json!(42));
        assert_eq!(replica["summary"]["status"], serde_json::json!("stopped"));
        assert_eq!(replica["decision"]["closedAt"], Value::Null);
        assert!(replica["summary"].get("archivedAt").is_none());
        assert!(replica["decision"].get("archivedAt").is_none());
        let triggers: i64 = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('github_closed','session_updated','session_guard','forget_replicas')",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(triggers, 4);
        drop(connection);

        db.lock().execute(
            "INSERT INTO threads (id, cwd, title, harness, created_at, last_activity) VALUES ('new', '/w', 'New', 'claude', 1, 1)",
            [],
        ).unwrap();
        assert_eq!(db.thread("new").unwrap().status, ThreadStatus::Stopped);
    }

    #[test]
    fn a_command_id_runs_once_and_a_retry_returns_its_result() {
        let db = Db::in_memory();
        assert!(db.claim_command("c1", Some("t1")), "the first call takes the id");
        assert!(!db.claim_command("c1", Some("t1")), "a second call with the same id does not");
        assert!(db.command_pending("c1"));
        assert_eq!(db.receipt("c1"), None, "a claim is not a result");
        let first = db.commit_command("c1", Some("t1"), "thread.renamed", &serde_json::json!({"title": "a"}), &serde_json::json!({"ok": 1})).unwrap();
        assert_eq!(db.receipt("c1"), Some((first, serde_json::json!({"ok": 1}))));
        assert!(!db.command_pending("c1"));
        assert!(!db.claim_command("c1", Some("t1")), "a finished command keeps its id");
    }

    #[test]
    fn a_messages_files_stay_with_its_entry_until_it_is_cut() {
        let db = Db::in_memory();
        db.insert_thread(&ThreadSummary { id: "t".into(), cwd: "/w".into(), ..Default::default() }).unwrap();
        db.set_entry_attachments("t", 0, &["b".into(), "a".into()]);
        db.set_entry_attachments("t", 4, &["c".into()]);
        assert_eq!(db.entry_attachments("t", 0), ["b", "a"]);
        db.save_entries("t", &[], 4);
        assert_eq!((db.entry_attachments("t", 0).len(), db.entry_attachments("t", 4).len()), (2, 0));
    }

    #[test]
    fn a_fork_keeps_its_files_when_the_session_it_came_from_is_deleted() {
        let db = Db::in_memory();
        for id in ["source", "fork"] {
            db.insert_thread(&ThreadSummary { id: id.into(), cwd: "/w".into(), ..Default::default() }).unwrap();
        }
        for id in ["a", "b", "late"] {
            db.add_attachment(id, &format!("sha-{id}"), "a.png", "image/png", 1);
            db.claim_attachment(id, "source");
        }
        db.set_entry_attachments("source", 0, &["b".into(), "a".into()]);
        db.set_entry_attachments("source", 4, &["late".into()]);
        db.copy_entry_attachments("source", "fork", 4);
        db.delete_thread("source");
        let shas: Vec<_> = db.entry_attachments("fork", 0).iter().map(|id| db.attachment_sha(id)).collect();
        assert_eq!(shas, [Some("sha-b".to_string()), Some("sha-a".to_string())]);
        assert!(db.entry_attachments("fork", 4).is_empty(), "past where the fork was cut");
    }

    #[test]
    fn two_writers_of_a_threads_metadata_keep_each_others_keys() {
        let db = std::sync::Arc::new(Db::in_memory());
        db.insert_thread(&ThreadSummary { id: "t".into(), cwd: "/w".into(), ..Default::default() }).unwrap();
        std::thread::scope(|scope| {
            for key in ["a", "b"] {
                let db = db.clone();
                scope.spawn(move || for _ in 0..200 {
                    db.update_thread_meta("t", |meta| meta[key] = serde_json::json!(meta[key].as_i64().unwrap_or(0) + 1));
                });
            }
        });
        assert_eq!(db.thread_meta("t"), serde_json::json!({"a": 200, "b": 200}));
    }

    #[test]
    fn old_results_of_commands_about_no_thread_are_pruned() {
        let db = Db::in_memory();
        for (id, thread) in [("free", None), ("owned", Some("t"))] {
            assert!(db.claim_command(id, thread));
            db.commit_command(id, thread, "k", &Value::Null, &serde_json::json!(1)).unwrap();
        }
        assert!(db.claim_command("open", None));
        db.prune_receipts(now_ms() + 1);
        assert!(db.receipt("free").is_none() && db.receipt("owned").is_some() && db.command_pending("open"));
        db.release_all_commands();
        assert!(!db.command_pending("open") && db.receipt("owned").is_some());
    }

    #[test]
    fn a_claim_whose_call_failed_is_free_for_a_retry() {
        let db = Db::in_memory();
        assert!(db.claim_command("c", None));
        db.release_command("c");
        assert!(!db.command_pending("c"));
        assert!(db.claim_command("c", None));
    }

    #[test]
    fn each_write_touches_only_its_own_columns() {
        let db = Db::in_memory();
        let thread = ThreadSummary { id: "t".into(), cwd: "/w".into(), title: "New session".into(), status: ThreadStatus::Idle, ..Default::default() };
        db.insert_thread(&thread).unwrap();
        // A triage during a turn: the actor writes status and usage, the client pins and renames.
        db.set_status("t", ThreadStatus::Working, Some("running"), false).then_some(()).unwrap();
        db.set_stamp("t", Stamp::Pinned, Some(7));
        db.set_title_if("t", "New session", "a better name").then_some(()).unwrap();
        db.add_usage("t", 30, Some(0.5));
        db.add_usage("t", 12, None);
        db.set_context("t", Some(ContextUse { used: 400, size: 800 }));
        db.touch_activity("t", 99);
        let row = db.thread("t").unwrap();
        assert_eq!(row.status, ThreadStatus::Working);
        assert_eq!(row.status_reason.as_deref(), Some("running"));
        assert_eq!(row.pinned_at, Some(7), "the pin survived the actor's write");
        assert_eq!(row.title, "a better name");
        assert_eq!(row.tokens, 42);
        assert_eq!(row.cost_usd, Some(0.5));
        assert_eq!(row.context, Some(ContextUse { used: 400, size: 800 }));
        assert_eq!(row.last_activity, 99);
        assert_eq!(row.closed_at, None, "a write of one stamp leaves the others alone");
    }

    #[test]
    fn a_generated_title_does_not_undo_a_rename() {
        let db = Db::in_memory();
        let thread = ThreadSummary { id: "t".into(), cwd: "/w".into(), title: "New session".into(), ..Default::default() };
        db.insert_thread(&thread).unwrap();
        assert!(db.set_title_if("t", "New session", "the cut"));
        assert!(db.set_title("t", "my own name"));
        assert!(!db.set_title_if("t", "the cut", "the model's name"), "a rename in between wins");
        assert_eq!(db.thread("t").unwrap().title, "my own name");
    }

    #[test]
    fn starting_a_turn_wakes_a_snoozed_closed_thread() {
        let db = Db::in_memory();
        let thread = ThreadSummary { id: "t".into(), cwd: "/w".into(), title: "x".into(), ..Default::default() };
        db.insert_thread(&thread).unwrap();
        db.set_stamp("t", Stamp::Snoozed, Some(5_000));
        db.set_stamp("t", Stamp::Closed, Some(4_000));
        db.set_status("t", ThreadStatus::Working, None, true);
        let row = db.thread("t").unwrap();
        assert_eq!((row.snoozed_until, row.closed_at), (None, None));
    }

    #[test]
    fn entries_round_trip_and_truncate() {
        let db = Db::in_memory();
        let entries = [Entry::User("hi".into()), Entry::Agent("hello".into()), Entry::Agent("more".into())];
        db.save_entries("t", &entries.iter().enumerate().collect::<Vec<_>>(), 3);
        assert_eq!(db.entries("t"), entries);
        db.save_entries("t", &[(1, &Entry::Agent("changed".into()))], 2);
        assert_eq!(db.entries("t"), [Entry::User("hi".into()), Entry::Agent("changed".into())]);
    }

    #[test]
    fn an_entry_keeps_how_it_arrived_across_later_saves() {
        let db = Db::in_memory();
        let entries = [Entry::User("steered".into()), Entry::Agent("ok".into())];
        let origins = std::collections::BTreeMap::from([(0, EntryOrigin::Steer)]);
        db.save_entries_with_origins("t", &entries.iter().enumerate().collect::<Vec<_>>(), 2, &origins);
        // A later save that names no origins (an agent message growing) leaves the one stored alone.
        db.save_entries("t", &[(0, &entries[0]), (1, &Entry::Agent("ok, more".into()))], 2);
        assert_eq!(db.entry_origins("t"), [Some(EntryOrigin::Steer), None]);

        let queued = QueuedMessage { id: "q".into(), text: "hi".into(), attachments: vec![], created_at: 1,
            origin: Some(EntryOrigin::Session { id: "s".into(), title: "Other".into() }) };
        db.enqueue("t", &queued);
        assert_eq!(db.queued("t"), [queued]);
    }

    #[test]
    fn a_queued_message_keeps_its_attachments_past_their_expiry() {
        let db = Db::in_memory();
        for id in ["queued", "handoff", "loose"] {
            db.add_attachment(id, id, "a.png", "image/png", 1);
        }
        db.lock().execute("UPDATE attachments SET expires_at = 0", []).unwrap();
        let message = |id: &str, attachment: &str| QueuedMessage { id: id.into(), text: "hi".into(), attachments: vec![attachment.into()], created_at: 1, origin: None };
        db.enqueue("t", &message("q", "queued"));
        let target = crate::protocol::HandoffTarget { harness: crate::harness::Harness::Codex, model: None, effort: None };
        db.add_pending_handoff("t", &message("h", "handoff"), &target);
        let mut kept = db.sweep_attachments();
        kept.sort();
        assert_eq!(kept, ["handoff", "queued"]);
        assert_eq!(db.pending_handoffs().len(), 1);
        db.remove_pending_handoff("h");
        assert!(db.pending_handoffs().is_empty());
    }

    #[test]
    fn promoting_a_queued_message_puts_it_first() {
        let db = Db::in_memory();
        for (id, at) in [("a", 5), ("b", 6), ("c", 7)] {
            db.enqueue("t", &QueuedMessage { id: id.into(), text: id.into(), attachments: vec![], created_at: at, origin: None });
        }
        db.promote_queued("t", "c");
        assert_eq!(db.queued("t").iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["c", "a", "b"]);
    }

    #[test]
    fn deleting_a_thread_takes_its_rows() {
        let db = Db::in_memory();
        let thread = ThreadSummary { id: "t".into(), cwd: "/w".into(), title: "x".into(), status: ThreadStatus::Idle, ..Default::default() };
        db.insert_thread(&thread).unwrap();
        db.save_entries("t", &[(0, &Entry::User("hi".into()))], 1);
        db.commit_command("c", Some("t"), "k", &Value::Null, &Value::Null).unwrap();
        db.delete_thread("t");
        assert!(db.thread("t").is_none());
        assert!(db.entries("t").is_empty());
        assert!(db.receipt("c").is_none());
    }

    #[test]
    fn attached_github_items_deduplicate_update_detach_and_cap() {
        let db = Db::in_memory();
        let thread = ThreadSummary { id: "t".into(), cwd: "/w".into(), title: "x".into(), status: ThreadStatus::Idle, ..Default::default() };
        db.insert_thread(&thread).unwrap();

        let issue = AttachedGithub { repo: None, pull: false, number: 5, title: None, state: None };
        let pr = AttachedGithub { repo: None, pull: true, number: 5, title: None, state: None };
        let other = AttachedGithub { repo: Some("Org/Repo".into()), pull: false, number: 5, title: None, state: None };
        assert!(db.attach_github("t", &issue));
        assert!(!db.attach_github("t", &issue), "same issue twice");
        assert!(db.attach_github("t", &pr), "pull request with same number is distinct");
        assert!(db.attach_github("t", &other));
        assert!(
            !db.attach_github("t", &AttachedGithub { repo: Some("org/repo".into()), pull: false, number: 5, title: None, state: None }),
            "repository names ignore case"
        );
        assert!(db.set_github_status("t", None, false, 5, "Fix build", GithubState::Open));
        assert!(!db.set_github_status("t", None, false, 5, "Fix build", GithubState::Open), "unchanged status is a no-op");
        assert!(db.set_github_status("t", None, false, 5, "Fix build", GithubState::Closed));
        assert!(db.detach_github("t", Some("org/repo"), false, 5));

        let items = db.attached_github("t");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title.as_deref(), Some("Fix build"));
        assert_eq!(items[0].state, Some(GithubState::Closed));

        for n in 10..35 {
            db.attach_github("t", &AttachedGithub { repo: None, pull: false, number: n, title: None, state: None });
        }
        assert_eq!(db.attached_github("t").len(), Db::MAX_ATTACHED_GITHUB);

        db.delete_thread("t");
        assert!(db.attached_github("t").is_empty());
    }

    #[test]
    fn recent_threads_includes_closed_top_level_and_excludes_subagents() {
        let db = Db::in_memory();
        db.insert_thread(&ThreadSummary { id: "active".into(), cwd: "/w".into(), title: "Active".into(), last_activity: 30, ..Default::default() }).unwrap();
        db.insert_thread(&ThreadSummary { id: "closed".into(), cwd: "/w".into(), title: "Closed".into(), last_activity: 20, ..Default::default() }).unwrap();
        db.set_stamp("closed", Stamp::Closed, Some(50));
        db.insert_thread(&ThreadSummary { id: "child".into(), cwd: "/w".into(), title: "Child".into(), last_activity: 40, parent_id: Some("active".into()), ..Default::default() }).unwrap();

        let ids: Vec<String> = db.recent_threads(10).into_iter().map(|t| t.id).collect();
        assert_eq!(ids, vec!["active", "closed"]);
    }

    #[test]
    fn a_device_keeps_what_its_client_said_it_is() {
        let db = Db::in_memory();
        db.add_device("d", "Safari on iPhone", "hash", &[]);
        db.set_device_client("d", Some(ClientKind::Mobile), Some("client-1"));
        // A hello that names neither leaves both alone.
        db.set_device_client("d", None, None);
        let device = db.devices().pop().unwrap();
        assert_eq!(device.client_kind, Some(ClientKind::Mobile));
        assert_eq!(device.client_id.as_deref(), Some("client-1"));
    }
}
