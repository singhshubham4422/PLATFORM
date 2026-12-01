mod activity;
mod assessment;
mod attempts;
mod device;
mod packs;
mod runner;
pub mod runtimes;
mod secrets;
mod store;

use std::sync::Mutex;
use store::Store;
use tauri::{Manager, State};

type CmdResult<T> = Result<T, String>;

pub struct ActiveUser(pub Mutex<Option<String>>);

fn require_active_user(active: &State<ActiveUser>) -> CmdResult<String> {
    let guard = active
        .0
        .lock()
        .map_err(|_| "AUTH_REQUIRED: active user lock poisoned".to_string())?;
    guard
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "AUTH_REQUIRED: No active user session".to_string())
}

#[tauri::command]
fn set_active_user(
    user_id: Option<String>,
    active: State<ActiveUser>,
    runs: State<runner::RunRegistry>,
) -> CmdResult<()> {
    let normalized = match user_id {
        Some(id) => {
            let t = id.trim().to_owned();
            if t.is_empty() {
                return Err("INVALID_USER_ID: user_id cannot be empty".into());
            }
            // Bind the claimed active user to the stored session so the webview cannot
            // switch the local database owner to an arbitrary id without a matching
            // credential. Mismatches are hard failures; an absent/unavailable session
            // (memory-only platform, or not yet persisted) is accepted because there is
            // nothing to contradict the claim.
            bind_active_user_to_session(&t)?;
            Some(t)
        }
        None => None,
    };
    let mut guard = active
        .0
        .lock()
        .map_err(|_| "AUTH_REQUIRED: active user lock poisoned".to_string())?;
    if *guard != normalized {
        runs.cancel_all();
    }
    *guard = normalized;
    Ok(())
}

/// Extracts the signed-in user id from the persisted auth-session entry. The webview stores
/// the Supabase session (which carries `user.id`) inside a JSON bag keyed by the storage key,
/// so scan both the outer object and any nested JSON string for a `user.id`.
fn stored_session_user_id(raw_bag: &str) -> Option<String> {
    let outer: serde_json::Value = serde_json::from_str(raw_bag).ok()?;
    let mut candidates: Vec<serde_json::Value> = vec![outer.clone()];
    if let serde_json::Value::Object(map) = &outer {
        for v in map.values() {
            if let serde_json::Value::String(inner) = v
                && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(inner)
            {
                candidates.push(parsed);
            }
        }
    }
    candidates
        .iter()
        .find_map(|v| v.get("user")?.get("id")?.as_str().map(str::to_owned))
}

fn bind_active_user_to_session(user_id: &str) -> CmdResult<()> {
    if let Ok(Some(raw)) = load_session_from_keyring(CREDENTIAL_SERVICE, CREDENTIAL_USER)
        && let Some(session_uid) = stored_session_user_id(&raw)
        && session_uid != user_id
    {
        return Err("ACTIVE_USER_MISMATCH: stored session belongs to a different user".into());
    }
    Ok(())
}

fn with_conn<T>(
    state: &State<Store>,
    f: impl FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T>,
) -> CmdResult<T> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "local database lock poisoned".to_string())?;
    f(&mut guard).map_err(|e| format!("local database error: {e}"))
}

