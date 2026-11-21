import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { limitRequest } from '@/lib/rate-limit';
import {
  conversationsEnabled,
  deleteConversation,
  getConversation
} from '@/lib/conversations';

export const maxDuration = 15;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/**
 * GET /api/conversations/[id] — one thread, only if it belongs to the
 * caller. Missing and foreign ids answer identically (404), so the
 * endpoint cannot be used to probe for other users' ids.
 */
export async function GET(
  req: Request,
  { params }: { params: { id: string } }
) {
  const limited = limitRequest(req, { key: 'conversations', limit: 60, windowMs: 60_000 });
  if (limited) return limited;
  const userId = await sessionUserId();
  if (!userId) return Response.json({ error: 'Sign in required.' }, { status: 401 });
  if (!conversationsEnabled()) return notEnabled();
  if (!UUID_PATTERN.test(params.id)) {
    return Response.json({ error: 'Conversation not found.' }, { status: 404 });
  }
  try {
    const conversation = await getConversation(userId, params.id);
    if (!conversation) {
      return Response.json({ error: 'Conversation not found.' }, { status: 404 });
    }
    return Response.json(
      { conversation },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[aetheris/conversations] read failed:', error);
    return Response.json(
      { error: 'Conversation history is temporarily unavailable.' },
      { status: 503 }
    );
  }
}

/** DELETE /api/conversations/[id] — owner-only delete (privacy control). */
export async function DELETE(
  req: Request,
  { params }: { params: { id: string } }
) {
  const limited = limitRequest(req, { key: 'conversations', limit: 30, windowMs: 60_000 });
  if (limited) return limited;
  const userId = await sessionUserId();
  if (!userId) return Response.json({ error: 'Sign in required.' }, { status: 401 });
  if (!conversationsEnabled()) return notEnabled();
  if (!UUID_PATTERN.test(params.id)) {
    return Response.json({ error: 'Conversation not found.' }, { status: 404 });
  }
  try {
    const deleted = await deleteConversation(userId, params.id);
    if (!deleted) {
      return Response.json({ error: 'Conversation not found.' }, { status: 404 });
    }
    return Response.json({ deleted: true });
  } catch (error) {
    console.error('[aetheris/conversations] delete failed:', error);
    return Response.json(
      { error: 'Conversation history is temporarily unavailable.' },
      { status: 503 }
    );
  }
}
