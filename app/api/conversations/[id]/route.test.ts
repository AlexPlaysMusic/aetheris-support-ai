import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE, GET } from './route';

const mocks = vi.hoisted(() => ({
  session: null as null | { user: { id?: string; email?: string } },
  conversationsEnabled: vi.fn(),
  getConversation: vi.fn(),
  deleteConversation: vi.fn()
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
  getConversation: mocks.getConversation,
  deleteConversation: mocks.deleteConversation
}));

const THREAD_ID = 'a3b2c1d0-0000-4000-8000-000000000000';
const params = { id: THREAD_ID };

function threadRequest(path: string): Request {
  return new Request(`https://www.aetherisai.me/api/conversations/${path}`);
}

beforeEach(() => {
  mocks.session = { user: { id: 'user-1', email: 'sam@example.com' } };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.conversationsEnabled.mockReset().mockReturnValue(true);
  mocks.getConversation.mockReset().mockResolvedValue({
    id: THREAD_ID,
    title: 'My chat',
    updatedAt: '2026-11-20T00:00:00.000Z',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' }
    ]
  });
  mocks.deleteConversation.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/conversations/[id]', () => {
  it('requires a session', async () => {
    mocks.session = null;
    const response = await GET(threadRequest(THREAD_ID), { params });
    expect(response.status).toBe(401);
    expect(mocks.getConversation).not.toHaveBeenCalled();
  });

  it('reports 503 when the database is not configured', async () => {
    mocks.conversationsEnabled.mockReturnValue(false);
    const response = await GET(threadRequest(THREAD_ID), { params });
    expect(response.status).toBe(503);
  });

  it('answers 404 for a non-uuid id without touching the store', async () => {
    const response = await GET(threadRequest('not-a-uuid'), {
      params: { id: 'not-a-uuid' }
    });
    expect(response.status).toBe(404);
    expect(mocks.getConversation).not.toHaveBeenCalled();
  });

  it('fetches with the session owner id, never an id from the caller', async () => {
    const response = await GET(threadRequest(THREAD_ID), { params });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // Owner id comes from the session; conversation id is the route param.
    expect(mocks.getConversation).toHaveBeenCalledWith('user-1', THREAD_ID);
  });

  it('answers 404 both for missing and foreign conversations', async () => {
    // The store returns null for "not found" and "owned by someone else"
    // alike — the endpoint cannot be used to probe other users' ids.
    mocks.getConversation.mockResolvedValue(null);

    const response = await GET(threadRequest(THREAD_ID), { params });

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe('Conversation not found.');
  });

  it('answers 503 when the store fails, without leaking the error', async () => {
    mocks.getConversation.mockRejectedValue(new Error('connection terminated'));
    const response = await GET(threadRequest(THREAD_ID), { params });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(JSON.stringify(body)).not.toContain('connection terminated');
  });
});

describe('DELETE /api/conversations/[id]', () => {
  it('requires a session', async () => {
    mocks.session = null;
    const response = await DELETE(threadRequest(THREAD_ID), { params });
    expect(response.status).toBe(401);
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
  });

  it('reports 503 when the database is not configured', async () => {
    mocks.conversationsEnabled.mockReturnValue(false);
    const response = await DELETE(threadRequest(THREAD_ID), { params });
    expect(response.status).toBe(503);
  });

  it('answers 404 for a non-uuid id without touching the store', async () => {
    const response = await DELETE(threadRequest('DROP TABLE'), {
      params: { id: 'DROP TABLE' }
    });
    expect(response.status).toBe(404);
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
  });

  it('deletes only for the session owner', async () => {
    const response = await DELETE(threadRequest(THREAD_ID), { params });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    expect(mocks.deleteConversation).toHaveBeenCalledWith('user-1', THREAD_ID);
  });

  it('answers 404 when the row is not owned by the caller', async () => {
    mocks.deleteConversation.mockResolvedValue(false);

    const response = await DELETE(threadRequest(THREAD_ID), { params });

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe('Conversation not found.');
  });

  it('answers 503 when the store fails, without leaking the error', async () => {
    mocks.deleteConversation.mockRejectedValue(new Error('ssl error detail'));
    const response = await DELETE(threadRequest(THREAD_ID), { params });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(JSON.stringify(body)).not.toContain('ssl error detail');
  });
});
