/**
 * Server-side conversation history, gated behind DATABASE_URL.
 *
 * Every query is filtered by the authenticated `user_id` passed in from
 * the session — callers cannot reach a row they do not own, and no route
 * accepts a user id from the request body. With DATABASE_URL unset the
 * feature reports disabled and clients keep their local history.
 */
import type { Pool } from 'pg';

export type StoredMessage = {
  role: 'user' | 'assistant';
  content: string;
};

export type ConversationSummary = {
  id: string;
  title: string;
  updatedAt: string;
};

export type ConversationThread = ConversationSummary & {
  messages: StoredMessage[];
};

export function conversationsEnabled(): boolean {
  return (process.env.DATABASE_URL ?? '').trim() !== '';
}

let poolPromise: Promise<Pool> | null = null;
let schemaPromise: Promise<void> | null = null;

async function getPool(): Promise<Pool> {
  if (!poolPromise) {
    poolPromise = (async () => {
      const { default: pg } = await import('pg');
      const connectionString = (process.env.DATABASE_URL ?? '').trim();
      const local = /localhost|127\.0\.0\.1|\[::1\]/.test(connectionString);
      const pool = new pg.Pool({
        connectionString,
        max: 4, // serverless: few warm sockets beat a large pool
        // Managed providers terminate TLS with SNI certificates that are
        // not in Node's default trust store; loopback stays verified off.
        ssl: local ? undefined : { rejectUnauthorized: false },
        statement_timeout: 10_000
      });
      pool.on('error', (error) => {
        console.error('[aetheris/conversations] idle client error:', error.message);
      });
      return pool;
    })();
    poolPromise.catch(() => {
      poolPromise = null; // a bad DSN must not poison every later request
    });
  }
  return poolPromise;
}

/** Idempotent schema; runs once per process, re-arms after failures. */
async function ensureSchema(): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const pool = await getPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS conversations (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT 'New chat',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS conversations_user_updated_idx
        ON conversations (user_id, updated_at DESC)
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS conversation_messages (
          conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          position INTEGER NOT NULL CHECK (position >= 0),
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          content TEXT NOT NULL,
          PRIMARY KEY (conversation_id, position)
        )
      `);
    })();
    schemaPromise.catch(() => {
      schemaPromise = null;
    });
  }
  return schemaPromise;
}

export async function listConversations(
  userId: string,
  limit = 50
): Promise<ConversationSummary[]> {
  await ensureSchema();
  const pool = await getPool();
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(100, Math.floor(limit)))
    : 50;
  const result = await pool.query(
    `SELECT id, title, updated_at
       FROM conversations
      WHERE user_id = $1
      ORDER BY updated_at DESC
      LIMIT $2`,
    [userId, safeLimit]
  );
  return result.rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    updatedAt: new Date(row.updated_at).toISOString()
  }));
}

/** Returns null for both "missing" and "owned by someone else". */
export async function getConversation(
  userId: string,
  conversationId: string
): Promise<ConversationThread | null> {
  await ensureSchema();
  const pool = await getPool();
  const head = await pool.query(
    `SELECT id, title, updated_at
       FROM conversations
      WHERE user_id = $1 AND id = $2`,
    [userId, conversationId]
  );
  if (head.rows.length === 0) return null;
  const body = await pool.query(
    `SELECT role, content
       FROM conversation_messages
      WHERE conversation_id = $1
      ORDER BY position ASC`,
    [conversationId]
  );
  const row = head.rows[0];
  return {
    id: String(row.id),
    title: String(row.title),
    updatedAt: new Date(row.updated_at).toISOString(),
    messages: body.rows.map((message) => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: String(message.content)
    }))
  };
}

export async function createConversation(
  userId: string,
  title: string,
  messages: StoredMessage[]
): Promise<ConversationSummary> {
  await ensureSchema();
  const pool = await getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const head = await client.query(
      `INSERT INTO conversations (user_id, title)
       VALUES ($1, $2)
       RETURNING id, title, updated_at`,
      [userId, title]
    );
    const id = String(head.rows[0].id);
    for (const [position, message] of messages.entries()) {
      await client.query(
        `INSERT INTO conversation_messages (conversation_id, position, role, content)
         VALUES ($1, $2, $3, $4)`,
        [id, position, message.role, message.content]
      );
    }
    await client.query('COMMIT');
    return {
      id,
      title: String(head.rows[0].title),
      updatedAt: new Date(head.rows[0].updated_at).toISOString()
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** True only when a row was deleted for THIS user (never a bare exists probe). */
export async function deleteConversation(
  userId: string,
  conversationId: string
): Promise<boolean> {
  await ensureSchema();
  const pool = await getPool();
  const result = await pool.query(
    `DELETE FROM conversations
      WHERE user_id = $1 AND id = $2`,
    [userId, conversationId]
  );
  return (result.rowCount ?? 0) > 0;
}
