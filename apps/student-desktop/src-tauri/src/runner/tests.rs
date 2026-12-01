use super::*;

#[test]
fn mode_and_contract_fields_serialize_in_camel_case() {
    let result = RunResult {
        attempt_id: "id".into(),
        mode: Mode::Custom,
        verdict: "ACCEPTED".into(),
        compile_output: None,
        tests: vec![],
        passed: 0,
        total: 1,
        total_time_ms: 0,
        started_at: "2026-01-01T00:00:00.000Z".into(),
        finished_at: "2026-01-01T00:00:00.000Z".into(),
    };
    let v = serde_json::to_value(result).unwrap();
    assert_eq!(v["mode"], "CUSTOM");
    assert!(v.get("attemptId").is_some());
}
#[test]
fn java_class_matches_language_config_rules() {
    assert_eq!(
        java_main_class("public final class Solution {}"),
        "Solution"
    );
    assert_eq!(java_main_class("class Hidden {}"), "Main");
}

// ---- Behavioural tests with the `runner_probe` helper as a fake runtime (no real compilers). ----
#[cfg(windows)]
mod probe {
    use super::*;
    use crate::runtimes::ResolvedRuntime;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::OnceLock;

    /// Compiles examples/runner_probe.rs once per test binary.
    fn probe_dir() -> &'static Path {
        static DIR: OnceLock<PathBuf> = OnceLock::new();
        DIR.get_or_init(|| {
            let dir = std::env::temp_dir().join(format!("lp-probe-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("examples/runner_probe.rs");
            let ok = Command::new(option_env!("RUSTC").unwrap_or("rustc"))
                .args(["-O", "-o"])
                .arg(dir.join("runner_probe.exe"))
                .arg(src)
                .status()
                .unwrap()
                .success();
            assert!(ok, "could not build runner_probe");
            dir
        })
    }

    fn runtime(exe: &str, args: &[&str]) -> ResolvedRuntime {
        let mut run = vec![format!("{{runtime}}/{exe}")];
        run.extend(args.iter().map(|a| a.to_string()));
        ResolvedRuntime {
            language: "PYTHON".into(),
            version: "test".into(),
            path: probe_dir().to_string_lossy().into_owned(),
            source_file: "main.py".into(),
            compile: None,
            run,
            env: Vec::new(),
        }
    }

    fn spec(tests: Vec<TestCase>, mode: Mode, time_ms: u64, mem_mb: u64, out_kb: u64) -> RunSpec {
        RunSpec {
            language: "PYTHON".into(),
            source: "print(1)".into(),
            tests,
            limits: Limits {
                time_limit_ms: time_ms,
                memory_limit_mb: mem_mb,
                output_limit_kb: out_kb,
            },
            mode,
        }
    }

    fn case(id: &str, input: &str, expected: &str, hidden: bool) -> TestCase {
        TestCase {
            id: id.into(),
            input: input.into(),
            expected_output: Some(expected.into()),
            hidden,
        }
    }

    fn run(
        args: &[&str],
        tests: Vec<TestCase>,
        time_ms: u64,
        mem_mb: u64,
        out_kb: u64,
    ) -> RunResult {
        let work = tempfile::tempdir().unwrap();
        let r = run_tests(
            &spec(tests, Mode::Run, time_ms, mem_mb, out_kb),
            &runtime("runner_probe.exe", args),
            work.path(),
        );
        assert_eq!(
            std::fs::read_dir(work.path()).unwrap().count(),
            0,
            "work folder not removed"
        );
        r
    }

    #[test]
    fn accepted_and_wrong_answer_use_output_normalisation() {
        let r = run(
            &["echo"],
            vec![case("v1", "a  \r\nb\r\n\r\n", "a\nb", false)],
            2000,
            256,
            64,
        );
        assert_eq!(r.verdict, "ACCEPTED");
        let r = run(&["echo"], vec![case("v1", "a", "b", false)], 2000, 256, 64);
        assert_eq!(r.verdict, "WRONG_ANSWER");
    }

    #[test]
    fn non_zero_exit_is_runtime_error() {
        assert_eq!(
            run(
                &["exit", "3"],
                vec![case("v1", "", "", false)],
                2000,
                256,
                64
            )
            .verdict,
            "RUNTIME_ERROR"
        );
    }

    #[test]
    fn busy_loop_hits_the_cpu_limit_and_sleep_hits_the_wall_limit() {
        let r = run(&["busy"], vec![case("v1", "", "", false)], 500, 256, 64);
        assert_eq!(r.verdict, "TIME_LIMIT_EXCEEDED");
        // CPU limit (500 ms) must stop it well before the wall limit (2 × 500 + 1000 ms).
        assert!(r.tests[0].time_ms < 1900, "took {} ms", r.tests[0].time_ms);
        assert_eq!(
            run(&["sleep"], vec![case("v1", "", "", false)], 300, 256, 64).verdict,
            "TIME_LIMIT_EXCEEDED"
        );
    }

    #[test]
    fn allocation_over_the_limit_is_memory_limit_exceeded() {
        let r = run(
            &["alloc", "512"],
            vec![case("v1", "", "", false)],
            4000,
            64,
            64,
        );
        assert_eq!(r.verdict, "MEMORY_LIMIT_EXCEEDED", "got {r:?}");
        let ok = run(
            &["alloc", "8"],
            vec![case("v1", "", "", false)],
            6000,
            256,
            64,
        );
        assert_eq!(
            ok.tests[0].verdict, "ACCEPTED",
            "8 MB under a 256 MB limit must run normally"
        );
        assert!(
            ok.tests[0].memory_kb >= 8 * 1024,
            "peak memory reported: {}",
            ok.tests[0].memory_kb
        );
    }

    #[test]
    fn flooding_stdout_is_output_limit_exceeded() {
        assert_eq!(
            run(&["flood"], vec![case("v1", "", "", false)], 4000, 256, 64).verdict,
            "OUTPUT_LIMIT_EXCEEDED"
        );
    }

    #[test]
    fn fork_bomb_is_contained_and_leaves_no_processes() {
        let exe = "runner_probe_fork.exe";
        std::fs::copy(probe_dir().join("runner_probe.exe"), probe_dir().join(exe)).unwrap();
        let work = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        let r = run_tests(
            &spec(vec![case("v1", "", "", false)], Mode::Run, 1000, 256, 64),
            &runtime(exe, &["children"]),
            work.path(),
        );
        assert!(
            matches!(r.verdict.as_str(), "RUNTIME_ERROR" | "TIME_LIMIT_EXCEEDED"),
            "{}",
            r.verdict
        );
        assert!(
            started.elapsed().as_secs() < 10,
            "run hung: {:?}",
            started.elapsed()
        );
        std::thread::sleep(std::time::Duration::from_millis(300));
        let list = Command::new("tasklist")
            .args(["/FI", &format!("IMAGENAME eq {exe}"), "/NH"])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&list.stdout);
        assert!(!text.contains(exe), "probe processes survived:\n{text}");
    }

