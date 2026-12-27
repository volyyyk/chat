'use strict';

/**
 * Server-side LLM client for structured medical drafts.
 *
 * Providers are tried in order: OpenAI-compatible endpoint (LLM_API_KEY /
 * OPENAI_API_KEY, LLM_BASE_URL, LLM_MODEL), Anthropic (ANTHROPIC_API_KEY),
 * then local Ollama (OLLAMA_URL, OLLAMA_MODEL) as a free offline fallback.
 * Keys stay on the server. Every request has a timeout, capped retries for
 * 429/5xx and token limits; the caller records provider/latency/tokens.
 */

const { AppError } = require('../middleware/errorHandler');
const config = require('../config/ai');

class ProviderHttpError extends Error {
  constructor(provider, status, code) {
    super(`${provider} HTTP ${status}`);
    this.provider = provider;
    this.status = status;
    this.code = code || (status === 429 ? 'RATE_LIMITED' : 'PROVIDER_HTTP_ERROR');
  }
}

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(response, fallbackMs) {
  const raw = response && response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('retry-after')
    : null;
  if (!raw) return fallbackMs;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return fallbackMs;
  return Math.min(5000, Math.max(fallbackMs, seconds * 1000));
}

function configuredProviders(cfg) {
  const chain = [];
  if (cfg.openai.apiKey) {
    chain.push({
      name: 'openai_compatible',
      apiKey: cfg.openai.apiKey,
      baseUrl: cfg.openai.baseUrl,
      model: cfg.openai.model,
    });
  }
  if (cfg.anthropic.apiKey) {
    chain.push({
      name: 'anthropic',
      apiKey: cfg.anthropic.apiKey,
      baseUrl: cfg.anthropic.baseUrl,
      model: cfg.anthropic.model,
    });
  }
  if (cfg.ollama.baseUrl) {
    chain.push({
      name: 'ollama',
      baseUrl: cfg.ollama.baseUrl,
      model: cfg.ollama.model,
    });
  }
  return chain;
}

function buildOpenAiRequest(provider, { messages, maxTokens, temperature, json }) {
  const body = {
    model: provider.model,
    messages,
    max_tokens: maxTokens,
    temperature,
  };
  if (json) body.response_format = { type: 'json_object' };
  return {
    url: `${provider.baseUrl}/chat/completions`,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body,
  };
}

function parseOpenAiResponse(data, provider) {
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : null;
  if (typeof content !== 'string') {
    throw new AppError(`Провайдер ${provider.name} вернул ответ без текста`, 502, 'AI_BAD_RESPONSE');
  }
  const usage = (data && data.usage) || {};
  return {
    text: content.trim(),
    promptTokens: Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : null,
    completionTokens: Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : null,
  };
}

function buildAnthropicRequest(provider, { messages, maxTokens, temperature }) {
  const systemParts = [];
  const chat = [];
  for (const m of messages) {
    if (m.role === 'system') {
      systemParts.push(m.content);
    } else {
      chat.push({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
      });
    }
  }
  const body = {
    model: provider.model,
    max_tokens: maxTokens,
    temperature,
    messages: chat,
  };
  if (systemParts.length > 0) body.system = systemParts.join('\n\n');
  return {
    url: `${provider.baseUrl}/messages`,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body,
  };
}

function parseAnthropicResponse(data, provider) {
  const blocks = data && Array.isArray(data.content) ? data.content : [];
  const text = blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (!text) {
    throw new AppError(`Провайдер ${provider.name} вернул ответ без текста`, 502, 'AI_BAD_RESPONSE');
  }
  const usage = (data && data.usage) || {};
  return {
    text,
    promptTokens: Number.isFinite(usage.input_tokens) ? usage.input_tokens : null,
    completionTokens: Number.isFinite(usage.output_tokens) ? usage.output_tokens : null,
  };
}

function buildOllamaRequest(provider, { messages, maxTokens, temperature, json }) {
  const body = {
    model: provider.model,
    messages,
    stream: false,
    options: {
      temperature,
      num_predict: maxTokens,
    },
  };
  if (json) body.format = 'json';
  return {
    url: `${provider.baseUrl}/api/chat`,
    headers: { 'Content-Type': 'application/json' },
    body,
  };
}

function parseOllamaResponse(data, provider) {
  const text = data && data.message && typeof data.message.content === 'string'
    ? data.message.content.trim()
    : '';
  if (!text) {
    throw new AppError(`Провайдер ${provider.name} вернул ответ без текста`, 502, 'AI_BAD_RESPONSE');
  }
  return {
    text,
    promptTokens: Number.isFinite(data.prompt_eval_count) ? data.prompt_eval_count : null,
    completionTokens: Number.isFinite(data.eval_count) ? data.eval_count : null,
  };
}

