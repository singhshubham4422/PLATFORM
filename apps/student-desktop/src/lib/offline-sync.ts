// Offline-first sync engine (phase 05, with the phase 10 assessment route).
//
// Order per run: session → device registration → attempts → activity batches → pull
// (pack updates, released feedback). One run at a time; transient failures back off
// exponentially with jitter (30 s … 30 min); a missing/expired session pauses sync.
// Nothing local is deleted until the server (or Object Storage) confirmed it.
import type { AttemptRow, DeviceInfo, SealedBatch, ActivityCounts } from './offline-store';
import type { CatalogEntry } from './catalog';
import type { PackInfo } from './packs';

export type SyncState = 'idle' | 'syncing' | 'offline' | 'paused-auth' | 'backoff';

export interface SyncStatus {
  state: SyncState;
  lastSuccessAt: string | null;
  lastError: string | null;
  pendingSubmissions: number;
  pendingBatches: number;
  parked: Array<{ attemptId: string; error: string }>;
  updatesAvailable: CatalogEntry[];
}

export interface FeedbackItem {
  submissionId: string;
  questionId: string;
  packId: string;
  body: string;
  scoreOverride: number | null;
  createdAt: string;
}

interface PgResult<T = unknown> {
  data: T | null;
  error: { message: string; code?: string } | null;
  status: number;
}

/** A PostgREST builder we can bind an explicit token to (supabase-js setHeader). */
export interface SyncBuilder<T> extends PromiseLike<T> {
  setHeader?(name: string, value: string): SyncBuilder<T>;
}

/** The small part of supabase-js the engine needs (easy to mock). */
export interface SyncSupabase {
  auth: { getSession(): Promise<{ data: { session: { access_token: string; user?: { id: string } } | null } }> };
  from(table: string): {
    upsert(rows: unknown[], opts: { onConflict: string; ignoreDuplicates: boolean }): SyncBuilder<PgResult>;
    select(cols: string): { eq(col: string, v: unknown): SyncBuilder<PgResult<unknown[]>> };
  };
}

export interface SyncDeps {
  sb: SyncSupabase;
  broker: <T>(name: string, body: unknown, token?: string) => Promise<T>;
  fetchImpl: typeof fetch;
  isOnline: () => boolean;
  expectedUserId?: () => string | null;
  store: {
    attemptsDue(limit: number): Promise<AttemptRow[]>;
    attemptsAck(ids: string[]): Promise<number>;
    attemptsPark(id: string, error: string): Promise<number>;
    attemptsRetryLater(id: string, error: string): Promise<number>;
    attemptsRetry(id: string): Promise<number>;
    attemptsRequeueRetryable(): Promise<number>;
    attemptsPendingCount(): Promise<number>;
    attemptsListParked(): Promise<AttemptRow[]>;
    activitySealBatch(max: number): Promise<SealedBatch | null>;
    activityAckBatch(id: string): Promise<void>;
    activityCounts(): Promise<ActivityCounts>;
    deviceInfo(): Promise<DeviceInfo>;
    getCursor(stream: string): Promise<string | null>;
    setCursor(stream: string, value: string): Promise<void>;
  };
  packs: {
    list(): Promise<PackInfo[]>;
    catalog(): Promise<CatalogEntry[]>;
    install(packId: string): Promise<PackInfo>;
  };
}

export class SyncAuthError extends Error {}
class TransientError extends Error {}

const BATCH_EVENTS = 1000; // ≤ 4 KB per event, so a gzip batch stays far below the 5 MB broker limit
const MAX_BATCHES_PER_RUN = 10;
const AUTO_INSTALL_MAX_BYTES = 50 * 1024 * 1024;
export const FEEDBACK_CURSOR = 'feedback:v1';
const DEVICE_CURSOR = 'device-registered:v1';

// Not proof the work is invalid: retry with backoff instead of parking.
const RETRYABLE_STATUSES = new Set([401, 403, 408, 429]);
// Server rejections that are retryable rather than definitive validation failures.
const RETRYABLE_REJECTIONS = new Set([
  'OWNER_MISMATCH',
  'INSERT_FAILED',
  'DEVICE_NOT_REGISTERED',
  'NOT_ENROLLED',
  'ASSESSMENT_NOT_FOUND',
]);