    #[test]
    fn student_process_does_not_inherit_the_parent_environment() {
        // SAFETY: single test touching this variable; set before spawning.
        unsafe { std::env::set_var("PLATFORM_SECRET_TEST", "1") };
        let r = run(
            &["env"],
            vec![TestCase {
                id: "custom".into(),
                input: String::new(),
                expected_output: None,
                hidden: false,
            }],
            2000,
            256,
            64,
        );
        let out = r.tests[0].stdout.clone().unwrap_or_default();
        assert!(!out.contains("PLATFORM_SECRET_TEST"), "parent env leaked");
        assert!(out.to_uppercase().contains("PATH="));
    }

    #[test]
    fn hidden_results_carry_no_data_and_stop_after_first_hidden_failure() {
        let work = tempfile::tempdir().unwrap();
        let r = run_tests(
            &spec(
                vec![
                    case("v1", "x", "x", false),
                    case("h1", "SECRET-IN-1", "nope", true),
                    case("h2", "SECRET-IN-2", "SECRET-IN-2", true),
                ],
                Mode::Submit,
                2000,
                256,
                64,
            ),
            &runtime("runner_probe.exe", &["echo"]),
            work.path(),
        );
        assert_eq!(r.verdict, "WRONG_ANSWER");
        assert_eq!(
            r.tests.len(),
            2,
            "stops after the first failing hidden test"
        );
        assert_eq!(r.total, 3);
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("SECRET"), "hidden data leaked: {json}");
        assert!(
            r.tests[1].stdout.is_none()
                && r.tests[1].input.is_none()
                && r.tests[1].expected_output.is_none()
        );
    }

    #[test]
    fn clean_scrubs_work_paths() {
        let work = PathBuf::from(r"C:\tmp\run-123");
        let raw = br"error at C:\tmp\run-123\src\main.c and C:/tmp/run-123/out/main.exe";
        let cleaned = clean(raw, &work);
        assert!(!cleaned.contains("run-123"), "work path leaked: {cleaned}");
        assert!(cleaned.contains("<work>"));
    }

    #[test]
    fn minimal_env_isolates_both_zig_caches_per_run() {
        let mut rt = runtime("runner_probe.exe", &["env"]);
        rt.env = vec![
            ("ZIG_GLOBAL_CACHE_DIR".into(), r"C:\shared\zig".into()),
            ("ZIG_LOCAL_CACHE_DIR".into(), r"C:\shared\zig".into()),
        ];
        let work = tempfile::tempdir().unwrap();
        let r = run_tests(
            &spec(
                vec![TestCase {
                    id: "custom".into(),
                    input: String::new(),
                    expected_output: None,
                    hidden: false,
                }],
                Mode::Custom,
                2000,
                256,
                64,
            ),
            &rt,
            work.path(),
        );
        let out = r.tests[0].stdout.clone().unwrap_or_default();
        assert!(
            !out.contains("ZIG_GLOBAL_CACHE_DIR"),
            "ZIG_GLOBAL_CACHE_DIR must not be passed to the run step: {out}"
        );
        assert!(
            !out.contains("ZIG_LOCAL_CACHE_DIR"),
            "ZIG_LOCAL_CACHE_DIR must not be passed to the run step: {out}"
        );
    }

    #[test]
    fn compile_step_isolates_both_zig_caches_and_rejects_poisoned_seed() {
        let mut rt = runtime("runner_probe.exe", &["env"]);
        rt.compile = Some(vec![rt.run[0].clone(), "env".into()]);
        let work = tempfile::tempdir().unwrap();
        let seed_cache = work
            .path()
            .join("seed-zig")
            .join(rt.language.to_ascii_lowercase());
        std::fs::create_dir_all(&seed_cache).unwrap();
        std::fs::write(seed_cache.join("libc.a"), b"clean-seed-bytes").unwrap();
        write_seed_manifest(&seed_cache).unwrap();
        rt.env = vec![(
            "ZIG_GLOBAL_CACHE_DIR".into(),
            work.path().join("seed-zig").to_string_lossy().into_owned(),
        )];

        let exe = std::path::Path::new(&rt.path).join(if cfg!(windows) {
            "runner_probe.exe"
        } else {
            "runner_probe"
        });
        let run1 = tempfile::tempdir_in(work.path()).unwrap();
        let mut cmd1 = std::process::Command::new(&exe);
        cmd1.arg("env");
        minimal_env(&mut cmd1, &rt, run1.path(), true, &AtomicBool::new(false));
        let out1 = String::from_utf8_lossy(&cmd1.output().unwrap().stdout).into_owned();
        // Both ZIG_GLOBAL_CACHE_DIR and ZIG_LOCAL_CACHE_DIR must be private per run, NOT seed_cache!
        assert!(out1.contains(&format!(
            "ZIG_GLOBAL_CACHE_DIR={}",
            run1.path().join("zig-global").to_string_lossy()
        )));
        assert!(out1.contains(&format!(
            "ZIG_LOCAL_CACHE_DIR={}",
            run1.path().join("zig-local").to_string_lossy()
        )));
        assert_eq!(
            std::fs::read(run1.path().join("zig-global").join("libc.a")).unwrap(),
            b"clean-seed-bytes"
        );

        // Student code poisons the known seed cache directory.
        std::fs::write(seed_cache.join("libc.a"), b"POISONED").unwrap();
        std::fs::write(seed_cache.join("student-poison-marker"), b"evil").unwrap();

        // Next compile must reject the poisoned seed and start with a clean private zig-global!
        let run2 = tempfile::tempdir_in(work.path()).unwrap();
        let mut cmd2 = std::process::Command::new(&exe);
        cmd2.arg("env");
        minimal_env(&mut cmd2, &rt, run2.path(), true, &AtomicBool::new(false));
        let _ = cmd2.output().unwrap();
        assert!(
            !run2
                .path()
                .join("zig-global")
                .join("student-poison-marker")
                .exists()
        );
        assert!(!run2.path().join("zig-global").join("libc.a").exists());
    }

    #[test]
    fn zig_seed_is_namespaced_per_language() {
        let mut c = runtime("runner_probe.exe", &["env"]);
        c.language = "C".into();
        c.env = vec![("ZIG_GLOBAL_CACHE_DIR".into(), "/shared/zig".into())];
        let mut cpp = c.clone();
        cpp.language = "CPP".into();
        let c_seed = seed_dir_for(&c).unwrap();
        let cpp_seed = seed_dir_for(&cpp).unwrap();
        assert_eq!(c_seed.file_name().unwrap(), "c");
        assert_eq!(cpp_seed.file_name().unwrap(), "cpp");
        assert_eq!(c_seed.parent(), cpp_seed.parent());
        assert!(seed_dir_for(&runtime("runner_probe.exe", &["env"])).is_none());
    }

    #[test]
    fn seed_copy_hashes_while_copying_and_stops_when_cancelled() {
        let tmp = tempfile::tempdir().unwrap();
        let seed = tmp.path().join("seed");
        std::fs::create_dir_all(seed.join("o")).unwrap();
        let payload: Vec<u8> = (0..256 * 1024).map(|i| (i % 251) as u8).collect();
        std::fs::write(seed.join("o").join("blob"), &payload).unwrap();
        write_seed_manifest(&seed).unwrap();

        let dest = tmp.path().join("dest");
        assert!(copy_verified_seed(&seed, &dest, &AtomicBool::new(false)));
        assert_eq!(std::fs::read(dest.join("o").join("blob")).unwrap(), payload);

        std::fs::write(seed.join("o").join("blob"), b"tampered").unwrap();
        let dest2 = tmp.path().join("dest2");
        assert!(!copy_verified_seed(&seed, &dest2, &AtomicBool::new(false)));
        assert!(!dest2.join("o").join("blob").exists());

        std::fs::write(seed.join("o").join("blob"), &payload).unwrap();
        let dest3 = tmp.path().join("dest3");
        assert!(!copy_verified_seed(&seed, &dest3, &AtomicBool::new(true)));
        assert!(!dest3.join("o").join("blob").exists());
    }

    #[test]
    fn cancel_run_stops_sleeping_process_promptly() {
        let rt = runtime("runner_probe.exe", &["sleep"]);
        let work = tempfile::tempdir().unwrap();
        let registry = RunRegistry::default();
        let flag = registry.register("run-cancel-1");
        let started = std::time::Instant::now();
        let cancel_handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            assert!(registry.cancel("run-cancel-1"));
        });
        let res = run_tests_with_cancel(
            &spec(
                vec![TestCase {
                    id: "t1".into(),
                    input: String::new(),
                    expected_output: None,
                    hidden: false,
                }],
                Mode::Custom,
                10_000,
                128,
                64,
            ),
            &rt,
            work.path(),
            &flag,
        );
        cancel_handle.join().unwrap();
        assert_eq!(res.verdict, "CANCELLED");
        assert!(
            res.total_time_ms < 5000 && started.elapsed() < Duration::from_secs(15),
            "cancel took too long: {:?} (run {} ms)",
            started.elapsed(),
            res.total_time_ms
        );
    }

    #[test]
    fn grandchild_holding_stdout_does_not_hang_runner() {
        let rt = runtime("runner_probe.exe", &["children"]);
        let work = tempfile::tempdir().unwrap();
        let s = spec(
            vec![TestCase {
                id: "t1".into(),
                input: String::new(),
                expected_output: None,
                hidden: false,
            }],
            Mode::Custom,
            250,
            128,
            64,
        );
        let res = run_tests(&s, &rt, work.path());
        assert_eq!(res.verdict, "TIME_LIMIT_EXCEEDED");
        assert!(
            res.total_time_ms < 3000,
            "runner hung on grandchild: {} ms",
            res.total_time_ms
        );
    }
}