const BUILDERS = {
  openai_compatible: { build: buildOpenAiRequest, parse: parseOpenAiResponse },
  anthropic: { build: buildAnthropicRequest, parse: parseAnthropicResponse },
  ollama: { build: buildOllamaRequest, parse: parseOllamaResponse },
};

async function callProvider(provider, request, options) {
  const cfg = options.config || config.llmConfig();
  const fetchImpl = options.fetchImpl || global.fetch;
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : cfg.maxRetries;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : cfg.retryDelayMs;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : cfg.timeoutMs;
  const adapter = BUILDERS[provider.name];
  const { url, headers, body } = adapter.build(provider, request);
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (response.status === 429 || response.status >= 500) {
        const delay = retryAfterMs(response, retryDelayMs);
        const error = new ProviderHttpError(provider.name, response.status);
        if (attempt < maxRetries) {
          lastError = error;
          await sleep(delay);
          continue;
        }
        throw error;
      }
      if (!response.ok) {
        throw new ProviderHttpError(provider.name, response.status, 'PROVIDER_REJECTED');
      }

      const data = await response.json();
      return adapter.parse(data, provider);
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        if (attempt < maxRetries && (error.status === 429 || error.status >= 500)) {
          lastError = error;
          await sleep(retryDelayMs);
          continue;
        }
        throw error;
      }
      if (error instanceof AppError) throw error;
      if (error && error.name === 'AbortError') {
        lastError = new ProviderHttpError(provider.name, 504, 'PROVIDER_TIMEOUT');
        throw lastError;
      }
      lastError = new ProviderHttpError(provider.name, 502, 'PROVIDER_NETWORK_ERROR');
      lastError.cause = error;
      if (attempt < maxRetries) {
        await sleep(retryDelayMs);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new ProviderHttpError(provider.name, 502, 'PROVIDER_NETWORK_ERROR');
}

/**
 * Chat completion across the configured provider chain with fallbacks.
 * @param {object} params
 * @param {Array<{role:string,content:string}>} params.messages
 */
async function chatCompletion(params = {}) {
  const cfg = params.config || config.llmConfig();
  const chain = params.providers || configuredProviders(cfg);
  if (chain.length === 0) {
    throw new AppError(
      'LLM не настроен. Задайте LLM_API_KEY (OpenAI-совместимый API), ANTHROPIC_API_KEY '
      + 'или OLLAMA_URL как локальный fallback.',
      503,
      'AI_NOT_CONFIGURED'
    );
  }

  const request = {
    messages: Array.isArray(params.messages) ? params.messages : [],
    maxTokens: params.maxTokens || 600,
    temperature: Number.isFinite(params.temperature) ? params.temperature : 0.1,
    json: Boolean(params.json),
  };
  if (request.messages.length === 0) {
    throw new AppError('Нет сообщений для LLM', 400, 'VALIDATION_ERROR');
  }

  const startedAt = Date.now();
  const attempts = [];
  for (const provider of chain) {
    const providerStarted = Date.now();
    try {
      const result = await callProvider(provider, request, { ...params, config: cfg });
      const latencyMs = Date.now() - startedAt;
      const promptTokens = result.promptTokens ?? null;
      const completionTokens = result.completionTokens ?? null;
      return {
        text: result.text,
        provider: provider.name,
        model: provider.model,
        latencyMs,
        promptTokens,
        completionTokens,
        totalTokens: (promptTokens || 0) + (completionTokens || 0) || null,
        attempts: [
          ...attempts,
          { provider: provider.name, status: 'success', latencyMs: Date.now() - providerStarted },
        ],
      };
    } catch (error) {
      attempts.push({
        provider: provider.name,
        status: 'error',
        code: error.code || 'PROVIDER_ERROR',
        httpStatus: error.status || null,
        latencyMs: Date.now() - providerStarted,
      });
    }
  }

  const error = new AppError(
    'Все настроенные LLM-провайдеры недоступны',
    502,
    'AI_PROVIDER_FAILED',
    { attempts }
  );
  throw error;
}

function providerSummary() {
  const cfg = config.llmConfig();
  return configuredProviders(cfg).map((p) => ({ name: p.name, model: p.model }));
}

module.exports = {
  chatCompletion,
  configuredProviders,
  providerSummary,
  buildOpenAiRequest,
  buildAnthropicRequest,
  buildOllamaRequest,
  parseOpenAiResponse,
  parseAnthropicResponse,
  parseOllamaResponse,
  ProviderHttpError,
};