#[tauri::command]
fn store_save_draft(
    state: State<Store>,
    active: State<ActiveUser>,
    question_id: String,
    assignment_id: Option<String>,
    language: String,
    content: String,
) -> CmdResult<store::Draft> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        store::save_draft(
            c,
            &uid,
            &question_id,
            assignment_id.as_deref(),
            &language,
            &content,
        )
    })
}
#[tauri::command]
fn store_get_draft(
    state: State<Store>,
    active: State<ActiveUser>,
    question_id: String,
    assignment_id: Option<String>,
    language: String,
) -> CmdResult<Option<store::Draft>> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        store::get_draft(c, &uid, &question_id, assignment_id.as_deref(), &language)
    })
}
#[tauri::command]
fn store_list_drafts(
    state: State<Store>,
    active: State<ActiveUser>,
) -> CmdResult<Vec<store::Draft>> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::list_drafts(c, &uid))
}
#[tauri::command]
fn store_mark_draft_synced(
    state: State<Store>,
    active: State<ActiveUser>,
    question_id: String,
    assignment_id: Option<String>,
    language: String,
    revision: i64,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        store::mark_draft_synced(
            c,
            &uid,
            &question_id,
            assignment_id.as_deref(),
            &language,
            revision,
        )
    })
}
#[tauri::command]
fn store_enqueue(
    state: State<Store>,
    active: State<ActiveUser>,
    operation_id: String,
    operation_type: String,
    entity_id: Option<String>,
    payload_json: String,
) -> CmdResult<bool> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        store::enqueue(
            c,
            &uid,
            &operation_id,
            &operation_type,
            entity_id.as_deref(),
            &payload_json,
        )
    })
}
#[tauri::command]
fn store_due(
    state: State<Store>,
    active: State<ActiveUser>,
    operation_type: String,
    limit: i64,
) -> CmdResult<Vec<store::OutboxItem>> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::due(c, &uid, &operation_type, limit))
}
#[tauri::command]
fn store_ack(
    state: State<Store>,
    active: State<ActiveUser>,
    operation_ids: Vec<String>,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        let tx = c.transaction()?;
        let n = store::ack(&tx, &uid, &operation_ids)?;
        tx.commit()?;
        Ok(n)
    })
}
#[tauri::command]
fn store_fail(
    state: State<Store>,
    active: State<ActiveUser>,
    operation_id: String,
    error_code: String,
    permanent: bool,
    jitter_pct: i64,
) -> CmdResult<()> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        store::fail(c, &uid, &operation_id, &error_code, permanent, jitter_pct)
    })
}
#[tauri::command]
fn store_counts(state: State<Store>, active: State<ActiveUser>) -> CmdResult<store::Counts> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::counts(c, &uid))
}
#[tauri::command]
fn store_list_failed(
    state: State<Store>,
    active: State<ActiveUser>,
) -> CmdResult<Vec<(String, String, String)>> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::list_failed(c, &uid))
}
#[tauri::command]
fn store_save_note(
    state: State<Store>,
    active: State<ActiveUser>,
    note_id: String,
    course_id: Option<String>,
    resource_id: Option<String>,
    body: String,
) -> CmdResult<()> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        store::save_note(
            c,
            &uid,
            &note_id,
            course_id.as_deref(),
            resource_id.as_deref(),
            &body,
        )
    })
}
#[tauri::command]
fn store_list_notes(
    state: State<Store>,
    active: State<ActiveUser>,
    course_id: Option<String>,
) -> CmdResult<Vec<store::NoteRow>> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::list_notes(c, &uid, course_id.as_deref()))
}
#[tauri::command]
fn store_put_course(
    state: State<Store>,
    active: State<ActiveUser>,
    course_id: String,
    version: i64,
    manifest_json: String,
) -> CmdResult<()> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| {
        store::put_course(c, &uid, &course_id, version, &manifest_json)
    })
}
#[tauri::command]
fn store_list_courses(state: State<Store>, active: State<ActiveUser>) -> CmdResult<Vec<String>> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::list_courses(c, &uid))
}
#[tauri::command]
fn store_delete_course(
    state: State<Store>,
    active: State<ActiveUser>,
    course_id: String,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::delete_course(c, &uid, &course_id))
}
#[tauri::command]
fn store_set_cursor(
    state: State<Store>,
    active: State<ActiveUser>,
    stream: String,
    value: String,
) -> CmdResult<()> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::set_cursor(c, &uid, &stream, &value))
}
#[tauri::command]
fn store_get_cursor(
    state: State<Store>,
    active: State<ActiveUser>,
    stream: String,
) -> CmdResult<Option<String>> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::get_cursor(c, &uid, &stream))
}
#[tauri::command]
fn store_import_legacy(
    state: State<Store>,
    active: State<ActiveUser>,
    export: store::LegacyExport,
) -> CmdResult<(usize, usize)> {
    let uid = require_active_user(&active)?;
    with_conn(&state, |c| store::import_legacy(c, &uid, &export))
}

// Recovery is deliberately available before sign-in so old work can be exported without
// binding it to whoever is at the keyboard. It only reads quarantined/recovered rows.
#[tauri::command]
fn recovery_summary(state: State<Store>) -> CmdResult<store::RecoverySummary> {
    with_conn(&state, |c| store::recovery_summary(c))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryExportResult {
    path: String,
    summary: store::RecoverySummary,
}

#[tauri::command]
fn recovery_export(app: tauri::AppHandle, state: State<Store>) -> CmdResult<RecoveryExportResult> {
    use tauri_plugin_dialog::{DialogExt, FilePath};
    let picked = app
        .dialog()
        .file()
        .set_file_name("recovered-work.json")
        .add_filter("JSON", &["json"])
        .blocking_save_file();
    let dest = match picked {
        Some(FilePath::Path(path)) => path,
        Some(_) => return Err("EXPORT_UNSUPPORTED: choose a local file path".into()),
        None => return Err("EXPORT_CANCELLED: no file chosen".into()),
    };
    let guard = state
        .0
        .lock()
        .map_err(|_| "local database lock poisoned".to_string())?;
    let summary = store::export_recovery(&guard, &dest)?;
    Ok(RecoveryExportResult {
        path: dest.to_string_lossy().into_owned(),
        summary,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // Official single-instance plugin: a second launch focuses the already-running window and
        // the new process exits 0. It must be registered before the other plugins.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let conn = match store::open(&dir.join("platform.db")) {
                Ok(conn) => conn,
                Err(e) => {
                    // Show a readable message instead of vanishing (or panicking through .expect).
                    let message = format!(
                        "PLATFORM Student could not open its local database.\n\n{e}\n\nThe file may be locked by another copy of the app, or damaged. Close any other copies and try again."
                    );
                    eprintln!("{message}");
                    app.dialog()
                        .message(&message)
                        .title("PLATFORM Student")
                        .kind(MessageDialogKind::Error)
                        .blocking_show();
                    std::process::exit(1);
                }
            };
            app.manage(Store(Mutex::new(conn)));
            app.manage(ActiveUser(Mutex::new(None)));
            app.manage(runner::RunRegistry::default());
            let bundled = app
                .path()
                .resource_dir()
                .ok()
                .map(|d| d.join("runtimes"))
                .filter(|d| d.join("manifest.json").is_file());
            let manager = runtimes::RuntimeManager::new(dir.clone()).with_bundled(bundled.clone());
            if let Some(root) = bundled {
                warm_up_bundled(root, manager.cache_dir(), dir.join("runner"));
            }
            app.manage(manager);
            app.manage(packs::PackManager::new(dir.clone()));
            app.manage(secrets::Secrets(Box::new(secrets::KeyringSecrets)));
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_active_user,
            store_auth_session,
            load_auth_session,
            delete_auth_session,
            store_save_draft,
            store_get_draft,
            store_list_drafts,
            store_mark_draft_synced,
            store_enqueue,
            store_due,
            store_ack,
            store_fail,
            store_counts,
            store_list_failed,
            store_save_note,
            store_list_notes,
            store_put_course,
            store_list_courses,
            store_delete_course,
            store_set_cursor,
            store_get_cursor,
            store_import_legacy,
            recovery_summary,
            recovery_export,
            runtimes_list,
            runtimes_available,
            runtimes_install,
            runtimes_remove,
            run_custom,
            cancel_run,
            packs_install_from_url,
            packs_import_file,
            packs_list,
            packs_remove,
            packs_list_questions,
            packs_get_question,
            run_question,
            attempts_list,
            attempts_due,
            attempts_ack,
            attempts_park,
            attempts_count_unsynced,
            attempts_retry_later,
            attempts_retry,
            attempts_requeue_retryable,
            activity_append,
            activity_seal_batch,
            activity_ack_batch,
            activity_counts,
            device_info,
            assessment_store_key,
            assessment_status
        ])
        .build(tauri::generate_context!());

    let app = match builder {
        Ok(app) => app,
        Err(err) => {
            // Never panic silently: report clearly, then exit non-zero.
            eprintln!("PLATFORM Student failed to start: {err}");
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            runner::cancel_warmup();
            if let Some(runs) = app_handle.try_state::<runner::RunRegistry>() {
                runs.cancel_all();
            }
            // Bounded wait so exit does not abandon student or warm-up child processes.
            runner::wait_for_idle(std::time::Duration::from_secs(5));
        }
    });
}