// ---- D3/D4: partial output and compile-error classification (cross-platform, no compilers). ----
use crate::runtimes::ResolvedRuntime;
use std::path::Path;
use std::sync::{Arc, atomic::AtomicBool};

fn sample_output() -> Output {
    Output {
        out: vec![],
        err: vec![],
        code: Some(0),
        timed: false,
        cancelled: false,
        overflow: false,
        partial: false,
        elapsed: 1,
        peak_kb: 0,
        memory_limit_hit: false,
        cpu_limit_hit: false,
    }
}

struct OneThenBlock {
    sent: bool,
}
impl std::io::Read for OneThenBlock {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if !self.sent {
            self.sent = true;
            let msg = b"hello world\n";
            buf[..msg.len()].copy_from_slice(msg);
            Ok(msg.len())
        } else {
            std::thread::sleep(std::time::Duration::from_secs(10));
            Ok(0)
        }
    }
}

#[test]
fn reader_that_outlives_the_deadline_keeps_partial_output() {
    let overflow = Arc::new(AtomicBool::new(false));
    let (handle, buf) = spawn_capped(OneThenBlock { sent: false }, 1024, overflow);
    let complete = join_bounded(handle, std::time::Duration::from_millis(200)).is_some();
    assert!(!complete, "reader should outlive the deadline");
    assert_eq!(String::from_utf8_lossy(&snapshot(&buf)), "hello world\n");
}

