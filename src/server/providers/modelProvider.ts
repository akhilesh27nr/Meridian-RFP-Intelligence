import {
  getServerConfig,
  isDisallowedCloudOllamaModel,
  isDisallowedCloudOllamaUrl,
} from '../config.ts';
import { metrics } from '../observability.ts';
import {
  ProviderError,
  type AiProviderHealth,
  type EmbeddingBatchResult,
  type ModelProvider,
  type StructuredModelRequest,
} from './types.ts';

function validateAndNormalizeVector(
  values: number[],
  expectedDims: number,
  providerName: string,
): number[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new ProviderError({
      code: 'PROVIDER_INVALID_RESPONSE',
      provider: providerName,
      publicMessage: 'Embedding provider returned an empty vector.',
      httpStatus: 502,
    });
  }
  if (values.length !== expectedDims) {
    throw new ProviderError({
      code: 'PROVIDER_INVALID_RESPONSE',
      provider: providerName,
      publicMessage: `Embedding dimension mismatch: expected ${expectedDims}, received ${values.length}. Pull nomic-embed-text (768-dim) or align MERIDIAN_EMBEDDING_DIMENSIONS.`,
      httpStatus: 500,
    });
  }
  const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  if (!norm || !Number.isFinite(norm)) return values;
  return values.map((v) => Number((v / norm).toFixed(6)));
}

function createTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('PROVIDER_TIMEOUT')), timeoutMs);

  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

/**
 * Extracts a valid JSON object from a local LLM response, handling optional markdown fences
 * while strictly failing closed if no valid JSON object is returned.
 */
function parseModelJsonStrict<T>(raw: string, providerName: string): T {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ProviderError({
      code: 'PROVIDER_INVALID_RESPONSE',
      provider: providerName,
      publicMessage: 'Local AI model returned an empty response.',
      httpStatus: 502,
    });
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1].trim()) as T;
      } catch {
        // fall through
      }
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        // fall through
      }
    }
    throw new ProviderError({
      code: 'PROVIDER_INVALID_RESPONSE',
      provider: providerName,
      publicMessage: 'Local AI model returned malformed JSON.',
      httpStatus: 502,
    });
  }
}

/**
 * Simple bounded concurrency semaphore so 10-20 concurrent Meridian users do not
 * overload a single self-hosted Ollama CPU/GPU machine.
 */
class ConcurrencyLimiter {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  public readonly maxConcurrency: number;

  constructor(maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
  }

  getStats(): { active: number; queued: number; maxConcurrency: number } {
    return {
      active: this.active,
      queued: this.waiters.length,
      maxConcurrency: this.maxConcurrency,
    };
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new Error('PROVIDER_TIMEOUT');
    }
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(onReady);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error('PROVIDER_TIMEOUT'));
        };
        const onReady = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(onReady);
      });
    }

    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

/**
 * Self-hosted Local Ollama ModelProvider (DEFAULT — ₹0 / $0 API cost).
 * - Connects strictly to local/private `OLLAMA_BASE_URL` (rejects cloud Ollama endpoints and `:cloud` tags).
 * - Uses `/api/chat` with `format: "json"` and bounded concurrency limiting (`MERIDIAN_AI_MAX_CONCURRENCY`).
 * - Uses `/api/embed` with `nomic-embed-text` (768-dim vectors aligned with pgvector(768)).
 * - Exposes live health check via `/api/tags`; never fabricates responses when Ollama is offline.
 */
export class OllamaModelProvider implements ModelProvider {
  public readonly name = 'ollama';
  public readonly isDevelopmentAdapter = false;
  public readonly embeddingModelName: string;
  public readonly embeddingModelVersion = 'local';
  public readonly embeddingDimensions: number;

  private readonly baseUrl: string;
  private readonly defaultChatModel: string;
  private readonly defaultTimeoutMs: number;
  private readonly limiter: ConcurrencyLimiter;

