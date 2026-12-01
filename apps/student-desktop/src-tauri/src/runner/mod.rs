mod compare;
#[cfg(unix)]
mod limits_unix;
#[cfg(windows)]
mod limits_windows;
mod spec;
#[cfg(test)]
mod tests;

use crate::runtimes::ResolvedRuntime;
use sha2::{Digest, Sha256};
pub use spec::{Limits, Mode, RunResult, RunSpec, TestCase, TestResult};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Condvar, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use wait_timeout::ChildExt;

/// Tracks active runs by `run_id` so the UI or sign-out/exit can cancel them immediately.
#[derive(Default)]
pub struct RunRegistry(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl RunRegistry {
    pub fn register(&self, run_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.0.lock() {
            map.insert(run_id.to_owned(), flag.clone());
        }
        flag
    }

    pub fn unregister(&self, run_id: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(run_id);
        }
    }

    pub fn cancel(&self, run_id: &str) -> bool {
        if let Ok(map) = self.0.lock()
            && let Some(flag) = map.get(run_id)
        {
            flag.store(true, Ordering::Relaxed);
            return true;
        }
        false
    }

    pub fn cancel_all(&self) {
        if let Ok(map) = self.0.lock() {
            for flag in map.values() {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }
}

#[derive(Default)]
struct SlotState {
    user_runs: usize,
    waiting_users: usize,
    warmup_active: bool,
    warmup_cancel: Option<Arc<AtomicBool>>,
}

static RUN_SLOTS: OnceLock<(Mutex<SlotState>, Condvar)> = OnceLock::new();
fn slots() -> &'static (Mutex<SlotState>, Condvar) {
    RUN_SLOTS.get_or_init(|| (Mutex::new(SlotState::default()), Condvar::new()))
}

struct RunPermit {
    is_warmup: bool,
}

impl RunPermit {
    fn acquire_user(fail_if_busy: bool) -> Result<Self, String> {
        let (lock, ready) = slots();
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        st.waiting_users += 1;
        if let Some(flag) = &st.warmup_cancel {
            flag.store(true, Ordering::Relaxed);
        }
        let wait_limit = if fail_if_busy {
            Duration::from_millis(500)
        } else {
            Duration::from_secs(60)
        };
        let deadline = Instant::now() + wait_limit;
        while st.user_runs >= 2 || st.warmup_active {
            if fail_if_busy && st.user_runs >= 2 && !st.warmup_active {
                st.waiting_users -= 1;
                ready.notify_all();
                return Err(
                    "RUNNER_BUSY: Another run is in progress. Please wait or stop it.".into(),
                );
            }
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                st.waiting_users -= 1;
                ready.notify_all();
                return Err(
                    "RUNNER_BUSY: Another run is in progress. Please wait or stop it.".into(),
                );
            }
            let (next, _) = ready
                .wait_timeout(st, rem)
                .unwrap_or_else(|e| e.into_inner());
            st = next;
        }
        st.waiting_users -= 1;
        st.user_runs += 1;
        Ok(Self { is_warmup: false })
    }

    fn try_acquire_warmup() -> Option<(Self, Arc<AtomicBool>)> {
        let (lock, _) = slots();
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        if st.user_runs > 0 || st.waiting_users > 0 || st.warmup_active {
            return None;
        }
        let flag = Arc::new(AtomicBool::new(false));
        st.warmup_active = true;
        st.warmup_cancel = Some(flag.clone());
        Some((Self { is_warmup: true }, flag))
    }
}

impl Drop for RunPermit {
    fn drop(&mut self) {
        let (lock, ready) = slots();
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.is_warmup {
            st.warmup_active = false;
            st.warmup_cancel = None;
        } else {
            st.user_runs = st.user_runs.saturating_sub(1);
        }
        ready.notify_all();
    }
}

/// Requests cancellation of any in-flight warm-up compile (used on app exit and sign-out).
pub fn cancel_warmup() {
    let (lock, _) = slots();
    let st = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(flag) = &st.warmup_cancel {
        flag.store(true, Ordering::Relaxed);
    }
}