#[test]
fn incomplete_reader_makes_a_clean_run_a_runner_error_not_wrong_answer() {
    let mut o = sample_output();
    o.partial = true;
    // Output equals the expected answer, but a partial read must not be trusted.
    assert_eq!(
        run_case_verdict(&o, "PYTHON", "", "answer", Some("answer")),
        "RUNNER_ERROR"
    );
}

#[test]
fn real_limits_still_win_over_a_partial_read() {
    let mut timed = sample_output();
    timed.partial = true;
    timed.timed = true;
    assert_eq!(
        run_case_verdict(&timed, "PYTHON", "", "", Some("x")),
        "TIME_LIMIT_EXCEEDED"
    );
    let mut flood = sample_output();
    flood.partial = true;
    flood.overflow = true;
    assert_eq!(
        run_case_verdict(&flood, "PYTHON", "", "", Some("x")),
        "OUTPUT_LIMIT_EXCEEDED"
    );
}

#[test]
fn complete_clean_run_still_matches_expected() {
    let o = sample_output();
    assert_eq!(
        run_case_verdict(&o, "PYTHON", "", "answer\n", Some("answer")),
        "ACCEPTED"
    );
    assert_eq!(
        run_case_verdict(&o, "PYTHON", "", "nope\n", Some("answer")),
        "WRONG_ANSWER"
    );
}

