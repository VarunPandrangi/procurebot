import React, { useState, useEffect } from "react";
import axios from "axios";
import { useToast } from "./Toast";
import "./ApiKeySettings.css";

const API_URL = process.env.REACT_APP_API_URL;
const STORAGE_KEY = "procurebot_llm_config";

const DEFAULT_PROVIDERS = [
  { id: "deepseek", name: "DeepSeek", models: ["deepseek-chat", "deepseek-reasoner"], defaultModel: "deepseek-chat" },
  { id: "openai", name: "OpenAI", models: ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano"], defaultModel: "gpt-4o-mini" },
  { id: "gemini", name: "Google Gemini", models: ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-pro"], defaultModel: "gemini-2.0-flash" },
  { id: "claude", name: "Anthropic Claude", models: ["claude-sonnet-4-20250514", "claude-haiku-4-20250514"], defaultModel: "claude-sonnet-4-20250514" }
];

export function getLLMConfig() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored ? JSON.parse(stored) : null;
  } catch {
    return null;
  }
}

export function saveLLMConfig(config) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}

export function clearLLMConfig() {
  localStorage.removeItem(STORAGE_KEY);
}

export default function ApiKeySettings({ open, onClose }) {
  const toast = useToast();
  const [providers, setProviders] = useState(DEFAULT_PROVIDERS);
  const [provider, setProvider] = useState("deepseek");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);

  useEffect(() => {
    // Fetch providers from backend (fallback to defaults)
    axios.get(`${API_URL}/api/llm/providers`).then(res => {
      if (Array.isArray(res.data) && res.data.length > 0) {
        setProviders(res.data);
      }
    }).catch(() => {});

    // Load saved config
    const saved = getLLMConfig();
    if (saved) {
      setProvider(saved.provider || "deepseek");
      setApiKey(saved.apiKey || "");
      setModel(saved.model || "");
    }
  }, [open]);

  const currentProvider = providers.find(p => p.id === provider) || providers[0];

  useEffect(() => {
    // Reset model when provider changes if current model isn't valid
    if (currentProvider && !currentProvider.models.includes(model)) {
      setModel(currentProvider.defaultModel);
    }
  }, [provider, currentProvider, model]);

  const handleTest = async () => {
    if (!apiKey.trim()) {
      toast.warning("Please enter an API key first.");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await axios.post(`${API_URL}/api/llm/test`, {
        provider,
        apiKey: apiKey.trim(),
        model
      });
      setTestResult(res.data);
      if (res.data.success) {
        toast.success(res.data.message);
      } else {
        toast.error(res.data.message);
      }
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      setTestResult({ success: false, message: msg });
      toast.error("Connection test failed: " + msg);
    }
    setTesting(false);
  };

  const handleSave = () => {
    if (!apiKey.trim()) {
      toast.warning("Please enter an API key.");
      return;
    }
    saveLLMConfig({ provider, apiKey: apiKey.trim(), model });
    toast.success(`Saved ${currentProvider.name} configuration.`);
    onClose();
  };

  const handleClear = () => {
    clearLLMConfig();
    setApiKey("");
    setModel(currentProvider.defaultModel);
    setTestResult(null);
    toast.info("API key cleared.");
  };

  if (!open) return null;

  return (
    <div className="settings-overlay" onClick={onClose}>
      <div className="settings-panel" onClick={e => e.stopPropagation()}>
        <div className="settings-header">
          <h2 className="settings-title">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3"/>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
            </svg>
            AI Provider Settings
          </h2>
          <button className="settings-close" onClick={onClose}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>

        <div className="settings-body">
          <p className="settings-description">
            Configure your AI provider. Your API key is stored locally in your browser and sent securely to the backend for each negotiation.
          </p>

          <div className="settings-field">
            <label className="settings-label">Provider</label>
            <select
              className="settings-select"
              value={provider}
              onChange={e => setProvider(e.target.value)}
            >
              {providers.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>

          <div className="settings-field">
            <label className="settings-label">API Key</label>
            <div className="settings-key-row">
              <input
                className="settings-input"
                type={showKey ? "text" : "password"}
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
                placeholder={`Enter your ${currentProvider.name} API key`}
                autoComplete="off"
              />
              <button
                className="settings-toggle-key"
                onClick={() => setShowKey(!showKey)}
                title={showKey ? "Hide key" : "Show key"}
              >
                {showKey ? (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
                ) : (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                )}
              </button>
            </div>
          </div>

          <div className="settings-field">
            <label className="settings-label">Model</label>
            <select
              className="settings-select"
              value={model}
              onChange={e => setModel(e.target.value)}
            >
              {currentProvider.models.map(m => (
                <option key={m} value={m}>
                  {m}{m === currentProvider.defaultModel ? " (default)" : ""}
                </option>
              ))}
            </select>
          </div>

          {testResult && (
            <div className={`settings-test-result ${testResult.success ? 'success' : 'error'}`}>
              {testResult.success ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12"/></svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
              )}
              <span>{testResult.message}</span>
            </div>
          )}
        </div>

        <div className="settings-footer">
          <button className="settings-clear-btn" onClick={handleClear}>Clear Key</button>
          <div className="settings-footer-right">
            <button
              className="settings-test-btn"
              onClick={handleTest}
              disabled={testing || !apiKey.trim()}
            >
              {testing ? "Testing..." : "Test Connection"}
            </button>
            <button
              className="settings-save-btn"
              onClick={handleSave}
              disabled={!apiKey.trim()}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
