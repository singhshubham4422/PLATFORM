//! Local SQLite store for the student workspace.
//!
//! Holds drafts, the sync outbox, notes, course-package metadata and sync cursors in
//! `<app data dir>/platform.db`. Authentication secrets are NOT stored here (they live in the
//! OS credential vault). The server stays authoritative for grades and submission status.
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

pub struct Store(pub Mutex<Connection>);

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackRow {
    pub pack_id: String,
    pub kind: String,
    pub course_id: String,
    pub assessment_id: Option<String>,
    pub version: i64,
    pub title: String,
    pub path: String,
    pub sha256: String,
    pub manifest_json: String,
    pub installed_at: String,
}

pub fn packs_list(conn: &Connection) -> rusqlite::Result<Vec<PackRow>> {
    let mut s=conn.prepare("SELECT pack_id,kind,course_id,assessment_id,version,title,path,sha256,manifest_json,installed_at FROM packs ORDER BY title COLLATE NOCASE")?;
    s.query_map([], |r| {
        Ok(PackRow {
            pack_id: r.get(0)?,
            kind: r.get(1)?,
            course_id: r.get(2)?,
            assessment_id: r.get(3)?,
            version: r.get(4)?,
            title: r.get(5)?,
            path: r.get(6)?,
            sha256: r.get(7)?,
            manifest_json: r.get(8)?,
            installed_at: r.get(9)?,
        })
    })?
    .collect()
}
pub fn packs_get(conn: &Connection, id: &str) -> rusqlite::Result<Option<PackRow>> {
    conn.query_row("SELECT pack_id,kind,course_id,assessment_id,version,title,path,sha256,manifest_json,installed_at FROM packs WHERE pack_id=?1",[id],|r|Ok(PackRow{pack_id:r.get(0)?,kind:r.get(1)?,course_id:r.get(2)?,assessment_id:r.get(3)?,version:r.get(4)?,title:r.get(5)?,path:r.get(6)?,sha256:r.get(7)?,manifest_json:r.get(8)?,installed_at:r.get(9)?})).optional()
}
pub fn packs_put(conn: &Connection, p: &PackRow) -> rusqlite::Result<()> {
    conn.execute("INSERT OR REPLACE INTO packs(pack_id,kind,course_id,assessment_id,version,title,path,sha256,manifest_json,installed_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![p.pack_id,p.kind,p.course_id,p.assessment_id,p.version,p.title,p.path,p.sha256,p.manifest_json,p.installed_at])?;
    Ok(())
}
pub fn packs_remove(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM packs WHERE pack_id=?1", [id])
}

/// Ordered, append-only migrations. Never edit a released entry; add a new one.
const MIGRATIONS: &[(i64, &str)] = &[
    (
        1,
        r#"
    CREATE TABLE code_drafts (
        question_id   TEXT NOT NULL,
        assignment_id TEXT NOT NULL DEFAULT '',
        language_id   TEXT NOT NULL,
        source_text   TEXT NOT NULL,
        revision      INTEGER NOT NULL DEFAULT 1,
        updated_at    TEXT NOT NULL,
        synced        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (question_id, assignment_id, language_id)
    );
    CREATE TABLE outbox (
        operation_id    TEXT PRIMARY KEY,
        operation_type  TEXT NOT NULL CHECK (operation_type IN ('EVENT','SNAPSHOT','SUBMISSION')),
        entity_id       TEXT,
        payload_json    TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        attempt_count   INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error_code TEXT,
        sync_state      TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_state IN ('PENDING','FAILED_PERMANENT'))
    );
    CREATE INDEX idx_outbox_due ON outbox (operation_type, sync_state, next_attempt_at, created_at);
    CREATE TABLE local_notes (
        note_id     TEXT PRIMARY KEY,
        course_id   TEXT,
        resource_id TEXT,
        body        TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        sync_state  TEXT NOT NULL DEFAULT 'LOCAL'
    );
    CREATE TABLE course_cache (
        course_id       TEXT PRIMARY KEY,
        package_version INTEGER NOT NULL,
        manifest_json   TEXT NOT NULL,
        downloaded_at   TEXT NOT NULL
    );
    CREATE TABLE sync_cursors (
        stream_name  TEXT PRIMARY KEY,
        cursor_value TEXT,
        updated_at   TEXT NOT NULL
    );
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    "#,
    ),
    (
        2,
        r#"
    CREATE TABLE runtimes (
        language TEXT NOT NULL,
        version TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        installed_at TEXT NOT NULL,
        PRIMARY KEY (language, version)
    );
    "#,
    ),
    (
        3,
        r#"
    CREATE TABLE packs (
        pack_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        course_id TEXT,
        assessment_id TEXT,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        installed_at TEXT NOT NULL
    );
    "#,
    ),
    (
        4,
        // Phase 05 (C7). `device_id` and `sync_error` on attempts are ADDED BY PHASE 05.
        r#"
    CREATE TABLE device (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        device_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        monotonic_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY,
        pack_id TEXT NOT NULL,
        question_id TEXT NOT NULL,
        assessment_id TEXT,
        language TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('RUN','SUBMIT')),
        source TEXT NOT NULL,
        source_sha256 TEXT NOT NULL,
        verdict TEXT NOT NULL,
        passed INTEGER NOT NULL,
        total INTEGER NOT NULL,
        total_time_ms INTEGER NOT NULL,
        results_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        monotonic_seq INTEGER NOT NULL,
        signature TEXT,
        device_id TEXT NOT NULL,
        synced_at TEXT,
        sync_error TEXT
    );
    CREATE INDEX idx_attempts_question ON attempts (pack_id, question_id, finished_at);
    CREATE INDEX idx_attempts_due ON attempts (mode, synced_at, sync_error, monotonic_seq);
    CREATE TABLE activity_events (
        event_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        batch_id TEXT
    );
    CREATE INDEX idx_activity_pending ON activity_events (batch_id, seq);
    CREATE TABLE activity_batches (
        batch_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        event_count INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        gz BLOB,
        uploaded_at TEXT
    );
    "#,
    ),
    (
        5,
        r#"
    CREATE TABLE quarantine_unowned (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_table TEXT NOT NULL,
        row_json TEXT NOT NULL,
        quarantined_at TEXT NOT NULL
    );

    -- Quarantine all unowned rows from legacy device-wide tables so they are never assigned to the next user.
    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'code_drafts', json_object('question_id', question_id, 'assignment_id', assignment_id, 'language_id', language_id, 'source_text', source_text, 'revision', revision, 'updated_at', updated_at, 'synced', synced), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM code_drafts;

    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'outbox', json_object('operation_id', operation_id, 'operation_type', operation_type, 'entity_id', entity_id, 'payload_json', payload_json, 'created_at', created_at, 'attempt_count', attempt_count, 'next_attempt_at', next_attempt_at, 'last_error_code', last_error_code, 'sync_state', sync_state), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM outbox;

    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'local_notes', json_object('note_id', note_id, 'course_id', course_id, 'resource_id', resource_id, 'body', body, 'updated_at', updated_at, 'sync_state', sync_state), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM local_notes;

    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'course_cache', json_object('course_id', course_id, 'package_version', package_version, 'manifest_json', manifest_json, 'downloaded_at', downloaded_at), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM course_cache;

    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'sync_cursors', json_object('stream_name', stream_name, 'cursor_value', cursor_value, 'updated_at', updated_at), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM sync_cursors;

    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'attempts', json_object('attempt_id', attempt_id, 'pack_id', pack_id, 'question_id', question_id, 'assessment_id', assessment_id, 'language', language, 'mode', mode, 'source', source, 'source_sha256', source_sha256, 'verdict', verdict, 'passed', passed, 'total', total, 'total_time_ms', total_time_ms, 'results_json', results_json, 'started_at', started_at, 'finished_at', finished_at, 'monotonic_seq', monotonic_seq, 'signature', signature, 'device_id', device_id, 'synced_at', synced_at, 'sync_error', sync_error), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM attempts;

    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'activity_batches', json_object('batch_id', batch_id, 'created_at', created_at, 'event_count', event_count, 'sha256', sha256, 'uploaded_at', uploaded_at), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM activity_batches;

    -- Activity events without a provable userId (or already bound to an unowned batch) are quarantined.
    INSERT INTO quarantine_unowned (source_table, row_json, quarantined_at)
    SELECT 'activity_events', json_object('event_id', event_id, 'seq', seq, 'payload_json', payload_json, 'batch_id', batch_id), strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM activity_events
    WHERE NOT (
        batch_id IS NULL
        AND json_valid(payload_json) = 1
        AND typeof(json_extract(payload_json, '$.userId')) = 'text'
        AND length(json_extract(payload_json, '$.userId')) > 0
    );

    -- Rebuild private tables with user_id NOT NULL.
    DROP TABLE code_drafts;
    CREATE TABLE code_drafts (
        user_id       TEXT NOT NULL CHECK (length(user_id) > 0),
        question_id   TEXT NOT NULL,
        assignment_id TEXT NOT NULL DEFAULT '',
        language_id   TEXT NOT NULL,
        source_text   TEXT NOT NULL,
        revision      INTEGER NOT NULL DEFAULT 1,
        updated_at    TEXT NOT NULL,
        synced        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, question_id, assignment_id, language_id)
    );

    DROP TABLE outbox;
    CREATE TABLE outbox (
        operation_id    TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL CHECK (length(user_id) > 0),
        operation_type  TEXT NOT NULL CHECK (operation_type IN ('EVENT','SNAPSHOT','SUBMISSION')),
        entity_id       TEXT,
        payload_json    TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        attempt_count   INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error_code TEXT,
        sync_state      TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_state IN ('PENDING','FAILED_PERMANENT'))
    );
    CREATE INDEX idx_outbox_due ON outbox (user_id, operation_type, sync_state, next_attempt_at, created_at);

    DROP TABLE local_notes;
    CREATE TABLE local_notes (
        note_id     TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL CHECK (length(user_id) > 0),
        course_id   TEXT,
        resource_id TEXT,
        body        TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        sync_state  TEXT NOT NULL DEFAULT 'LOCAL'
    );
    CREATE INDEX idx_local_notes_user ON local_notes (user_id, course_id);

    DROP TABLE course_cache;
    CREATE TABLE course_cache (
        user_id         TEXT NOT NULL CHECK (length(user_id) > 0),
        course_id       TEXT NOT NULL,
        package_version INTEGER NOT NULL,
        manifest_json   TEXT NOT NULL,
        downloaded_at   TEXT NOT NULL,
        PRIMARY KEY (user_id, course_id)
    );

    DROP TABLE sync_cursors;
    CREATE TABLE sync_cursors (
        user_id      TEXT NOT NULL CHECK (length(user_id) > 0),
        stream_name  TEXT NOT NULL,
        cursor_value TEXT,
        updated_at   TEXT NOT NULL,
        PRIMARY KEY (user_id, stream_name)
    );

    DROP TABLE attempts;
    CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL CHECK (length(user_id) > 0),
        pack_id TEXT NOT NULL,
        question_id TEXT NOT NULL,
        assessment_id TEXT,
        language TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('RUN','SUBMIT')),
        source TEXT NOT NULL,
        source_sha256 TEXT NOT NULL,
        verdict TEXT NOT NULL,
        passed INTEGER NOT NULL,
        total INTEGER NOT NULL,
        total_time_ms INTEGER NOT NULL,
        results_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        monotonic_seq INTEGER NOT NULL,
        signature TEXT,
        device_id TEXT NOT NULL,
        synced_at TEXT,
        sync_error TEXT
    );
    CREATE INDEX idx_attempts_question ON attempts (user_id, pack_id, question_id, finished_at);
    CREATE INDEX idx_attempts_due ON attempts (user_id, mode, synced_at, sync_error, monotonic_seq);

    CREATE TABLE activity_events_v5 (
        event_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL CHECK (length(user_id) > 0),
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        batch_id TEXT
    );
    INSERT INTO activity_events_v5 (event_id, user_id, seq, payload_json, batch_id)
    SELECT event_id, json_extract(payload_json, '$.userId'), seq, payload_json, NULL
    FROM activity_events
    WHERE batch_id IS NULL
      AND json_valid(payload_json) = 1
      AND typeof(json_extract(payload_json, '$.userId')) = 'text'
      AND length(json_extract(payload_json, '$.userId')) > 0;
    DROP TABLE activity_events;
    ALTER TABLE activity_events_v5 RENAME TO activity_events;
    CREATE INDEX idx_activity_pending ON activity_events (user_id, batch_id, seq);

    DROP TABLE activity_batches;
    CREATE TABLE activity_batches (
        batch_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL CHECK (length(user_id) > 0),
        created_at TEXT NOT NULL,
        event_count INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        gz BLOB,
        uploaded_at TEXT
    );
    CREATE INDEX idx_activity_batches_user ON activity_batches (user_id, uploaded_at, created_at);
    "#,
    ),
    (
        6,
        r#"
    -- v5 rebuilt activity_batches with a NOT NULL user_id and quarantined its rows without
    -- the gz payload, so compressed activity data was only preserved in the pre-v5 backup.
    -- v6 keeps that backup as the source of truth for recovery and never assigns recovered
    -- work to a user: rows land here and can only be inspected or exported by hand.
    CREATE TABLE recovered_activity_batches (
        batch_id     TEXT PRIMARY KEY,
        created_at   TEXT NOT NULL,
        event_count  INTEGER NOT NULL,
        sha256       TEXT NOT NULL,
        gz           BLOB,
        validation   TEXT NOT NULL CHECK (validation IN ('VALID','MISMATCH','NO_BLOB')),
        recovered_at TEXT NOT NULL
    );
    "#,
    ),
    (
        7,
        r#"
    -- Retryable submission failures back off instead of parking permanently.
    ALTER TABLE attempts ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE attempts ADD COLUMN next_attempt_at TEXT;
    CREATE INDEX idx_attempts_backoff ON attempts (user_id, synced_at, next_attempt_at);
    "#,
    ),
];

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let mut conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    backup_before_v5(&mut conn, path)?;
    migrate(&mut conn)?;
    recover_activity_batches_from_backup(&conn, path)?;
    restrict_backup_permissions(path);
    Ok(conn)
}