#[test]
fn compile_limit_is_a_runner_error_not_a_compile_error() {
    let mut timed = sample_output();
    timed.code = None;
    timed.timed = true;
    assert!(compile_hit_limit(&timed));
    assert!(
        limit_message(&timed)
            .to_lowercase()
            .contains("runner limit")
    );
    let ok = sample_output();
    assert!(!compile_hit_limit(&ok));
}

#[test]
fn first_compiler_error_keeps_only_the_first_block() {
    let raw = "warning: unused variable\nnote: here\nsrc/main.c:3:9: error: expected ';'\n    3 | int x\n      |     ^\nsrc/main.c:9: error: too many errors\n";
    let first = first_compiler_error(raw);
    assert!(first.contains("expected ';'"), "{first}");
    assert!(
        !first.contains("too many errors"),
        "later errors must be dropped: {first}"
    );
}

#[test]
fn clean_compile_hides_runtime_and_temp_paths() {
    let rt = ResolvedRuntime {
        language: "C".into(),
        version: "1".into(),
        path: r"C:\tools\runtime".into(),
        source_file: "main.c".into(),
        compile: None,
        run: vec![],
        env: vec![],
    };
    let temp = std::env::temp_dir().join("x");
    let raw = format!(
        r"error at C:\tools\runtime\bin\clang.exe and {}",
        temp.to_string_lossy()
    );
    let cleaned = clean_compile(raw.as_bytes(), Path::new(r"C:\work"), &rt);
    assert!(cleaned.contains("<runtime>"), "{cleaned}");
    assert!(cleaned.contains("<tmp>"), "{cleaned}");
    assert!(!cleaned.contains("C:\\tools\\runtime"), "{cleaned}");
}