#[tauri::command]
fn runtimes_list(
    state: State<'_, Store>,
    manager: State<'_, runtimes::RuntimeManager>,
) -> CmdResult<Vec<runtimes::RuntimeInfo>> {
    runtimes::runtimes_list(&state, &manager)
}

/// Fill the bundled C/C++ compiler's cache in the background so the first student compile is fast.
fn warm_up_bundled(root: std::path::PathBuf, cache: std::path::PathBuf, work: std::path::PathBuf) {
    std::thread::spawn(move || {
        let _ = std::fs::create_dir_all(&work);
        for language in ["C", "CPP"] {
            if let Some(rt) = runtimes::bundled::resolve(&root, &cache, language)
                && let Err(e) = runner::warm_up(&rt, &work)
            {
                log::warn!("warm-up for {language} failed: {e}");
            }
        }
    });
}

#[tauri::command]
async fn runtimes_available(
    base_url: String,
    manager: State<'_, runtimes::RuntimeManager>,
) -> CmdResult<Vec<runtimes::IndexEntry>> {
    runtimes::runtimes_available(base_url, &manager).await
}

#[tauri::command]
async fn runtimes_install(
    app: tauri::AppHandle,
    state: State<'_, Store>,
    manager: State<'_, runtimes::RuntimeManager>,
    base_url: String,
    language: String,
) -> CmdResult<runtimes::RuntimeInfo> {
    runtimes::runtimes_install(app, &state, &manager, base_url, language).await
}

#[tauri::command]
fn runtimes_remove(
    state: State<'_, Store>,
    manager: State<'_, runtimes::RuntimeManager>,
    language: String,
    version: String,
) -> CmdResult<()> {
    runtimes::runtimes_remove(&state, &manager, &language, &version)
}