/// Waits, bounded by `timeout`, until no user run or warm-up compile is still active, so an exit
/// does not abandon child processes. Returns true if it went idle in time.
pub fn wait_for_idle(timeout: Duration) -> bool {
    let (lock, ready) = slots();
    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
    let deadline = Instant::now() + timeout;
    while st.user_runs > 0 || st.warmup_active {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return false;
        }
        let (next, _) = ready
            .wait_timeout(st, rem)
            .unwrap_or_else(|e| e.into_inner());
        st = next;
    }
    true
}

struct WorkDir(PathBuf);
impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn timestamp() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    let days = (secs / 86400) as i64;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        (secs / 3600) % 24,
        (secs / 60) % 60,
        secs % 60,
        now.subsec_millis()
    )
}
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}
fn quote_template(
    args: &[String],
    rt: &ResolvedRuntime,
    src: &Path,
    out: &Path,
    exe: &Path,
    main: &str,
    mem: u64,
) -> Result<(String, Vec<String>), String> {
    let replace = |s: &str| {
        s.replace("{runtime}", &rt.path)
            .replace("{src}", &src.to_string_lossy())
            .replace("{out}", &out.to_string_lossy())
            .replace("{exe}", &exe.to_string_lossy())
            .replace("{main}", main)
            .replace("{memMb}", &mem.to_string())
    };
    let expanded = args.iter().map(|a| replace(a)).collect::<Vec<_>>();
    let Some(program) = expanded.first() else {
        return Err("IO: empty runtime command".into());
    };
    Ok((program.clone(), expanded[1..].to_vec()))
}
/// Student programs and compilers are console programs; without this flag Windows opens a
/// terminal window for each one (the desktop app itself has no console).
pub(crate) fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

const SEED_MANIFEST_FILE: &str = ".seed-manifest.json";

fn hash_tree(dir: &Path, base: &Path, out: &mut BTreeMap<String, String>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("IO: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("IO: {e}"))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| format!("IO: {e}"))?;
        if meta.file_type().is_symlink() {
            return Err("SEED_SYMLINK_REJECTED".into());
        }
        if meta.is_dir() {
            hash_tree(&path, base, out)?;
        } else if meta.is_file() {
            if path.file_name().and_then(|s| s.to_str()) == Some(SEED_MANIFEST_FILE) {
                continue;
            }
            let rel = path
                .strip_prefix(base)
                .map_err(|e| format!("IO: {e}"))?
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = fs::read(&path).map_err(|e| format!("IO: {e}"))?;
            out.insert(rel, crate::attempts::sha256_hex(&bytes));
        }
    }
    Ok(())
}

/// Writes a SHA-256 manifest for a clean Zig seed cache so later compiles can verify integrity
/// before copying into a private per-run directory.
fn write_seed_manifest(seed_dir: &Path) -> Result<(), String> {
    let mut files = BTreeMap::new();
    hash_tree(seed_dir, seed_dir, &mut files)?;
    let json = serde_json::to_string(&files).map_err(|e| format!("IO: {e}"))?;
    fs::write(seed_dir.join(SEED_MANIFEST_FILE), json).map_err(|e| format!("IO: {e}"))
}

/// Seed caches are namespaced per language under the configured cache root: C and C++ share the
/// same `ZIG_GLOBAL_CACHE_DIR` value, so without this the first warm-up wrote the manifest and the
/// other language was skipped.
fn seed_dir_for(rt: &ResolvedRuntime) -> Option<PathBuf> {
    let (_, seed) = rt.env.iter().find(|(k, _)| k == "ZIG_GLOBAL_CACHE_DIR")?;
    Some(Path::new(seed).join(rt.language.to_ascii_lowercase()))
}

fn copy_and_hash(src: &Path, dst: &Path, expected: &str, cancel: &AtomicBool) -> bool {
    use std::io::{Read, Write};
    let Ok(mut input) = fs::File::open(src) else {
        return false;
    };
    let Ok(mut output) = fs::File::create(dst) else {
        return false;
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        let n = match input.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return false,
        };
        hasher.update(&buf[..n]);
        if output.write_all(&buf[..n]).is_err() {
            return false;
        }
    }
    if output.flush().is_err() {
        return false;
    }
    format!("{:x}", hasher.finalize()) == expected
}