fn backup_path_for(db_path: &Path) -> std::path::PathBuf {
    db_path.with_extension("db.pre-v5.bak")
}

type BackupBatchRow = (String, String, i64, String, Option<Vec<u8>>);
type ExportBatchRow = (String, String, i64, String, Option<Vec<u8>>, String);

#[cfg(unix)]
fn restrict_backup_permissions(db_path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let backup = backup_path_for(db_path);
    if backup.exists() {
        let _ = std::fs::set_permissions(&backup, std::fs::Permissions::from_mode(0o600));
    }
}

#[cfg(not(unix))]
fn restrict_backup_permissions(_db_path: &Path) {}

/// Copies activity_batches (including the gz payload v5 dropped) out of the pre-v5 backup.
/// Runs on every open but is idempotent: rows are keyed by batch_id and only ever replaced
/// with the same backup content. A blob whose SHA-256 no longer matches the stored digest is
/// kept for inspection but marked MISMATCH rather than trusted.
fn recover_activity_batches_from_backup(conn: &Connection, db_path: &Path) -> rusqlite::Result<()> {
    let backup = backup_path_for(db_path);
    if !backup.exists() {
        return Ok(());
    }
    let has_recovered_table: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='recovered_activity_batches')",
        [],
        |r| r.get(0),
    )?;
    if !has_recovered_table {
        return Ok(());
    }
    conn.execute(
        "ATTACH DATABASE ?1 AS pre_v5",
        [backup.to_string_lossy().as_ref()],
    )?;
    let result = (|| -> rusqlite::Result<()> {
        let has_old_batches: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pre_v5.sqlite_master WHERE type='table' AND name='activity_batches')",
            [],
            |r| r.get(0),
        )?;
        if !has_old_batches {
            return Ok(());
        }
        let rows: Vec<BackupBatchRow> = {
            let mut stmt = conn.prepare(
                "SELECT batch_id, created_at, event_count, sha256, gz FROM pre_v5.activity_batches",
            )?;
            let mapped = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<Vec<u8>>>(4)?,
                ))
            })?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (batch_id, created_at, event_count, sha256, gz) in rows {
            let (blob, validation) = match gz {
                None => (None, "NO_BLOB"),
                Some(bytes) => {
                    let digest = crate::attempts::sha256_hex(&bytes);
                    let ok = digest.eq_ignore_ascii_case(sha256.trim());
                    (Some(bytes), if ok { "VALID" } else { "MISMATCH" })
                }
            };
            conn.execute(
                "INSERT OR REPLACE INTO recovered_activity_batches
                 (batch_id, created_at, event_count, sha256, gz, validation, recovered_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                rusqlite::params![batch_id, created_at, event_count, sha256, blob, validation],
            )?;
        }
        Ok(())
    })();
    let detach = conn.execute("DETACH DATABASE pre_v5", []);
    result?;
    detach?;
    Ok(())
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCount {
    pub source_table: String,
    pub count: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecoverySummary {
    pub quarantined: Vec<SourceCount>,
    pub batches_total: i64,
    pub batches_valid: i64,
    pub batches_mismatch: i64,
    pub batches_missing: i64,
    pub batch_bytes: i64,
}

pub fn recovery_summary(conn: &Connection) -> rusqlite::Result<RecoverySummary> {
    let mut quarantined = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT source_table, COUNT(*) FROM quarantine_unowned GROUP BY source_table ORDER BY source_table",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(SourceCount {
                source_table: r.get(0)?,
                count: r.get(1)?,
            })
        })?;
        for row in rows {
            quarantined.push(row?);
        }
    }
    let (total, valid, mismatch, missing, bytes): (i64, i64, i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(CASE WHEN validation = 'VALID' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN validation = 'MISMATCH' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN validation = 'NO_BLOB' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(LENGTH(gz)), 0)
         FROM recovered_activity_batches",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    Ok(RecoverySummary {
        quarantined,
        batches_total: total,
        batches_valid: valid,
        batches_mismatch: mismatch,
        batches_missing: missing,
        batch_bytes: bytes,
    })
}

