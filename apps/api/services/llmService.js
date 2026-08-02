// apps/api/services/llmService.js
//
// Provider abstraction. apps/api/CLAUDE.md: "DeepSeek is the default, not
// the assumption. Do not hardcode a provider, model name, or endpoint
// anywhere else." Nothing outside this file names a provider.
//
// Converted from the legacy CommonJS version, per CLAUDE.md's "convert as
// you touch it, don't leave a file half-converted". Two things changed
// beyond the module syntax:
//
//   1. `axios` is gone, replaced by global fetch. The legacy file
//      `require`d axios, which is NOT in apps/api/package.json — the file
//      threw on import and nothing had noticed, because nothing imported
//      it yet. Using the built-in avoids asking to add a dependency for
//      something Node 20+ already has.
//   2. Errors no longer carry provider identity into the caller's message
//      path by default. docs/AUDIT.md finding N9 measured 21% of
//      production bot turns being an error string sent to the supplier,
//      one variant of which announced which LLM vendor the buyer used.
//      Errors here carry a stable `code` and keep the provider detail in
//      `detail`, which callers log but never render.

const PROVIDERS = {
  deepseek: {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1/chat/completions',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    defaultModel: 'deepseek-chat',
    format: 'openai',
  },
  openai: {
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1/chat/completions',
    models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano'],
    defaultModel: 'gpt-4o-mini',
    format: 'openai',
  },
  gemini: {
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
    models: ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-2.5-pro'],
    defaultModel: 'gemini-2.0-flash',
    format: 'gemini',
  },
  claude: {
    name: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1/messages',
    models: ['claude-sonnet-4-20250514', 'claude-haiku-4-20250514'],
    defaultModel: 'claude-sonnet-4-20250514',
    format: 'claude',
  },
};

export { PROVIDERS };

const DEFAULT_TIMEOUT_MS = 60000;

export class LlmError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.detail = detail;
  }
}

async function postJson(url, headers, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      // A non-JSON body from an API that always returns JSON means a
      // proxy or gateway answered instead. Keep the raw text as detail.
      throw new LlmError('LLM_BAD_RESPONSE', 'The model provider returned an unreadable response.', text.slice(0, 500));
    }
    if (!res.ok) {
      const detail = data?.error?.message || data?.error?.type || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403) {
        throw new LlmError('LLM_AUTH_FAILED', 'The model provider rejected the API key.', detail);
      }
      if (res.status === 429) {
        throw new LlmError('LLM_RATE_LIMITED', 'The model provider is rate limiting requests.', detail);
      }
      throw new LlmError('LLM_REQUEST_FAILED', 'The model provider returned an error.', detail);
    }
    return data;
  } catch (err) {
    if (err instanceof LlmError) throw err;
    if (err.name === 'AbortError') {
      throw new LlmError('LLM_TIMEOUT', 'The model provider did not respond in time.', `${timeoutMs}ms`);
    }
    throw new LlmError('LLM_NETWORK_ERROR', 'Could not reach the model provider.', err.message);
  } finally {
    clearTimeout(timer);
  }
}

function usageFromOpenAi(data) {
  return {
    promptTokens: data?.usage?.prompt_tokens ?? null,
    completionTokens: data?.usage?.completion_tokens ?? null,
  };
}

async function callOpenAiFormat(config, apiKey, model, messages, opts) {
  const data = await postJson(
    config.baseUrl,
    { Authorization: `Bearer ${apiKey}` },
    {
      model,
      messages,
      temperature: opts.temperature ?? 0.2,
      max_tokens: opts.maxTokens ?? 500,
      top_p: opts.topP ?? 0.4,
      ...(opts.responseFormat ? { response_format: opts.responseFormat } : {}),
    },
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  return { text: data?.choices?.[0]?.message?.content || '', ...usageFromOpenAi(data) };
}

async function callGemini(config, apiKey, model, messages, opts) {
  const systemMsg = messages.find((m) => m.role === 'system');
  const contents = messages.filter((m) => m.role !== 'system').map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  const body = {
    contents,
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
      maxOutputTokens: opts.maxTokens ?? 500,
      topP: opts.topP ?? 0.4,
      ...(opts.responseFormat?.type === 'json_object' ? { responseMimeType: 'application/json' } : {}),
    },
    ...(systemMsg ? { systemInstruction: { parts: [{ text: systemMsg.content }] } } : {}),
  };

  // The key travels in a header, not the query string: a URL-embedded
  // credential lands in proxy and access logs verbatim.
  const data = await postJson(
    `${config.baseUrl}/${model}:generateContent`,
    { 'x-goog-api-key': apiKey },
    body,
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );

  return {
    text: data?.candidates?.[0]?.content?.parts?.[0]?.text || '',
    promptTokens: data?.usageMetadata?.promptTokenCount ?? null,
    completionTokens: data?.usageMetadata?.candidatesTokenCount ?? null,
  };
}

async function callClaude(config, apiKey, model, messages, opts) {
  const systemMsg = messages.find((m) => m.role === 'system');
  const data = await postJson(
    config.baseUrl,
    { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    {
      model,
      max_tokens: opts.maxTokens ?? 500,
      temperature: opts.temperature ?? 0.2,
      messages: messages.filter((m) => m.role !== 'system').map((m) => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.content,
      })),
      ...(systemMsg ? { system: systemMsg.content } : {}),
    },
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  return {
    text: data?.content?.[0]?.text || '',
    promptTokens: data?.usage?.input_tokens ?? null,
    completionTokens: data?.usage?.output_tokens ?? null,
  };
}

/**
 * @returns {{ text: string, promptTokens: number|null, completionTokens: number|null,
 *             provider: string, model: string, latencyMs: number }}
 */
export async function callLLM({ provider, apiKey, model, messages, ...opts }) {
  const config = PROVIDERS[provider];
  if (!config) throw new LlmError('LLM_UNKNOWN_PROVIDER', 'Unknown model provider.', provider);
  if (!apiKey) throw new LlmError('LLM_NO_KEY', 'No API key is configured for the model provider.', provider);

  const selectedModel = model || config.defaultModel;
  const startedAt = Date.now();

  let result;
  switch (config.format) {
    case 'openai': result = await callOpenAiFormat(config, apiKey, selectedModel, messages, opts); break;
    case 'gemini': result = await callGemini(config, apiKey, selectedModel, messages, opts); break;
    case 'claude': result = await callClaude(config, apiKey, selectedModel, messages, opts); break;
    default: throw new LlmError('LLM_UNSUPPORTED_FORMAT', 'Unsupported provider format.', config.format);
  }

  return { ...result, provider, model: selectedModel, latencyMs: Date.now() - startedAt };
}

export function getProviders() {
  return Object.entries(PROVIDERS).map(([id, config]) => ({
    id, name: config.name, models: config.models, defaultModel: config.defaultModel,
  }));
}

/**
 * Which provider/model/key this org's calls should use.
 *
 * Returns `keySource` because usage_events requires it and because
 * billing differs: a call on the org's own key costs us nothing, a call
 * on the platform key does. Reads the key from the environment for now —
 * per-org encrypted BYOK keys are apps/api/CLAUDE.md's requirement and
 * live in a later change; this function is the single place that will
 * need to learn about them.
 */
export function resolveProviderConfig() {
  const provider = process.env.LLM_PROVIDER || 'deepseek';
  const apiKey = process.env.LLM_API_KEY || null;
  return {
    provider,
    apiKey,
    model: process.env.LLM_MODEL || null,
    keySource: 'platform',
    configured: Boolean(apiKey),
  };
}
