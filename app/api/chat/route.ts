import { getServerSession } from 'next-auth';
import { streamText } from 'ai';
import { authOptions } from '@/lib/auth';
import { authenticateIdeAccessToken } from '@/lib/ide-auth';
import { instructionsLimit, messageCost } from '@/lib/credits';
import {
  strictIdentityFor,
  strictRefund,
  strictSpend
} from '@/lib/credit-server';
import { resolveTier } from '@/lib/pro';
import {
  PLAN_COOKIE_NAME,
  getCookieValue,
  serializePlanCookie,
  clearPlanCookieHeader
} from '@/lib/plan-cookie';
import { clientIp, limitRequest } from '@/lib/rate-limit';
import {
  createAetherisLanguageModel,
  findAetherisModel,
  getAetherisInferenceConfig,
  listAvailableAetherisModels
} from '@/lib/aetheris-inference';
import { readBoundedJson, RequestBodyTooLargeError } from '@/lib/request-body';

export const maxDuration = 60;

const MAX_BODY_BYTES = 4_400_000; // Vercel caps request bodies near 4.5 MB.
const MAX_MESSAGES = 500;
const MAX_MESSAGE_CHARS = 64_000;
// ~7k tokens of history. The engine serves an 8k context (see
// deploy/ollama/Modelfile num_ctx) and replies get up to 4k tokens, so
// older turns must yield rather than silently truncate mid-inference.
const CONTEXT_CHAR_BUDGET = 28_000;
// A single pasted document must not evict the entire conversation.
const SINGLE_MESSAGE_CHAR_CAP = 20_000;
// ~1k tokens per attached image the model actually receives.
const IMAGE_CHAR_COST = 4_000;

const SYSTEM_PROMPT = `You are Aetheris, a helpful, warm, direct conversational AI.

Rules:
- Respond like a thoughtful human, not a machine. Clean natural tone.
- Never include system logs, debug tags, internal reasoning, token counts, or robotic prefixes.
- Use Markdown when it helps: **bold** for emphasis, bullet/numbered lists for steps, and fenced code blocks with language tags for code.
- Keep answers focused and right-sized: short for small talk, thorough for complex questions.
- If you don't know something, say so plainly and suggest what to try next.
- When the user attaches photos, PDFs, or text files, answer from their actual content.
- Never produce sexual or explicit content, including erotica, nudes, or sexual descriptions of anyone. If asked, refuse briefly in one sentence and offer a different topic.`;

type ModelSelect = 'aetheris-basic' | 'aetheris-asteroid' | 'aetheris-pro';

type ChatTextPart = { type: 'text'; text: string };
type ChatImagePart = { type: 'image'; image: string };
type ChatPart = ChatTextPart | ChatImagePart;
// Discriminated so the AI SDK's CoreMessage union accepts the array:
// array content (image parts) only ever exists on user turns.
type ChatMessage =
  | { role: 'user'; content: string | ChatPart[] }
  | { role: 'assistant'; content: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pushTurn(
  out: ChatMessage[],
  role: 'user' | 'assistant',
  content: string
): void {
  if (role === 'user') out.push({ role: 'user', content });
  else out.push({ role: 'assistant', content });
}

/**
 * Validate the client's message array and flatten every turn to text.
 * Client-injected `system` roles are dropped — the system prompt is
 * assembled server-side; array content must be text parts only.
 * Returns null when the request is structurally invalid.
 */
function normalizeClientMessages(value: unknown): ChatMessage[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (value.length > MAX_MESSAGES) return null;
  const out: ChatMessage[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const role = item['role'];
    if (role !== 'user' && role !== 'assistant') continue;
    const content = item['content'];
    if (typeof content === 'string') {
      pushTurn(out, role, content);
      continue;
    }
    if (Array.isArray(content)) {
      let text = '';
      let valid = true;
      for (const part of content) {
        if (!isRecord(part) || part['type'] !== 'text' || typeof part['text'] !== 'string') {
          valid = false;
          break;
        }
        text += `${text === '' ? '' : '\n'}${part['text']}`;
      }
      if (!valid) return null;
      pushTurn(out, role, text);
      continue;
    }
    return null;
  }
  return out.length > 0 ? out : null;
}

/**
 * Photo data URLs from a message's experimental_attachments.
 * NOTE: this SDK version rejects `file` parts in user messages, so PDFs
 * and text files arrive already inlined as message text (see the client).
 */
function imageUrlsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const urls: string[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    if (typeof a['url'] !== 'string') continue;
    const ct = typeof a['contentType'] === 'string' ? a['contentType'] : '';
    const url = a['url'];
    if (ct.startsWith('image/') || url.startsWith('data:image')) urls.push(url);
  }
  return urls;
}