/// Writes quarantined rows and recovered batches to a user-chosen file. The document has no
/// owner field: recovered work is never bound to whoever signs in later.
pub fn export_recovery(conn: &Connection, dest: &Path) -> Result<RecoverySummary, String> {
    use base64::{Engine, engine::general_purpose::STANDARD as B64};

    let summary = recovery_summary(conn).map_err(|e| e.to_string())?;

    let mut quarantine_rows = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT source_table, row_json, quarantined_at FROM quarantine_unowned ORDER BY quarantined_at, id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (source_table, row_json, quarantined_at) = row.map_err(|e| e.to_string())?;
            let value: serde_json::Value =
                serde_json::from_str(&row_json).unwrap_or(serde_json::Value::String(row_json));
            quarantine_rows.push(serde_json::json!({
                "sourceTable": source_table,
                "row": value,
                "quarantinedAt": quarantined_at,
            }));
        }
    }

    let mut batches = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT batch_id, created_at, event_count, sha256, gz, validation FROM recovered_activity_batches ORDER BY created_at, batch_id",
            )
            .map_err(|e| e.to_string())?;
        let rows: Vec<ExportBatchRow> = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<Vec<u8>>>(4)?,
                    r.get::<_, String>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        for (batch_id, created_at, event_count, sha256, gz, validation) in rows {
            batches.push(serde_json::json!({
                "batchId": batch_id,
                "createdAt": created_at,
                "eventCount": event_count,
                "sha256": sha256,
                "validation": validation,
                "gzBase64": gz.map(|b| B64.encode(b)),
            }));
        }
    }

    let doc = serde_json::json!({
        "format": "platform-recovered-work-v1",
        "quarantined": quarantine_rows,
        "batches": batches,
        "summary": summary,
    });
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    std::fs::write(dest, text).map_err(|e| e.to_string())?;
    Ok(summary)
}