/// Copies a language seed into `dest` ONLY if `.seed-manifest.json` exists and every listed file
/// matches its SHA-256. Hashing happens while the bytes are copied (one pass), and a cancelled
/// compile stops the copy. Files not in the manifest are never copied, so a poisoned extra file in
/// the seed cannot leak into a student compile.
fn copy_verified_seed(seed_dir: &Path, dest: &Path, cancel: &AtomicBool) -> bool {
    let Ok(raw) = fs::read(seed_dir.join(SEED_MANIFEST_FILE)) else {
        return false;
    };
    let Ok(expected) = serde_json::from_slice::<BTreeMap<String, String>>(&raw) else {
        return false;
    };
    for (rel, want) in &expected {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        let src = seed_dir.join(rel);
        let dst = dest.join(rel);
        let Ok(meta) = fs::symlink_metadata(&src) else {
            return false;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return false;
        }
        if let Some(parent) = dst.parent()
            && fs::create_dir_all(parent).is_err()
        {
            return false;
        }
        if !copy_and_hash(&src, &dst, want, cancel) {
            let _ = fs::remove_file(&dst);
            return false;
        }
    }
    true
}

fn minimal_env(
    command: &mut Command,
    rt: &ResolvedRuntime,
    work: &Path,
    compile: bool,
    cancel: &AtomicBool,
) {
    command.env_clear();
    let runtime_bin = Path::new(&rt.path).join("bin");
    let mut paths = vec![runtime_bin];
    #[cfg(windows)]
    {
        paths.extend([
            PathBuf::from(r"C:\Windows\System32"),
            PathBuf::from(r"C:\Windows"),
        ]);
        if let Ok(v) = std::env::var("SYSTEMROOT") {
            command.env("SYSTEMROOT", v);
        }
    }
    #[cfg(unix)]
    {
        paths.extend([
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
    }
    command
        .env("PATH", std::env::join_paths(paths).unwrap_or_default())
        .env("TEMP", work)
        .env("TMP", work)
        .env("HOME", work)
        .env("USERPROFILE", work)
        .env("LANG", "C.UTF-8")
        .env("PYTHONIOENCODING", "utf-8")
        .envs(
            rt.env
                .iter()
                .filter(|(k, _)| k != "ZIG_GLOBAL_CACHE_DIR" && k != "ZIG_LOCAL_CACHE_DIR")
                .map(|(k, v)| (k.as_str(), v.as_str())),
        );
    // Isolate BOTH Zig caches per compile inside `work`, optionally seeding `zig-global` from a
    // SHA-256-verified copy of the pre-warmed cache (never sharing a writable cache directory).
    if compile && rt.env.iter().any(|(k, _)| k.starts_with("ZIG_")) {
        let global_dir = work.join("zig-global");
        let local_dir = work.join("zig-local");
        let _ = fs::create_dir_all(&global_dir);
        let _ = fs::create_dir_all(&local_dir);
        if let Some(seed) = seed_dir_for(rt) {
            let _ = copy_verified_seed(&seed, &global_dir, cancel);
        }
        command.env("ZIG_GLOBAL_CACHE_DIR", global_dir);
        command.env("ZIG_LOCAL_CACHE_DIR", local_dir);
    }
    command
        .current_dir(work)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    limits_unix::configure(command, rt.language == "JAVA");
}
struct Output {
    out: Vec<u8>,
    err: Vec<u8>,
    code: Option<i32>,
    timed: bool,
    cancelled: bool,
    overflow: bool,
    /// A pipe reader did not finish before its deadline (e.g. a surviving child still holds
    /// the handle), so `out`/`err` may be truncated even though the program exited cleanly.
    partial: bool,
    elapsed: u64,
    peak_kb: u64,
    memory_limit_hit: bool,
    cpu_limit_hit: bool,
}
fn join_bounded<T: Send + 'static>(handle: thread::JoinHandle<T>, timeout: Duration) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        if let Ok(v) = handle.join() {
            let _ = tx.send(v);
        }
    });
    rx.recv_timeout(timeout).ok()
}
#[allow(clippy::too_many_arguments)]
fn execute(
    program: &str,
    args: &[String],
    input: &str,
    rt: &ResolvedRuntime,
    work: &Path,
    timeout: Duration,
    cpu_time: Duration,
    out_limit: usize,
    mem_mb: u64,
    compile: bool,
    cancel: &AtomicBool,
) -> Result<Output, String> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_SUSPENDED: u32 = 0x0000_0004;
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    #[cfg(not(windows))]
    hide_console(&mut cmd);
    minimal_env(&mut cmd, rt, work, compile, cancel);
    #[cfg(unix)]
    limits_unix::set_limits(&mut cmd, cpu_time, mem_mb, rt.language == "JAVA", compile);
    let start = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("IO: unable to start runtime: {e}"))?;
    // Job CPU time is summed over all of a compiler's parallel processes.
    #[cfg(windows)]
    let cpu_time = if compile {
        let cores = thread::available_parallelism().map_or(4, |n| n.get()) as u32;
        cpu_time.saturating_mul(cores.max(1))
    } else {
        cpu_time
    };
    #[cfg(windows)]
    let job = {
        // Like the Unix limits, leave the JVM room for its own overhead beyond the heap.
        let job_mb = if rt.language == "JAVA" {
            mem_mb + 512
        } else {
            mem_mb
        };
        // A compiler is trusted code that may run parallel helper processes (zig/clang do).
        let (job_mb, max_processes) = if compile {
            (job_mb.max(2048), 64)
        } else {
            (job_mb, 16)
        };
        limits_windows::assign_job(Some(child.id()), job_mb, cpu_time, max_processes)
    };
    #[cfg(windows)]
    let job = match job {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    #[cfg(windows)]
    if let Err(error) = limits_windows::resume_process(child.id()) {
        job.kill_all();
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "IO: stdin unavailable".to_string())?;
    let input_bytes = input.as_bytes().to_vec();
    let writer = thread::spawn(move || {
        use std::io::Write;
        let _ = stdin.write_all(&input_bytes);
    });
    let overflow = Arc::new(AtomicBool::new(false));
    let out = child
        .stdout
        .take()
        .ok_or_else(|| "IO: stdout unavailable".to_string())?;
    let err = child
        .stderr
        .take()
        .ok_or_else(|| "IO: stderr unavailable".to_string())?;
    let out_limit = out_limit.max(1);
    let (out_thread, out_buf) = spawn_capped(out, out_limit, overflow.clone());
    let (err_thread, err_buf) = spawn_capped(err, 16 * 1024, Arc::new(AtomicBool::new(false)));
    let mut timed = false;
    let mut cancelled = false;
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cpu_polled_hit = false;
    let cpu_limit_ms = cpu_time.as_millis() as u64;
    let status = loop {
        if cancel.load(Ordering::Relaxed) {
            cancelled = true;
            #[cfg(windows)]
            job.kill_all();
            kill_tree(&mut child);
            break child.wait().ok();
        }
        if overflow.load(Ordering::Relaxed) {
            #[cfg(windows)]
            job.kill_all();
            kill_tree(&mut child);
            break child.wait().ok();
        }
        #[cfg(windows)]
        if job.cpu_ms() >= cpu_limit_ms {
            cpu_polled_hit = true;
            job.kill_all();
            kill_tree(&mut child);
            break child.wait().ok();
        }
        match child
            .wait_timeout(Duration::from_millis(10))
            .map_err(|e| format!("IO: {e}"))?
        {
            Some(s) => break Some(s),
            None if start.elapsed() >= timeout => {
                timed = true;
                #[cfg(windows)]
                job.kill_all();
                kill_tree(&mut child);
                break child.wait().ok();
            }
            None => {}
        }
    };
    let elapsed = start.elapsed().as_millis() as u64;
    // Every branch above reaps the direct child (kill branches signal the process group BEFORE
    // waiting). We therefore never signal its Unix process-group id again after the loop: once
    // the leader is reaped that id can be reused by an unrelated process, so a stray `kill(-pgid)`
    // would hit an innocent group. A surviving grandchild that holds the pipe is handled by the
    // partial-output path below instead of a late group kill.
    #[cfg(windows)]
    let stats = {
        let s = job.stats();
        job.kill_all();
        s
    };
    #[cfg(not(windows))]
    let stats = (0u64, false, false);
    let _ = join_bounded(writer, Duration::from_millis(500));
    // Keep partial output even if a reader outlives the deadline: a surviving child may still
    // hold the pipe, and discarding what was already read would misreport a correct program.
    let out_complete = join_bounded(out_thread, Duration::from_millis(500)).is_some();
    let err_complete = join_bounded(err_thread, Duration::from_millis(500)).is_some();
    let out = snapshot(&out_buf);
    let err = snapshot(&err_buf);
    let partial = !(out_complete && err_complete);
    #[cfg(windows)]
    drop(job);
    #[cfg(windows)]
    let (peak_kb, memory_limit_hit, cpu_limit_hit) = (
        stats.peak_kb,
        stats.memory_limit_hit,
        cpu_polled_hit || stats.cpu_limit_hit || stats.cpu_ms >= cpu_limit_ms,
    );
    #[cfg(not(windows))]
    let (peak_kb, memory_limit_hit, cpu_limit_hit) = {
        let _ = (cpu_polled_hit, cpu_limit_ms);
        stats
    };
    Ok(Output {
        out,
        err,
        code: status.and_then(|s| s.code()),
        timed,
        cancelled,
        overflow: overflow.load(Ordering::Relaxed),
        partial,
        elapsed,
        peak_kb,
        memory_limit_hit,
        cpu_limit_hit,
    })
}
#[cfg(unix)]
fn kill_tree(child: &mut std::process::Child) {
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
}
#[cfg(windows)]
fn kill_tree(child: &mut std::process::Child) {
    let _ = child.kill();
}
/// Drains a pipe on a worker thread into a shared buffer so the caller can keep whatever was
/// read even when the reader outlives its join deadline (a surviving child holding the pipe).
fn spawn_capped<R: std::io::Read + Send + 'static>(
    mut r: R,
    cap: usize,
    overflow: Arc<AtomicBool>,
) -> (thread::JoinHandle<()>, Arc<Mutex<Vec<u8>>>) {
    let sink: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let writer = sink.clone();
    let handle = thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match r.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut out = match writer.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    let room = cap.saturating_sub(out.len());
                    out.extend_from_slice(&buf[..n.min(room)]);
                    if n > room {
                        overflow.store(true, Ordering::Relaxed);
                    }
                }
            }
        }
    });
    (handle, sink)
}