/**
 * Fold the last user message's photo attachments into model content.
 * Vision-capable models receive { image } parts; text-only models receive
 * explicit placeholders instead — attachments are never stripped silently,
 * so the model (via a system note) and the user both know what happened.
 */
function foldAttachments(
  messages: ChatMessage[],
  raw: unknown[],
  supportsVision: boolean
): { messages: ChatMessage[]; omittedImages: number } {
  if (messages.length === 0) return { messages, omittedImages: 0 };
  const last = messages[messages.length - 1];
  if (last.role !== 'user' || typeof last.content !== 'string') {
    return { messages, omittedImages: 0 };
  }
  const lastRaw = raw[raw.length - 1];
  const urls = imageUrlsFrom(
    isRecord(lastRaw) ? lastRaw['experimental_attachments'] : undefined
  );
  if (urls.length === 0) return { messages, omittedImages: 0 };
  if (supportsVision) {
    return {
      messages: [
        ...messages.slice(0, -1),
        {
          role: 'user',
          content: [
            { type: 'text', text: last.content },
            ...urls.map((url): ChatImagePart => ({ type: 'image', image: url }))
          ]
        }
      ],
      omittedImages: 0
    };
  }
  const placeholders = urls
    .map((_, index) => `[photo ${index + 1} of ${urls.length} was not sent — this model cannot see images]`)
    .join('\n');
  return {
    messages: [
      ...messages.slice(0, -1),
      {
        role: 'user',
        content:
          last.content === ''
            ? placeholders
            : `${last.content}\n\n${placeholders}`
      }
    ],
    omittedImages: urls.length
  };
}

function textChars(message: ChatMessage): number {
  if (typeof message.content === 'string') return message.content.length;
  return message.content.reduce(
    (total, part) =>
      total + (part.type === 'text' ? part.text.length : IMAGE_CHAR_COST),
    0
  );
}

/** Shrink a message's text to the per-turn cap; images are untouched. */
function capMessage(message: ChatMessage): ChatMessage {
  if (message.role === 'assistant') {
    if (message.content.length <= SINGLE_MESSAGE_CHAR_CAP) return message;
    return {
      role: 'assistant',
      content: `${message.content.slice(0, SINGLE_MESSAGE_CHAR_CAP - 24)}\n…[truncated]`
    };
  }
  if (typeof message.content === 'string') {
    if (message.content.length <= SINGLE_MESSAGE_CHAR_CAP) return message;
    return {
      role: 'user',
      content: `${message.content.slice(0, SINGLE_MESSAGE_CHAR_CAP - 24)}\n…[truncated]`
    };
  }
  let total = 0;
  const parts: ChatPart[] = [];
  for (const part of message.content) {
    if (part.type === 'image') {
      parts.push(part);
      continue;
    }
    if (total >= SINGLE_MESSAGE_CHAR_CAP) continue;
    const room = SINGLE_MESSAGE_CHAR_CAP - total;
    const text =
      part.text.length <= room
        ? part.text
        : `${part.text.slice(0, Math.max(room - 24, 0))}\n…[truncated]`;
    total += text.length;
    parts.push({ type: 'text', text });
  }
  return { role: 'user', content: parts };
}

/**
 * Keep the newest contiguous tail of the conversation that fits the
 * context budget. The newest message is always kept (it is the request's
 * point); anything older than the budget is dropped whole rather than
 * truncated mid-turn, and the caller is told how much went missing.
 */
function boundContext(messages: ChatMessage[]): {
  messages: ChatMessage[];
  dropped: number;
} {
  const kept: ChatMessage[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = capMessage(messages[index]);
    const cost = textChars(message);
    if (kept.length > 0 && used + cost > CONTEXT_CHAR_BUDGET) {
      return { messages: kept, dropped: index + 1 };
    }
    kept.unshift(message);
    used += cost;
  }
  return { messages: kept, dropped: 0 };
}