fn backup_before_v5(conn: &mut Connection, path: &Path) -> rusqlite::Result<()> {
    let has_migrations: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_schema_migrations')",
            [],
            |r| r.get(0),
        )?;
    if !has_migrations {
        return Ok(());
    }
    let has_v1: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_schema_migrations WHERE version = 1)",
        [],
        |r| r.get(0),
    )?;
    let has_v5: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_schema_migrations WHERE version = 5)",
        [],
        |r| r.get(0),
    )?;
    if has_v1 && !has_v5 {
        let backup_path = path.with_extension("db.pre-v5.bak");
        if !backup_path.exists() {
            let _ = conn.pragma_update(None, "wal_checkpoint", "TRUNCATE");
            conn.execute("VACUUM INTO ?1", [backup_path.to_string_lossy().as_ref()])?;
        }
    }
    Ok(())
}

pub fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS local_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
    )?;
    for (version, sql) in MIGRATIONS {
        let applied: Option<i64> = conn
            .query_row(
                "SELECT version FROM local_schema_migrations WHERE version = ?1",
                [version],
                |r| r.get(0),
            )
            .optional()?;
        if applied.is_none() {
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.execute(
                "INSERT INTO local_schema_migrations (version, applied_at) VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                [version],
            )?;
            tx.commit()?;
        }
    }
    Ok(())
}

fn now() -> String {
    // SQLite-formatted UTC timestamp; computed in SQL to avoid a chrono dependency.
    String::from("strftime('%Y-%m-%dT%H:%M:%fZ','now')")
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub question_id: String,
    pub assignment_id: Option<String>,
    pub language: String,
    pub content: String,
    pub updated_at: String,
    pub synced: bool,
    pub revision: i64,
}

pub fn save_draft(
    conn: &Connection,
    user_id: &str,
    question_id: &str,
    assignment_id: Option<&str>,
    language: &str,
    content: &str,
) -> rusqlite::Result<Draft> {
    conn.execute(
        &format!(
            "INSERT INTO code_drafts (user_id, question_id, assignment_id, language_id, source_text, revision, updated_at, synced)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, {n}, 0)
             ON CONFLICT (user_id, question_id, assignment_id, language_id) DO UPDATE SET
               source_text = excluded.source_text, revision = code_drafts.revision + 1, updated_at = {n}, synced = 0",
            n = now()
        ),
        params![user_id, question_id, assignment_id.unwrap_or(""), language, content],
    )?;
    Ok(
        get_draft(conn, user_id, question_id, assignment_id, language)?
            .expect("draft just written"),
    )
}

fn row_to_draft(r: &rusqlite::Row) -> rusqlite::Result<Draft> {
    let assignment: String = r.get(1)?;
    Ok(Draft {
        question_id: r.get(0)?,
        assignment_id: if assignment.is_empty() {
            None
        } else {
            Some(assignment)
        },
        language: r.get(2)?,
        content: r.get(3)?,
        revision: r.get(4)?,
        updated_at: r.get(5)?,
        synced: r.get::<_, i64>(6)? == 1,
    })
}

const DRAFT_COLS: &str =
    "question_id, assignment_id, language_id, source_text, revision, updated_at, synced";

pub fn get_draft(
    conn: &Connection,
    user_id: &str,
    question_id: &str,
    assignment_id: Option<&str>,
    language: &str,
) -> rusqlite::Result<Option<Draft>> {
    conn.query_row(
        &format!("SELECT {DRAFT_COLS} FROM code_drafts WHERE user_id = ?1 AND question_id = ?2 AND assignment_id = ?3 AND language_id = ?4"),
        params![user_id, question_id, assignment_id.unwrap_or(""), language],
        row_to_draft,
    )
    .optional()
}

pub fn list_drafts(conn: &Connection, user_id: &str) -> rusqlite::Result<Vec<Draft>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {DRAFT_COLS} FROM code_drafts WHERE user_id = ?1 ORDER BY updated_at DESC"
    ))?;
    let rows = stmt.query_map([user_id], row_to_draft)?;
    rows.collect()
}

