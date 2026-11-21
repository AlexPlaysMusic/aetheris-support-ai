import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModelV1 } from '@ai-sdk/provider';

export type AetherisModel = {
  id: string;
  upstreamModel: string;
  label: string;
  maxTokens: number;
  supportsVision: boolean;
};

export type AetherisInferenceConfig = {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  models: AetherisModel[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** localhost, 127.x.x.x, [::1], 0.0.0.0 — hosts only reachable from this machine. */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    /^127(\.\d{1,3}){3}$/.test(host)
  );
}

export function getAetherisInferenceConfig(): AetherisInferenceConfig {
  const rawModels = process.env.AETHERIS_MODELS_JSON?.trim() ?? '';
  let parsedModels: unknown = [];
  if (rawModels !== '') {
    try {
      parsedModels = JSON.parse(rawModels);
    } catch {
      throw new Error('AETHERIS_MODELS_JSON must be valid JSON.');
    }
    if (!Array.isArray(parsedModels)) {
      throw new Error('AETHERIS_MODELS_JSON must be a JSON array.');
    }
  }

  const modelEntries = Array.isArray(parsedModels) ? parsedModels : [];
  const models: AetherisModel[] = [];
  const ids = new Set<string>();
  for (const value of modelEntries) {
    if (!isRecord(value)) throw new Error('Each Aetheris model must be an object.');
    const id = typeof value['id'] === 'string' ? value['id'].trim() : '';
    const upstreamModel =
      typeof value['upstreamModel'] === 'string'
        ? value['upstreamModel'].trim()
        : '';
    const label =
      typeof value['label'] === 'string' && value['label'].trim() !== ''
        ? value['label'].trim().slice(0, 80)
        : id;
    const maxTokensRaw = value['maxTokens'];
    const maxTokens =
      typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw)
        ? Math.floor(maxTokensRaw)
        : 2048;
    if (!/^aetheris-[a-z0-9][a-z0-9._-]{0,62}$/.test(id)) {
      throw new Error('Aetheris model ids must start with aetheris-.');
    }
    if (ids.has(id)) throw new Error(`Duplicate Aetheris model id: ${id}`);
    if (upstreamModel === '' || upstreamModel.length > 200) {
      throw new Error(`Aetheris model ${id} needs an upstreamModel value.`);
    }
    if (maxTokens < 1 || maxTokens > 32768) {
      throw new Error(`Aetheris model ${id} maxTokens must be between 1 and 32768.`);
    }
    ids.add(id);
    models.push({
      id,
      upstreamModel,
      label,
      maxTokens,
      supportsVision: value['supportsVision'] === true
    });
  }

  const baseUrl = (process.env.AETHERIS_INFERENCE_BASE_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  const apiKey = (process.env.AETHERIS_INFERENCE_API_KEY ?? '').trim();
  const timeoutRaw = Number(process.env.AETHERIS_INFERENCE_TIMEOUT_MS ?? 120000);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 1000 && timeoutRaw <= 300000
      ? Math.floor(timeoutRaw)
      : 120000;

  if (baseUrl !== '') {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error('AETHERIS_INFERENCE_BASE_URL must be an absolute URL.');
    }
    if (url.protocol !== 'https:' && url.hostname !== 'localhost') {
      throw new Error('Aetheris inference must use HTTPS outside localhost.');
    }
    if (process.env.VERCEL && isLoopbackHostname(url.hostname)) {
      // A Vercel deployment runs on Vercel's servers: a localhost
      // AETHERIS_INFERENCE_BASE_URL would make every chat request dial
      // the visitor's own machine (or fail), never ours. Fail loudly
      // at config time instead of 500ing at stream time.
      throw new Error(
        'AETHERIS_INFERENCE_BASE_URL must not be a localhost address in a Vercel deployment. Configure a remote OpenAI-compatible inference host.'
      );
    }
  }

  return { baseUrl, apiKey, timeoutMs, models };
}

export function findAetherisModel(
  modelId: string,
  config: AetherisInferenceConfig = getAetherisInferenceConfig()
): AetherisModel | null {
  return config.models.find((model) => model.id === modelId) ?? null;
}

export function createAetherisLanguageModel(
  model: AetherisModel,
  config: AetherisInferenceConfig = getAetherisInferenceConfig()
): LanguageModelV1 {
  if (!config.baseUrl || !config.apiKey) {
    throw new Error('Aetheris inference is not configured.');
  }
  const provider = createOpenAI({
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    fetch: async (input, init) => {
      const timeout = AbortSignal.timeout(config.timeoutMs);
      const signal =
        init?.signal && AbortSignal.any
          ? AbortSignal.any([init.signal, timeout])
          : timeout;
      return fetch(input, { ...init, signal });
    }
  });
  return provider(model.upstreamModel);
}

export async function listAvailableAetherisModels(
  config: AetherisInferenceConfig = getAetherisInferenceConfig()
): Promise<AetherisModel[]> {
  if (!config.baseUrl || !config.apiKey || config.models.length === 0) return [];
  const response = await fetch(`${config.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${config.apiKey}` },
    signal: AbortSignal.timeout(Math.min(config.timeoutMs, 8000)),
    cache: 'no-store'
  });
  if (!response.ok) {
    throw new Error(`Aetheris inference model check failed (${response.status}).`);
  }
  const body: unknown = await response.json();
  const data = isRecord(body) ? body['data'] : null;
  if (!Array.isArray(data)) {
    throw new Error('Aetheris inference returned an invalid models response.');
  }
  const loadedIds = new Set(
    data.flatMap((item) =>
      isRecord(item) && typeof item['id'] === 'string' ? [item['id']] : []
    )
  );
  // Ollama's OpenAI-compatible listing reports tagged ids (`aetheris:latest`)
  // while /chat/completions accepts the untagged name. Normalize only the
  // default tag so exact-match providers (OpenRouter, Groq) keep matching
  // exactly and distinct tags (`aetheris:v2`) stay distinct.
  const normalize = (id: string) =>
    id.endsWith(':latest') ? id.slice(0, -':latest'.length) : id;
  const normalizedLoaded = new Set([...loadedIds].map(normalize));
  return config.models.filter((model) =>
    normalizedLoaded.has(normalize(model.upstreamModel))
  );
}

export type ResolvedInferenceConfig = AetherisInferenceConfig & {
  /** proxy: configured OpenAI-compatible provider · none: unconfigured */
  mode: 'proxy' | 'none';
};

/**
 * Inference configuration for the developer API: one OpenAI-compatible
 * provider (OpenRouter, Groq, a local server, or an Aetheris inference host)
 * configured through AETHERIS_INFERENCE_BASE_URL / AETHERIS_INFERENCE_API_KEY /
 * AETHERIS_MODELS_JSON. Chat, support, and the developer API all resolve
 * through this same configuration — there is no commercial-provider fallback
 * anywhere. Throws only for genuinely invalid config (malformed
 * AETHERIS_MODELS_JSON / non-HTTPS host) — that stays loud.
 */
export function resolveInferenceConfig(): ResolvedInferenceConfig {
  const env = getAetherisInferenceConfig();
  if (env.baseUrl !== '' && env.apiKey !== '') {
    return { ...env, mode: 'proxy' };
  }
  return { ...env, mode: 'none' };
}