  constructor(config: {
    baseUrl: string;
    chatModel: string;
    embedModel: string;
    embeddingDimensions?: number;
    maxConcurrency?: number;
    timeoutMs?: number;
  }) {
    if (!config.baseUrl || isDisallowedCloudOllamaUrl(config.baseUrl)) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'ollama',
        publicMessage: 'OLLAMA_BASE_URL must point to a local or private self-hosted Ollama server.',
        httpStatus: 500,
      });
    }
    if (!config.chatModel || isDisallowedCloudOllamaModel(config.chatModel)) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'ollama',
        publicMessage: `OLLAMA_CHAT_MODEL "${config.chatModel}" is invalid or uses a cloud tag. Use a local model such as qwen2.5:7b-instruct.`,
        httpStatus: 500,
      });
    }
    if (!config.embedModel || isDisallowedCloudOllamaModel(config.embedModel)) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'ollama',
        publicMessage: `OLLAMA_EMBED_MODEL "${config.embedModel}" is invalid or uses a cloud tag. Use a local model such as nomic-embed-text.`,
        httpStatus: 500,
      });
    }

    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.defaultChatModel = config.chatModel;
    this.embeddingModelName = config.embedModel;
    this.embeddingDimensions = config.embeddingDimensions ?? 768;
    this.defaultTimeoutMs = config.timeoutMs ?? 90_000;
    this.limiter = new ConcurrencyLimiter(config.maxConcurrency ?? 2);
  }

  private resolveChatModel(preferred?: string): string {
    const candidate = preferred?.trim();
    if (!candidate) return this.defaultChatModel;
    if (isDisallowedCloudOllamaModel(candidate)) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: this.name,
        publicMessage: `Cloud Ollama model "${candidate}" is not allowed in self-hosted mode.`,
        httpStatus: 400,
      });
    }
    // Reject legacy cloud model IDs if left in older tenant policies; transparently fall back to configured local model
    if (candidate.startsWith('gemini-') || candidate.startsWith('gpt-')) {
      return this.defaultChatModel;
    }
    return candidate;
  }

  async generateJson<T>(request: StructuredModelRequest): Promise<{ data: T; modelUsed: string }> {
    metrics.inc('aiCallsTotal');
    const model = this.resolveChatModel(request.preferredModel);
    const { signal, cleanup } = createTimeoutSignal(
      request.timeoutMs ?? this.defaultTimeoutMs,
      request.signal,
    );

    try {
      return await this.limiter.run(async () => {
        const res = await fetch(`${this.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            stream: false,
            format: 'json',
            options: {
              temperature: 0.1,
            },
            messages: [
              {
                role: 'system',
                content: `${request.systemInstruction} Respond with strictly valid JSON matching the requested schema.`,
              },
              { role: 'user', content: request.userPrompt },
            ],
          }),
          signal,
        });

        if (res.status === 404) {
          metrics.inc('aiFailuresTotal');
          throw new ProviderError({
            code: 'PROVIDER_NOT_CONFIGURED',
            provider: this.name,
            publicMessage: `Local Ollama model "${model}" is not pulled yet. Run: ollama pull ${model}`,
            retryable: false,
            httpStatus: 503,
          });
        }

        if (!res.ok) {
          metrics.inc('aiFailuresTotal');
          throw new ProviderError({
            code: 'PROVIDER_UPSTREAM_ERROR',
            provider: this.name,
            publicMessage: `Local Ollama server returned HTTP ${res.status}. Verify Ollama is healthy.`,
            retryable: res.status >= 500,
            httpStatus: 503,
          });
        }

        const payload = (await res.json()) as {
          message?: { content?: string };
          response?: string;
        };
        const raw = (payload.message?.content ?? payload.response ?? '').trim();
        const data = parseModelJsonStrict<T>(raw, this.name);
        return { data, modelUsed: `ollama:${model}` };
      }, signal);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      metrics.inc('aiFailuresTotal');
      if (signal.aborted || (err instanceof Error && err.message === 'PROVIDER_TIMEOUT')) {
        throw new ProviderError({
          code: 'PROVIDER_TIMEOUT',
          provider: this.name,
          publicMessage: `Local Ollama model "${model}" timed out. Consider a smaller quantized model or increasing MERIDIAN_PROVIDER_TIMEOUT_MS.`,
          retryable: true,
          httpStatus: 504,
          cause: err,
        });
      }
      throw new ProviderError({
        code: 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: `Local Ollama service at ${this.baseUrl} is unreachable. Start Ollama locally (ollama serve) and verify OLLAMA_BASE_URL.`,
        retryable: true,
        httpStatus: 503,
        cause: err,
      });
    } finally {
      cleanup();
    }
  }

  async embedTextsWithMetadata(
    texts: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<EmbeddingBatchResult> {
    if (texts.length === 0) {
      return {
        vectors: [],
        modelName: this.embeddingModelName,
        modelVersion: this.embeddingModelVersion,
        dimensions: this.embeddingDimensions,
      };
    }

    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += 16) {
      const batch = texts.slice(i, i + 16).map((t) => t.slice(0, 3800));
      const { signal, cleanup } = createTimeoutSignal(
        options?.timeoutMs ?? this.defaultTimeoutMs,
        options?.signal,
      );
      try {
        const batchVectors = await this.limiter.run(async () => {
          const res = await fetch(`${this.baseUrl}/api/embed`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: this.embeddingModelName,
              input: batch,
            }),
            signal,
          });

          if (res.status === 404) {
            metrics.inc('aiFailuresTotal');
            throw new ProviderError({
              code: 'PROVIDER_NOT_CONFIGURED',
              provider: this.name,
              publicMessage: `Local Ollama embedding model "${this.embeddingModelName}" is not pulled yet. Run: ollama pull ${this.embeddingModelName}`,
              retryable: false,
              httpStatus: 503,
            });
          }

          if (!res.ok) {
            metrics.inc('aiFailuresTotal');
            throw new ProviderError({
              code: 'PROVIDER_UPSTREAM_ERROR',
              provider: this.name,
              publicMessage: `Local Ollama embeddings endpoint returned HTTP ${res.status}.`,
              retryable: res.status >= 500,
              httpStatus: 503,
            });
          }

          const payload = (await res.json()) as {
            embeddings?: number[][];
            embedding?: number[];
          };
          const rawVectors = Array.isArray(payload.embeddings)
            ? payload.embeddings
            : Array.isArray(payload.embedding)
              ? [payload.embedding]
              : [];

          if (rawVectors.length !== batch.length) {
            throw new ProviderError({
              code: 'PROVIDER_INVALID_RESPONSE',
              provider: this.name,
              publicMessage: `Ollama returned ${rawVectors.length} embedding(s) for batch of ${batch.length}.`,
              httpStatus: 502,
            });
          }

          return rawVectors.map((vec) =>
            validateAndNormalizeVector(vec, this.embeddingDimensions, this.name),
          );
        }, signal);

        vectors.push(...batchVectors);
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        metrics.inc('aiFailuresTotal');
        if (signal.aborted || (err instanceof Error && err.message === 'PROVIDER_TIMEOUT')) {
          throw new ProviderError({
            code: 'PROVIDER_TIMEOUT',
            provider: this.name,
            publicMessage: 'Local Ollama embedding request timed out.',
            retryable: true,
            httpStatus: 504,
            cause: err,
          });
        }
        throw new ProviderError({
          code: 'PROVIDER_UPSTREAM_ERROR',
          provider: this.name,
          publicMessage: `Local Ollama service at ${this.baseUrl} is unreachable for embeddings.`,
          retryable: true,
          httpStatus: 503,
          cause: err,
        });
      } finally {
        cleanup();
      }
    }

    return {
      vectors,
      modelName: this.embeddingModelName,
      modelVersion: this.embeddingModelVersion,
      dimensions: this.embeddingDimensions,
    };
  }

  async embedTexts(
    texts: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<number[][]> {
    const result = await this.embedTextsWithMetadata(texts, options);
    return result.vectors;
  }

  async checkHealth(): Promise<AiProviderHealth> {
    const checkedAt = new Date().toISOString();
    const stats = this.limiter.getStats();
    const { signal, cleanup } = createTimeoutSignal(3000);
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal });
      if (!res.ok) {
        return {
          status: 'unavailable',
          provider: this.name,
          chatModel: this.defaultChatModel,
          embedModel: this.embeddingModelName,
          availableModels: [],
          activeRequests: stats.active,
          maxConcurrency: stats.maxConcurrency,
          queuedRequests: stats.queued,
          message: `Ollama responded with HTTP ${res.status}.`,
          checkedAt,
        };
      }
      const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
      const availableModels = (data.models ?? [])
        .map((m) => String(m.name || m.model || '').trim())
        .filter(Boolean);

      const hasModel = (target: string) =>
        availableModels.some(
          (m) => m === target || m === `${target}:latest` || m.startsWith(`${target}:`),
        );

      const missing: string[] = [];
      if (!hasModel(this.defaultChatModel)) missing.push(this.defaultChatModel);
      if (!hasModel(this.embeddingModelName)) missing.push(this.embeddingModelName);

      if (missing.length > 0) {
        return {
          status: 'model_missing',
          provider: this.name,
          chatModel: this.defaultChatModel,
          embedModel: this.embeddingModelName,
          availableModels,
          activeRequests: stats.active,
          maxConcurrency: stats.maxConcurrency,
          queuedRequests: stats.queued,
          message: `Ollama is online, but required model(s) are not pulled yet: ${missing.join(', ')}. Run: ${missing.map((m) => `ollama pull ${m}`).join(' && ')}`,
          checkedAt,
        };
      }

      return {
        status: 'available',
        provider: this.name,
        chatModel: this.defaultChatModel,
        embedModel: this.embeddingModelName,
        availableModels,
        activeRequests: stats.active,
        maxConcurrency: stats.maxConcurrency,
        queuedRequests: stats.queued,
        message: `Local Ollama is ready (${this.defaultChatModel} + ${this.embeddingModelName}).`,
        checkedAt,
      };
    } catch {
      return {
        status: 'unavailable',
        provider: this.name,
        chatModel: this.defaultChatModel,
        embedModel: this.embeddingModelName,
        availableModels: [],
        activeRequests: stats.active,
        maxConcurrency: stats.maxConcurrency,
        queuedRequests: stats.queued,
        message: `Ollama is offline at ${this.baseUrl}. Start Ollama locally to enable AI extraction, drafting, claim verification, and semantic search.`,
        checkedAt,
      };
    } finally {
      cleanup();
    }
  }
}

/**
 * Optional Azure OpenAI / Azure AI Foundry adapter (isolated, disabled by default).
 * Never required for default self-hosted operation.
 */
export class AzureOpenAiModelProvider implements ModelProvider {
  public readonly name = 'azure_openai';
  public readonly isDevelopmentAdapter = false;
  public readonly embeddingModelName: string;
  public readonly embeddingModelVersion: string;
  public readonly embeddingDimensions: number;

  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly defaultDeployment: string;
  private readonly apiVersion: string;
  private readonly defaultTimeoutMs: number;

  constructor(config: {
    endpoint: string;
    apiKey: string;
    defaultDeployment: string;
    embeddingDeployment: string;
    apiVersion?: string;
    embeddingDimensions?: number;
    timeoutMs?: number;
  }) {
    if (!config.endpoint || !config.apiKey || !config.defaultDeployment || !config.embeddingDeployment) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'azure_openai',
        publicMessage: 'Azure OpenAI provider is missing required endpoint, key, or deployment settings.',
        httpStatus: 500,
      });
    }
    this.endpoint = config.endpoint.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.defaultDeployment = config.defaultDeployment;
    this.embeddingModelName = config.embeddingDeployment;
    this.apiVersion = config.apiVersion || '2024-10-21';
    this.embeddingModelVersion = this.apiVersion;
    this.embeddingDimensions = config.embeddingDimensions ?? 768;
    this.defaultTimeoutMs = config.timeoutMs ?? 45_000;
  }

  async generateJson<T>(request: StructuredModelRequest): Promise<{ data: T; modelUsed: string }> {
    metrics.inc('aiCallsTotal');
    const deployment = request.preferredModel || this.defaultDeployment;
    const url = `${this.endpoint}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(this.apiVersion)}`;
    const { signal, cleanup } = createTimeoutSignal(
      request.timeoutMs ?? this.defaultTimeoutMs,
      request.signal,
    );

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'api-key': this.apiKey,
        },
        body: JSON.stringify({
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: `${request.systemInstruction} Return strictly valid JSON.` },
            { role: 'user', content: request.userPrompt },
          ],
        }),
        signal,
      });

      if (res.status === 429) {
        metrics.inc('aiQuotaErrorsTotal');
        throw new ProviderError({
          code: 'PROVIDER_QUOTA_EXCEEDED',
          provider: this.name,
          publicMessage: 'AI provider rate limit or quota exceeded. Please retry shortly.',
          retryable: true,
          httpStatus: 429,
        });
      }

      if (!res.ok) {
        metrics.inc('aiFailuresTotal');
        throw new ProviderError({
          code: 'PROVIDER_UPSTREAM_ERROR',
          provider: this.name,
          publicMessage: `Enterprise AI provider returned status ${res.status}.`,
          retryable: res.status >= 500,
          httpStatus: 502,
        });
      }

      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = payload.choices?.[0]?.message?.content?.trim() ?? '';
      return { data: parseModelJsonStrict<T>(raw, this.name), modelUsed: `azure:${deployment}` };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      metrics.inc('aiFailuresTotal');
      if (signal.aborted) {
        throw new ProviderError({
          code: 'PROVIDER_TIMEOUT',
          provider: this.name,
          publicMessage: 'Enterprise AI provider request timed out.',
          retryable: true,
          httpStatus: 504,
          cause: err,
        });
      }
      throw new ProviderError({
        code: 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: 'Enterprise AI provider request failed.',
        retryable: true,
        httpStatus: 502,
        cause: err,
      });
    } finally {
      cleanup();
    }
  }

  async embedTextsWithMetadata(
    texts: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<EmbeddingBatchResult> {
    if (texts.length === 0) {
      return {
        vectors: [],
        modelName: this.embeddingModelName,
        modelVersion: this.embeddingModelVersion,
        dimensions: this.embeddingDimensions,
      };
    }

    const url = `${this.endpoint}/openai/deployments/${encodeURIComponent(this.embeddingModelName)}/embeddings?api-version=${encodeURIComponent(this.apiVersion)}`;
    const vectors: number[][] = [];

    for (let i = 0; i < texts.length; i += 16) {
      const batch = texts.slice(i, i + 16).map((t) => t.slice(0, 3800));
      const { signal, cleanup } = createTimeoutSignal(
        options?.timeoutMs ?? this.defaultTimeoutMs,
        options?.signal,
      );
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'api-key': this.apiKey,
          },
          body: JSON.stringify({ input: batch, dimensions: this.embeddingDimensions }),
          signal,
        });
        if (res.status === 429) {
          metrics.inc('aiQuotaErrorsTotal');
          throw new ProviderError({
            code: 'PROVIDER_QUOTA_EXCEEDED',
            provider: this.name,
            publicMessage: 'AI embedding quota or rate limit exceeded.',
            retryable: true,
            httpStatus: 429,
          });
        }
        if (!res.ok) {
          metrics.inc('aiFailuresTotal');
          throw new ProviderError({
            code: 'PROVIDER_UPSTREAM_ERROR',
            provider: this.name,
            publicMessage: `Enterprise embedding provider returned status ${res.status}.`,
            retryable: res.status >= 500,
            httpStatus: 502,
          });
        }
        const payload = (await res.json()) as { data?: Array<{ embedding: number[] }> };
        for (const item of payload.data ?? []) {
          vectors.push(validateAndNormalizeVector(item.embedding, this.embeddingDimensions, this.name));
        }
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (signal.aborted) {
          throw new ProviderError({
            code: 'PROVIDER_TIMEOUT',
            provider: this.name,
            publicMessage: 'Embedding provider request timed out.',
            retryable: true,
            httpStatus: 504,
            cause: err,
          });
        }
        throw new ProviderError({
          code: 'PROVIDER_UPSTREAM_ERROR',
          provider: this.name,
          publicMessage: 'Embedding provider request failed.',
          retryable: true,
          httpStatus: 502,
          cause: err,
        });
      } finally {
        cleanup();
      }
    }

    return {
      vectors,
      modelName: this.embeddingModelName,
      modelVersion: this.embeddingModelVersion,
      dimensions: this.embeddingDimensions,
    };
  }

  async embedTexts(
    texts: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<number[][]> {
    const result = await this.embedTextsWithMetadata(texts, options);
    return result.vectors;
  }

  async checkHealth(): Promise<AiProviderHealth> {
    return {
      status: 'available',
      provider: this.name,
      chatModel: this.defaultDeployment,
      embedModel: this.embeddingModelName,
      availableModels: [this.defaultDeployment, this.embeddingModelName],
      activeRequests: 0,
      maxConcurrency: 4,
      queuedRequests: 0,
      message: `Configured for optional Azure OpenAI (${this.defaultDeployment}).`,
      checkedAt: new Date().toISOString(),
    };
  }
}

let activeProvider: ModelProvider | null = null;
let activeProviderKey = '';

/**
 * Resolves configured ModelProvider.
 * Defaults strictly to self-hosted local Ollama (`MERIDIAN_AI_PROVIDER=ollama`).
 */
export function getModelProvider(): ModelProvider {
  if (activeProvider && activeProviderKey === '__TEST__') {
    return activeProvider;
  }

  const cfg = getServerConfig();
  const key = `${cfg.aiProvider}|${cfg.ollama.baseUrl}|${cfg.ollama.chatModel}|${cfg.ollama.embedModel}|${cfg.embeddingDimensions}|${cfg.ollama.maxConcurrency}|${cfg.azureOpenAi.endpoint ?? ''}`;
  if (activeProvider && activeProviderKey === key) {
    return activeProvider;
  }

  if (cfg.aiProvider === 'azure_openai') {
    if (!cfg.azureOpenAi.endpoint || !cfg.azureOpenAi.apiKey) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'azure_openai',
        publicMessage: 'Azure OpenAI is selected but AZURE_OPENAI_ENDPOINT or AZURE_OPENAI_API_KEY is missing.',
        httpStatus: 500,
      });
    }
    activeProvider = new AzureOpenAiModelProvider({
      endpoint: cfg.azureOpenAi.endpoint,
      apiKey: cfg.azureOpenAi.apiKey,
      defaultDeployment: cfg.azureOpenAi.deployment,
      embeddingDeployment: cfg.azureOpenAi.embeddingDeployment,
      apiVersion: cfg.azureOpenAi.apiVersion,
      embeddingDimensions: cfg.embeddingDimensions,
      timeoutMs: cfg.http.providerTimeoutMs,
    });
    activeProviderKey = key;
    return activeProvider;
  }

  activeProvider = new OllamaModelProvider({
    baseUrl: cfg.ollama.baseUrl,
    chatModel: cfg.ollama.chatModel,
    embedModel: cfg.ollama.embedModel,
    embeddingDimensions: cfg.embeddingDimensions,
    maxConcurrency: cfg.ollama.maxConcurrency,
    timeoutMs: cfg.http.providerTimeoutMs,
  });
  activeProviderKey = key;
  return activeProvider;
}

export function setModelProviderForTesting(provider: ModelProvider | null): void {
  activeProvider = provider;
  activeProviderKey = provider ? '__TEST__' : '';
}