/// Marks a draft synced only if it was not edited again since the upload started.
pub fn mark_draft_synced(
    conn: &Connection,
    user_id: &str,
    question_id: &str,
    assignment_id: Option<&str>,
    language: &str,
    revision: i64,
) -> rusqlite::Result<usize> {
    conn.execute(
        "UPDATE code_drafts SET synced = 1 WHERE user_id = ?1 AND question_id = ?2 AND assignment_id = ?3 AND language_id = ?4 AND revision = ?5",
        params![user_id, question_id, assignment_id.unwrap_or(""), language, revision],
    )
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OutboxItem {
    pub operation_id: String,
    pub operation_type: String,
    pub payload_json: String,
    pub attempt_count: i64,
}

/// Idempotent enqueue: re-sending the same operation id is a no-op.
pub fn enqueue(
    conn: &Connection,
    user_id: &str,
    operation_id: &str,
    operation_type: &str,
    entity_id: Option<&str>,
    payload_json: &str,
) -> rusqlite::Result<bool> {
    let n = conn.execute(
        &format!(
            "INSERT OR IGNORE INTO outbox (operation_id, user_id, operation_type, entity_id, payload_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, {})",
            now()
        ),
        params![operation_id, user_id, operation_type, entity_id, payload_json],
    )?;
    Ok(n == 1)
}

/// Pending operations whose retry time has arrived, oldest first.
pub fn due(
    conn: &Connection,
    user_id: &str,
    operation_type: &str,
    limit: i64,
) -> rusqlite::Result<Vec<OutboxItem>> {
    let mut stmt = conn.prepare(
        "SELECT operation_id, operation_type, payload_json, attempt_count FROM outbox
         WHERE user_id = ?1 AND operation_type = ?2 AND sync_state = 'PENDING'
           AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ORDER BY created_at LIMIT ?3",
    )?;
    let rows = stmt.query_map(params![user_id, operation_type, limit], |r| {
        Ok(OutboxItem {
            operation_id: r.get(0)?,
            operation_type: r.get(1)?,
            payload_json: r.get(2)?,
            attempt_count: r.get(3)?,
        })
    })?;
    rows.collect()
}

/// Remove acknowledged operations (only after the server confirmed them).
pub fn ack(tx: &Transaction, user_id: &str, ids: &[String]) -> rusqlite::Result<usize> {
    let mut n = 0;
    for id in ids {
        n += tx.execute(
            "DELETE FROM outbox WHERE user_id = ?1 AND operation_id = ?2",
            params![user_id, id],
        )?;
    }
    Ok(n)
}

/// Record a failure. Transient failures back off exponentially (5 s · 2^n, max 1 h, ±20 % jitter
/// supplied by the caller); permanent failures stop retrying and are surfaced to the student.
pub fn fail(
    conn: &Connection,
    user_id: &str,
    operation_id: &str,
    error_code: &str,
    permanent: bool,
    jitter_pct: i64,
) -> rusqlite::Result<()> {
    if permanent {
        conn.execute(
            "UPDATE outbox SET sync_state = 'FAILED_PERMANENT', last_error_code = ?3, attempt_count = attempt_count + 1 WHERE user_id = ?1 AND operation_id = ?2",
            params![user_id, operation_id, error_code],
        )?;
        return Ok(());
    }
    conn.execute(
        "UPDATE outbox SET attempt_count = attempt_count + 1, last_error_code = ?3,
           next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now',
             '+' || CAST(MIN(3600, 5 * (1 << MIN(attempt_count, 10))) * (100 + ?4) / 100 AS INTEGER) || ' seconds')
         WHERE user_id = ?1 AND operation_id = ?2",
        params![user_id, operation_id, error_code, jitter_pct.clamp(-20, 20)],
    )?;
    Ok(())
}

#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub events: i64,
    pub snapshots: i64,
    pub submissions: i64,
    pub unsynced_drafts: i64,
    pub failed: i64,
}

pub fn counts(conn: &Connection, user_id: &str) -> rusqlite::Result<Counts> {
    let count = |sql: &str| conn.query_row(sql, [user_id], |r| r.get::<_, i64>(0));
    Ok(Counts {
        events: count(
            "SELECT COUNT(*) FROM outbox WHERE user_id = ?1 AND operation_type='EVENT' AND sync_state='PENDING'",
        )?,
        snapshots: count(
            "SELECT COUNT(*) FROM outbox WHERE user_id = ?1 AND operation_type='SNAPSHOT' AND sync_state='PENDING'",
        )?,
        submissions: count(
            "SELECT COUNT(*) FROM outbox WHERE user_id = ?1 AND operation_type='SUBMISSION' AND sync_state='PENDING'",
        )?,
        unsynced_drafts: count(
            "SELECT COUNT(*) FROM code_drafts WHERE user_id = ?1 AND synced = 0",
        )?,
        failed: count(
            "SELECT COUNT(*) FROM outbox WHERE user_id = ?1 AND sync_state='FAILED_PERMANENT'",
        )?,
    })
}

pub fn list_failed(
    conn: &Connection,
    user_id: &str,
) -> rusqlite::Result<Vec<(String, String, String)>> {
    let mut stmt = conn.prepare("SELECT operation_id, operation_type, COALESCE(last_error_code,'') FROM outbox WHERE user_id = ?1 AND sync_state='FAILED_PERMANENT' ORDER BY created_at")?;
    let rows = stmt.query_map([user_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    rows.collect()
}

pub fn get_meta(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT value FROM app_meta WHERE key = ?1", [key], |r| {
        r.get(0)
    })
    .optional()
}

pub fn set_cursor(
    conn: &Connection,
    user_id: &str,
    stream: &str,
    value: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        &format!("INSERT INTO sync_cursors (user_id, stream_name, cursor_value, updated_at) VALUES (?1, ?2, ?3, {n}) ON CONFLICT (user_id, stream_name) DO UPDATE SET cursor_value = excluded.cursor_value, updated_at = {n}", n = now()),
        params![user_id, stream, value],
    )?;
    Ok(())
}

pub fn get_cursor(
    conn: &Connection,
    user_id: &str,
    stream: &str,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT cursor_value FROM sync_cursors WHERE user_id = ?1 AND stream_name = ?2",
        params![user_id, stream],
        |r| r.get(0),
    )
    .optional()
    .map(|v| v.flatten())
}

pub fn save_note(
    conn: &Connection,
    user_id: &str,
    note_id: &str,
    course_id: Option<&str>,
    resource_id: Option<&str>,
    body: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        &format!("INSERT INTO local_notes (note_id, user_id, course_id, resource_id, body, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, {n}) ON CONFLICT (note_id) DO UPDATE SET body = excluded.body, updated_at = {n} WHERE local_notes.user_id = excluded.user_id", n = now()),
        params![note_id, user_id, course_id, resource_id, body],
    )?;
    Ok(())
}

