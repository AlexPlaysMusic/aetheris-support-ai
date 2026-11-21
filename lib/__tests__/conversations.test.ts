import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conversationsEnabled,
  createConversation,
  deleteConversation,
  getConversation,
  listConversations
} from '../conversations';

/**
 * Isolation proof without a live database: every SQL statement the store
 * issues is recorded and asserted. The security property under test — no
 * query ever reaches the database without the caller's user_id filter.
 */
const db = vi.hoisted(() => {
  const calls: Array<{ text: string; values: unknown[] | undefined }> = [];
  const state = {
    emptyHead: false,
    deleteRowCount: 1,
    failOn: null as string | null,
    released: 0
  };

  async function run(text: string, values?: unknown[]) {
    calls.push({ text, values });
    if (state.failOn && text.includes(state.failOn)) {
      throw new Error('simulated statement failure');
    }
    if (text.includes('INSERT INTO conversations (user_id, title)')) {
      return {
        rows: [{ id: 'a3b2c1d0-0000-4000-8000-000000000000', title: values?.[1], updated_at: new Date() }],
        rowCount: 1
      };
    }
    if (text.includes('INSERT INTO conversation_messages')) return { rows: [], rowCount: 1 };
    if (text.startsWith('SELECT id, title, updated_at')) {
      // Conversation head: single row only when the test says it exists.
      if (text.includes('AND id = $2')) {
        return state.emptyHead
          ? { rows: [], rowCount: 0 }
          : { rows: [{ id: values?.[1], title: 'Thread', updated_at: new Date() }], rowCount: 1 };
      }
      // List query.
      return {
        rows: [{ id: 'a3b2c1d0-0000-4000-8000-000000000000', title: 'Chat A', updated_at: new Date() }],
        rowCount: 1
      };
    }
    if (text.includes('FROM conversation_messages')) {
      return {
        rows: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' }
        ],
        rowCount: 2
      };
    }
    if (text.startsWith('DELETE')) return { rows: [], rowCount: state.deleteRowCount };
    return { rows: [], rowCount: 0 };
  }

  class FakePool {
    constructor(public options: { connectionString?: string }) {}
    on() {}
    query(text: string, values?: unknown[]) {
      return run(text, values);
    }
    async connect() {
      return {
        query: run,
        release: () => {
          state.released += 1;
        }
      };
    }
  }

  return { calls, state, run, FakePool };
});

vi.mock('pg', () => ({ default: { Pool: db.FakePool } }));

const THREAD_ID = 'a3b2c1d0-0000-4000-8000-000000000000';

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgresql://user:pass@localhost:5432/aetheris');
  db.calls.length = 0;
  db.state.emptyHead = false;
  db.state.deleteRowCount = 1;
  db.state.failOn = null;
  db.state.released = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('conversationsEnabled', () => {
  it('is enabled only when DATABASE_URL is set', () => {
    expect(conversationsEnabled()).toBe(true);
    vi.stubEnv('DATABASE_URL', '   ');
    expect(conversationsEnabled()).toBe(false);
    vi.stubEnv('DATABASE_URL', '');
    expect(conversationsEnabled()).toBe(false);
  });
});

describe('listConversations', () => {
  it('always filters by the caller user_id and clamps the limit', async () => {
    await listConversations('user-a', 999);

    const statement = db.calls.find((call) => call.text.includes('FROM conversations'));
    expect(statement?.text).toMatch(/WHERE user_id = \$1/);
    expect(statement?.text).not.toMatch(/WHERE id/);
    expect(statement?.values?.[0]).toBe('user-a');
    expect(statement?.values?.[1]).toBe(100);
  });

  it('falls back to a safe limit for a nonsensical input', async () => {
    await listConversations('user-a', Number.NaN);
    const statement = db.calls.find((call) => call.text.includes('FROM conversations'));
    expect(statement?.values?.[1]).toBe(50);
  });
});

describe('getConversation', () => {
  it('scopes the head lookup to user_id and id together', async () => {
    const thread = await getConversation('user-a', THREAD_ID);

    expect(thread).not.toBeNull();
    const head = db.calls[0];
    expect(head.text).toMatch(/WHERE user_id = \$1 AND id = \$2/);
    expect(head.values).toEqual(['user-a', THREAD_ID]);
    expect(thread?.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' }
    ]);
  });

  it('never reads messages when the caller does not own the row', async () => {
    // Missing and foreign ids both produce an empty head lookup.
    db.state.emptyHead = true;

    const thread = await getConversation('user-b', THREAD_ID);

    expect(thread).toBeNull();
    expect(db.calls.some((call) => call.text.includes('FROM conversation_messages'))).toBe(
      false
    );
  });
});

describe('createConversation', () => {
  it('writes the owner id and each message inside one transaction', async () => {
    const created = await createConversation('user-a', 'Title', [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' }
    ]);

    expect(created.id).toBe(THREAD_ID);
    const insertHead = db.calls.find((call) => call.text.includes('INSERT INTO conversations'));
    expect(insertHead?.values?.[0]).toBe('user-a');
    expect(db.calls[0].text).toBe('BEGIN');
    expect(db.calls.filter((call) => call.text.includes('INSERT INTO conversation_messages'))).toHaveLength(2);
    expect(db.calls.at(-1)?.text).toBe('COMMIT');
  });

  it('rolls back and releases the client when a statement fails', async () => {
    db.state.failOn = 'INSERT INTO conversation_messages';

    await expect(
      createConversation('user-a', 'Title', [{ role: 'user', content: 'hi' }])
    ).rejects.toThrow('simulated statement failure');

    expect(db.calls.some((call) => call.text === 'ROLLBACK')).toBe(true);
    expect(db.calls.some((call) => call.text === 'COMMIT')).toBe(false);
    expect(db.state.released).toBe(1);
  });
});

describe('deleteConversation', () => {
  it('deletes only rows owned by the caller', async () => {
    const deleted = await deleteConversation('user-a', THREAD_ID);

    expect(deleted).toBe(true);
    const statement = db.calls.find((call) => call.text.startsWith('DELETE'));
    expect(statement?.text).toMatch(/WHERE user_id = \$1 AND id = \$2/);
    expect(statement?.values).toEqual(['user-a', THREAD_ID]);
  });

  it('reports false when no owned row matched', async () => {
    db.state.deleteRowCount = 0;
    await expect(deleteConversation('user-a', THREAD_ID)).resolves.toBe(false);
  });
});
