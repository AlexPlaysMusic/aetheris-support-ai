import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { limitRequest } from '@/lib/rate-limit';
import { readBoundedJson, RequestBodyTooLargeError } from '@/lib/request-body';
import {
  conversationsEnabled,
  createConversation,
  listConversations,
  type StoredMessage
} from '@/lib/conversations';

export const maxDuration = 15;

const MAX_BODY_BYTES = 512_000;
const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 64_000;
const MAX_TITLE_CHARS = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function sessionUserId(): Promise<string | null> {
  const session = await getServerSession(authOptions).catch(() => null);
  return session?.user?.id || session?.user?.email || null;
}

function notEnabled() {
  return Response.json(
    { error: 'Cloud history is not enabled on this deployment.' },
    { status: 503 }
  );
}

/** GET /api/conversations — the signed-in user's threads, newest first. */
export async function GET(req: Request) {
  const limited = limitRequest(req, { key: 'conversations', limit: 60, windowMs: 60_000 });
  if (limited) return limited;
  const userId = await sessionUserId();
  if (!userId) return Response.json({ error: 'Sign in required.' }, { status: 401 });
  if (!conversationsEnabled()) return notEnabled();
  try {
    const limitParam = new URL(req.url).searchParams.get('limit');
    const limit = limitParam !== null && Number.isFinite(Number(limitParam))
      ? Number(limitParam)
      : 50;
    const conversations = await listConversations(userId, limit);
    return Response.json(
      { conversations },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[aetheris/conversations] list failed:', error);
    return Response.json(
      { error: 'Conversation history is temporarily unavailable.' },
      { status: 503 }
    );
  }
}

/** POST /api/conversations — persist a thread for the signed-in user. */
export async function POST(req: Request) {
  const limited = limitRequest(req, { key: 'conversations', limit: 30, windowMs: 60_000 });
  if (limited) return limited;
  const userId = await sessionUserId();
  if (!userId) return Response.json({ error: 'Sign in required.' }, { status: 401 });
  if (!conversationsEnabled()) return notEnabled();

  let body: unknown;
  try {
    body = await readBoundedJson(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ error: 'Request body is too large.' }, { status: 413 });
    }
    return Response.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }
  if (!isRecord(body)) {
    return Response.json({ error: 'Request body must be a JSON object.' }, { status: 400 });
  }

  const rawTitle = typeof body['title'] === 'string' ? body['title'].trim() : '';
  const title = (rawTitle === '' ? 'New chat' : rawTitle).slice(0, MAX_TITLE_CHARS);
  const rawMessages = body['messages'];
  if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > MAX_MESSAGES) {
    return Response.json(
      { error: `messages must be an array of 1 to ${MAX_MESSAGES} entries.` },
      { status: 400 }
    );
  }
  const messages: StoredMessage[] = [];
  for (const item of rawMessages) {
    if (!isRecord(item)) {
      return Response.json({ error: 'Each message must be an object.' }, { status: 400 });
    }
    const role = item['role'];
    const content = item['content'];
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
      return Response.json(
        { error: 'Each message needs a user/assistant role and string content.' },
        { status: 400 }
      );
    }
    if (content.length > MAX_MESSAGE_CHARS) {
      return Response.json(
        { error: 'A message exceeds the allowed size.' },
        { status: 400 }
      );
    }
    messages.push({ role, content });
  }

  try {
    const conversation = await createConversation(userId, title, messages);
    return Response.json({ conversation }, { status: 201 });
  } catch (error) {
    console.error('[aetheris/conversations] create failed:', error);
    return Response.json(
      { error: 'Conversation history is temporarily unavailable.' },
      { status: 503 }
    );
  }
}
