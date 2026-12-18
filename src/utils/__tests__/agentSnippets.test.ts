import { describe, expect, it } from 'vitest';
import {
  buildClaudeCodeSnippet,
  buildContinueConfigSnippet,
  buildOpenAiResponsesCurlSnippet,
  buildOpenAiTsSdkSnippet,
  buildOpenWebUiSnippet,
  formatBytesCompact,
} from '../agentSnippets';

describe('agentSnippets', () => {
  const opts = {
    baseUrlV1: 'https://127.0.0.1:12443/v1',
    baseRootUrl: 'https://127.0.0.1:12443',
    modelName: 'flash-next',
    embeddingModelName: 'EmbeddingGemma-2',
    rerankModelName: 'Qwen3-Reranker-0.6B',
    apiKey: 'sk-test-123',
    certPath: 'C:\\GufoStudio\\gufo-studio.cert.pem',
    useCustomCert: false,
  };

  it('formats byte counts into human-readable units', () => {
    expect(formatBytesCompact(0)).toBe('0 B');
    expect(formatBytesCompact(512)).toBe('512 B');
    expect(formatBytesCompact(1536)).toBe('1.5 KB');
    expect(formatBytesCompact(64 * 1024 * 1024)).toBe('64.0 MB');
    expect(formatBytesCompact(3.5 * 1024 ** 3)).toBe('3.5 GB');
  });

  it('generates Claude Code env snippet with custom CA and x-api-key', () => {
    const snippet = buildClaudeCodeSnippet(opts);
    expect(snippet).toContain('ANTHROPIC_BASE_URL = "https://127.0.0.1:12443"');
    expect(snippet).toContain('ANTHROPIC_API_KEY = "sk-test-123"');
    expect(snippet).toContain('NODE_EXTRA_CA_CERTS = "C:\\GufoStudio\\gufo-studio.cert.pem"');
  });

  it('generates Continue YAML, Open WebUI, OpenAI TS SDK, and Responses cURL', () => {
    const cont = buildContinueConfigSnippet(opts);
    expect(cont).toContain('apiBase: https://127.0.0.1:12443/v1');
    expect(cont).toContain('EmbeddingGemma-2');
    expect(cont).toContain('Qwen3-Reranker-0.6B');

    const owui = buildOpenWebUiSnippet(opts);
    expect(owui).toContain('OPENAI_API_BASE_URL="https://127.0.0.1:12443/v1"');

    const sdk = buildOpenAiTsSdkSnippet(opts);
    expect(sdk).toContain('client.responses.create');
    expect(sdk).toContain('flash-next');

    const curl = buildOpenAiResponsesCurlSnippet(opts);
    expect(curl).toContain('https://127.0.0.1:12443/v1/responses');
    expect(curl).toContain('Authorization: Bearer sk-test-123');
  });
});
