const axios = require('axios');

// Provider configurations
const PROVIDERS = {
  deepseek: {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1/chat/completions',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    defaultModel: 'deepseek-chat',
    format: 'openai' // Uses OpenAI-compatible format
  },
  openai: {
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1/chat/completions',
    models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano'],
    defaultModel: 'gpt-4o-mini',
    format: 'openai'
  },
  gemini: {
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
    models: ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-2.5-pro'],
    defaultModel: 'gemini-2.0-flash',
    format: 'gemini'
  },
  claude: {
    name: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1/messages',
    models: ['claude-sonnet-4-20250514', 'claude-haiku-4-20250514'],
    defaultModel: 'claude-sonnet-4-20250514',
    format: 'claude'
  }
};

/**
 * Call an OpenAI-compatible API (DeepSeek, OpenAI)
 */
async function callOpenAIFormat(url, apiKey, model, messages, opts = {}) {
  const response = await axios.post(
    url,
    {
      model,
      messages,
      temperature: opts.temperature ?? 0.2,
      max_tokens: opts.max_tokens ?? 500,
      top_p: opts.top_p ?? 0.4
    },
    {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      timeout: 60000
    }
  );
  return response.data?.choices?.[0]?.message?.content || '';
}

/**
 * Call Google Gemini API
 */
async function callGemini(apiKey, model, messages, opts = {}) {
  // Convert OpenAI-style messages to Gemini format
  const systemMsg = messages.find(m => m.role === 'system');
  const userMsgs = messages.filter(m => m.role !== 'system');

  const contents = userMsgs.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }]
  }));

  const body = {
    contents,
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
      maxOutputTokens: opts.max_tokens ?? 500,
      topP: opts.top_p ?? 0.4
    }
  };

  if (systemMsg) {
    body.systemInstruction = { parts: [{ text: systemMsg.content }] };
  }

  const url = `${PROVIDERS.gemini.baseUrl}/${model}:generateContent?key=${apiKey}`;
  const response = await axios.post(url, body, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 60000
  });

  return response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

/**
 * Call Anthropic Claude API
 */
async function callClaude(apiKey, model, messages, opts = {}) {
  // Extract system message separately (Claude requires it at top level)
  const systemMsg = messages.find(m => m.role === 'system');
  const chatMessages = messages.filter(m => m.role !== 'system').map(m => ({
    role: m.role === 'user' ? 'user' : 'assistant',
    content: m.content
  }));

  const body = {
    model,
    max_tokens: opts.max_tokens ?? 500,
    messages: chatMessages
  };

  if (systemMsg) {
    body.system = systemMsg.content;
  }

  const response = await axios.post(PROVIDERS.claude.baseUrl, body, {
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    timeout: 60000
  });

  return response.data?.content?.[0]?.text || '';
}

/**
 * Unified LLM caller
 * @param {string} provider - 'deepseek' | 'openai' | 'gemini' | 'claude'
 * @param {string} apiKey - The user's API key
 * @param {string} model - The model to use (or null for default)
 * @param {Array} messages - OpenAI-format messages array [{role, content}]
 * @param {Object} opts - Optional: temperature, max_tokens, top_p
 * @returns {string} The assistant's response text
 */
async function callLLM(provider, apiKey, model, messages, opts = {}) {
  const providerConfig = PROVIDERS[provider];
  if (!providerConfig) {
    throw new Error(`Unknown LLM provider: ${provider}`);
  }

  const selectedModel = model || providerConfig.defaultModel;

  try {
    switch (providerConfig.format) {
      case 'openai':
        return await callOpenAIFormat(
          providerConfig.baseUrl,
          apiKey,
          selectedModel,
          messages,
          opts
        );
      case 'gemini':
        return await callGemini(apiKey, selectedModel, messages, opts);
      case 'claude':
        return await callClaude(apiKey, selectedModel, messages, opts);
      default:
        throw new Error(`Unsupported format: ${providerConfig.format}`);
    }
  } catch (err) {
    const status = err?.response?.status;
    const data = err?.response?.data;

    if (status === 401 || status === 403) {
      throw new Error(`Authentication failed for ${providerConfig.name}. Please check your API key.`);
    }
    if (status === 429) {
      throw new Error(`Rate limit exceeded for ${providerConfig.name}. Please try again later.`);
    }
    if (status === 400) {
      const msg = data?.error?.message || data?.error?.type || JSON.stringify(data);
      throw new Error(`Bad request to ${providerConfig.name}: ${msg}`);
    }

    // Re-throw with useful context
    throw new Error(
      `${providerConfig.name} API error: ${data?.error?.message || err.message}`
    );
  }
}

/**
 * Test an API key by making a minimal request
 * @returns {{ success: boolean, message: string, model: string }}
 */
async function testConnection(provider, apiKey, model) {
  const providerConfig = PROVIDERS[provider];
  if (!providerConfig) {
    return { success: false, message: `Unknown provider: ${provider}` };
  }

  const selectedModel = model || providerConfig.defaultModel;

  try {
    const reply = await callLLM(
      provider,
      apiKey,
      selectedModel,
      [
        { role: 'system', content: 'Reply with exactly: OK' },
        { role: 'user', content: 'Test' }
      ],
      { max_tokens: 10, temperature: 0 }
    );

    return {
      success: true,
      message: `Connected to ${providerConfig.name} (${selectedModel})`,
      model: selectedModel,
      reply: reply.substring(0, 50)
    };
  } catch (err) {
    return {
      success: false,
      message: err.message
    };
  }
}

/**
 * Get available providers and their models (for frontend display)
 */
function getProviders() {
  return Object.entries(PROVIDERS).map(([key, config]) => ({
    id: key,
    name: config.name,
    models: config.models,
    defaultModel: config.defaultModel
  }));
}

module.exports = { callLLM, testConnection, getProviders, PROVIDERS };
