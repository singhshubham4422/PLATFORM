import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;

async function fresh() {
  vi.resetModules();
  const localStore = await import('../src/lib/local-store');
  localStore.setBrowserStoreUser('test-user');
  const outbox = await import('../src/lib/outbox');
  await outbox.initOutbox();
  return outbox;
}

beforeEach(() => {
  store.clear();
});

describe('durable workspace outbox (browser fallback store; SQLite semantics are covered by Rust tests)', () => {
  it('keeps one draft per question, assignment and language and survives a restart', async () => {
    let outbox = await fresh();
    outbox.saveLocalDraft({ questionId: 'q', assignmentId: 'a', language: 'PYTHON', content: 'v1' });
    outbox.saveLocalDraft({ questionId: 'q', assignmentId: 'a', language: 'PYTHON', content: 'v2' });
    outbox.saveLocalDraft({ questionId: 'q', assignmentId: 'a', language: 'JAVA', content: 'java' });
    await outbox.flushLocalWrites();
    outbox = await fresh(); // simulated app restart
    expect(outbox.getLocalDraft('q', 'a', 'PYTHON')?.content).toBe('v2');
    expect(outbox.getLocalDraft('q', 'a', 'JAVA')?.content).toBe('java');
    expect(outbox.getLocalDraft('q', null, 'PYTHON')).toBeNull();
  });

  it('queues offline work and persists it across a restart', async () => {
    let outbox = await fresh();
    const sub = outbox.queueSubmission({ questionId: 'q', assignmentId: 'a', language: 'CPP', code: 'int main(){}' });
    outbox.recordEvent('question_opened', { questionId: 'q' });
    outbox.recordSnapshot({ questionId: 'q', language: 'CPP', kind: 'CHECKPOINT', content: 'x', metadata: {} });
    outbox.saveLocalDraft({ questionId: 'q', assignmentId: 'a', language: 'CPP', content: 'x' });
    await outbox.flushLocalWrites();
    outbox = await fresh();
    expect(outbox.outboxCounts()).toMatchObject({ events: 1, snapshots: 1, submissions: 1, unsyncedDrafts: 1 });
    expect(sub.clientOperationId).toMatch(/[0-9a-f-]{36}/);
  });

  it('skips duplicate edit snapshots with identical content', async () => {
    const outbox = await fresh();
    outbox.recordSnapshot({ questionId: 'q2', language: 'C', kind: 'EDIT', content: 'same', metadata: {} });
    outbox.recordSnapshot({ questionId: 'q2', language: 'C', kind: 'EDIT', content: 'same', metadata: {} });
    await outbox.flushLocalWrites();
    expect(outbox.outboxCounts().snapshots).toBe(1);
  });
});