#[tauri::command]
fn cancel_run(run_id: String, runs: State<'_, runner::RunRegistry>) -> bool {
    runs.cancel(&run_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn run_custom(
    language: String,
    source: String,
    stdin: String,
    limits: runner::Limits,
    run_id: Option<String>,
    state: State<'_, Store>,
    manager: State<'_, runtimes::RuntimeManager>,
    runs: State<'_, runner::RunRegistry>,
) -> CmdResult<runner::RunResult> {
    let language = language.to_ascii_uppercase();
    let rt = runtimes::resolve(&state, &manager, &language)?;
    let spec = runner::RunSpec {
        language,
        source,
        tests: vec![runner::TestCase {
            id: "custom".into(),
            input: stdin,
            expected_output: None,
            hidden: false,
        }],
        limits: runner::Limits {
            time_limit_ms: limits.time_limit_ms.clamp(100, 60_000),
            memory_limit_mb: limits.memory_limit_mb.clamp(16, 2048),
            output_limit_kb: limits.output_limit_kb.clamp(1, 1024),
        },
        mode: runner::Mode::Custom,
    };
    let root = manager.root.join("runner");
    std::fs::create_dir_all(&root).map_err(|e| format!("IO: {e}"))?;
    let rid = run_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel_flag = runs.register(&rid);
    let res = tauri::async_runtime::spawn_blocking(move || {
        runner::run_tests_checked(&spec, &rt, &root, &cancel_flag)
    })
    .await
    .map_err(|e| format!("Runner task failed: {e}"));
    runs.unregister(&rid);
    res?
}

#[tauri::command]
async fn packs_install_from_url(
    url: String,
    sig_url: String,
    expected_sha256: String,
    state: State<'_, Store>,
    manager: State<'_, packs::PackManager>,
) -> CmdResult<packs::PackInfo> {
    packs::packs_install_from_url(&state, &manager, &url, &sig_url, &expected_sha256).await
}
#[tauri::command]
fn packs_import_file(
    path: String,
    state: State<'_, Store>,
    manager: State<'_, packs::PackManager>,
) -> CmdResult<packs::PackInfo> {
    packs::packs_import_file(&state, &manager, &path)
}
#[tauri::command]
fn packs_list(state: State<'_, Store>) -> CmdResult<Vec<packs::PackInfo>> {
    packs::packs_list(&state)
}
#[tauri::command]
fn packs_remove(
    pack_id: String,
    state: State<'_, Store>,
    manager: State<'_, packs::PackManager>,
) -> CmdResult<()> {
    packs::packs_remove(&state, &manager, &pack_id)
}
#[tauri::command]
fn packs_list_questions(
    pack_id: String,
    state: State<'_, Store>,
) -> CmdResult<Vec<packs::QuestionSummary>> {
    packs::packs_list_questions(&state, &pack_id)
}
#[tauri::command]
fn packs_get_question(
    pack_id: String,
    question_id: String,
    state: State<'_, Store>,
) -> CmdResult<packs::QuestionView> {
    packs::packs_get_question(&state, &pack_id, &question_id)
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn run_question(
    pack_id: String,
    question_id: String,
    language: String,
    source: String,
    mode: String,
    run_id: Option<String>,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
    pack_manager: State<'_, packs::PackManager>,
    runtime_manager: State<'_, runtimes::RuntimeManager>,
    secrets: State<'_, secrets::Secrets>,
    runs: State<'_, runner::RunRegistry>,
) -> CmdResult<runner::RunResult> {
    let uid = require_active_user(&active)?;
    let prepared = packs::prepare_question(
        &state,
        &pack_manager,
        &runtime_manager,
        secrets.0.as_ref(),
        &uid,
        &pack_id,
        &question_id,
        &language,
        &source,
        &mode,
    )?;
    let rid = run_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel_flag = runs.register(&rid);
    let spec = prepared.spec;
    let rt = prepared.runtime;
    let root = prepared.work_root;
    let run_res = tauri::async_runtime::spawn_blocking(move || {
        runner::run_tests_checked(&spec, &rt, &root, &cancel_flag)
    })
    .await
    .map_err(|e| format!("Runner task failed: {e}"));
    runs.unregister(&rid);
    let result = run_res??;
    packs::persist_attempt(
        &state,
        secrets.0.as_ref(),
        &uid,
        &prepared.row,
        &question_id,
        &language,
        &source,
        &result,
    )?;
    Ok(result)
}

// ---- Phase 05: attempts, activity, device (C6) ----

fn lock_store<'a>(
    state: &'a State<'_, Store>,
) -> CmdResult<std::sync::MutexGuard<'a, rusqlite::Connection>> {
    state
        .0
        .lock()
        .map_err(|_| "IO: local database lock poisoned".to_string())
}

#[tauri::command]
fn attempts_list(
    pack_id: Option<String>,
    question_id: Option<String>,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<Vec<attempts::AttemptRow>> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    attempts::list(&c, &uid, pack_id.as_deref(), question_id.as_deref())
        .map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn attempts_due(
    limit: i64,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<Vec<attempts::AttemptRow>> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    attempts::due(&c, &uid, limit).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn attempts_ack(
    attempt_ids: Vec<String>,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    let mut c = lock_store(&state)?;
    attempts::ack(&mut c, &uid, &attempt_ids).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn attempts_park(
    attempt_id: String,
    error: String,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    attempts::park(&c, &uid, &attempt_id, &error).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn attempts_count_unsynced(
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<i64> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    attempts::count_unsynced(&c, &uid).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn attempts_retry_later(
    attempt_id: String,
    error: String,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    attempts::retry_later(&c, &uid, &attempt_id, &error).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn attempts_retry(
    attempt_id: String,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    attempts::retry(&c, &uid, &attempt_id).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn attempts_requeue_retryable(
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    attempts::requeue_retryable(&c, &uid).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn activity_append(
    events: Vec<serde_json::Value>,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
    secrets: State<'_, secrets::Secrets>,
) -> CmdResult<usize> {
    let uid = require_active_user(&active)?;
    let mut c = lock_store(&state)?;
    activity::append(&mut c, secrets.0.as_ref(), &uid, events)
}
#[tauri::command]
fn activity_seal_batch(
    max_events: Option<i64>,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<Option<activity::SealedBatch>> {
    let uid = require_active_user(&active)?;
    let mut c = lock_store(&state)?;
    activity::seal_batch(&mut c, &uid, max_events.unwrap_or(2000))
}
#[tauri::command]
fn activity_ack_batch(
    batch_id: String,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<()> {
    let uid = require_active_user(&active)?;
    let mut c = lock_store(&state)?;
    activity::ack_batch(&mut c, &uid, &batch_id)
}
#[tauri::command]
fn activity_counts(
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
) -> CmdResult<activity::ActivityCounts> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    activity::counts(&c, &uid).map_err(|e| format!("IO: {e}"))
}
#[tauri::command]
fn device_info(
    state: State<'_, Store>,
    secrets: State<'_, secrets::Secrets>,
) -> CmdResult<device::DeviceInfo> {
    let c = lock_store(&state)?;
    device::ensure(&c, secrets.0.as_ref())
}

#[tauri::command]
fn assessment_store_key(
    assessment_id: String,
    key_id: String,
    key_b64: String,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
    secrets: State<'_, secrets::Secrets>,
) -> CmdResult<()> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    assessment::store_key(
        &c,
        secrets.0.as_ref(),
        &uid,
        &assessment_id,
        &key_id,
        &key_b64,
        assessment::now_ms(),
    )
}
#[tauri::command]
fn assessment_status(
    pack_id: String,
    state: State<'_, Store>,
    active: State<'_, ActiveUser>,
    secrets: State<'_, secrets::Secrets>,
) -> CmdResult<assessment::AssessmentStatus> {
    let uid = require_active_user(&active)?;
    let c = lock_store(&state)?;
    let row = store::packs_get(&c, &pack_id)
        .map_err(|e| format!("IO: {e}"))?
        .ok_or_else(|| format!("PACK_NOT_FOUND: {pack_id}"))?;
    let manifest: serde_json::Value =
        serde_json::from_str(&row.manifest_json).map_err(|_| "INVALID_MANIFEST".to_string())?;
    let info = assessment::info(&manifest)?;
    let aid = row.assessment_id.ok_or("INVALID_MANIFEST: assessmentId")?;
    assessment::status(&c, secrets.0.as_ref(), &uid, &aid, &info)
}

const CREDENTIAL_SERVICE: &str = "com.platform.student";
const CREDENTIAL_USER: &str = "auth-session";

const CREDENTIAL_CHUNK_CHARS: usize = 900;

static KEYRING_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq)]
enum KvError {
    NoEntry,
    Other(String),
}

trait KvBackend {
    fn get(&self, key: &str) -> Result<String, KvError>;
    fn set(&self, key: &str, val: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), KvError>;
}

/// Platform-native keychain backend: Windows Credential Manager, macOS Keychain, or the
/// freedesktop Secret Service on Linux. The `keyring` crate selects the store per target.
struct KeyringKvBackend<'a> {
    service: &'a str,
}

/// Maps a keyring error to a stable message. Availability faults (no unlocked Secret
/// Service, locked/locked-down store) include "unavailable" so the JS session adapter can
/// fall back to an in-memory session with a clear message instead of failing sign-in.
fn keyring_kv_message(context: &str, e: keyring::Error) -> String {
    match e {
        keyring::Error::NoStorageAccess(_)
        | keyring::Error::PlatformFailure(_)
        | keyring::Error::Invalid(..)
        | keyring::Error::NoDefaultStore
        | keyring::Error::NotSupportedByStore(_) => {
            format!("Secure credential storage unavailable: {e}")
        }
        _ => format!("Could not {context} secure credentials: {e}"),
    }
}

impl KvBackend for KeyringKvBackend<'_> {
    fn get(&self, key: &str) -> Result<String, KvError> {
        let entry = keyring::Entry::new(self.service, key)
            .map_err(|e| KvError::Other(keyring_kv_message("read", e)))?;
        match entry.get_password() {
            Ok(v) => Ok(v),
            Err(keyring::Error::NoEntry) => Err(KvError::NoEntry),
            Err(e) => Err(KvError::Other(keyring_kv_message("read", e))),
        }
    }
    fn set(&self, key: &str, val: &str) -> Result<(), String> {
        let entry =
            keyring::Entry::new(self.service, key).map_err(|e| keyring_kv_message("store", e))?;
        entry
            .set_password(val)
            .map_err(|e| keyring_kv_message("store", e))
    }
    fn delete(&self, key: &str) -> Result<(), KvError> {
        let entry = keyring::Entry::new(self.service, key)
            .map_err(|e| KvError::Other(keyring_kv_message("remove", e)))?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Err(KvError::NoEntry),
            Err(e) => Err(KvError::Other(keyring_kv_message("remove", e))),
        }
    }
}

fn parse_v2_header(val: &str) -> Option<(u64, usize)> {
    let rest = val.strip_prefix("v2:")?;
    let (gen_str, count_str) = rest.split_once(':')?;
    let generation = gen_str.parse::<u64>().ok()?;
    let count = count_str.parse::<usize>().ok()?;
    Some((generation, count))
}

fn parse_v3_header(val: &str) -> Option<(u64, usize, usize, &str)> {
    let rest = val.strip_prefix("v3:")?;
    let mut parts = rest.splitn(4, ':');
    let generation = parts.next()?.parse::<u64>().ok()?;
    let count = parts.next()?.parse::<usize>().ok()?;
    let byte_len = parts.next()?.parse::<usize>().ok()?;
    let checksum = parts.next()?;
    if checksum.len() != 64 || !checksum.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some((generation, count, byte_len, checksum))
}

fn cleanup_old_chunks_with(backend: &dyn KvBackend, user: &str, old_header: Option<&str>) {
    let Some(header) = old_header else {
        return;
    };
    if let Some((old_gen, old_count, _, _)) = parse_v3_header(header) {
        for idx in 0..old_count {
            let _ = backend.delete(&format!("{user}:v3:{old_gen}:{idx}"));
        }
    } else if let Some((old_gen, old_count)) = parse_v2_header(header) {
        for idx in 0..old_count {
            let _ = backend.delete(&format!("{user}:v2:{old_gen}:{idx}"));
        }
    } else if let Some(old_count) = header
        .strip_prefix("chunks:")
        .and_then(|n| n.parse::<usize>().ok())
    {
        for idx in 0..old_count {
            let _ = backend.delete(&format!("{user}:{idx}"));
        }
    }
}

fn store_session_with(backend: &dyn KvBackend, user: &str, session: &str) -> Result<(), String> {
    // Windows Credential Manager caps CredentialBlobSize at 2560 bytes (1280 UTF-16 chars).
    // Only NoEntry may mean "no prior header"; any other read error aborts so we never overwrite live chunks.
    let old_header = match backend.get(user) {
        Ok(h) => Some(h),
        Err(KvError::NoEntry) => None,
        Err(KvError::Other(e)) => return Err(e),
    };
    let prev_gen = old_header
        .as_deref()
        .and_then(|h| {
            parse_v3_header(h)
                .map(|(g, _, _, _)| g)
                .or_else(|| parse_v2_header(h).map(|(g, _)| g))
        })
        .unwrap_or(0);
    let next_gen = prev_gen.wrapping_add(1).max(1);

    let chars: Vec<char> = session.chars().collect();
    let chunks: Vec<String> = if chars.is_empty() {
        vec![String::new()]
    } else {
        chars
            .chunks(CREDENTIAL_CHUNK_CHARS)
            .map(|c| c.iter().collect())
            .collect()
    };
    let checksum = attempts::sha256_hex(session.as_bytes());
    let byte_len = session.len();

    for (idx, chunk) in chunks.iter().enumerate() {
        if let Err(e) = backend.set(&format!("{user}:v3:{next_gen}:{idx}"), chunk) {
            for j in 0..=idx {
                let _ = backend.delete(&format!("{user}:v3:{next_gen}:{j}"));
            }
            return Err(e);
        }
    }

    // Read-back and verify length + checksum BEFORE updating the header.
    let mut readback = String::with_capacity(byte_len);
    for idx in 0..chunks.len() {
        match backend.get(&format!("{user}:v3:{next_gen}:{idx}")) {
            Ok(s) => readback.push_str(&s),
            Err(e) => {
                for j in 0..chunks.len() {
                    let _ = backend.delete(&format!("{user}:v3:{next_gen}:{j}"));
                }
                return Err(match e {
                    KvError::NoEntry => "KEYCHAIN_VERIFY_FAILED: chunk missing on read-back".into(),
                    KvError::Other(msg) => msg,
                });
            }
        }
    }
    if readback.len() != byte_len || attempts::sha256_hex(readback.as_bytes()) != checksum {
        for j in 0..chunks.len() {
            let _ = backend.delete(&format!("{user}:v3:{next_gen}:{j}"));
        }
        return Err("KEYCHAIN_VERIFY_FAILED: checksum mismatch on read-back".into());
    }

    backend.set(
        user,
        &format!("v3:{next_gen}:{}:{byte_len}:{checksum}", chunks.len()),
    )?;
    cleanup_old_chunks_with(backend, user, old_header.as_deref());
    Ok(())
}

fn load_session_with(backend: &dyn KvBackend, user: &str) -> Result<Option<String>, String> {
    let val = match backend.get(user) {
        Ok(session) => session,
        Err(KvError::NoEntry) => return Ok(None),
        Err(KvError::Other(e)) => return Err(e),
    };
    if let Some((generation, count, byte_len, checksum)) = parse_v3_header(&val) {
        let mut out = String::with_capacity(byte_len);
        for idx in 0..count {
            match backend.get(&format!("{user}:v3:{generation}:{idx}")) {
                Ok(s) => out.push_str(&s),
                Err(KvError::NoEntry) => {
                    return Err(format!(
                        "KEYCHAIN_INCOMPLETE: missing v3 chunk {idx} of {count}"
                    ));
                }
                Err(KvError::Other(e)) => return Err(e),
            }
        }
        if out.len() != byte_len || attempts::sha256_hex(out.as_bytes()) != checksum {
            return Err("KEYCHAIN_CORRUPT: session checksum mismatch".into());
        }
        return Ok(Some(out));
    }
    if let Some((generation, count)) = parse_v2_header(&val) {
        let mut out = String::new();
        for idx in 0..count {
            match backend.get(&format!("{user}:v2:{generation}:{idx}")) {
                Ok(s) => out.push_str(&s),
                Err(KvError::NoEntry) => {
                    return Err(format!(
                        "KEYCHAIN_INCOMPLETE: missing v2 chunk {idx} of {count}"
                    ));
                }
                Err(KvError::Other(e)) => return Err(e),
            }
        }
        return Ok(Some(out));
    }
    let Some(count_str) = val.strip_prefix("chunks:") else {
        return Ok(Some(val));
    };
    let count: usize = count_str
        .parse()
        .map_err(|_| "KEYCHAIN_CORRUPT: invalid legacy chunk header".to_string())?;
    let mut out = String::new();
    for idx in 0..count {
        match backend.get(&format!("{user}:{idx}")) {
            Ok(s) => out.push_str(&s),
            Err(KvError::NoEntry) => {
                return Err(format!(
                    "KEYCHAIN_INCOMPLETE: missing legacy chunk {idx} of {count}"
                ));
            }
            Err(KvError::Other(e)) => return Err(e),
        }
    }
    Ok(Some(out))
}

fn delete_session_with(backend: &dyn KvBackend, user: &str) -> Result<(), String> {
    let existing = match backend.get(user) {
        Ok(h) => Some(h),
        Err(KvError::NoEntry) => None,
        Err(KvError::Other(e)) => return Err(e),
    };
    match backend.delete(user) {
        Ok(()) | Err(KvError::NoEntry) => {}
        Err(KvError::Other(e)) => return Err(e),
    }
    cleanup_old_chunks_with(backend, user, existing.as_deref());
    Ok(())
}

fn store_session_in_keyring(service: &str, user: &str, session: &str) -> Result<(), String> {
    let _guard = KEYRING_MUTEX
        .lock()
        .map_err(|_| "Credential store lock poisoned".to_string())?;
    store_session_with(&KeyringKvBackend { service }, user, session)
}

fn load_session_from_keyring(service: &str, user: &str) -> Result<Option<String>, String> {
    let _guard = KEYRING_MUTEX
        .lock()
        .map_err(|_| "Credential store lock poisoned".to_string())?;
    load_session_with(&KeyringKvBackend { service }, user)
}

fn delete_session_from_keyring(service: &str, user: &str) -> Result<(), String> {
    let _guard = KEYRING_MUTEX
        .lock()
        .map_err(|_| "Credential store lock poisoned".to_string())?;
    delete_session_with(&KeyringKvBackend { service }, user)
}

#[tauri::command]
fn store_auth_session(session: String) -> Result<(), String> {
    store_session_in_keyring(CREDENTIAL_SERVICE, CREDENTIAL_USER, &session)
}

#[tauri::command]
fn load_auth_session() -> Result<Option<String>, String> {
    load_session_from_keyring(CREDENTIAL_SERVICE, CREDENTIAL_USER)
}

#[tauri::command]
fn delete_auth_session() -> Result<(), String> {
    delete_session_from_keyring(CREDENTIAL_SERVICE, CREDENTIAL_USER)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;

    struct MockKv {
        map: StdMutex<HashMap<String, String>>,
        fail_get_on: StdMutex<Option<(String, KvError)>>,
        fail_set_on: StdMutex<Option<String>>,
    }

    impl MockKv {
        fn new() -> Self {
            Self {
                map: StdMutex::new(HashMap::new()),
                fail_get_on: StdMutex::new(None),
                fail_set_on: StdMutex::new(None),
            }
        }
    }

    impl KvBackend for MockKv {
        fn get(&self, key: &str) -> Result<String, KvError> {
            if let Some((target, err)) = self.fail_get_on.lock().unwrap().clone()
                && key == target
            {
                return Err(err);
            }
            self.map
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .ok_or(KvError::NoEntry)
        }
        fn set(&self, key: &str, val: &str) -> Result<(), String> {
            if let Some(target) = self.fail_set_on.lock().unwrap().clone()
                && key == target
            {
                return Err(format!("injected write failure on {key}"));
            }
            self.map
                .lock()
                .unwrap()
                .insert(key.to_string(), val.to_string());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), KvError> {
            self.map
                .lock()
                .unwrap()
                .remove(key)
                .map(|_| ())
                .ok_or(KvError::NoEntry)
        }
    }

    #[test]
    fn v3_roundtrips_long_tokens_and_cleans_up_old_generation_chunks() {
        let kv = MockKv::new();
        let long_a = "A".repeat(3100);
        let long_b = "B".repeat(2900);
        store_session_with(&kv, "auth", &long_a).unwrap();
        assert_eq!(load_session_with(&kv, "auth").unwrap(), Some(long_a));
        assert!(kv.map.lock().unwrap().contains_key("auth:v3:1:0"));
        assert!(kv.map.lock().unwrap().contains_key("auth:v3:1:3"));

        store_session_with(&kv, "auth", &long_b).unwrap();
        assert_eq!(load_session_with(&kv, "auth").unwrap(), Some(long_b));
        // Gen 1 chunks must be cleaned up after gen 2 succeeds.
        assert!(!kv.map.lock().unwrap().contains_key("auth:v3:1:0"));
        assert!(kv.map.lock().unwrap().contains_key("auth:v3:2:0"));

        delete_session_with(&kv, "auth").unwrap();
        assert!(kv.map.lock().unwrap().is_empty());
    }

    #[test]
    fn legacy_formats_v0_v1_v2_load_and_missing_chunk_is_error_not_none() {
        let kv = MockKv::new();
        // v0 raw JSON
        kv.set("auth", "{\"v\":0}").unwrap();
        assert_eq!(
            load_session_with(&kv, "auth").unwrap(),
            Some("{\"v\":0}".into())
        );

        // v1 chunks:<n>
        kv.set("auth", "chunks:2").unwrap();
        kv.set("auth:0", "hel").unwrap();
        kv.set("auth:1", "lo").unwrap();
        assert_eq!(
            load_session_with(&kv, "auth").unwrap(),
            Some("hello".into())
        );

        // v2:<gen>:<count>
        kv.set("auth", "v2:5:2").unwrap();
        kv.set("auth:v2:5:0", "foo").unwrap();
        kv.set("auth:v2:5:1", "bar").unwrap();
        assert_eq!(
            load_session_with(&kv, "auth").unwrap(),
            Some("foobar".into())
        );

        // Missing chunk MUST return Err, never Ok(None) (silent logout).
        kv.delete("auth:v2:5:1").unwrap();
        let err = load_session_with(&kv, "auth").unwrap_err();
        assert!(err.contains("KEYCHAIN_INCOMPLETE"), "got {err}");
    }

    #[test]
    fn locked_keychain_and_write_crashes_preserve_previous_generation() {
        let kv = MockKv::new();
        let gen1 = "G1-".repeat(500);
        store_session_with(&kv, "auth", &gen1).unwrap();

        // Locked keychain on header read must NOT overwrite gen 1!
        *kv.fail_get_on.lock().unwrap() =
            Some(("auth".into(), KvError::Other("keychain locked".into())));
        assert!(store_session_with(&kv, "auth", "G2").is_err());
        *kv.fail_get_on.lock().unwrap() = None;
        assert_eq!(load_session_with(&kv, "auth").unwrap(), Some(gen1.clone()));

        // Crash during chunk write must leave gen 1 intact and clean up partial gen 2.
        *kv.fail_set_on.lock().unwrap() = Some("auth:v3:2:1".into());
        assert!(store_session_with(&kv, "auth", &"G2-".repeat(500)).is_err());
        *kv.fail_set_on.lock().unwrap() = None;
        assert_eq!(load_session_with(&kv, "auth").unwrap(), Some(gen1.clone()));
        assert!(!kv.map.lock().unwrap().contains_key("auth:v3:2:0"));

        // Crash during header write must leave gen 1 intact.
        *kv.fail_set_on.lock().unwrap() = Some("auth".into());
        assert!(store_session_with(&kv, "auth", "G2").is_err());
        *kv.fail_set_on.lock().unwrap() = None;
        assert_eq!(load_session_with(&kv, "auth").unwrap(), Some(gen1.clone()));

        // Checksum corruption on load returns Err.
        kv.set("auth:v3:1:0", &"X".repeat(900)).unwrap();
        let err = load_session_with(&kv, "auth").unwrap_err();
        assert!(err.contains("KEYCHAIN_CORRUPT"), "got {err}");
    }

    #[test]
    fn keyring_roundtrips_isolated_key_or_reports_unavailable() {
        assert_eq!(CREDENTIAL_SERVICE, "com.platform.student");
        assert_eq!(CREDENTIAL_USER, "auth-session");
        let test_service = "com.platform.student.unit-test";
        let test_user = "test-session-entry";
        let _ = delete_session_from_keyring(test_service, test_user);
        match store_session_in_keyring(test_service, test_user, "{\"ok\":true}") {
            Ok(()) => {
                assert_eq!(
                    load_session_from_keyring(test_service, test_user).unwrap(),
                    Some("{\"ok\":true}".to_string())
                );
                delete_session_from_keyring(test_service, test_user).unwrap();
                assert_eq!(
                    load_session_from_keyring(test_service, test_user).unwrap(),
                    None
                );
            }
            // Headless Linux (no unlocked Secret Service) must fail with a clear, actionable
            // message rather than silently persisting tokens in plaintext.
            Err(e) => assert!(
                e.to_lowercase().contains("unavailable"),
                "unexpected keychain error: {e}"
            ),
        }
    }

    #[test]
    fn keyring_unavailable_variants_say_unavailable() {
        for e in [
            keyring::Error::NoDefaultStore,
            keyring::Error::NotSupportedByStore("no secret service".into()),
        ] {
            let msg = keyring_kv_message("read", e);
            assert!(
                msg.to_lowercase().contains("unavailable"),
                "expected an unavailable message, got {msg}"
            );
        }
    }

    #[test]
    fn stored_session_user_id_reads_nested_and_flat_shapes() {
        // supabase-js stores the session as a JSON string inside the bag under the storage key.
        let nested = "{\"platform-student-auth\":\"{\\\"user\\\":{\\\"id\\\":\\\"user-a\\\"},\\\"refresh_token\\\":\\\"r\\\"}\"}";
        assert_eq!(stored_session_user_id(nested).as_deref(), Some("user-a"));
        // A flat object with a direct user.id also resolves.
        assert_eq!(
            stored_session_user_id("{\"user\":{\"id\":\"user-b\"}}").as_deref(),
            Some("user-b")
        );
        // Missing/blank structures yield None rather than panicking.
        assert_eq!(stored_session_user_id("{}"), None);
        assert_eq!(stored_session_user_id("not json"), None);
        assert_eq!(stored_session_user_id("{\"user\":{}}"), None);
    }
}