const statusOf = (e: unknown): number => (e && typeof e === 'object' && 'status' in e ? Number((e as { status: unknown }).status) : 0);
const codeOf = (e: unknown): string => (e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : e instanceof Error ? e.message : 'ERROR');

function classify(e: unknown): never {
  const s = statusOf(e);
  if (s === 401) throw new SyncAuthError('NOT_SIGNED_IN');
  throw new TransientError(codeOf(e));
}

export function toSubmissionRow(a: AttemptRow, courseId: string) {
  return {
    id: a.attemptId,
    user_id: a.userId,
    pack_id: a.packId,
    course_id: courseId,
    question_id: a.questionId,
    assessment_id: null,
    language: a.language,
    source: a.source,
    source_sha256: a.sourceSha256,
    verdict: a.verdict,
    passed: a.passed,
    total: a.total,
    total_time_ms: a.totalTimeMs,
    results_json: a.results,
    started_at: a.startedAt,
    finished_at: a.finishedAt,
    monotonic_seq: a.monotonicSeq,
    device_id: a.deviceId,
    signature: a.signature,
  };
}

export function toAssessmentAttempt(a: AttemptRow) {
  return {
    attemptId: a.attemptId,
    userId: a.userId,
    packId: a.packId,
    questionId: a.questionId,
    assessmentId: a.assessmentId,
    language: a.language,
    mode: a.mode,
    source: a.source,
    sourceSha256: a.sourceSha256,
    verdict: a.verdict,
    passed: a.passed,
    total: a.total,
    totalTimeMs: a.totalTimeMs,
    resultsJson: a.results,
    startedAt: a.startedAt,
    finishedAt: a.finishedAt,
    monotonicSeq: a.monotonicSeq,
    deviceId: a.deviceId,
    signature: a.signature,
  };
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class OfflineSync {
  private running: Promise<SyncStatus> | null = null;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private abortController: AbortController | null = null;
  /**
   * The immutable {userId, accessToken} this run is bound to at start. Every network
   * call uses this captured token (never the live session at call time) and the user
   * is re-checked before every write/ack/park, so a mid-run switch can never upload
   * or acknowledge one student's work with another student's token.
   */
  private boundAuth: { userId: string; accessToken: string } | null = null;
  private listeners = new Set<(s: SyncStatus) => void>();
  status: SyncStatus = {
    state: 'idle',
    lastSuccessAt: null,
    lastError: null,
    pendingSubmissions: 0,
    pendingBatches: 0,
    parked: [],
    updatesAvailable: [],
  };

  constructor(private deps: SyncDeps) {}

  subscribe(fn: (s: SyncStatus) => void): () => void {
    this.listeners.add(fn);
    fn(this.status);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<SyncStatus>) {
    this.status = { ...this.status, ...patch };
    for (const fn of this.listeners) fn(this.status);
  }

  /** Cancels any in-flight sync and clears pending retry timers (e.g. on user sign-out/switch). */
  cancel(): void {
    this.generation += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.boundAuth = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.failures = 0;
    this.running = null;
    this.set({ state: 'idle', lastError: null, pendingSubmissions: 0, pendingBatches: 0, parked: [], updatesAvailable: [] });
  }

  /** Manual retry action for a parked submission; syncs immediately afterwards. */
  async retryParked(attemptId: string): Promise<void> {
    await this.deps.store.attemptsRetry(attemptId);
    await this.syncNow();
  }

  /** Requeues submissions parked by older releases for retryable failures. */
  async requeueParkedRetryable(): Promise<number> {
    const requeued = await this.deps.store.attemptsRequeueRetryable();
    if (requeued > 0) await this.syncNow();
    return requeued;
  }

  /** Runs one sync now (or joins the one in progress). */
  syncNow(): Promise<SyncStatus> {
    if (this.running) return this.running;
    const gen = this.generation;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this.running = this.run(gen, signal).finally(() => {
      if (this.generation === gen) {
        this.running = null;
        this.abortController = null;
        this.boundAuth = null;
      }
    });
    return this.running;
  }

  private ensureActive(gen: number, signal: AbortSignal) {
    if (gen !== this.generation || signal.aborted) {
      throw new SyncAuthError('SYNC_CANCELLED');
    }
    // Ownership guard, invoked immediately BEFORE every write/ack/park: if the
    // ActiveUser switched since this run captured its session, stop so we never
    // write or acknowledge one user's data as another.
    if (this.boundAuth) {
      const expectedNow = this.deps.expectedUserId?.() ?? null;
      if (expectedNow && expectedNow !== this.boundAuth.userId) {
        throw new SyncAuthError('USER_MISMATCH');
      }
    }
  }

  /** Binds an explicit bearer token to a PostgREST builder (never the live session). */
  private withToken<T>(builder: SyncBuilder<T>): SyncBuilder<T> {
    const token = this.boundAuth?.accessToken;
    if (token && typeof builder.setHeader === 'function') {
      return builder.setHeader('Authorization', `Bearer ${token}`);
    }
    return builder;
  }

  start(intervalMs = 5 * 60_000): () => void {
    const tick = () => void this.syncNow();
    this.interval = setInterval(tick, intervalMs);
    if (typeof window !== 'undefined') window.addEventListener('online', tick);
    tick();
    return () => {
      if (this.interval) clearInterval(this.interval);
      if (this.timer) clearTimeout(this.timer);
      if (typeof window !== 'undefined') window.removeEventListener('online', tick);
    };
  }

  private scheduleBackoff() {
    this.failures += 1;
    const base = Math.min(30 * 60_000, 30_000 * 2 ** (this.failures - 1));
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.syncNow(), delay);
  }

  private async refreshCounts() {
    const [pendingSubmissions, counts, parked] = await Promise.all([
      this.deps.store.attemptsPendingCount(),
      this.deps.store.activityCounts(),
      this.deps.store.attemptsListParked(),
    ]);
    this.set({
      pendingSubmissions,
      pendingBatches: counts.pendingBatches + (counts.pendingEvents > 0 ? 1 : 0),
      parked: parked.map((a) => ({ attemptId: a.attemptId, error: a.syncError ?? 'ERROR' })),
    });
  }

  private async run(gen: number, signal: AbortSignal): Promise<SyncStatus> {
    if (!this.deps.isOnline()) {
      this.set({ state: 'offline' });
      await this.refreshCounts().catch(() => undefined);
      return this.status;
    }
    this.set({ state: 'syncing', lastError: null });
    this.boundAuth = null;
    try {
      const { data } = await this.deps.sb.auth.getSession();
      this.ensureActive(gen, signal);
      if (!data.session) throw new SyncAuthError('NOT_SIGNED_IN');
      const accessToken = data.session.access_token;
      const sessionUid = data.session.user?.id ?? null;
      const expected = this.deps.expectedUserId?.() ?? null;
      // Fail closed: when a specific user is expected, the session must carry that same id.
      // Missing either side is rejected, never treated as a match.
      if (expected && (!sessionUid || sessionUid !== expected)) {
        throw new SyncAuthError('USER_MISMATCH');
      }
      if (!sessionUid) throw new SyncAuthError('USER_MISMATCH');
      // Capture an immutable {userId, accessToken} for the whole run.
      this.boundAuth = { userId: sessionUid, accessToken };
      await this.registerDevice(gen, signal);
      this.ensureActive(gen, signal);
      await this.pushAttempts(gen, signal);
      this.ensureActive(gen, signal);
      await this.pushActivity(gen, signal);
      this.ensureActive(gen, signal);
      await this.pull(gen, signal);
      this.ensureActive(gen, signal);
      this.failures = 0;
      this.set({ state: 'idle', lastSuccessAt: new Date().toISOString() });
    } catch (e) {
      if (gen !== this.generation || signal.aborted) {
        return this.status;
      }
      if (e instanceof SyncAuthError) this.set({ state: 'paused-auth', lastError: 'Sign in to sync' });
      else {
        this.set({ state: 'backoff', lastError: e instanceof Error ? e.message : String(e) });
        this.scheduleBackoff();
      }
    }
    if (gen === this.generation && !signal.aborted) {
      await this.refreshCounts().catch(() => undefined);
    }
    return this.status;
  }

  private async registerDevice(gen: number, signal: AbortSignal) {
    const dev = await this.deps.store.deviceInfo();
    if (!dev.publicKey) return; // no secure storage: practice still syncs unsigned
    const marker = `${dev.deviceId}:${dev.publicKey}`;
    if ((await this.deps.store.getCursor(DEVICE_CURSOR)) === marker) return;
    try {
      this.ensureActive(gen, signal);
      await this.deps.broker('register-device', { deviceId: dev.deviceId, publicKey: dev.publicKey }, this.boundAuth?.accessToken);
      this.ensureActive(gen, signal);
      await this.deps.store.setCursor(DEVICE_CURSOR, marker);
    } catch (e) {
      if (e instanceof SyncAuthError) throw e;
      if (statusOf(e) === 409) {
        this.set({ lastError: 'This device key does not match the registered one; assessments cannot be uploaded from it.' });
        return;
      }
      classify(e);
    }
  }

  private async pushAttempts(gen: number, signal: AbortSignal) {
    const packs = new Map((await this.deps.packs.list()).map((p) => [p.packId, p]));
    for (let round = 0; round < 20; round++) {
      this.ensureActive(gen, signal);
      const due = await this.deps.store.attemptsDue(50);
      if (!due.length) return;
      const practice = due.filter((a) => !a.assessmentId);
      const assessment = due.filter((a) => a.assessmentId);
      if (practice.length) await this.pushPractice(practice, packs, gen, signal);
      for (let i = 0; i < assessment.length; i += 20) {
        this.ensureActive(gen, signal);
        await this.pushAssessment(assessment.slice(i, i + 20), gen, signal);
      }
    }
  }

  private async pushPractice(rows: AttemptRow[], packs: Map<string, PackInfo>, gen: number, signal: AbortSignal) {
    const courseOf = (a: AttemptRow) => packs.get(a.packId)?.courseId ?? a.packId.split('@')[0]!;
    const table = this.deps.sb.from('submissions');
    const opts = { onConflict: 'id', ignoreDuplicates: true };
    this.ensureActive(gen, signal); // before the write
    const res = await this.withToken(table.upsert(rows.map((a) => toSubmissionRow(a, courseOf(a))), opts));
    this.ensureActive(gen, signal);
    if (!res.error) {
      this.ensureActive(gen, signal); // before the ack
      await this.deps.store.attemptsAck(rows.map((a) => a.attemptId));
      return;
    }
    if (res.status === 401) throw new SyncAuthError('NOT_SIGNED_IN');
    if (res.status < 400 || res.status >= 500) throw new TransientError(res.error.message);
    // A 4xx for the batch: find and park the bad rows one by one so they never block the rest.
    for (const a of rows) {
      this.ensureActive(gen, signal); // before the write
      const one = await this.withToken(table.upsert([toSubmissionRow(a, courseOf(a))], opts));
      this.ensureActive(gen, signal);
      if (!one.error) {
        this.ensureActive(gen, signal); // before the ack
        await this.deps.store.attemptsAck([a.attemptId]);
      } else if (one.status === 401) throw new SyncAuthError('NOT_SIGNED_IN');
      else if (RETRYABLE_STATUSES.has(one.status)) {
        // Owner mismatch (trigger raises 42501 → HTTP 403), timeout and rate-limit are not
        // proof the work is invalid; back off and retry instead of parking.
        this.ensureActive(gen, signal); // before the retry mark
        await this.deps.store.attemptsRetryLater(a.attemptId, one.error.code ?? `HTTP_${one.status}`);
      } else if (one.status >= 400 && one.status < 500) {
        this.ensureActive(gen, signal); // before the park
        await this.deps.store.attemptsPark(a.attemptId, one.error.code ?? `HTTP_${one.status}`);
      } else throw new TransientError(one.error.message);
    }
  }

  private async pushAssessment(rows: AttemptRow[], gen: number, signal: AbortSignal) {
    type Res = { accepted: string[]; duplicates: string[]; rejected: Array<{ id: string; error: string }> };
    let res: Res;
    try {
      this.ensureActive(gen, signal); // before the write
      res = await this.deps.broker<Res>('submit-assessment-attempts', { attempts: rows.map(toAssessmentAttempt) }, this.boundAuth?.accessToken);
      this.ensureActive(gen, signal);
    } catch (e) {
      if (e instanceof SyncAuthError) throw e;
      const s = statusOf(e);
      // Park only definitive validation failures. Auth (401), forbidden (403), timeout
      // (408) and rate-limit (429) are not proof the work is invalid — retry with backoff.
      if (s >= 400 && s < 500 && s !== 401 && s !== 403 && s !== 408 && s !== 429) {
        for (const a of rows) {
          this.ensureActive(gen, signal); // before the park
          await this.deps.store.attemptsPark(a.attemptId, codeOf(e));
        }
        return;
      }
      classify(e);
    }
    const done = [...res.accepted, ...res.duplicates];
    if (done.length) {
      this.ensureActive(gen, signal); // before the ack
      await this.deps.store.attemptsAck(done);
    }
    for (const r of res.rejected) {
      this.ensureActive(gen, signal); // before the write
      if (RETRYABLE_REJECTIONS.has(r.error)) {
        await this.deps.store.attemptsRetryLater(r.id, r.error);
      } else {
        await this.deps.store.attemptsPark(r.id, r.error);
      }
    }
  }

  private async pushActivity(gen: number, signal: AbortSignal) {
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      this.ensureActive(gen, signal);
      const batch = await this.deps.store.activitySealBatch(BATCH_EVENTS);
      if (!batch) return;
      let target: { uploadUrl: string };
      try {
        this.ensureActive(gen, signal);
        target = await this.deps.broker('activity-upload-url', { batchId: batch.batchId, sizeBytes: batch.sizeBytes, sha256: batch.sha256 }, this.boundAuth?.accessToken);
        this.ensureActive(gen, signal);
      } catch (e) {
        if (e instanceof SyncAuthError) throw e;
        classify(e);
      }
      let put: Response;
      try {
        put = await this.deps.fetchImpl(target.uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/gzip' },
          body: base64ToBytes(batch.gzBase64) as unknown as BodyInit,
          signal,
        });
        this.ensureActive(gen, signal);
      } catch (e) {
        if (e instanceof SyncAuthError || signal.aborted) throw new SyncAuthError('SYNC_CANCELLED');
        throw new TransientError(`NETWORK: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!put.ok) throw new TransientError(`UPLOAD_FAILED: HTTP ${put.status}`);
      this.ensureActive(gen, signal); // before the ack
      await this.deps.store.activityAckBatch(batch.batchId);
    }
  }

  private async pull(gen: number, signal: AbortSignal) {
    // Pack updates: small ones install automatically, large ones are offered to the student.
    const catalog = await this.deps.packs.catalog();
    this.ensureActive(gen, signal);
    const large: CatalogEntry[] = [];
    for (const c of catalog.filter((x) => x.state === 'UPDATE_AVAILABLE')) {
      this.ensureActive(gen, signal);
      if (c.size <= AUTO_INSTALL_MAX_BYTES) await this.deps.packs.install(c.packId);
      else large.push(c);
    }
    this.set({ updatesAvailable: large });
    // Released feedback on the student's own submissions (RLS limits rows to them).
    this.ensureActive(gen, signal);
    const fb = await this.withToken(
      this.deps.sb
        .from('feedback')
        .select('submission_id,body,score_override,created_at,submissions!inner(question_id,pack_id)')
        .eq('released', true),
    );
    this.ensureActive(gen, signal);
    if (fb.error) {
      if (fb.status === 401) throw new SyncAuthError('NOT_SIGNED_IN');
      throw new TransientError(fb.error.message);
    }
    type Row = { submission_id: string; body: string; score_override: number | null; created_at: string; submissions: { question_id: string; pack_id: string } };
    const items: FeedbackItem[] = ((fb.data ?? []) as Row[]).map((r) => ({
      submissionId: r.submission_id,
      questionId: r.submissions.question_id,
      packId: r.submissions.pack_id,
      body: r.body,
      scoreOverride: r.score_override,
      createdAt: r.created_at,
    }));
    await this.deps.store.setCursor(FEEDBACK_CURSOR, JSON.stringify(items));
  }
}

/** Released feedback cached by the last successful pull (stored in the local sync_cursors table). */
export async function cachedFeedback(getCursor: (s: string) => Promise<string | null>, questionId: string): Promise<FeedbackItem[]> {
  try {
    const all = JSON.parse((await getCursor(FEEDBACK_CURSOR)) ?? '[]') as FeedbackItem[];
    return all.filter((f) => f.questionId === questionId);
  } catch {
    return [];
  }
}