fn snapshot(buf: &Arc<Mutex<Vec<u8>>>) -> Vec<u8> {
    match buf.lock() {
        Ok(g) => g.clone(),
        Err(p) => p.into_inner().clone(),
    }
}
fn clean(text: &[u8], work: &Path) -> String {
    replace_path(String::from_utf8_lossy(text).into_owned(), work, "<work>")
}
/// Scrubs diagnostics for the compile phase: the work folder, the installed runtime path and the
/// OS temp directory must never appear in a message shown to the student.
fn clean_compile(text: &[u8], root: &Path, rt: &ResolvedRuntime) -> String {
    let s = replace_path(String::from_utf8_lossy(text).into_owned(), root, "<work>");
    let s = replace_path(s, Path::new(&rt.path), "<runtime>");
    replace_path(s, &std::env::temp_dir(), "<tmp>")
}
fn replace_path(mut s: String, path: &Path, tag: &str) -> String {
    let raw = path.to_string_lossy();
    if raw.is_empty() {
        return s;
    }
    s = s.replace(raw.as_ref(), tag);
    #[cfg(windows)]
    {
        s = s.replace(&raw.replace('\\', "/"), tag);
    }
    s
}

/// A compile that tripped a runner resource limit (wall clock, CPU, memory, output flood) is a
/// runner problem, not a student mistake, so it must not be reported as a compile error.
fn compile_hit_limit(o: &Output) -> bool {
    o.timed || o.cpu_limit_hit || o.memory_limit_hit || o.overflow
}
fn limit_message(o: &Output) -> String {
    if o.overflow {
        "The compiler produced too much output. This is a runner limit, not an error in your code; try again.".to_string()
    } else if o.memory_limit_hit {
        "The compiler ran out of memory. This is a runner limit, not an error in your code; try simplifying very large files.".to_string()
    } else {
        "The compiler could not finish within the runner's time limit. This is a runner limit, not an error in your code; try again.".to_string()
    }
}
/// Keeps only the first compiler diagnostic block (with its caret/source context) so students see
/// the real first error instead of a wall of cascading notes.
fn first_compiler_error(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.iter().position(|l| {
        let low = l.to_ascii_lowercase();
        low.contains("error") || low.contains("undefined reference")
    });
    let Some(start) = start else {
        return text.trim().chars().take(4000).collect();
    };
    let mut block: Vec<&str> = vec![lines[start]];
    for line in &lines[start + 1..] {
        let low = line.to_ascii_lowercase();
        if line.trim().is_empty()
            || block.len() >= 8
            || low.contains("error")
            || low.contains("undefined reference")
        {
            break;
        }
        block.push(line);
    }
    block.join("\n").trim().chars().take(4000).collect()
}
/// Maps one finished run to a verdict. Output that a reader could not fully drain (`partial`)
/// becomes RUNNER_ERROR instead of WRONG_ANSWER, so a correct program is never failed on
/// truncated output; genuine limits/timeouts still win over `partial`.
fn run_case_verdict(
    o: &Output,
    language: &str,
    err: &str,
    out: &str,
    expected: Option<&str>,
) -> &'static str {
    if o.cancelled {
        "CANCELLED"
    } else if o.overflow {
        "OUTPUT_LIMIT_EXCEEDED"
    } else if o.memory_limit_hit && (o.code != Some(0) || o.timed) {
        "MEMORY_LIMIT_EXCEEDED"
    } else if o.timed || o.cpu_limit_hit {
        "TIME_LIMIT_EXCEEDED"
    } else if o.code != Some(0) && language == "JAVA" && err.contains("OutOfMemoryError") {
        "MEMORY_LIMIT_EXCEEDED"
    } else if o.code != Some(0) {
        "RUNTIME_ERROR"
    } else if o.partial {
        "RUNNER_ERROR"
    } else if expected.is_none_or(|e| compare::outputs_match(out, e)) {
        "ACCEPTED"
    } else {
        "WRONG_ANSWER"
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn run_tests(spec: &RunSpec, rt: &ResolvedRuntime, work_root: &Path) -> RunResult {
    let cancel = AtomicBool::new(false);
    run_tests_with_cancel(spec, rt, work_root, &cancel)
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn run_tests_with_cancel(
    spec: &RunSpec,
    rt: &ResolvedRuntime,
    work_root: &Path,
    cancel: &AtomicBool,
) -> RunResult {
    let _slot = RunPermit::acquire_user(false).expect("test runner slot");
    run_tests_inner(spec, rt, work_root, cancel)
}

pub fn run_tests_checked(
    spec: &RunSpec,
    rt: &ResolvedRuntime,
    work_root: &Path,
    cancel: &AtomicBool,
) -> Result<RunResult, String> {
    // TODO(offline-integration): consider WFP/AppContainer network isolation for high-stakes mode
    let _slot = RunPermit::acquire_user(true)?;
    Ok(run_tests_inner(spec, rt, work_root, cancel))
}

fn run_tests_inner(
    spec: &RunSpec,
    rt: &ResolvedRuntime,
    work_root: &Path,
    cancel: &AtomicBool,
) -> RunResult {
    let started = timestamp();
    let attempt = uuid::Uuid::new_v4().to_string();
    let total = spec.tests.len();
    let root = work_root.join(format!("run-{}", uuid::Uuid::new_v4()));
    let _guard = WorkDir(root.clone());
    let srcdir = root.join("src");
    let outdir = root.join("out");
    let _ = fs::create_dir_all(&srcdir);
    let _ = fs::create_dir_all(&outdir);
    let source_name = if spec.language == "JAVA" {
        format!("{}.java", java_main_class(&spec.source))
    } else {
        rt.source_file.clone()
    };
    let src = srcdir.join(source_name);
    let _ = fs::write(&src, &spec.source);
    let exe = outdir.join(if cfg!(windows) { "main.exe" } else { "main" });
    let main = src.file_stem().and_then(|s| s.to_str()).unwrap_or("Main");
    let mut compile_output = None;
    if let Some(template) = &rt.compile {
        let compiled = quote_template(
            template,
            rt,
            &src,
            &outdir,
            &exe,
            main,
            spec.limits.memory_limit_mb,
        );
        let compiled_result = compiled.and_then(|(p, a)| {
            execute(
                &p,
                &a,
                "",
                rt,
                &root,
                Duration::from_millis(compile_timeout(&spec.language)),
                Duration::from_millis(compile_timeout(&spec.language)),
                1024 * 1024,
                1024,
                true,
                cancel,
            )
        });
        match compiled_result {
            Ok(o) if o.cancelled => {
                return result(
                    spec,
                    attempt,
                    started,
                    Some("Run cancelled.".into()),
                    vec![],
                    "CANCELLED",
                    0,
                    total,
                    0,
                );
            }
            Ok(o) if o.code == Some(0) && !o.timed => {}
            Ok(o) if compile_hit_limit(&o) => {
                // A runner resource limit is not a student compile error.
                compile_output = Some(limit_message(&o));
                return result(
                    spec,
                    attempt,
                    started,
                    compile_output,
                    vec![],
                    "RUNNER_ERROR",
                    0,
                    total,
                    0,
                );
            }
            Ok(o) => {
                let full = clean_compile(&[o.err, o.out].concat(), &root, rt);
                compile_output = Some(first_compiler_error(&full));
                return result(
                    spec,
                    attempt,
                    started,
                    compile_output,
                    vec![],
                    "COMPILE_ERROR",
                    0,
                    total,
                    0,
                );
            }
            Err(e) => {
                compile_output = Some(clean_compile(e.as_bytes(), &root, rt));
                return result(
                    spec,
                    attempt,
                    started,
                    compile_output,
                    vec![],
                    "COMPILE_ERROR",
                    0,
                    total,
                    0,
                );
            }
        }
    }
    let run_template = quote_template(
        &rt.run,
        rt,
        &src,
        &outdir,
        &exe,
        main,
        spec.limits.memory_limit_mb,
    );
    let Ok((program, args)) = run_template else {
        return result(
            spec,
            attempt,
            started,
            Some("Invalid runtime template".into()),
            vec![],
            "RUNTIME_ERROR",
            0,
            total,
            0,
        );
    };
    let mut tests = Vec::new();
    let mut passed = 0;
    let mut overall = "ACCEPTED";
    let mut total_time = 0;
    for case in &spec.tests {
        if cancel.load(Ordering::Relaxed) {
            overall = "CANCELLED";
            break;
        }
        let timeout = Duration::from_millis(
            spec.limits
                .time_limit_ms
                .saturating_mul(2)
                .saturating_add(1000),
        );
        let o = execute(
            &program,
            &args,
            &case.input,
            rt,
            &root,
            timeout,
            Duration::from_millis(spec.limits.time_limit_ms),
            (spec.limits.output_limit_kb * 1024) as usize,
            spec.limits.memory_limit_mb,
            false,
            cancel,
        );
        let (verdict, out, err, time, memory) = match o {
            Ok(o) => {
                let out = clean(&o.out, &root);
                let err = clean(&o.err, &root);
                let v = run_case_verdict(
                    &o,
                    &spec.language,
                    &err,
                    &out,
                    case.expected_output.as_deref(),
                );
                (v, out, err, o.elapsed, o.peak_kb)
            }
            Err(e) => ("RUNTIME_ERROR", String::new(), e, 0, 0),
        };
        if verdict == "CANCELLED" {
            overall = "CANCELLED";
            break;
        }
        if verdict != "ACCEPTED" && overall == "ACCEPTED" {
            overall = verdict;
        }
        if verdict == "ACCEPTED" {
            passed += 1;
        }
        total_time += time;
        let hidden = case.hidden;
        tests.push(TestResult {
            test_id: case.id.clone(),
            hidden,
            verdict: verdict.into(),
            time_ms: time,
            memory_kb: memory,
            stdout: (!hidden).then_some(out),
            stderr: (!hidden).then_some(err),
            expected_output: if hidden {
                None
            } else {
                case.expected_output.clone()
            },
            input: (!hidden).then(|| case.input.clone()),
        });
        if verdict != "ACCEPTED" && hidden && spec.mode == Mode::Submit {
            break;
        }
    }
    result(
        spec,
        attempt,
        started,
        compile_output,
        tests,
        overall,
        passed,
        total,
        total_time,
    )
}
#[allow(clippy::too_many_arguments)]
fn result(
    spec: &RunSpec,
    attempt_id: String,
    started_at: String,
    compile_output: Option<String>,
    tests: Vec<TestResult>,
    verdict: &str,
    passed: usize,
    total: usize,
    total_time_ms: u64,
) -> RunResult {
    RunResult {
        attempt_id,
        mode: spec.mode.clone(),
        verdict: verdict.into(),
        compile_output,
        tests,
        passed,
        total,
        total_time_ms,
        started_at,
        finished_at: timestamp(),
    }
}
/// Compile a tiny program once so the first real compile is fast (populates a SHA-256-verified
/// seed cache). Yields immediately if a user run is active or waiting.
pub fn warm_up(rt: &ResolvedRuntime, work_root: &Path) -> Result<(), String> {
    let Some(template) = &rt.compile else {
        return Ok(());
    };
    let Some((_permit, cancel)) = RunPermit::try_acquire_warmup() else {
        return Ok(());
    };
    let root = work_root.join(format!("warm-{}", uuid::Uuid::new_v4()));
    let _guard = WorkDir(root.clone());
    let srcdir = root.join("src");
    let outdir = root.join("out");
    fs::create_dir_all(&srcdir).map_err(|e| format!("IO: {e}"))?;
    fs::create_dir_all(&outdir).map_err(|e| format!("IO: {e}"))?;
    let (name, source) = match rt.language.as_str() {
        "JAVA" => (
            "Main.java",
            "public class Main { public static void main(String[] a) { System.out.println(1); } }",
        ),
        "CPP" => (
            "main.cpp",
            "#include <iostream>\nint main() { std::cout << 1 << std::endl; return 0; }\n",
        ),
        _ => (
            "main.c",
            "#include <stdio.h>\nint main(void) { printf(\"1\\n\"); return 0; }\n",
        ),
    };
    let name = if rt.language == "JAVA" {
        name.to_string()
    } else {
        rt.source_file.clone()
    };
    let src = srcdir.join(name);
    fs::write(&src, source).map_err(|e| format!("IO: {e}"))?;
    let exe = outdir.join(if cfg!(windows) { "main.exe" } else { "main" });
    let (program, args) = quote_template(template, rt, &src, &outdir, &exe, "Main", 1024)?;
    let limit = Duration::from_secs(600);
    let out = execute(
        &program,
        &args,
        "",
        rt,
        &root,
        limit,
        limit,
        1024 * 1024,
        2048,
        true,
        &cancel,
    )?;
    if out.cancelled {
        return Ok(());
    }
    if out.code == Some(0) && !out.timed {
        if let Some(seed_dir) = seed_dir_for(rt) {
            let compiled_cache = root.join("zig-global");
            if compiled_cache.is_dir() && !seed_dir.join(SEED_MANIFEST_FILE).is_file() {
                let _ = fs::create_dir_all(&seed_dir);
                let _ = copy_dir_all(&compiled_cache, &seed_dir);
                let _ = write_seed_manifest(&seed_dir);
            }
        }
        Ok(())
    } else {
        Err(clean(&[out.err, out.out].concat(), &root))
    }
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_symlink() {
            continue;
        }
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &target)?;
        } else if ty.is_file() {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn compile_timeout(lang: &str) -> u64 {
    match lang {
        "PYTHON" => 10_000,
        // The first C/C++ compile builds the bundled compiler's C library cache.
        "C" => 300_000,
        "CPP" => 300_000,
        "JAVA" => 30_000,
        _ => 10_000,
    }
}
fn java_main_class(source: &str) -> String {
    let b = source.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if source[i..].starts_with("public ") {
            let rest = &source[i + 7..];
            let r = rest.strip_prefix("final ").unwrap_or(rest);
            if let Some(x) = r.strip_prefix("class ") {
                let name = x
                    .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$')
                    .next()
                    .unwrap_or("");
                if !name.is_empty() {
                    return name.into();
                }
            }
        }
        i += source[i..].chars().next().unwrap_or(' ').len_utf8();
    }
    "Main".into()
}
