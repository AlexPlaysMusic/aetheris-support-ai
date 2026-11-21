import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findAetherisModel,
  getAetherisInferenceConfig,
  listAvailableAetherisModels,
  resolveInferenceConfig
} from '../aetheris-inference';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Aetheris inference configuration', () => {
  it('does not advertise models until inference is configured', () => {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', '');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', '');
    vi.stubEnv('AETHERIS_MODELS_JSON', '[]');

    expect(getAetherisInferenceConfig()).toMatchObject({
      baseUrl: '',
      apiKey: '',
      models: []
    });
  });

  it('maps public Aetheris model IDs to configured inference model IDs', () => {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'http://localhost:8000/v1');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', 'local-test-key');
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([
        {
          id: 'aetheris-basic',
          upstreamModel: 'local/model-id',
          label: 'Basic',
          maxTokens: 1024
        }
      ])
    );
    const config = getAetherisInferenceConfig();

    expect(findAetherisModel('aetheris-basic', config)).toMatchObject({
      id: 'aetheris-basic',
      upstreamModel: 'local/model-id',
      maxTokens: 1024
    });
    expect(findAetherisModel('aetheris-pro', config)).toBeNull();
  });

  it('rejects invalid aliases and malformed model configuration', () => {
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([{ id: 'provider-model', upstreamModel: 'model' }])
    );
    expect(() => getAetherisInferenceConfig()).toThrow(
      'Aetheris model ids must start with aetheris-.'
    );
  });

  it('requires HTTPS for non-local inference servers', () => {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'http://inference.example.com/v1');
    expect(() => getAetherisInferenceConfig()).toThrow(
      'Aetheris inference must use HTTPS outside localhost.'
    );
  });

  it('refuses localhost inference on Vercel — the deployed site cannot reach it', () => {
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'http://localhost:11434/v1');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', 'local-ollama');
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([
        { id: 'aetheris-basic', upstreamModel: 'aetheris', label: 'Basic', maxTokens: 1024 }
      ])
    );

    expect(() => getAetherisInferenceConfig()).toThrow(
      'must not be a localhost address in a Vercel deployment'
    );
    expect(() => resolveInferenceConfig()).toThrow(
      'must not be a localhost address in a Vercel deployment'
    );
  });

  it('refuses loopback IPs over HTTPS on Vercel too', () => {
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'https://127.0.0.1:11434/v1');
    expect(() => getAetherisInferenceConfig()).toThrow(
      'must not be a localhost address in a Vercel deployment'
    );
  });

  it('allows localhost inference outside Vercel (local development)', () => {
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'http://localhost:11434/v1');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', 'local-ollama');
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([
        { id: 'aetheris-basic', upstreamModel: 'aetheris', label: 'Basic', maxTokens: 1024 }
      ])
    );

    expect(getAetherisInferenceConfig().baseUrl).toBe('http://localhost:11434/v1');
  });
});

describe('resolveInferenceConfig', () => {
  it('never reads the Google key — inference comes only from AETHERIS_INFERENCE_*', () => {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', '');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', '');
    vi.stubEnv('AETHERIS_MODELS_JSON', '[]');
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'server-only-google-key');

    expect(resolveInferenceConfig().mode).toBe('none');
  });

  it('serves through the configured provider', () => {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'https://openrouter.ai/api/v1');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', 'provider-key');
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([
        { id: 'aetheris-basic', upstreamModel: 'vendor/model', label: 'Basic', maxTokens: 1024 }
      ])
    );
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'google-key');

    const config = resolveInferenceConfig();
    expect(config.mode).toBe('proxy');
    expect(config.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(config.apiKey).toBe('provider-key');
    expect(config.models).toHaveLength(1);
  });

  it('reports none when no provider is configured', () => {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', '');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', '');
    vi.stubEnv('AETHERIS_MODELS_JSON', '[]');

    expect(resolveInferenceConfig().mode).toBe('none');
  });

  it('still fails loudly on malformed model configuration', () => {
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([{ id: 'provider-model', upstreamModel: 'model' }])
    );
    expect(() => resolveInferenceConfig()).toThrow(
      'Aetheris model ids must start with aetheris-.'
    );
  });
});

describe('listAvailableAetherisModels', () => {
  function stubProvider(listingIds: string[], upstreamModel: string): void {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'http://localhost:11434/v1');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', 'local-ollama');
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([
        {
          id: 'aetheris-basic',
          upstreamModel,
          label: 'Basic',
          maxTokens: 1024
        }
      ])
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          object: 'list',
          data: listingIds.map((id) => ({ id, object: 'model' }))
        })
      )
    );
  }

  it('matches Ollama-style tagged listings (aetheris:latest)', async () => {
    stubProvider(['aetheris:latest', 'qwen3:4b'], 'aetheris');

    const available = await listAvailableAetherisModels();

    expect(available.map((model) => model.id)).toEqual(['aetheris-basic']);
  });

  it('still filters out models the engine does not have', async () => {
    stubProvider(['qwen3:4b', 'aetheris:v2'], 'aetheris');

    await expect(listAvailableAetherisModels()).resolves.toEqual([]);
  });

  it('matches exact ids for providers without tags', async () => {
    stubProvider(['vendor/model-2024'], 'vendor/model-2024');

    await expect(listAvailableAetherisModels()).resolves.toHaveLength(1);
  });

  it('answers empty when the engine returns an error status', async () => {
    vi.stubEnv('AETHERIS_INFERENCE_BASE_URL', 'http://localhost:11434/v1');
    vi.stubEnv('AETHERIS_INFERENCE_API_KEY', 'local-ollama');
    vi.stubEnv(
      'AETHERIS_MODELS_JSON',
      JSON.stringify([
        { id: 'aetheris-basic', upstreamModel: 'aetheris', label: 'Basic', maxTokens: 1024 }
      ])
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 }))
    );

    await expect(listAvailableAetherisModels()).rejects.toThrow(
      'model check failed (500)'
    );
  });
});