/** Chat readiness without revealing endpoints or credentials. */
export async function GET() {
  try {
    const config = getAetherisInferenceConfig();
    const configured =
      config.baseUrl !== '' && config.apiKey !== '' && config.models.length > 0;
    return Response.json({
      provider: 'openai-compatible',
      configured,
      models: config.models.map((model) => ({
        id: model.id,
        upstream: model.upstreamModel,
        maxTokens: model.maxTokens,
        vision: model.supportsVision
      }))
    });
  } catch {
    return Response.json({
      provider: 'openai-compatible',
      configured: false,
      models: []
    });
  }
}

export async function POST(req: Request) {
  const limited = limitRequest(req, { key: 'chat', limit: 30, windowMs: 60_000 });
  if (limited) return limited;
  // Strict credit identity: verified session id when signed in, else IP.
  // (The body userId is ignored for metering — clients can lie about it.)
  const session = await getServerSession(authOptions).catch(() => null);
  let ideUser = null;
  const authorization = req.headers.get('authorization');
  if (authorization !== null) {
    try {
      ideUser = await authenticateIdeAccessToken(authorization);
    } catch (error) {
      console.error('[aetheris/chat] VS Code session verification unavailable:', error);
      return Response.json(
        { error: 'VS Code sign-in is temporarily unavailable.' },
        { status: 503 }
      );
    }
    if (!ideUser) {
      return Response.json({ error: 'VS Code sign-in is invalid or expired.' }, { status: 401 });
    }
  }
  const sessionUserId =
    session?.user?.id || session?.user?.email || ideUser?.id || null;
  let identity = strictIdentityFor(sessionUserId, clientIp(req));
  const cookieValue = getCookieValue(req.headers.get('cookie'), PLAN_COOKIE_NAME);
  let planHeader: string | null = null;
  let spent = 0;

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
  const rawMessages = body['messages'];
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return Response.json({ error: 'No messages provided.' }, { status: 400 });
  }
  const messages = normalizeClientMessages(rawMessages);
  if (messages === null) {
    return Response.json(
      { error: 'Messages must be user or assistant turns with text content.' },
      { status: 400 }
    );
  }

  try {
    // Paid models require membership — resolved from the store + the
    // signed plan cookie (which survives cold starts on hosts without
    // shared storage). Verified server-side so hand-crafted requests
    // bypassing the UI can't reach paid models.
    const resolved = await resolveTier(
      sessionUserId,
      cookieValue,
      session?.user?.email ?? ideUser?.email ?? null
    );
    const tier = resolved.tier;
    identity = strictIdentityFor(sessionUserId, clientIp(req), tier);
    planHeader = resolved.planCookie.set
      ? serializePlanCookie(resolved.planCookie.set)
      : resolved.planCookie.clear
        ? clearPlanCookieHeader()
        : null;
    const planInit: { headers?: Record<string, string> } = planHeader
      ? { headers: { 'Set-Cookie': planHeader } }
      : {};
    const modelSelect = typeof body['model'] === 'string' ? body['model'] : '';
    if (modelSelect === 'aetheris-pro' && tier !== 'pro') {
      return Response.json(
        { error: 'Aetheris Pro is locked. Please use Aetheris Basic.' },
        { status: 403, ...planInit }
      );
    }
    if (modelSelect === 'aetheris-asteroid' && tier === 'basic') {
      return Response.json(
        { error: 'Aetheris Asteroid requires a membership. Please use Aetheris Basic.' },
        { status: 403, ...planInit }
      );
    }

    // The language model is resolved entirely from server config: the
    // client picks an alias, the environment decides what it means.
    let config;
    try {
      config = getAetherisInferenceConfig();
    } catch (error) {
      console.error('[aetheris/chat] invalid inference configuration:', error);
      return Response.json(
        { error: 'Aetheris AI is not configured correctly on the server.' },
        { status: 503, ...planInit }
      );
    }
    if (config.baseUrl === '' || config.apiKey === '' || config.models.length === 0) {
      return Response.json(
        { error: 'Aetheris AI chat is not configured on the server.' },
        { status: 503, ...planInit }
      );
    }
    const model =
      findAetherisModel(modelSelect, config) ??
      config.models.find((candidate) => candidate.id === 'aetheris-basic') ??
      config.models[0];
    const tierForPrice: 'basic' | 'asteroid' | 'pro' =
      model.id === 'aetheris-pro'
        ? 'pro'
        : model.id === 'aetheris-asteroid'
          ? 'asteroid'
          : 'basic';

    // Live availability probe before any credit moves, so an engine that
    // is down or missing the model yields a clean 503 — no spend, no
    // partial stream. (Same contract as the developer API route.)
    let available: Awaited<ReturnType<typeof listAvailableAetherisModels>>;
    try {
      available = await listAvailableAetherisModels(config);
    } catch (error) {
      console.error('[aetheris/chat] inference availability check failed:', error);
      return Response.json(
        {
          error: 'AI_OFFLINE',
          message: 'The AI engine is not responding right now. Please try again shortly.'
        },
        { status: 503, ...planInit }
      );
    }
    if (!available.some((active) => active.id === model.id)) {
      return Response.json(
        { error: 'The requested model is not currently available.' },
        { status: 503, ...planInit }
      );
    }

    // Strict server-side metering (no-op unless Redis is configured).
    // Text files + PDFs arrive inlined in the message text, so the server
    // prices images from attachments; the client prices everything upfront.
    const last = rawMessages[rawMessages.length - 1] as Record<string, unknown>;
    const imageCount = imageUrlsFrom(last['experimental_attachments']).length;
    const cost = messageCost({
      tier: tierForPrice,
      images: imageCount,
      files: 0
    });
    const wallet = await strictSpend(identity, cost);
    if (!wallet.ok) {
      return Response.json(
        {
          error: 'OUT_OF_CREDITS',
          message:
            identity.kind === 'guest'
              ? 'Out of free credits for today — sign in for 100 a day.'
              : 'Out of credits for today — more land at midnight.'
        },
        { status: 402, ...planInit }
      );
    }
    spent = cost;

    // Personalization from the client (tier-capped length, clamped temperature).
    const rawExtra = typeof body['systemExtra'] === 'string' ? body['systemExtra'] : '';
    const systemExtra = rawExtra.trim().slice(0, instructionsLimit(tier));
    const rawTemp = body['temperature'];
    const temperature =
      typeof rawTemp === 'number' && Number.isFinite(rawTemp)
        ? Math.min(1, Math.max(0, rawTemp))
        : 0.7;

    const folded = foldAttachments(messages, rawMessages, model.supportsVision);
    const bounded = boundContext(folded.messages);
    const notes: string[] = [];
    if (folded.omittedImages > 0) {
      notes.push(
        `The user attached ${folded.omittedImages} photo(s). This model cannot see images, ` +
          'so they were replaced with placeholders in the conversation. Say briefly that ' +
          'you cannot view the photos, then continue using the text.'
      );
    }
    if (bounded.dropped > 0) {
      notes.push(
        `(${bounded.dropped} earlier message(s) were omitted to fit the context window.)`
      );
    }
    const system =
      (systemExtra !== ''
        ? `${SYSTEM_PROMPT}\n\nUser preferences (always follow these):\n${systemExtra}`
        : SYSTEM_PROMPT) +
      (notes.length > 0 ? `\n\n${notes.join('\n')}` : '');

    const timeout = AbortSignal.timeout(55_000);
    const abortSignal =
      req.signal && AbortSignal.any
        ? AbortSignal.any([req.signal, timeout])
        : timeout;
    const result = streamText({
      model: createAetherisLanguageModel(model, config),
      system,
      messages: bounded.messages,
      abortSignal,
      maxTokens: model.maxTokens,
      temperature
    });
    return result.toDataStreamResponse(planInit);
  } catch (err) {
    // The response never streamed: refund the strict spend (if any).
    if (spent > 0) await strictRefund(identity, spent);
    console.error('[aetheris/chat] inference request failed:', {
      errorType: err instanceof Error ? err.name : 'UnknownError'
    });
    const message = err instanceof Error ? err.message : '';
    if (/429|rate.?limit|overload|capacity/i.test(message)) {
      return Response.json(
        {
          error: 'RATE_LIMITED',
          message: 'The AI is at capacity right now. Please retry in a few seconds.'
        },
        { status: 429 }
      );
    }
    if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|socket hang up|fetch failed|network/i.test(message)) {
      return Response.json(
        {
          error: 'AI_OFFLINE',
          message: 'The AI engine is not responding right now. Please try again shortly.'
        },
        { status: 503 }
      );
    }
    if (/timeout|abort/i.test(message)) {
      return Response.json(
        { error: 'TIMEOUT', message: 'The AI took too long to respond. Please try again.' },
        { status: 503 }
      );
    }
    return Response.json(
      { error: 'Aetheris AI could not complete the request. Please try again later.' },
      { status: 503 }
    );
  }
}
