import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const mocks = vi.hoisted(() => ({
  session: null as null | { user: { id?: string; email?: string } },
  conversationsEnabled: vi.fn(),
  listConversations: vi.fn(),
  createConversation: vi.fn()
}));

vi.mock('next-auth', () => ({
  getServerSession: vi.fn(() => Promise.resolve(mocks.session))
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));
vi.mock('@/lib/rate-limit', () => ({
  limitRequest: vi.fn(() => null)
}));
vi.mock('@/lib/conversations', () => ({
  conversationsEnabled: mocks.conversationsEnabled,
  listConversations: mocks.listConversations,
  createConversation: mocks.createConversation
}));

function request(body: unknown): Request {
  return new Request('https://www.aetherisai.me/api/conversations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

const SAMPLE_THREAD = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: 'hello' }
];

beforeEach(() => {
  mocks.session = { user: { id: 'user-1', email: 'sam@example.com' } };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.conversationsEnabled.mockReset().mockReturnValue(true);
  mocks.listConversations.mockReset().mockResolvedValue([]);
  mocks.createConversation.mockReset().mockImplementation(
    async (_userId: string, title: string, messages: unknown[]) => ({
      id: 'a3b2c1d0-0000-4000-8000-000000000000',
      title,
      updatedAt: new Date().toISOString(),
      messageCount: messages.length
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/conversations', () => {
  it('requires a session', async () => {
    mocks.session = null;
    const response = await GET(new Request('https://www.aetherisai.me/api/conversations'));
    expect(response.status).toBe(401);
    expect(mocks.listConversations).not.toHaveBeenCalled();
  });

  it('reports 503 when the database is not configured', async () => {
    mocks.conversationsEnabled.mockReturnValue(false);
    const response = await GET(new Request('https://www.aetherisai.me/api/conversations'));
    expect(response.status).toBe(503);
    expect((await response.json()).error).toContain('not enabled');
  });

  it('lists only the session user threads, newest first, uncached', async () => {
    const thread = {
      id: 'a3b2c1d0-0000-4000-8000-000000000000',
      title: 'My chat',
      updatedAt: '2026-11-20T00:00:00.000Z'
    };
    mocks.listConversations.mockResolvedValue([thread]);

    const response = await GET(new Request('https://www.aetherisai.me/api/conversations'));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ conversations: [thread] });
    // Owner id comes from the session, never from the request.
    expect(mocks.listConversations).toHaveBeenCalledWith('user-1', 50);
  });

  it('passes an explicit limit through, clamped by the store', async () => {
    await GET(new Request('https://www.aetherisai.me/api/conversations?limit=5'));
    expect(mocks.listConversations).toHaveBeenCalledWith('user-1', 5);

    await GET(new Request('https://www.aetherisai.me/api/conversations?limit=abc'));
    expect(mocks.listConversations).toHaveBeenLastCalledWith('user-1', 50);
  });

  it('answers 503 when the store fails, without leaking the error', async () => {
    mocks.listConversations.mockRejectedValue(new Error('ECONNREFUSED db:5432'));
    const response = await GET(new Request('https://www.aetherisai.me/api/conversations'));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error).toContain('temporarily unavailable');
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
  });
});

describe('POST /api/conversations', () => {
  it('requires a session', async () => {
    mocks.session = null;
    const response = await POST(request({ title: 't', messages: SAMPLE_THREAD }));
    expect(response.status).toBe(401);
    expect(mocks.createConversation).not.toHaveBeenCalled();
  });

  it('reports 503 when the database is not configured', async () => {
    mocks.conversationsEnabled.mockReturnValue(false);
    const response = await POST(request({ title: 't', messages: SAMPLE_THREAD }));
    expect(response.status).toBe(503);
  });

  it('rejects malformed JSON', async () => {
    const response = await POST(request('{nope'));
    expect(response.status).toBe(400);
  });

  it('rejects a non-object body', async () => {
    const response = await POST(request([]));
    expect(response.status).toBe(400);
  });

  it('rejects an empty or oversized messages array', async () => {
    const empty = await POST(request({ messages: [] }));
    expect(empty.status).toBe(400);

    const tooMany = await POST(
      request({ messages: Array.from({ length: 201 }, () => SAMPLE_THREAD[0]) })
    );
    expect(tooMany.status).toBe(400);
    expect(mocks.createConversation).not.toHaveBeenCalled();
  });

  it('rejects messages with bad roles or non-string content', async () => {
    const badRole = await POST(request({ messages: [{ role: 'tool', content: 'x' }] }));
    expect(badRole.status).toBe(400);

    const badContent = await POST(request({ messages: [{ role: 'user', content: 42 }] }));
    expect(badContent.status).toBe(400);
  });

  it('rejects a message larger than the per-turn cap', async () => {
    const response = await POST(
      request({ messages: [{ role: 'user', content: 'x'.repeat(64_001) }] })
    );
    expect(response.status).toBe(400);
    expect(mocks.createConversation).not.toHaveBeenCalled();
  });

  it('creates a conversation for the session user with a bounded title', async () => {
    const response = await POST(
      request({ title: 'T'.repeat(200), messages: SAMPLE_THREAD })
    );

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.conversation.id).toBe('a3b2c1d0-0000-4000-8000-000000000000');

    const [userId, title, messages] = mocks.createConversation.mock.calls[0];
    expect(userId).toBe('user-1');
    expect(String(title)).toHaveLength(120);
    expect(messages).toEqual(SAMPLE_THREAD);
  });

  it('defaults a blank title to "New chat"', async () => {
    await POST(request({ title: '   ', messages: SAMPLE_THREAD }));
    expect(mocks.createConversation.mock.calls[0][1]).toBe('New chat');
  });

  it('answers 503 when persistence fails, without leaking the error', async () => {
    mocks.createConversation.mockRejectedValue(new Error('password auth failed'));
    const response = await POST(request({ title: 't', messages: SAMPLE_THREAD }));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error).toContain('temporarily unavailable');
    expect(JSON.stringify(body)).not.toContain('password');
  });
});
