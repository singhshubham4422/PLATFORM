use super::read::safe_path;

#[test]
fn pack_paths_reject_traversal_and_absolute_paths() {
    for p in [
        "../escape",
        "a/../../escape",
        "C:/temp/a",
        "/root/a",
        "a\\b",
        "",
    ] {
        assert!(!safe_path(p), "{p}")
    }
    for p in ["manifest.json", "questions/q.json", "tests/q.hidden.json"] {
        assert!(safe_path(p), "{p}")
    }
}

#[test]
fn test_without_id_gets_a_stable_generated_id() {
    let imported = serde_json::json!({"input": "12 45", "expectedOutput": "45 12"});
    let first = super::question::test_case(&imported, 0).unwrap();
    let again = super::question::test_case(&imported, 0).unwrap();
    assert_eq!(first.id, "t0");
    assert_eq!(first.id, again.id);
    assert_eq!(first.input, "12 45");
    assert_eq!(first.expected_output.as_deref(), Some("45 12"));

    let explicit = serde_json::json!({"id": "abc", "expectedOutput": "x"});
    assert_eq!(super::question::test_case(&explicit, 7).unwrap().id, "abc");
}

#[test]
fn test_without_expected_output_is_still_rejected() {
    let bad = serde_json::json!({"input": "1"});
    assert_eq!(
        super::question::test_case(&bad, 0).unwrap_err(),
        "INVALID_MANIFEST"
    );
}

#[test]
#[ignore = "needs PLATFORM_TEST_PACK (signed .lpack), PLATFORM_TEST_RUNTIMES_DIR, PLATFORM_TEST_QUESTION, PLATFORM_TEST_SOURCE"]
fn an_imported_pack_with_id_less_visible_tests_runs_through_the_production_path() {
    let pack = std::env::var("PLATFORM_TEST_PACK").expect("PLATFORM_TEST_PACK");
    let runtimes = std::env::var("PLATFORM_TEST_RUNTIMES_DIR").expect("PLATFORM_TEST_RUNTIMES_DIR");
    let qid = std::env::var("PLATFORM_TEST_QUESTION").expect("PLATFORM_TEST_QUESTION");
    let source = match std::env::var("PLATFORM_TEST_SOURCE_FILE") {
        Ok(path) => std::fs::read_to_string(path).unwrap(),
        Err(_) => std::env::var("PLATFORM_TEST_SOURCE").unwrap_or_default(),
    };
    let language = std::env::var("PLATFORM_TEST_LANGUAGE").unwrap_or_else(|_| "JAVA".into());

    let base = std::env::temp_dir().join(format!("platform-pack-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(base.join("app")).unwrap();
    let conn = crate::store::open(&base.join("store.db")).unwrap();
    let store = crate::store::Store(std::sync::Mutex::new(conn));
    let manager = super::PackManager {
        root: base.join("app"),
        busy: Default::default(),
    };
    let info = super::packs_import_file(&store, &manager, &pack).unwrap();
    assert!(info.question_count > 0);

    let secrets = crate::secrets::MemorySecrets::default();
    let rt_manager = crate::runtimes::RuntimeManager::new(base.join("runtimes"))
        .with_bundled(Some(std::path::PathBuf::from(&runtimes)));
    let prepared = super::prepare_question(
        &store,
        &manager,
        &rt_manager,
        &secrets,
        "e2e-user",
        &info.pack_id,
        &qid,
        &language,
        &source,
        "RUN",
    )
    .unwrap();
    assert!(
        prepared.spec.tests.iter().all(|t| !t.id.is_empty()),
        "every visible test must have an id"
    );
    assert!(
        !prepared.spec.tests.is_empty(),
        "visible tests must be present"
    );
    let result = crate::runner::run_tests_checked(
        &prepared.spec,
        &prepared.runtime,
        &prepared.work_root,
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(result.total, prepared.spec.tests.len());
    assert_eq!(result.verdict, "ACCEPTED", "{:?}", result.tests);

    let submitted = super::prepare_question(
        &store,
        &manager,
        &rt_manager,
        &secrets,
        "e2e-user",
        &info.pack_id,
        &qid,
        &language,
        &source,
        "SUBMIT",
    )
    .unwrap();
    assert!(
        submitted.spec.tests.len() > prepared.spec.tests.len(),
        "submit must add the hidden tests"
    );
    let hidden = crate::runner::run_tests_checked(
        &submitted.spec,
        &submitted.runtime,
        &submitted.work_root,
        &std::sync::atomic::AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(hidden.verdict, "ACCEPTED", "{:?}", hidden.tests);
}

#[test]
fn pack_row_migration_is_repeatable() {
    let mut c = rusqlite::Connection::open_in_memory().unwrap();
    crate::store::migrate(&mut c).unwrap();
    crate::store::migrate(&mut c).unwrap();
    let n: i64 = c
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='packs'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 1)
}
