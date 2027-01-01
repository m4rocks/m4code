/** Each entry runs once, in order, inside the transaction that records it. Never edit or reorder one. */
export const MIGRATIONS: ReadonlyArray<readonly [name: string, sql: string]> = [
  ["0001_initial", `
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
    `],
  // Migrations are append-only, so the table the schedules feature created stays in `0001` and goes here.
  ["0002_drop_scheduled", `DROP TABLE IF EXISTS scheduled;`],
  ["0003_thread_position", `ALTER TABLE threads ADD COLUMN position INTEGER;`],
  ["0004_entry_timestamps", `ALTER TABLE thread_items ADD COLUMN created_at INTEGER;`],
  ["0005_entry_origins", `ALTER TABLE thread_items ADD COLUMN origin TEXT; ALTER TABLE queued_messages ADD COLUMN origin TEXT;`],
  ["0006_run_entry_index", `ALTER TABLE runs ADD COLUMN entry_index INTEGER;`],
  ["0007_thread_github", `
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
        `],
  ["0008_thread_native", `ALTER TABLE threads ADD COLUMN native INTEGER NOT NULL DEFAULT 0;`],
  // Where each paired browser hears notices while it is closed (`host::push`). The VAPID key is the browser's own,
  // shared with every host it pairs with, so it lives beside the subscription it signs for.
  ["0009_push_subscriptions", `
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
        `],
  // What a paired client says it is in `host.hello`: its kind, and the id it keeps across every host it pairs with,
  // so a map of the whole network draws it once.
  ["0010_device_client", `ALTER TABLE devices ADD COLUMN client_kind TEXT; ALTER TABLE devices ADD COLUMN client_id TEXT;`],
  ["0011_merge_settled_into_archived", `UPDATE threads SET archived_at = COALESCE(archived_at, settled_at), settled_at = NULL WHERE settled_at IS NOT NULL;`],
  ["0012_thread_links", `
        CREATE TABLE thread_links (
            thread_a TEXT NOT NULL,
            thread_b TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (thread_a, thread_b)
        ) WITHOUT ROWID;
        CREATE INDEX thread_links_b ON thread_links(thread_b);
        `],
  // Do not start a cleanup turn retroactively for sessions already settled before this upgrade.
  ["0013_session_automation", `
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
    `],
  // An item that was already closed when attached must not trigger cleanup or automatic archiving on its own.
  ["0014_github_seen_open", `
        ALTER TABLE thread_github ADD COLUMN seen_open INTEGER NOT NULL DEFAULT 0;
        UPDATE thread_github SET seen_open = 1 WHERE state = 'open';
    `],
  ["0015_intelligence", `
        CREATE TABLE observations (id TEXT PRIMARY KEY, at INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX observations_time ON observations(at DESC);
    `],
  ["0016_session_replicas", `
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
    `],
  ["0017_pending_handoffs", `
        CREATE TABLE pending_handoffs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, message TEXT NOT NULL, target TEXT NOT NULL);
    `],
  ["0018_entry_attachments", `
        CREATE TABLE entry_attachments (
            thread_id TEXT NOT NULL, position INTEGER NOT NULL, ordinal INTEGER NOT NULL, attachment_id TEXT NOT NULL,
            PRIMARY KEY (thread_id, position, ordinal)
        );
    `],
  ["0019_close_sessions", `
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
    `],
  // A message for another harness waits in the queue like any other, and names the harness itself.
  ["0020_queued_handoffs", `
        ALTER TABLE queued_messages ADD COLUMN handoff TEXT;
        INSERT OR IGNORE INTO queued_messages (id, thread_id, text, attachments, created_at, origin, handoff)
            SELECT id, thread_id, json_extract(message, '$.text'), json_extract(message, '$.attachments'),
                json_extract(message, '$.createdAt'), json_extract(message, '$.origin'), target
            FROM pending_handoffs ORDER BY rowid;
        DROP TABLE pending_handoffs;
    `],
  // The linked desktop a device's pairing code was made for.
  ["0021_device_peer", `ALTER TABLE devices ADD COLUMN peer_id TEXT;`],
  // The computer whose own calls a device carries, as opposed to its window or a phone.
  ["0022_device_host", `
        ALTER TABLE devices ADD COLUMN host_id TEXT;
        UPDATE devices SET host_id = (SELECT host_id FROM peers WHERE json_extract(peers.descriptor, '$.returnDeviceId') = devices.id);
    `],
  // Terminals a host saved on its way out, to respawn at the next start when auto-resume is on.
  ["0023_saved_terminals", `
        CREATE TABLE saved_terminals (
            id TEXT PRIMARY KEY,
            owner_key TEXT NOT NULL,
            client_terminal_id TEXT,
            cwd TEXT NOT NULL,
            cols INTEGER NOT NULL,
            rows INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            ring TEXT NOT NULL,
            partial_front INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            last_activity_at INTEGER NOT NULL,
            saved_at INTEGER NOT NULL
        );
    `],
  // Secondary indexes for hot queries and command-receipt request binding.
  ["0024_indexes_and_receipt_binding", `
        ALTER TABLE command_receipts ADD COLUMN method TEXT;
        ALTER TABLE command_receipts ADD COLUMN caller TEXT;
        ALTER TABLE command_receipts ADD COLUMN fingerprint TEXT;
        CREATE INDEX IF NOT EXISTS runs_thread_id ON runs(thread_id, id);
        CREATE INDEX IF NOT EXISTS runs_running ON runs(status) WHERE status = 'running';
        CREATE INDEX IF NOT EXISTS queued_messages_thread_state ON queued_messages(thread_id, state, created_at);
        CREATE INDEX IF NOT EXISTS queued_messages_queued ON queued_messages(state) WHERE state = 'queued';
        CREATE INDEX IF NOT EXISTS threads_parent_activity ON threads(parent_id, last_activity DESC);
        CREATE INDEX IF NOT EXISTS threads_active_status ON threads(status) WHERE status IN ('working', 'starting', 'needsYou', 'idle', 'limited');
        CREATE INDEX IF NOT EXISTS threads_snoozed ON threads(snoozed_until) WHERE snoozed_until IS NOT NULL;
        CREATE INDEX IF NOT EXISTS command_receipts_thread ON command_receipts(thread_id);
        CREATE INDEX IF NOT EXISTS attachments_thread ON attachments(thread_id);
        CREATE INDEX IF NOT EXISTS events_at ON events(at);
    `],
  // Sessions whose agent may write only in its project.
  ["0025_project_only", `ALTER TABLE threads ADD COLUMN project_only INTEGER NOT NULL DEFAULT 0;`],
];