/// (note_id, course_id, resource_id, body, updated_at)
pub type NoteRow = (String, Option<String>, Option<String>, String, String);

pub fn list_notes(
    conn: &Connection,
    user_id: &str,
    course_id: Option<&str>,
) -> rusqlite::Result<Vec<NoteRow>> {
    let mut stmt = conn.prepare("SELECT note_id, course_id, resource_id, body, updated_at FROM local_notes WHERE user_id = ?1 AND (?2 IS NULL OR course_id = ?2) ORDER BY updated_at DESC")?;
    let rows = stmt.query_map(params![user_id, course_id], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })?;
    rows.collect()
}

pub fn put_course(
    conn: &Connection,
    user_id: &str,
    course_id: &str,
    version: i64,
    manifest_json: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        &format!("INSERT INTO course_cache (user_id, course_id, package_version, manifest_json, downloaded_at) VALUES (?1, ?2, ?3, ?4, {n}) ON CONFLICT (user_id, course_id) DO UPDATE SET package_version = excluded.package_version, manifest_json = excluded.manifest_json, downloaded_at = {n}", n = now()),
        params![user_id, course_id, version, manifest_json],
    )?;
    Ok(())
}

pub fn list_courses(conn: &Connection, user_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT manifest_json FROM course_cache WHERE user_id = ?1 ORDER BY downloaded_at DESC",
    )?;
    let rows = stmt.query_map([user_id], |r| r.get(0))?;
    rows.collect()
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRow {
    pub language: String,
    pub version: String,
    pub path: String,
    pub sha256: String,
    pub installed_at: String,
}

pub fn runtimes_list(conn: &Connection) -> rusqlite::Result<Vec<RuntimeRow>> {
    let mut stmt = conn.prepare("SELECT language, version, path, sha256, installed_at FROM runtimes ORDER BY language, installed_at DESC")?;
    stmt.query_map([], |r| {
        Ok(RuntimeRow {
            language: r.get(0)?,
            version: r.get(1)?,
            path: r.get(2)?,
            sha256: r.get(3)?,
            installed_at: r.get(4)?,
        })
    })?
    .collect()
}

pub fn runtimes_get(
    conn: &Connection,
    language: &str,
    version: &str,
) -> rusqlite::Result<Option<RuntimeRow>> {
    conn.query_row("SELECT language, version, path, sha256, installed_at FROM runtimes WHERE language=?1 AND version=?2", params![language, version], |r| Ok(RuntimeRow {
        language:r.get(0)?, version:r.get(1)?, path:r.get(2)?, sha256:r.get(3)?, installed_at:r.get(4)?,
    })).optional()
}

pub fn runtimes_put(conn: &Connection, row: &RuntimeRow) -> rusqlite::Result<()> {
    conn.execute("INSERT INTO runtimes(language,version,path,sha256,installed_at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(language,version) DO UPDATE SET path=excluded.path,sha256=excluded.sha256,installed_at=excluded.installed_at", params![row.language,row.version,row.path,row.sha256,row.installed_at])?;
    Ok(())
}

pub fn runtimes_remove(
    conn: &Connection,
    language: &str,
    version: &str,
) -> rusqlite::Result<usize> {
    conn.execute(
        "DELETE FROM runtimes WHERE language=?1 AND version=?2",
        params![language, version],
    )
}

pub fn delete_course(conn: &Connection, user_id: &str, course_id: &str) -> rusqlite::Result<usize> {
    conn.execute(
        "DELETE FROM course_cache WHERE user_id = ?1 AND course_id = ?2",
        params![user_id, course_id],
    )
}

/// One-time import of drafts and pending operations previously kept in webview localStorage.
/// Runs in a single transaction and records completion, so repeating it is a no-op.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyExport {
    pub drafts: Vec<LegacyDraft>,
    pub events: Vec<serde_json::Value>,
    pub snapshots: Vec<serde_json::Value>,
    pub submissions: Vec<serde_json::Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyDraft {
    pub question_id: String,
    pub assignment_id: Option<String>,
    pub language: String,
    pub content: String,
    pub synced: bool,
}

pub fn import_legacy(
    conn: &mut Connection,
    user_id: &str,
    export: &LegacyExport,
) -> rusqlite::Result<(usize, usize)> {
    let key = format!("legacy_import_v1:{user_id}");
    if get_meta(conn, &key)?.is_some() {
        return Ok((0, 0));
    }
    let tx = conn.transaction()?;
    let mut drafts = 0;
    for d in &export.drafts {
        drafts += tx.execute(
            &format!("INSERT OR IGNORE INTO code_drafts (user_id, question_id, assignment_id, language_id, source_text, revision, updated_at, synced) VALUES (?1, ?2, ?3, ?4, ?5, 1, {}, ?6)", now()),
            params![user_id, d.question_id, d.assignment_id.clone().unwrap_or_default(), d.language, d.content, d.synced as i64],
        )?;
    }
    let mut ops = 0;
    for (kind, items, id_key) in [
        ("EVENT", &export.events, "id"),
        ("SNAPSHOT", &export.snapshots, "id"),
        ("SUBMISSION", &export.submissions, "clientOperationId"),
    ] {
        for item in items {
            if let Some(id) = item.get(id_key).and_then(|v| v.as_str()) {
                ops += tx.execute(
                    &format!("INSERT OR IGNORE INTO outbox (operation_id, user_id, operation_type, payload_json, created_at) VALUES (?1, ?2, ?3, ?4, {})", now()),
                    params![id, user_id, kind, item.to_string()],
                )?;
            }
        }
    }
    tx.execute(
        "INSERT INTO app_meta (key, value) VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        [key],
    )?;
    tx.commit()?;
    Ok((drafts, ops))
}

#[cfg(test)]
mod tests {
    use super::*;

    const UA: &str = "user-a";
    const UB: &str = "user-b";

    #[test]
    fn runtime_migration_adds_only_the_runtime_table_to_existing_store() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE local_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);").unwrap();
        conn.execute_batch(MIGRATIONS[0].1).unwrap();
        conn.execute(
            "INSERT INTO local_schema_migrations(version, applied_at) VALUES(1, 'before')",
            [],
        )
        .unwrap();
        let before: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        };
        migrate(&mut conn).unwrap();
        let after: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        };
        assert!(before.iter().all(|name| after.contains(name)));
        assert!(after.contains(&"runtimes".to_string()));
        let migration: i64 = conn
            .query_row(
                "SELECT version FROM local_schema_migrations WHERE version=2",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(migration, 2);
    }

    fn mem() -> Connection {
        let mut c = Connection::open_in_memory().unwrap();
        migrate(&mut c).unwrap();
        c
    }

    #[test]
    fn migrations_are_idempotent() {
        let mut c = mem();
        migrate(&mut c).unwrap();
        let n: i64 = c
            .query_row("SELECT COUNT(*) FROM local_schema_migrations", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(n, MIGRATIONS.len() as i64);
    }

    #[test]
    fn drafts_are_separate_per_language_and_track_revisions() {
        let c = mem();
        save_draft(&c, UA, "q", Some("a"), "PYTHON", "v1").unwrap();
        let d = save_draft(&c, UA, "q", Some("a"), "PYTHON", "v2").unwrap();
        save_draft(&c, UA, "q", Some("a"), "JAVA", "j").unwrap();
        assert_eq!(d.revision, 2);
        assert_eq!(
            get_draft(&c, UA, "q", Some("a"), "PYTHON")
                .unwrap()
                .unwrap()
                .content,
            "v2"
        );
        assert_eq!(
            get_draft(&c, UA, "q", Some("a"), "JAVA")
                .unwrap()
                .unwrap()
                .content,
            "j"
        );
        assert!(get_draft(&c, UA, "q", None, "PYTHON").unwrap().is_none());
        // A stale ack (older revision) must not mark the newer draft as synced.
        assert_eq!(
            mark_draft_synced(&c, UA, "q", Some("a"), "PYTHON", 1).unwrap(),
            0
        );
        assert_eq!(
            mark_draft_synced(&c, UA, "q", Some("a"), "PYTHON", 2).unwrap(),
            1
        );
    }

    #[test]
    fn outbox_is_idempotent_and_backs_off() {
        let mut c = mem();
        assert!(enqueue(&c, UA, "op-1", "SUBMISSION", Some("q"), "{}").unwrap());
        assert!(
            !enqueue(&c, UA, "op-1", "SUBMISSION", Some("q"), "{}").unwrap(),
            "duplicate enqueue ignored"
        );
        assert_eq!(due(&c, UA, "SUBMISSION", 10).unwrap().len(), 1);
        fail(&c, UA, "op-1", "NETWORK", false, 0).unwrap();
        assert_eq!(
            due(&c, UA, "SUBMISSION", 10).unwrap().len(),
            0,
            "not due during backoff"
        );
        assert_eq!(
            counts(&c, UA).unwrap().submissions,
            1,
            "still pending, not lost"
        );
        fail(&c, UA, "op-1", "VALIDATION", true, 0).unwrap();
        assert_eq!(counts(&c, UA).unwrap().failed, 1);
        enqueue(&c, UA, "op-2", "EVENT", None, "{}").unwrap();
        let tx = c.transaction().unwrap();
        assert_eq!(ack(&tx, UA, &["op-2".into()]).unwrap(), 1);
        tx.commit().unwrap();
        assert_eq!(counts(&c, UA).unwrap().events, 0);
    }

    #[test]
    fn data_survives_reopen() {
        let dir = std::env::temp_dir().join(format!("lp-store-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");
        {
            let c = open(&path).unwrap();
            save_draft(&c, UA, "q", None, "C", "int main(){}").unwrap();
            enqueue(&c, UA, "op", "SUBMISSION", None, "{\"x\":1}").unwrap();
        }
        let c = open(&path).unwrap();
        assert_eq!(
            get_draft(&c, UA, "q", None, "C").unwrap().unwrap().content,
            "int main(){}"
        );
        assert_eq!(counts(&c, UA).unwrap().submissions, 1);
        drop(c);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn legacy_import_runs_once() {
        let mut c = mem();
        let export: LegacyExport = serde_json::from_str(
            r#"{"drafts":[{"questionId":"q","assignmentId":null,"language":"PYTHON","content":"x","synced":false}],
                "events":[{"id":"e1"}],"snapshots":[],"submissions":[{"clientOperationId":"s1"}]}"#,
        ).unwrap();
        assert_eq!(import_legacy(&mut c, UA, &export).unwrap(), (1, 2));
        assert_eq!(import_legacy(&mut c, UA, &export).unwrap(), (0, 0));
        assert_eq!(counts(&c, UA).unwrap().submissions, 1);
    }

    #[test]
    fn shared_pc_isolates_user_a_from_user_b() {
        let c = mem();
        for table in [
            "code_drafts",
            "outbox",
            "local_notes",
            "course_cache",
            "sync_cursors",
            "attempts",
            "activity_events",
            "activity_batches",
        ] {
            let has_user_id: bool = c
                .prepare(&format!("PRAGMA table_info({table})"))
                .unwrap()
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .any(|col| col.as_deref() == Ok("user_id"));
            assert!(has_user_id, "{table} must have user_id column");
        }

        // User A writes drafts, outbox, notes, courses, cursors.
        save_draft(&c, UA, "q1", None, "PYTHON", "print('A')").unwrap();
        enqueue(&c, UA, "op-a", "SUBMISSION", Some("q1"), "{}").unwrap();
        save_note(&c, UA, "note-a", Some("c1"), None, "A's note").unwrap();
        put_course(&c, UA, "c1", 1, "{}").unwrap();
        set_cursor(&c, UA, "feedback:v1", "a-fb").unwrap();

        // User B must see nothing of A's.
        assert!(get_draft(&c, UB, "q1", None, "PYTHON").unwrap().is_none());
        assert!(list_drafts(&c, UB).unwrap().is_empty());
        assert!(due(&c, UB, "SUBMISSION", 10).unwrap().is_empty());
        assert_eq!(counts(&c, UB).unwrap(), Counts::default());
        assert!(list_notes(&c, UB, None).unwrap().is_empty());
        assert!(list_courses(&c, UB).unwrap().is_empty());
        assert!(get_cursor(&c, UB, "feedback:v1").unwrap().is_none());

        // User A's data is intact.
        assert_eq!(list_drafts(&c, UA).unwrap().len(), 1);
        assert_eq!(due(&c, UA, "SUBMISSION", 10).unwrap().len(), 1);
        assert_eq!(
            get_cursor(&c, UA, "feedback:v1").unwrap().as_deref(),
            Some("a-fb")
        );
    }

    #[test]
    fn v5_migration_backs_up_quarantines_unowned_and_fails_closed_on_downgrade() {
        let dir = std::env::temp_dir().join(format!("lp-v5-mig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("platform.db");

        // Build a v4 database with unowned rows + one provable activity_event.
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE local_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
            )
            .unwrap();
            for (v, sql) in &MIGRATIONS[..4] {
                c.execute_batch(sql).unwrap();
                c.execute(
                    "INSERT INTO local_schema_migrations(version, applied_at) VALUES(?1, 'old')",
                    [v],
                )
                .unwrap();
            }
            c.execute(
                "INSERT INTO code_drafts(question_id, assignment_id, language_id, source_text, revision, updated_at, synced)
                 VALUES('q1', '', 'PYTHON', 'legacy_code', 1, '2026-01-01T00:00:00Z', 0)",
                [],
            )
            .unwrap();
            c.execute(
                "INSERT INTO activity_events(event_id, seq, payload_json, batch_id)
                 VALUES('ev-unowned', 1, '{\"eventType\":\"session_started\"}', NULL),
                       ('ev-owned', 2, '{\"eventType\":\"session_started\",\"userId\":\"user-a\"}', NULL)",
                [],
            )
            .unwrap();
        }

        // Open with v5 migration: backup must exist, unowned rows quarantined, provable event migrated.
        let c = open(&path).unwrap();
        assert!(
            path.with_extension("db.pre-v5.bak").exists(),
            "pre-v5 backup must be created"
        );
        assert!(
            list_drafts(&c, UA).unwrap().is_empty(),
            "unowned draft must not be assigned to user-a"
        );
        assert!(
            list_drafts(&c, UB).unwrap().is_empty(),
            "unowned draft must not be assigned to user-b"
        );

        let q_drafts: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM quarantine_unowned WHERE source_table = 'code_drafts'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(q_drafts, 1);

        let q_events: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM quarantine_unowned WHERE source_table = 'activity_events'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(q_events, 1);

        let owned_events: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM activity_events WHERE user_id = 'user-a' AND event_id = 'ev-owned'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(owned_events, 1);

        // Downgrade fail-closed: an old un-scoped insert without user_id must fail NOT NULL.
        let legacy_insert = c.execute(
            "INSERT INTO code_drafts(question_id, assignment_id, language_id, source_text, revision, updated_at, synced)
             VALUES('q2', '', 'PYTHON', 'x', 1, 'now', 0)",
            [],
        );
        assert!(
            legacy_insert.is_err(),
            "downgraded un-scoped insert must fail closed"
        );

        drop(c);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn v6_recovers_activity_batches_from_pre_v5_backup_without_assigning_work() {
        let dir = std::env::temp_dir().join(format!("lp-v6-mig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("platform.db");

        let good_gz: Vec<u8> = b"\x1f\x8b\x08\x00good-batch-bytes".to_vec();
        let good_sha = crate::attempts::sha256_hex(&good_gz);
        let bad_gz: Vec<u8> = b"\x1f\x8b\x08\x00tampered-bytes".to_vec();

        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE local_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
            )
            .unwrap();
            for (v, sql) in &MIGRATIONS[..4] {
                c.execute_batch(sql).unwrap();
                c.execute(
                    "INSERT INTO local_schema_migrations(version, applied_at) VALUES(?1, 'old')",
                    [v],
                )
                .unwrap();
            }
            c.execute(
                "INSERT INTO code_drafts(question_id, assignment_id, language_id, source_text, revision, updated_at, synced)
                 VALUES('q1', '', 'PYTHON', 'legacy_code', 1, '2026-01-01T00:00:00Z', 0)",
                [],
            )
            .unwrap();
            c.execute(
                "INSERT INTO activity_batches(batch_id, created_at, event_count, sha256, gz, uploaded_at)
                 VALUES('b-good', '2026-01-01T00:00:00Z', 7, ?1, ?2, NULL),
                       ('b-bad', '2026-01-02T00:00:00Z', 3, 'deadbeef', ?3, NULL)",
                rusqlite::params![good_sha, good_gz, bad_gz],
            )
            .unwrap();
        }

        let c = open(&path).unwrap();
        let summary = recovery_summary(&c).unwrap();
        assert_eq!(summary.batches_total, 2);
        assert_eq!(summary.batches_valid, 1);
        assert_eq!(summary.batches_mismatch, 1);
        assert_eq!(
            summary
                .quarantined
                .iter()
                .find(|s| s.source_table == "code_drafts")
                .map(|s| s.count),
            Some(1),
            "v5 quarantine must be preserved"
        );
        assert!(
            list_drafts(&c, UA).unwrap().is_empty(),
            "recovered batches must never be assigned to a signed-in user"
        );

        let restored_gz: Vec<u8> = c
            .query_row(
                "SELECT gz FROM recovered_activity_batches WHERE batch_id = 'b-good'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            restored_gz, good_gz,
            "valid backup blob must be restored byte-for-byte"
        );
        let bad_validation: String = c
            .query_row(
                "SELECT validation FROM recovered_activity_batches WHERE batch_id = 'b-bad'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(bad_validation, "MISMATCH");

        // Export writes a user-chosen file with counts + batch data, but no owner binding.
        let export_path = dir.join("recovered-work.json");
        let exported = export_recovery(&c, &export_path).unwrap();
        assert_eq!(exported.batches_total, 2);
        let text = std::fs::read_to_string(&export_path).unwrap();
        let doc: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(doc["batches"].as_array().unwrap().len(), 2);
        assert!(doc.get("userId").is_none() && doc.get("user_id").is_none());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(path.with_extension("db.pre-v5.bak"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "backup must be owner-only");
        }

        // Idempotent: reopening must not duplicate or drop recovered rows.
        drop(c);
        let c = open(&path).unwrap();
        let count: i64 = c
            .query_row("SELECT COUNT(*) FROM recovered_activity_batches", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);

        drop(c);
        let _ = std::fs::remove_dir_all(dir);
    }
}
